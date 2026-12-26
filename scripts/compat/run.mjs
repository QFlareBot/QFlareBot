/** pnpm test:compat [--base <ref>] [--target <ref>]，所有插件只在临时副本构建和执行。 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { compare, quotaIncreases, summarize } from './report.mjs'

const { values: args } = parseArgs({
  options: {
    base: { type: 'string' },
    target: { type: 'string', default: 'HEAD' },
    plugins: { type: 'string' },
    report: { type: 'string' },
    'fetch-missing': { type: 'boolean' },
    refresh: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
})
if (args.help) {
  console.log(`pnpm test:compat [--base <基线提交>] [--target <目标提交，默认 HEAD>]
  --plugins <目录>  插件 Git 仓库的父目录，默认框架的上级目录
  --fetch-missing  缺仓库或提交时，缓存对应的公开 GitHub 仓库
  --refresh        将已登记仓库的新 HEAD 追加到 sources.json，不能与 --base 同用
  --report <文件>   另存逐项 JSON 对照记录

默认离线，只测 Git 提交。会运行插件代码，请只使用可信源码。
默认检查框架的 D1/KV 固定上限，指定 --base 后逐项对比框架与插件的用量。`)
  process.exit(0)
}
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const lock = join(here, 'sources.json')
const json = (file) => JSON.parse(readFileSync(file, 'utf8'))
const write = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
const tmp = mkdtempSync(join(tmpdir(), 'qflarebot-compat-'))
const home = join(tmp, 'home')
const clean = {
  HOME: home, PATH: process.env.PATH, CI: 'true', TZ: 'UTC', NO_COLOR: '1',
  GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1', npm_config_offline: 'true',
}
// 只有框架装依赖时用本机 pnpm 离线缓存。插件打包由 buildPluginIsolated 创建独立 HOME。
function run(cwd, command, argv, env = clean, input) {
  try {
    return execFileSync(command, argv, { cwd, env, input, encoding: 'utf8', stdio: 'pipe' }).trim()
  } catch (err) {
    throw new Error(`${command} ${argv.join(' ')} 失败\n${err.stdout?.slice(-1500) ?? ''}${err.stderr?.slice(-1500) ?? err.message}`)
  }
}
function commit(cwd, ref) {
  return run(cwd, 'git', ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'])
}
function archive(repo, sha, dest) {
  const file = join(tmp, 'source.tar')
  mkdirSync(dest, { recursive: true })
  run(repo, 'git', ['archive', '--output', file, sha])
  run(dest, 'tar', ['-xf', file])
}

function samples(pins) {
  const dir = args.plugins ? resolve(args.plugins) : dirname(root)
  const rows = []
  for (const [remote, commits] of Object.entries(pins)) {
    const match = /^[\w.-]+\/(qflarebot-plugin-([\w-]+))$/.exec(remote)
    if (!match || !commits.length || commits.some((sha) => !/^[0-9a-f]{40}$/.test(sha))) throw new Error('样本格式错误 ' + remote)
    const [, folder, name] = match
    const cache = join(root, 'node_modules/.cache/qflarebot-compat', folder + '.git')
    const local = [folder, folder + '.git', 'qqbot-plugin-' + name].map((s) => join(dir, s))
    let repo = [...local, cache].find((path) => {
      if (!existsSync(path)) return false
      const types = run(path, 'git', ['cat-file', '--batch-check=%(objecttype)'], clean, commits.join('\n') + '\n')
      return types.split('\n').every((t) => t === 'commit')
    })
    if (!repo) {
      if (!args['fetch-missing']) throw new Error(`缺少 ${remote} 的仓库或提交。请指定 --plugins 或用 --fetch-missing 获取`)
      const url = `https://github.com/${remote}.git`
      if (existsSync(cache)) run(cache, 'git', ['fetch', url, ...commits])
      else run(tmp, 'git', ['clone', '--bare', url, cache])
      repo = cache
    }
    if (args.refresh) {
      const head = commit(repo, 'HEAD')
      if (!commits.includes(head)) commits.push(head)
    }
    for (const sha of commits) {
      const key = name + '-' + sha.slice(0, 8)
      rows.push({ name, key, repo, sha, tip: sha === commits.at(-1) })
    }
  }
  if (!rows.length || new Set(rows.map((r) => r.key)).size !== rows.length) throw new Error('样本为空或标识重复')
  return rows
}

async function measure(ref, list, stage) {
  const cwd = join(tmp, stage)
  const src = join(cwd, 'packages/runtime/src')
  const sha = commit(root, ref)
  console.log(`\n${ref} (${sha.slice(0, 8)})，按提交构建 ${list.length} 份源码`)
  archive(root, sha, cwd)
  run(cwd, 'pnpm', ['install', '--offline', '--frozen-lockfile', '--ignore-scripts'], { ...clean, HOME: process.env.HOME })
  run(cwd, 'pnpm', ['--filter', '@qqbot/projector...', '--filter', '@qqbot/plugin-cli...', 'build'])
  run(join(cwd, 'plugins/t2i'), process.execPath, [join(cwd, 'packages/plugin-cli/dist/cli.js'), 'build'])
  cpSync(join(cwd, 'plugins/t2i/dist'), join(src, 't2i-fixture'), { recursive: true })
  copyFileSync(join(here, 'cases.mjs'), join(src, 'market.compat.test.ts'))
  // 两边用同一份等待逻辑，避免旧版桩漏掉嵌套 waitUntil，造成虚假的读写增量。
  copyFileSync(join(root, 'packages/runtime/src/testing/executionContext.ts'), join(src, 'testing/executionContext.ts'))
  const probes = join(cwd, 'scripts/compat')
  mkdirSync(probes, { recursive: true })
  for (const name of ['quota.test.mjs', 'fixtures.mjs', 'storage.mjs', 'report.mjs']) copyFileSync(join(here, name), join(probes, name))

  const load = (file) => import(pathToFileURL(join(cwd, 'apps/seed/scripts', file)).href)
  const { buildPluginIsolated } = await load('plugin-build.mjs')
  const { compareDeclaredManifest, stableStringify } = await load('deploy-policy.mjs')
  const queue = [...list]
  const rows = []
  async function pack() {
    while (queue.length) {
      const { repo, ...item } = queue.shift()
      const source = join(tmp, stage + '-sources', item.key)
      archive(repo, item.sha, source)
      const declared = json(join(source, 'manifest.json'))
      const row = { ...item, version: declared.version, api: declared.apiVersion, checks: [] }
      rows.push(row)
      let built
      try {
        built = await buildPluginIsolated(source)
      } catch (err) {
        row.error = err.message.split('\n')[0]
        continue
      }
      const { manifest, outFile } = built
      row.hash = createHash('sha256').update(readFileSync(outFile)).digest('hex')
      row.fields = compareDeclaredManifest(declared, manifest).fields ?? []
      if (row.fields.length) {
        row.fieldHashes = {}
        for (const field of row.fields) {
          const pair = stableStringify([declared[field], manifest[field]])
          row.fieldHashes[field] = createHash('sha256').update(pair).digest('hex')
        }
      }
      const dest = join(src, 'market', item.key)
      mkdirSync(dest, { recursive: true })
      copyFileSync(outFile, join(dest, 'plugin.js'))
      write(join(dest, 'info.json'), { ...item, manifest, declared })
    }
  }
  await Promise.all(Array.from({ length: 4 }, pack))
  const packed = rows.filter((row) => row.hash)
  if (!packed.length) throw new Error('没有成功打包的插件。' + rows[0].error)
  const quotaFile = join(cwd, 'quota.json')
  for (const mode of ['manifest', 'declared']) {
    const file = join(cwd, mode + '.json')
    const tests = ['market.compat.test.ts']
    if (mode === 'manifest') tests.push('scripts/compat/quota.test.mjs')
    run(cwd, process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--no-cache', ...tests], {
      ...clean, MARKET_MODE: mode, MARKET_RESULTS: file, COMPAT_QUOTA: quotaFile,
    })
    const results = json(file)
    for (const row of packed) {
      if (!results[row.key]?.length) throw new Error(`${row.key} 缺少 ${mode} 检查结果`)
      row.checks.push(...results[row.key])
    }
  }
  const s = summarize(rows)
  console.log(`打包 ${s.built}/${s.samples}，清单一致 ${s.matched}/${s.samples}，全部通过 ${s.passed}/${s.samples}，运行检查 ${s.passedChecks}/${s.checks}`)
  return { sha, summary: s, quota: json(quotaFile), rows }
}

try {
  if (args.refresh && args.base !== undefined) throw new Error('--refresh 不能和 --base 同时使用')
  mkdirSync(home)
  const pins = json(lock)
  const list = samples(pins)
  const base = args.base ? await measure(args.base, list, 'base') : undefined
  const target = await measure(args.target, list, 'target')
  const diff = compare(target.rows, base?.rows)
  diff.increases.push(...quotaIncreases(target.quota, base?.quota))
  console.log(`已知异常 ${diff.known.length}，新增回归 ${diff.regressions.length}，输出变化 ${diff.changed.length}`)
  console.log(`框架额度场景 ${Object.keys(target.quota).length}，${base ? '框架与插件对比基线' : '框架对比固定上限'}超出 ${diff.increases.length} 项`)
  for (const [label, key, prev, next] of diff.increases) console.error(`${label} ${key}: ${prev} → ${next}`)
  for (const entry of [...diff.regressions, ...diff.changed]) console.error(entry)
  if (args.report) write(resolve(args.report), { base, target, ...diff })
  if (diff.regressions.length || diff.changed.length || diff.increases.length) process.exitCode = 1
  else if (args.refresh) write(lock, pins)
} catch (err) {
  console.error(err.message)
  process.exitCode = 2
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
