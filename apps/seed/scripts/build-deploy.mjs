#!/usr/bin/env node
/**
 * 自部署脚本（源码优先模型，见 docs/design.md 与 seed README）：
 *
 *   prepare  拉取构建清单（MANIFEST_URL，或引导传来的 MANIFEST_FILE；拉不到默认硬失败）→ 合并插件集
 *            → git: 源码按 commit 下载到机器人仓库外的临时目录，按插件自己的 lockfile 装依赖（有才装），
 *              在去掉凭证的子进程里打包、抽清单，与声明清单比对（见 plugin-build.mjs）→ 写 manifest.resolved.json
 *            → 调 qqbot-project 生成 dist/ 与 wrangler.generated.jsonc
 *            有插件构建失败：全部试完，把原因报回 Worker（/admin/build-report）再失败，线上保持上一次成功的版本；
 *            下载源码 / 装依赖的网络问题重试后仍不行的，报成这次构建的整体错误，不记到插件头上
 *   deploy   有 CLOUDFLARE_API_TOKEN 时走 Versions API：上传 → 预览地址健康检查（带 ?plugins=1，
 *            有插件加载失败时逐个报回面板）→ 切流量；无凭证时退回 `wrangler deploy`（本地/CI 未注入凭证的场景）。
 *            引导首次部署（INITIAL_BOOTSTRAP）直接 wrangler deploy 建脚本；重跑引导（BOOTSTRAP_REDEPLOY）
 *            走 Versions API，切完流量再同步一次 Cron 与 workers.dev。
 *
 * 用法：
 *   node scripts/build-deploy.mjs prepare
 *   node scripts/build-deploy.mjs deploy
 */
import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { CloudflareWorkersApi, computeIntegrity, createHttpFetcher, deploy, parseJsonc } from '@qqbot/projector'
import {
  TransientBuildError,
  buildReportUrl,
  ciOverrideName,
  compareDeclaredManifest,
  describeNameMismatch,
  describePluginFailures,
  describeTransientFailures,
  describeUnresolvedBindings,
  envFromRemoteConfig,
  explainBuildError,
  healthFailures,
  isPathWithin,
  isTransientBuildError,
  isTransientFetchError,
  isTransientHttpStatus,
  isValidPluginName,
  isValidPluginSubdir,
  manifestPolicy,
  originOf,
  planDeployFallback,
  pluginCodeEnv,
  resolveScriptName,
  unresolvedBindings,
} from './deploy-policy.mjs'
import { PLUGIN_WORK_DIR, installPluginDependencies } from './plugin-build.mjs'

const execFileAsync = promisify(execFile)
const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.resolve(scriptDir, '..')
const BUILD_PLUGIN_SCRIPT = path.join(scriptDir, 'build-plugin.mjs')
/** git 插件的源码解包在机器人仓库外面：只解析得到插件自己声明的依赖（见 plugin-build.mjs） */
const BUILD_PLUGINS_DIR = PLUGIN_WORK_DIR
const RESOLVED_MANIFEST = path.join(appDir, 'manifest.resolved.json')
/** Workers Builds 注入的本次构建 id：拉清单与回报失败时带上，Worker 据此精确对上账本里那条构建记录 */
const BUILD_UUID = process.env.WORKERS_CI_BUILD_UUID?.trim() || null

const GIT_SOURCE = /^git:([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9._-]+)@([0-9a-f]{7,40})(?:#([^#\s]+))?$/

/** 管理接口与 Cloudflare API 单次请求的时限，避免网络挂起拖垮构建 */
const FETCH_TIMEOUT_MS = 20_000
/** 回报构建失败的时限：附带动作，不要拖慢失败退出 */
const REPORT_TIMEOUT_MS = 10_000
/** 下载一个插件源码 tarball 的时限（含把响应体写完）与总尝试次数：codeload 偶尔 5xx 或卡住不动 */
const DOWNLOAD_TIMEOUT_MS = 60_000
const DOWNLOAD_ATTEMPTS = 3
/** 单个插件子进程打包与抽清单的上限 */
const BUILD_TIMEOUT_MS = 3 * 60 * 1000
/** git: 插件并发构建上限（下载、解包、打包并发执行，保留确定性输出顺序） */
const PLUGIN_BUILD_CONCURRENCY = 3

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 拉取 D1 插件集。
 *
 * 失败不再静默吞掉——调用方要能区分「没配 MANIFEST_URL」「拉到了」「拉不到」三种情况，
 * 因为「拉不到」时继续构建会让 D1 里装的插件从 Worker 上悄悄消失。
 *
 * @returns {{ skipped: true } | { ok: true, plugins: unknown[], hash: string, pendingBuild: unknown } | { ok: false, error: string }}
 */
async function fetchRemoteManifest() {
  // 引导脚本直接从 D1 读出插件集写成文件交过来：那时它手里有能读 D1 的主 token，
  // 却不一定有线上 Worker 的鉴权（向导重跑时管理密钥可能是新生成的）
  const file = process.env.MANIFEST_FILE
  if (file) {
    try {
      const data = JSON.parse(await readFile(file, 'utf8'))
      if (!Array.isArray(data.plugins)) throw new Error('文件缺少 plugins 数组')
      console.log(`已从 ${path.basename(file)} 取得 ${data.plugins.length} 个已安装插件`)
      return {
        ok: true,
        plugins: data.plugins,
        hash: '',
        pendingBuild: null,
        retiredDoClasses: Array.isArray(data.retiredDoClasses) ? data.retiredDoClasses : [],
      }
    } catch (err) {
      return { ok: false, error: `读取 MANIFEST_FILE 失败：${err.message}` }
    }
  }
  const url = process.env.MANIFEST_URL
  if (!url) return { skipped: true }
  try {
    const headers = process.env.MANIFEST_TOKEN ? { authorization: `Bearer ${process.env.MANIFEST_TOKEN}` } : {}
    // 老版本 Worker 不认识这个头，忽略即可；新版本据此返回「触发这次构建的那条记录」而不是去猜
    if (BUILD_UUID) headers['x-build-uuid'] = BUILD_UUID
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      throw new Error(`HTTP ${res.status}`)
    }
    const data = await res.json()
    if (!Array.isArray(data.plugins)) throw new Error('响应缺少 plugins 数组')
    console.log(`已从构建清单接口取得 ${data.plugins.length} 个插件（hash ${String(data.hash).slice(0, 12)}…）`)
    return {
      ok: true,
      plugins: data.plugins,
      hash: String(data.hash ?? ''),
      pendingBuild: data.pendingBuild ?? null,
      // 已卸载插件的 DO 类（构建机需要它生成删除墓碑）
      retiredDoClasses: Array.isArray(data.retiredDoClasses) ? data.retiredDoClasses : [],
    }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}

/** 已经逐个报过插件失败的错误：顶层不再整体报一次 */
const reportedErrors = new WeakSet()

/**
 * 把失败原因报回 Worker（POST /admin/build-report），面板上就能看到「哪个插件、为什么」，
 * 而不只是一个「失败」。报不上去（线上还是不认识这个端点的旧版本、网络问题）只告警：
 * 构建本来就要失败了，回报只是附带的，不能让它盖掉真正的错误。
 *
 * @returns {Promise<boolean>} 报上去了没有
 */
async function reportFailure(payload) {
  const url = buildReportUrl(process.env.MANIFEST_URL)
  if (!url) return false
  try {
    const headers = { 'content-type': 'application/json' }
    if (process.env.MANIFEST_TOKEN) headers.authorization = `Bearer ${process.env.MANIFEST_TOKEN}`
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...(BUILD_UUID ? { buildUuid: BUILD_UUID } : {}), ...payload }),
      signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
    })
    await res.body?.cancel().catch(() => {})
    if (res.ok) return true
    console.warn(`回报失败原因未成功（HTTP ${res.status}）——线上可能还是不认识这个端点的旧版本，不影响本次结果`)
  } catch (err) {
    console.warn(`回报失败原因未成功：${err.message}`)
  }
  return false
}

/** 拉取线上 Worker 的基础设施绑定（Worker 名、KV/D1/R2 标识）；失败则保持环境现状 */
async function fetchRemoteConfig() {
  const url = process.env.MANIFEST_URL
  if (!url) return null
  try {
    const configUrl = url.replace(/\/build-manifest(\?.*)?$/, '/build-config$1')
    const headers = process.env.MANIFEST_TOKEN ? { authorization: `Bearer ${process.env.MANIFEST_TOKEN}` } : {}
    const res = await fetch(configUrl, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      throw new Error(`HTTP ${res.status}`)
    }
    const data = await res.json()
    if (!data.bindings || typeof data.bindings !== 'object') throw new Error('响应缺少 bindings 对象')
    console.log('已从构建配置接口取得基础设施绑定标识：', data.bindings)
    return data.bindings
  } catch (err) {
    console.warn(`拉取基础设施配置未完成（${err.message}），使用本地/环境变量配置`)
    return null
  }
}

/**
 * 下载到文件：每次尝试限时 DOWNLOAD_TIMEOUT_MS（响应体写完才算），网络错误与 5xx / 429 重试。
 * 重试完仍是网络问题就抛 TransientBuildError——那是构建环境的问题，不能记到插件头上；
 * 404 之类是来源本身的问题（commit 不存在、仓库是私有的），直接按插件自己的错误抛。
 */
async function downloadToFile(url, file, label) {
  let lastError = ''
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
      if (res.ok && res.body) {
        await pipeline(Readable.fromWeb(res.body), createWriteStream(file))
        return
      }
      await res.body?.cancel().catch(() => {})
      if (!isTransientHttpStatus(res.status)) throw new Error(`下载 ${label} 源码失败：HTTP ${res.status}`)
      lastError = `HTTP ${res.status}`
    } catch (err) {
      if (!isTransientFetchError(err)) throw err
      lastError = err.name === 'TimeoutError' ? `${DOWNLOAD_TIMEOUT_MS / 1000} 秒内没下载完` : (err.cause?.message ?? err.message)
    }
    if (attempt < DOWNLOAD_ATTEMPTS) {
      console.warn(`下载 ${label} 出错（${lastError}），${attempt * 3} 秒后重试…`)
      await sleep(attempt * 3000)
    }
  }
  throw new TransientBuildError(`下载 ${label} 源码失败（已试 ${DOWNLOAD_ATTEMPTS} 次）：${lastError}`)
}

/** 下载 git:<owner>/<repo>@<sha> 的源码 tarball 并解包，返回插件真实目录与解包根目录 */
async function extractGitSource(name, source) {
  if (!isValidPluginName(name)) throw new Error(`非法的插件名：${name}`)
  const match = GIT_SOURCE.exec(source)
  if (!match) throw new Error(`无法解析 git 源码来源：${source}`)
  const [, owner, repo, sha, subdir] = match
  if (repo === '.' || repo === '..') throw new Error(`无法解析 git 源码来源：${source}`)
  if (!isValidPluginSubdir(subdir)) throw new Error(`非法的子目录：${subdir}`)

  const dest = path.join(BUILD_PLUGINS_DIR, `${name}-${sha}`)
  await rm(dest, { recursive: true, force: true })
  await mkdir(dest, { recursive: true })

  const tgz = path.join(os.tmpdir(), `qqbot-src-${name}-${sha}-${randomUUID()}.tar.gz`)
  try {
    await downloadToFile(`https://codeload.github.com/${owner}/${repo}/tar.gz/${sha}`, tgz, `${owner}/${repo}@${sha}`)
    await execFileAsync('tar', ['xzf', tgz, '-C', dest])
  } finally {
    await rm(tgz, { force: true })
  }

  const entries = await readdir(dest, { withFileTypes: true })
  const top = entries.filter((e) => e.isDirectory())
  if (top.length !== 1) throw new Error(`${owner}/${repo}@${sha} 的 tarball 结构异常：期望单个顶层目录`)
  const destReal = await realpath(dest)
  const topDir = path.join(dest, top[0].name)
  const topReal = await realpath(topDir)
  const pluginDir = subdir ? path.join(topDir, subdir) : topDir
  let pluginReal
  try {
    pluginReal = await realpath(pluginDir)
  } catch (err) {
    if (subdir && err?.code === 'ENOENT') throw new Error(`子目录不存在：${subdir}`)
    throw err
  }
  if (!isPathWithin(topReal, pluginReal)) throw new Error(`非法的子目录：${subdir}`)
  return { pluginDir: pluginReal, extractRoot: destReal }
}

/** 仓库里提交的声明清单：根目录的 manifest.json 优先，dist/manifest.json 兜底（旧布局） */
async function readDeclaredManifest(pluginDir) {
  for (const declaredPath of ['manifest.json', 'dist/manifest.json']) {
    try {
      return JSON.parse(await readFile(path.join(pluginDir, declaredPath), 'utf8'))
    } catch {
      // 没有或读不了：试下一个位置
    }
  }
  return null
}

function formatSize(bytes) {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`
}

/**
 * 在异步子进程里打包并抽清单（与 plugin-build.mjs 的隔离策略一致），不阻塞事件循环以便并发构建多个 git: 插件。
 */
async function buildPluginIsolatedAsync(pluginDir) {
  const resultFile = path.join(os.tmpdir(), `qqbot-build-result-${process.pid}-${randomUUID()}.json`)
  // 抽清单会执行插件代码：给它一个一次性的 HOME，碰不到留给之后构建的 npm 缓存与 pnpm store（见 pluginCodeEnv）
  const home = await mkdtemp(path.join(os.tmpdir(), 'qqbot-plugin-home-'))
  try {
    let stdout = ''
    let stderr = ''
    try {
      ;({ stdout, stderr } = await execFileAsync(process.execPath, [BUILD_PLUGIN_SCRIPT, pluginDir, resultFile], {
        env: pluginCodeEnv(home),
        timeout: BUILD_TIMEOUT_MS,
        maxBuffer: 10 * 1024 * 1024,
      }))
    } catch (err) {
      stdout = typeof err?.stdout === 'string' ? err.stdout : ''
      stderr = typeof err?.stderr === 'string' ? err.stderr : ''
      // 失败的原因在结果文件里；连结果文件都没有，才是子进程自己崩了或超时
    }
    if (stdout) process.stdout.write(stdout)
    if (stderr) process.stderr.write(stderr)
    let result
    try {
      result = JSON.parse(await readFile(resultFile, 'utf8'))
    } catch {
      throw new Error('构建插件的子进程没有产出结果（崩溃或超时），详见上方构建日志')
    }
    if (result.error) throw new Error(explainBuildError(result.error))
    return result
  } finally {
    await rm(resultFile, { force: true })
    await rm(home, { recursive: true, force: true })
  }
}

/**
 * 构建 git: 来源的插件：装依赖（有才装）→ 子进程里打包并抽清单 → 与声明清单比对。
 * 返回替换后的清单条目，以及体积与依赖（打进构建日志）。
 */
async function buildGitPlugin(entry) {
  if (!isValidPluginName(entry.name)) throw new Error(`非法的插件名：${entry.name}`)
  const { pluginDir, extractRoot } = await extractGitSource(entry.name, entry.source)
  // 声明清单必须在打包**之前**读：打包会往 dist/ 写新抽出的 manifest.json，
  // 先打包再读的话，只提交了 dist/manifest.json 的旧布局就成了自己跟自己比，永远一致
  const declared = await readDeclaredManifest(pluginDir)
  const packages = await installPluginDependencies(pluginDir, { extractRoot })
  const { manifest, outFile, size } = await buildPluginIsolatedAsync(pluginDir)

  if (manifest.name !== entry.name) {
    throw new Error(`${entry.name} 的源码声明 name 为 ${manifest.name}——插件源与安装记录不一致，请卸载后重装`)
  }
  // 声明清单是作者当时的 SDK 生成的，抽取用的是机器人仓库的 SDK：框架后加的带默认值字段不算不一致（见 compareDeclaredManifest）
  if (declared) {
    const diff = compareDeclaredManifest(declared, manifest)
    for (const w of diff.warnings) console.warn(`  ⚠️ ${entry.name}：${w}`)
    if (!diff.ok) {
      throw new Error(
        `${entry.name} 的声明清单与源码不一致（字段：${diff.fields.join('、')}）——请重新运行 qqbot-plugin build 并提交新的 manifest.json`,
      )
    }
  }

  const code = await readFile(outFile, 'utf8')
  return {
    entry: {
      name: manifest.name,
      version: manifest.version,
      // 产物在机器人仓库外面，写绝对路径（投影读 file: 时按清单目录解析，绝对路径原样用）
      source: `file:${outFile}`,
      integrity: await computeIntegrity(code),
      enabled: true,
      manifest,
    },
    size,
    packages,
  }
}

async function prepare() {
  const remoteConfig = await fetchRemoteConfig()
  Object.assign(process.env, envFromRemoteConfig(remoteConfig))

  const base = JSON.parse(await readFile(path.join(appDir, 'qqbot.manifest.json'), 'utf8'))
  const remote = await fetchRemoteManifest()

  // 拉不到清单时默认**硬失败**：继续下去只会打包仓库内置清单，D1 里装的插件会从 Worker 上
  // 静默消失（数据还在 D1，插件不跑了），而构建却报成功——这是最难查的一类故障。
  // 唯一该容忍的情况是本次部署本来就没有 D1：那时 build-manifest 返回 503 是预期的，
  // 而「没有 D1」这件事由 build-config 的 d1Id === null 明确回答（拿不到这个答案就按"拉不到"处理）。
  const policy = manifestPolicy(remote, remoteConfig)
  if (policy === 'no-d1') {
    console.warn(`构建清单不可用（${remote.error}），但本次部署没有绑 D1，按"无 D1 插件集"继续`)
  } else if (policy === 'forced-fallback') {
    console.warn(
      `⚠️ 拉取构建清单失败（${remote.error}），MANIFEST_FALLBACK=1 已显式接受回退到仓库内置清单——` +
        '本次构建不会包含 D1 里装的插件',
    )
  } else if (policy === 'fail') {
    throw new Error(
      `拉取构建清单失败（${remote.error}）：无法确认 D1 里装了哪些插件。\n` +
        '继续构建只会打包仓库内置清单，D1 里装的插件会从 Worker 上消失（数据还在，插件不跑了）。\n' +
        '请检查 MANIFEST_URL / MANIFEST_TOKEN 与面板可达性；确实要接受"只打包内置插件"，设 MANIFEST_FALLBACK=1 重跑。',
    )
  }
  const remotePlugins = remote.ok ? remote.plugins : []

  // 触发时的清单与实际构建的清单不一致：只告警不失败。设计语义是「收敛到最新」，
  // 并发装两个插件时第二次构建必然会遇到这种情况，做成失败只会让正常操作无故炸掉。
  if (remote.ok && remote.pendingBuild && remote.pendingBuild.hash !== remote.hash) {
    console.warn(
      `⚠️ 触发构建时的清单哈希（${String(remote.pendingBuild.hash).slice(0, 12)}…，构建 ${remote.pendingBuild.buildUuid ?? '未知'}）` +
        `与本次实际构建的（${remote.hash.slice(0, 12)}…）不一致——触发之后清单又变过。` +
        '本次按最新清单构建；构建完成后请确认插件是否都到位。',
    )
  }

  const overrides = new Map(remotePlugins.map((p) => [p.name, p]))
  const baseNames = new Set(base.plugins.map((p) => p.name))
  const merged = [
    ...base.plugins.map((p) => overrides.get(p.name) ?? p),
    ...remotePlugins.filter((p) => !baseNames.has(p.name)).sort((a, b) => a.name.localeCompare(b.name)),
  ]

  // 上一次构建留下的解包目录（本地反复跑时会攒下来；构建机每次都是新容器）
  await rm(BUILD_PLUGINS_DIR, { recursive: true, force: true })
  const results = new Array(merged.length)
  let nextIndex = 0
  const workerCount = Math.min(PLUGIN_BUILD_CONCURRENCY, merged.length)

  async function buildWorker() {
    for (;;) {
      const index = nextIndex++
      if (index >= merged.length) return
      const entry = merged[index]
      // 出处随清单进投影、再进运行时：面板靠它分清「线上这一份是面板装的还是内置的、钉在哪个 commit」
      const origin = originOf(entry, overrides)
      if (!entry.source?.startsWith('git:')) {
        results[index] = { kind: 'ok', plugin: { ...entry, origin } }
        continue
      }
      console.log(`构建插件 ${entry.name}（${entry.source}）…`)
      try {
        const built = await buildGitPlugin(entry)
        const deps = built.packages.length ? `，依赖：${built.packages.join('、')}` : ''
        console.log(`构建插件 ${entry.name} 完成，版本 ${built.entry.version}（plugin.js ${formatSize(built.size)}${deps}）`)
        results[index] = { kind: 'ok', plugin: { ...built.entry, origin } }
      } catch (err) {
        // 不在第一个失败处停：每个插件都试一遍、一次报全，面板上才看得出该卸载哪几个
        console.error(`构建插件 ${entry.name} 失败：${err.message}`)
        const record = { name: entry.name, source: entry.source, error: err.message }
        results[index] = { kind: isTransientBuildError(err) ? 'transient' : 'failure', record }
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => buildWorker()))

  const plugins = []
  const failures = []
  /** 构建环境的网络问题（重试过了仍不行）：与插件无关，不进 failures，见 TransientBuildError */
  const transient = []
  for (const item of results) {
    if (item.kind === 'ok') plugins.push(item.plugin)
    else if (item.kind === 'transient') transient.push(item.record)
    else failures.push(item.record)
  }
  // 有插件构建失败就不部署：线上保持上一次成功的版本。失败的条目留在 D1 里，由人在面板上卸载或撤销。
  // 网络问题报成这次构建的整体错误（build-report 的 error），不记到插件条目上——免得面板建议卸载一个没问题的插件
  if (failures.length > 0 || transient.length > 0) {
    const overall = transient.length > 0 ? describeTransientFailures(transient) : null
    const reported = await reportFailure({ phase: 'prepare', failures, ...(overall ? { error: overall } : {}) })
    const err = new Error(
      [failures.length > 0 ? describePluginFailures(failures, { reported }) : null, overall].filter(Boolean).join('\n\n'),
    )
    reportedErrors.add(err)
    throw err
  }

  // 已卸载插件的 DO 类：随清单一起传下去，投影器据此写 `exports` 墓碑。
  // 不传的话，卸载带 DO 的插件后部署会被平台以 10064 拒绝
  // （「新版本不导出某个类，而它的命名空间还在」）。
  // 拉不到清单的老路径（no-d1 / forced-fallback）没有这份数据，退化成空——那种部署本来也没有 D1 记录。
  const retiredDoClasses = Array.isArray(remote.retiredDoClasses) ? remote.retiredDoClasses : []
  const resolved = {
    core: base.core,
    ...(base.ui ? { ui: base.ui } : {}),
    plugins,
    ...(retiredDoClasses.length ? { retiredDoClasses } : {}),
  }
  await writeFile(RESOLVED_MANIFEST, `${JSON.stringify(resolved, null, 2)}\n`)
  if (retiredDoClasses.length) {
    console.log(`已卸载插件的 DO 类 ${retiredDoClasses.length} 个，将为它们生成删除墓碑：${retiredDoClasses.map((c) => c.className).join('、')}`)
  }

  // dist 里可能残留上一次构建的插件模块，清掉再投影，deploy 阶段才敢按目录反推模块集
  await rm(path.join(appDir, 'dist'), { recursive: true, force: true })
  // package.json 的 bin 指向 dist/cli.js，与入口 dist/index.js 同目录
  const entryUrl = import.meta.resolve('@qqbot/projector')
  const cliJs = path.join(path.dirname(fileURLToPath(entryUrl)), 'cli.js')
  execFileSync(process.execPath, [cliJs, 'build', '--manifest', path.basename(RESOLVED_MANIFEST), '--wrangler', 'wrangler.jsonc', '--out', 'dist'], {
    cwd: appDir,
    stdio: 'inherit',
    env: process.env,
  })

  const { hash } = JSON.parse(await readFile(path.join(appDir, 'dist', 'projection.json'), 'utf8'))
  console.log(`清单解析完成，投影哈希 ${hash}`)
}

async function collectModules(dir, prefix = '') {
  const out = {}
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) Object.assign(out, await collectModules(path.join(dir, entry.name), rel))
    else if (entry.name.endsWith('.js')) out[rel] = await readFile(path.join(dir, entry.name), 'utf8')
  }
  return out
}

/** 按生成配置跑一次 wrangler deploy（引导首次部署与降级共用） */
function execWranglerDeploy() {
  execFileSync('pnpm', ['exec', 'wrangler', 'deploy', '--config', 'wrangler.generated.jsonc'], {
    cwd: appDir,
    stdio: 'inherit',
    env: process.env,
  })
}

/**
 * 降级为 wrangler deploy，并把它与 Versions API 的关键差异说清楚。
 *
 * Versions API 只上传代码与绑定，**不碰脚本级设置**；wrangler deploy 会把 workers_dev、
 * triggers.crons 同步成配置文件里的样子（CF_WORKERS_DEV=0 关掉的 workers.dev 会被重新打开，
 * 如果构建环境里那个变量丢了）。routes 例外：配置里不声明时 wrangler 完全不碰域名，
 * 用户在后台绑的自定义域名保持原样——模板与投影都刻意不声明它（见 generateWranglerConfig）。
 * 这里不拦（拦了会让人连退路都没有），但必须让它在构建日志里显眼。
 */
function runWranglerDeploy(generated, reason) {
  // Workers Builds 注入了 WRANGLER_CI_OVERRIDE_NAME 时 wrangler 部署到它，不看配置里的 name
  const override = ciOverrideName()
  console.warn(
    [
      '',
      '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
      `⚠️  降级为 wrangler deploy：${reason}`,
      ...(override && override !== generated.name
        ? [`   目标 Worker   ${override}（WRANGLER_CI_OVERRIDE_NAME 顶掉了生成配置里的 ${generated.name ?? '（未声明）'}）`]
        : []),
      '   wrangler 会按生成配置同步脚本级设置，本次将把线上改成：',
      `     routes       ${generated.routes?.length ? `${generated.routes.map((r) => r.pattern).join('、')}（整体替换，后台另绑的会被摘掉）` : '（未声明——线上的自定义域名保持不动）'}`,
      `     workers_dev  ${generated.workers_dev ?? '（未声明，由 wrangler 决定）'}`,
      `     crons        ${generated.triggers?.crons?.join('、') ?? '（无）'}`,
      '   本次部署不经过预览地址健康检查，也不做 secret 保全校验。',
      '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━',
      '',
    ].join('\n'),
  )
  execWranglerDeploy()
}

/** prepare 写下的插件清单（带出处）：健康检查报出插件加载失败时，靠它找回 D1 里记的原始来源 */
async function readResolvedPlugins() {
  try {
    const data = JSON.parse(await readFile(RESOLVED_MANIFEST, 'utf8'))
    return Array.isArray(data.plugins) ? data.plugins : []
  } catch {
    return []
  }
}

async function deployPhase() {
  const projection = JSON.parse(await readFile(path.join(appDir, 'dist', 'projection.json'), 'utf8'))
  // 必须读 prepare 生成的配置而不是模板：CF_WORKER_NAME 只在 prepare 进程里被 /admin/build-config
  // 注入，而构建机的 build 与 deploy 是两条独立命令、两个进程，env 不传递。读模板会永远拿到
  // 模板里的默认名，把版本传到同名的另一个 Worker 上（同账号跑第二个 bot 时必然撞车）。
  const generated = parseJsonc(await readFile(path.join(appDir, 'wrangler.generated.jsonc'), 'utf8'))
  const scriptName = resolveScriptName(generated)
  if (!scriptName) throw new Error('缺少 Worker 名称（wrangler.generated.jsonc 的 name 或环境变量 CF_WORKER_NAME）')
  // 打出来：部署到哪个 Worker 是这一步最值得当场核对的事，错了会把版本传到同名的另一个 Worker 上
  console.log(`部署目标 Worker：${scriptName}`)
  // Workers Builds 连着的 Worker 不是它：两条部署路径会部署到两个不同的 Worker，必须当场喊出来
  const mismatch = describeNameMismatch(scriptName)
  if (mismatch) console.warn(mismatch)

  const { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID } = process.env
  let accountId = CLOUDFLARE_ACCOUNT_ID
  if (CLOUDFLARE_API_TOKEN && !accountId) {
    try {
      const res = await fetch('https://api.cloudflare.com/client/v4/accounts?per_page=10', {
        headers: { authorization: `Bearer ${CLOUDFLARE_API_TOKEN}` },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
      } else {
        const data = await res.json()
        const accounts = data?.result ?? []
        if (accounts.length === 1) {
          accountId = accounts[0].id
          console.log(`已自动推导单账户 ID：${accountId}`)
        }
      }
    } catch {}
  }

  const isInitialBootstrap = process.env.INITIAL_BOOTSTRAP === 'true'

  // 未解析的绑定（仍是占位符）绝不能带进部署：Versions API 会把它当 id 上传，报一句看不懂的错；
  // 而 wrangler 回退会把它当成「新资源」自动预配——静默换掉 KV/D1，插件快照与数据当场失联。
  // 首次引导例外：那时资源由引导流程刚建好，走的正是 wrangler deploy 的资源创建语义。
  if (!isInitialBootstrap) {
    // 看投影记下的解析状态，不要去扫 metadata 里的占位符字符串：buildBindings 对 D1/R2 的处理
    // 是「是占位符就不 push」，没解析出来的绑定在 metadata 里是不出现而不是留个 <provisioned>，
    // 扫字符串只拦得住 KV，D1/R2 会被静默丢掉（版本上线后 env.DB 直接消失）。
    const unresolved = unresolvedBindings(projection)
    if (unresolved === null) {
      throw new Error('dist/projection.json 缺少 bindings 解析状态，无法确认绑定是否齐全——请重新运行 prepare 后再部署')
    }
    if (unresolved.length > 0) throw new Error(describeUnresolvedBindings(unresolved))
  }

  if (isInitialBootstrap) {
    // 引导首次部署本来就该走 wrangler：脚本创建、workers.dev 与 Cron 触发器都靠它落地。
    // 配置里不声明 routes，重跑引导也不会动用户在后台绑的自定义域名。
    console.log('检测到引导首次部署（INITIAL_BOOTSTRAP），使用 wrangler deploy 创建脚本并绑定 workers.dev 与 Cron 触发器…')
    execWranglerDeploy()
    return
  }

  if (!CLOUDFLARE_API_TOKEN || !accountId) {
    runWranglerDeploy(generated, '未检测到 CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID')
    return
  }

  // 直接用构建产物走 Versions API：上传 → 预览地址健康检查 → 切流量，健康检查失败不切
  const modules = await collectModules(path.join(appDir, 'dist'))
  const api = new CloudflareWorkersApi({ accountId, apiToken: CLOUDFLARE_API_TOKEN })
  try {
    await deploy({
      api,
      scriptName,
      projection: { mainModule: 'index.js', modules, hash: projection.hash, metadata: projection.metadata },
      onProgress: (step) => console.log(`[${step.stage}] ${step.message}`),
    })
  } catch (err) {
    // 兜底只覆盖**上传那一步**「这条路在当前环境走不通」的两种情况：
    //   10007 = 脚本还不存在（首次创建）；401/403 = 构建环境注入的凭证与主 token 权限模型不同。
    // 版本传上去之后的任何一步、以及 SecretLossError / HealthCheckError 这两个安全阀，一律向上抛，不做兜底；
    // 10007 而部署目标名与 Workers Builds 连着的 Worker 对不上时也不兜（见 planDeployFallback）。
    const plan = planDeployFallback(err, scriptName)
    if (plan.action === 'wrangler') {
      runWranglerDeploy(generated, plan.reason)
      return
    }
    if (plan.action === 'fail') throw new Error(plan.message, { cause: err })

    // 预览版本里有插件加载失败：像插件构建失败一样逐个报回面板，面板上才看得出是哪个插件、该卸载哪个
    if (err?.name === 'HealthCheckError' && Array.isArray(err.pluginErrors) && err.pluginErrors.length > 0) {
      const failures = healthFailures(err.pluginErrors, await readResolvedPlugins())
      // phase 用 health：旧 Worker 不认识的 phase 按 prepare 记（不会拒收），failures 照样逐条记到 D1 条目上
      const reported = await reportFailure({ phase: 'health', failures, error: err.message })
      const wrapped = new Error(`${err.message}\n${describePluginFailures(failures, { reported, phase: 'health' })}`, { cause: err })
      reportedErrors.add(wrapped)
      throw wrapped
    }
    throw err
  }

  // 重跑引导（BOOTSTRAP_REDEPLOY）：Versions API 只传代码与绑定、不碰脚本级设置，新版本改了
  // Cron 或 workers.dev 的话要单独同步。wrangler triggers deploy 与 wrangler deploy 同一段逻辑：
  // 配置里没声明 routes，线上的自定义域名不动。平时的构建不走这里，Cron 从首次部署起就没变过
  if (process.env.BOOTSTRAP_REDEPLOY === 'true') {
    console.log('同步 Cron 与 workers.dev 设置（wrangler triggers deploy）…')
    execFileSync('pnpm', ['exec', 'wrangler', 'triggers', 'deploy', '--config', 'wrangler.generated.jsonc'], {
      cwd: appDir,
      stdio: 'inherit',
      env: process.env,
    })
  }
}

const phase = process.argv[2]
if (phase === 'prepare' || phase === 'deploy') {
  try {
    await (phase === 'prepare' ? prepare() : deployPhase())
  } catch (err) {
    // 插件级的失败已经逐个报过了；其余的（投影失败、健康检查不过……）整体报一次，面板上看得到原因
    if (!(err instanceof Error && reportedErrors.has(err))) {
      await reportFailure({ phase, error: err instanceof Error ? err.message : String(err) })
    }
    throw err
  }
} else {
  console.error('用法：node scripts/build-deploy.mjs <prepare|deploy>')
  process.exitCode = 1
}
