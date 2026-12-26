import { hasAnyScope, insufficientScopeResponse } from './apiTokens.js'
import type { AuthResult } from './auth.js'
import { buildAfterChange, deferBuildAfterChange } from './buildTrigger.js'
import { error, json, readJson, readTextWithLimit } from './http.js'
import {
  blockingProblem,
  dependencyWarnings,
  fetchDeclaredManifest,
  GITHUB_BODY_MAX_BYTES,
  GITHUB_FETCH_TIMEOUT_MS,
  inspectDependencies,
  inspectSource,
  installWarnings,
  knownDurableObjects,
  summarizeManifest,
  type Failure,
} from './installChecks.js'
import {
  getManifestPlugin,
  getManifestPluginRecord,
  insertInstall,
  listManifestPlugins,
  manifestHash,
  parseGitSource,
  parseInstallSourceInput,
  removePendingCleanup,
  upsertManifestPlugin,
  type GitSource,
  type InstallRecord,
  type ManifestPluginEntry,
} from './manifestStore.js'
import { pluginUpdateDiff } from './pluginUpdateDiff.js'
import type { RequestScope } from './scope.js'
import type { AdminDeps } from './admin.js'

/**
 * 自部署的管理端点：插件清单存 D1，构建机经 /admin/build-manifest 拉取，
 * /admin/builds 经 Builds REST API 触发 Workers Builds 重建。
 * 设计见 docs/design.md「单 Worker，触发构建」。
 */

// 这个文件是入口：安装 / 升级留在这里，其余几块各自一个文件，从这里统一导出（admin.ts、runtime.ts 只认这里）。
// buildMachine.ts 构建机端点 · installChecks.ts 安装校验 · buildTrigger.ts 触发构建 ·
// buildLedger.ts 账本同步 · uninstall.ts 卸载与收尾 · managedPlugins.ts 期望状态与线上对照
export { authorizeBuildMachine, handleBuildConfig, handleBuildManifest, handleBuildReport } from './buildMachine.js'
export { DEPENDENCIES_MISSING, DO_MIGRATION_REQUIRED, dependentsOf, knownManifests } from './installChecks.js'
export { triggerBuild } from './buildTrigger.js'
export { listBuildsStatus, syncBuildLedgerOnSchedule } from './buildLedger.js'
export { processPendingCleanups, uninstallManifestPlugin } from './uninstall.js'
export { listManagedPlugins } from './managedPlugins.js'

// ---------- 安装 / 升级 ----------

/**
 * POST /admin/manifest/plugins  { source: "git:owner/repo@sha[#subdir]" | "owner/repo" | "https://github.com/..." }
 *
 * 可选参数，不传就是原来的行为：
 * - `expectedName`：按指定提交更新时校验插件名，避免把上游改名当成另一个插件安装
 * - `expectedSource`：写入时核对更新前的来源，防止覆盖其他页面的暂存或卸载
 * - `dryRun: true`：只预检，不写 D1、不记账本、不构建；返回清单摘要、警告与 DO 提示，面板据此让人确认
 * - `batchPreview: true`：仅在 dryRun 时有效，返回 missingDependencies 供面板与同批实际提供的服务匹配
 * - `build: false`：只写 D1 不触发构建。批量更新时逐个写进去，最后调一次 `POST /admin/builds`
 * - `acknowledgeDurableObjects: true`：**已废弃**。安装不再拦截 DO 插件（投影器自动声明 exports），
 *   这个参数照旧接受但已不起作用，留着是为了让老面板与老脚本不改也能继续工作
 */
export async function installManifestPlugin(
  request: Request,
  scope: RequestScope,
  deps: AdminDeps,
  auth?: AuthResult,
): Promise<Response> {
  const db = scope.env.DB ?? null
  if (!db) return error('未绑定 D1，无法安装插件', 503)

  const body = await readJson<{
    source?: string
    expectedName?: string
    expectedSource?: string
    acknowledgeDurableObjects?: boolean
    build?: boolean
    dryRun?: boolean
    batchPreview?: boolean
  }>(request)
  if (auth && !auth.admin && !hasAnyScope(auth.apiToken, ['plugins:write']) && body?.dryRun !== true) {
    return insufficientScopeResponse(
      ['plugins:write'],
      '权限不足：安装插件需要 plugins:write 权限（plugins:read 仅支持 dryRun: true 预检）',
    )
  }

  const rawSource = body?.source?.trim()
  if (!rawSource) return error('需要 source，例如 git:owner/repo@a1b2c3d4e5 或 owner/repo', 400)
  const expectedName = body?.expectedName
  if (expectedName !== undefined && (typeof expectedName !== 'string' || !expectedName.trim())) {
    return error('expectedName 需为非空插件名', 400)
  }
  const expectedSource = body?.expectedSource
  if (expectedSource !== undefined && (typeof expectedSource !== 'string' || !expectedSource.trim())) {
    return error('expectedSource 需为非空插件来源', 400)
  }

  const resolved = await resolveInstallSource(rawSource, deps.options.fetchImpl)
  if (!resolved.ok) return error(resolved.error, resolved.status)
  const source = resolved.source

  if (body?.dryRun === true) {
    const preview = await previewInstall(source, scope, deps, body.batchPreview === true, expectedName)
    if (!preview.ok) return error(preview.error, preview.status, preview.code)
    if (resolved.notice) preview.preview.warnings.push(resolved.notice)
    return json({ ok: true, dryRun: true, ...preview.preview })
  }

  // acknowledgeDurableObjects 已废弃：照旧把它读进来（老面板会传），但不再影响任何判断
  const out = await installFromSource(source, scope, deps, expectedName, expectedSource)
  if (!out.ok) return error(out.error, out.status, out.code)
  if (resolved.notice) out.warnings.push(resolved.notice)

  // 就地触发构建：只改 D1 清单的话，插件根本不在正在运行的 bundle 里——装了等于没装。
  // 卸载与一键更新一直是这么做的，安装以前漏了，靠面板前端补发一次；
  // 于是 curl / 脚本装完什么都不会发生，账本留一条 pending 挂到 24h 后被收敛成失败。
  // 触发失败不回滚安装（清单已经改了，回滚只会更乱），如实报出来让用户重试构建。
  const build =
    body?.build === false ? await deferBuildAfterChange(scope, deps, out.hash) : await buildAfterChange(scope, deps, out.hash)
  return json({
    ok: true,
    plugin: out.plugin,
    ...(out.previous ? { previous: out.previous } : {}),
    hash: out.hash,
    install: out.install,
    build,
    ...(out.warnings.length > 0 ? { warnings: out.warnings } : {}),
  })
}

type InstallOutcome =
  | {
      ok: true
      plugin: ManifestPluginEntry
      previous?: { version: string; source: string }
      hash: string
      install: InstallRecord
      warnings: string[]
    }
  | Failure

function pluginNameMismatch(expected: string | undefined, actual: string): Failure | null {
  if (expected === undefined || expected === actual) return null
  return {
    ok: false,
    status: 409,
    code: 'plugin_name_mismatch',
    error: `插件名不一致：预期 ${expected}，上游清单声明的是 ${actual}。无法直接更新，请先确认插件改名及数据迁移方式。`,
  }
}

/** dryRun：跑完全部校验，但什么都不写 */
async function previewInstall(
  source: string,
  scope: RequestScope,
  deps: AdminDeps,
  batchPreview: boolean,
  expectedName?: string,
): Promise<{ ok: true; preview: Record<string, unknown> & { warnings: string[] } } | Failure> {
  const inspected = await inspectSource(source, scope, deps)
  if (!inspected.ok) return inspected
  const mismatch = pluginNameMismatch(expectedName, inspected.entry.name)
  if (mismatch) return mismatch
  const blocked = blockingProblem(inspected, deps)
  if (blocked && !(batchPreview && blocked.missingDependencies)) return blocked
  const { entry, existing, declared, doNotice } = inspected
  const dependencies = await inspectDependencies(inspected.git, deps.options.fetchImpl)
  return {
    ok: true,
    preview: {
      plugin: entry,
      ...(batchPreview ? { missingDependencies: blocked?.missingDependencies ?? [] } : {}),
      ...(existing ? { previous: { version: existing.version, source: existing.source } } : {}),
      manifest: summarizeManifest(declared),
      // 第三方依赖：构建时按插件仓库的 lockfile 安装、打进插件自己的 plugin.js。和权限一样让人确认
      dependencies: dependencies.packages,
      warnings: [...installWarnings(inspected, deps.registry), ...dependencyWarnings(dependencies)],
      // DO 不再拦截：`required` 恒为 false，message 只是「会随主模块求值、且没有版本预览地址」的告知。
      // 字段保留是为了让面板 UI 照旧能显示这条说明（老面板读 required 也拿不到阻断了）。
      durableObjects: doNotice ? { required: false, message: doNotice } : null,
    },
  }
}

/** 安装/升级一个 git 来源的插件：拉声明清单校验、冲突与依赖检查、写入 D1 并记一条 pending 账本 */
async function installFromSource(
  source: string,
  scope: RequestScope,
  deps: AdminDeps,
  expectedName?: string,
  expectedSource?: string,
): Promise<InstallOutcome> {
  const inspected = await inspectSource(source, scope, deps)
  if (!inspected.ok) return inspected
  const blocked = pluginNameMismatch(expectedName, inspected.entry.name) ?? blockingProblem(inspected, deps)
  if (blocked) return blocked

  const db = scope.env.DB!
  const { entry, existing, declared } = inspected
  const warnings = installWarnings(inspected, deps.registry)
  // DO 的说明从「拦下来要求改仓库」降级为提醒：投影器在模板没有 migrations 历史时
  // 自动产出声明式 exports，装 DO 插件不再需要人工介入（见 installChecks 的注释）。
  // 真走了老路径且缺项时，构建阶段会失败并把原因回报到面板。
  if (inspected.doNotice) warnings.unshift(inspected.doNotice)
  const written = await upsertManifestPlugin(db, { ...entry, manifest: declared, expectedSource })
  if (!written) return { ok: false, status: 409, code: 'plugin_source_changed', error: '插件已卸载或来源已变化，请重新检查更新' }
  // 卸载的后半段还没跑（旧部署还在）就又装回来：取消它，别让定时任务把新装的这份的数据清掉
  await removePendingCleanup(db, entry.name)
  const hash = await manifestHash(await listManifestPlugins(db))
  const install = await insertInstall(db, {
    action: existing ? 'upgrade' : 'install',
    name: entry.name,
    source,
    manifestHash: hash,
    status: 'pending',
  })
  return {
    ok: true,
    plugin: entry,
    ...(existing ? { previous: { version: existing.version, source: existing.source } } : {}),
    hash,
    install,
    warnings,
  }
}

class ResolveCommitError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 502,
  ) {
    super(message)
  }
}

const HEX_REF = /^[0-9a-f]{7,40}$/i

interface CommitsAtomFeed {
  sha: string | null
  defaultBranch: string | null
}

function decodeXmlEntities(s: string): string {
  return s.replace(/&(?:amp|lt|gt|quot|apos|#[xX][0-9a-fA-F]+|#\d+);/g, (entity) => {
    switch (entity) {
      case '&amp;':
        return '&'
      case '&lt;':
        return '<'
      case '&gt;':
        return '>'
      case '&quot;':
        return '"'
      case '&apos;':
        return "'"
      default: {
        const code =
          entity.startsWith('&#x') || entity.startsWith('&#X')
            ? parseInt(entity.slice(3, -1), 16)
            : parseInt(entity.slice(2, -1), 10)
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity
      }
    }
  })
}

function decodeBranchSegments(raw: string): string | null {
  const cleaned = raw.replace(/[?#].*$/, '').replace(/^\/+|\/+$/g, '')
  if (!cleaned) return null
  return cleaned
    .split('/')
    .map((seg) => {
      try {
        return decodeURIComponent(seg)
      } catch {
        return seg
      }
    })
    .join('/')
}

/**
 * 从 commits.atom 的 feed 头部（第一个 `<entry>` 之前）解析仓库默认分支名。
 * GitHub 的 `commits.atom` 头部带 `<link rel="alternate" href="https://github.com/<o>/<r>/commits/<branch>"/>`
 * 与 `<id>tag:github.com,2008:/<o>/<r>/commits/<branch></id>`，无需走受限的 api.github.com。
 */
function parseDefaultBranchFromAtom(xml: string): string | null {
  const entryIdx = xml.search(/<entry[\s>]/i)
  const header = entryIdx === -1 ? xml : xml.slice(0, entryIdx)

  for (const match of header.matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0]
    if (!/\brel\s*=\s*(?:"alternate"|'alternate')/i.test(tag)) continue
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(tag)
    const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2]
    if (!rawHref) continue
    const href = decodeXmlEntities(rawHref)
    const commitsMatch = /^https?:\/\/(?:www\.)?github\.com\/[^/]+\/[^/]+\/commits\/(.+)$/i.exec(href)
    if (commitsMatch?.[1]) {
      const branch = decodeBranchSegments(commitsMatch[1])
      if (branch) return branch
    }
  }

  const idMatch = /<id>\s*tag:github\.com,\d+:\/[^/]+\/[^/]+\/commits\/([^<]+)<\/id>/i.exec(header)
  if (idMatch?.[1]) {
    const branch = decodeBranchSegments(decodeXmlEntities(idMatch[1].trim()))
    if (branch) return branch
  }

  return null
}

function parseFirstCommitShaFromAtom(xml: string): string | null {
  const firstEntry = /<entry\b[^>]*>[\s\S]*?<\/entry>/i.exec(xml)?.[0] ?? ''
  const sha = /commit\/([0-9a-f]{40})<\/id>/i.exec(firstEntry)?.[1]
  return sha ? sha.toLowerCase() : null
}

/** 拉取仓库的 commits.atom（或指定 ref 的 commits/<ref>.atom）并解析首条提交与 feed 头部默认分支 */
async function fetchCommitsAtom(
  owner: string,
  repo: string,
  fetchImpl: typeof fetch,
  ref?: string | null,
  signal?: AbortSignal,
): Promise<CommitsAtomFeed> {
  const encodedRef = ref ? ref.split('/').map(encodeURIComponent).join('/') : null
  const url = encodedRef
    ? `https://github.com/${owner}/${repo}/commits/${encodedRef}.atom`
    : `https://github.com/${owner}/${repo}/commits.atom`
  const fetchSignal = signal
    ? AbortSignal.any([AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS), signal])
    : AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS)
  let res: Response
  try {
    res = await fetchImpl(url, {
      redirect: 'follow',
      signal: fetchSignal,
    })
  } catch (err) {
    throw new ResolveCommitError(
      `拉取 ${owner}/${repo}${ref ? `@${ref}` : ''} 的 commits.atom 失败：${err instanceof Error ? err.message : String(err)}`,
      502,
    )
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    const target = ref ? `${owner}/${repo}（分支/标签 ${ref}）` : `${owner}/${repo}`
    throw new ResolveCommitError(
      `拉取 ${target} 的 commits.atom 失败（HTTP ${res.status}）：仓库或分支不存在，或是私有仓库（只支持公开的 GitHub 仓库）`,
      res.status === 404 ? 400 : 502,
    )
  }
  if (signal?.aborted) {
    await res.body?.cancel().catch(() => {})
    throw signal.reason ?? new Error('aborted')
  }
  const xml = await readTextWithLimit(res, GITHUB_BODY_MAX_BYTES)
  return {
    sha: parseFirstCommitShaFromAtom(xml),
    defaultBranch: parseDefaultBranchFromAtom(xml),
  }
}

/** 探测仓库默认分支的 commits.atom：仅用于生成非默认分支提示，任何错误均静默吞掉、绝不阻断安装 */
async function fetchDefaultBranchAtom(
  owner: string,
  repo: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<CommitsAtomFeed | null> {
  try {
    return await fetchCommitsAtom(owner, repo, fetchImpl, null, signal)
  } catch {
    return null
  }
}

function branchNotice(ref: string, sha: string, defaultAtom: CommitsAtomFeed | null): string | undefined {
  if (defaultAtom?.defaultBranch) {
    if (ref === defaultAtom.defaultBranch) return undefined
    return `链接指定了分支 ${ref}：这次装的是它的最新提交，但以后检查更新、一键更新都会跟默认分支 ${defaultAtom.defaultBranch} 走，不会跟 ${ref}`
  }
  if (defaultAtom?.sha) {
    if (defaultAtom.sha === sha) return undefined
    return `链接指定了分支 ${ref}：这次装的是它的最新提交，但以后检查更新、一键更新都会跟仓库的默认分支走，不会跟 ${ref}`
  }
  return `链接指定了分支 ${ref}：这次装的是它的最新提交，但以后检查更新、一键更新都会跟仓库的默认分支（${ref} 就是默认分支的话可以忽略）走，不会跟 ${ref}`
}

/**
 * 从仓库的 commits.atom（或指定分支/tag 的 commits/<ref>.atom）解析最新 commit。
 * 不走匿名 GitHub API：Workers 共享出口 IP，60 次/小时的限额会被打爆；atom feed 宽松且无需鉴权。
 * 私有仓库的 atom 401/404——只支持公开仓库。
 */
export async function resolveLatestCommit(
  owner: string,
  repo: string,
  fetchImpl: typeof fetch,
  ref?: string | null,
): Promise<string> {
  const { sha } = await fetchCommitsAtom(owner, repo, fetchImpl, ref)
  if (!sha) throw new ResolveCommitError('commits.atom 里没有解析到 commit——仓库或分支是空的？', 400)
  return sha
}

/**
 * 把宽松来源（GitHub URL、`owner/repo`、`git:owner/repo@latest`、`git:owner/repo@branch`）解析为钉住 SHA 的
 * `git:<owner>/<repo>@<sha>[#<subdir>]`；已经是精确 commit SHA 时零额外网络请求。
 * 指定非默认分支时附带提醒，避免用户误以为后续检查更新会继续跟踪该分支。
 */
async function resolveInstallSource(
  rawSource: string,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; source: string; notice?: string } | { ok: false; error: string; status: number }> {
  const parsed = parseInstallSourceInput(rawSource)
  if (!parsed) {
    return {
      ok: false,
      status: 400,
      error: `source 格式无效：支持 git:<owner>/<repo>@<commit|latest|branch>[#<子目录>]、owner/repo 或公开 GitHub 链接（收到：${rawSource}）`,
    }
  }
  if (parsed.kind === 'pinned') return { ok: true, source: parsed.source }

  const ref = parsed.ref
  if (ref === null) {
    try {
      const sha = await resolveLatestCommit(parsed.owner, parsed.repo, fetchImpl)
      return {
        ok: true,
        source: gitSourceAt(
          { owner: parsed.owner, repo: parsed.repo, sha, ...(parsed.subdir ? { subdir: parsed.subdir } : {}) },
          sha,
        ),
      }
    } catch (err) {
      if (err instanceof ResolveCommitError) return { ok: false, status: err.status, error: err.message }
      return { ok: false, status: 502, error: err instanceof Error ? err.message : String(err) }
    }
  }

  const looksLikeHex = HEX_REF.test(ref)
  // 非 hex ref 必然是分支或标签，并行拉 commits.atom 省掉一次往返；hex ref 可能是短 SHA，先只拉目标提交
  const defaultAtomAbort = looksLikeHex ? null : new AbortController()
  const defaultAtomPromise = defaultAtomAbort
    ? fetchDefaultBranchAtom(parsed.owner, parsed.repo, fetchImpl, defaultAtomAbort.signal)
    : null

  let sha: string
  try {
    sha = await resolveLatestCommit(parsed.owner, parsed.repo, fetchImpl, ref)
  } catch (err) {
    defaultAtomAbort?.abort()
    await defaultAtomPromise
    if (err instanceof ResolveCommitError) return { ok: false, status: err.status, error: err.message }
    return { ok: false, status: 502, error: err instanceof Error ? err.message : String(err) }
  }

  const source = gitSourceAt(
    { owner: parsed.owner, repo: parsed.repo, sha, ...(parsed.subdir ? { subdir: parsed.subdir } : {}) },
    sha,
  )

  if (looksLikeHex && sha.startsWith(ref.toLowerCase())) {
    return { ok: true, source }
  }

  const defaultAtom = defaultAtomPromise ? await defaultAtomPromise : await fetchDefaultBranchAtom(parsed.owner, parsed.repo, fetchImpl)
  const notice = branchNotice(ref, sha, defaultAtom)
  return { ok: true, source, ...(notice ? { notice } : {}) }
}

/** 同一个仓库（连同子目录）钉到另一个 commit 的 source：`git:<owner>/<repo>@<sha>[#<子目录>]` */
function gitSourceAt(git: GitSource, sha: string): string {
  return `git:${git.owner}/${git.repo}@${sha}${git.subdir ? `#${git.subdir}` : ''}`
}

/** 上游 40 位 SHA 与已装的 7~40 位（短或完整）SHA 是否指向同一个提交 */
function sameCommit(latestSha: string, installedSha: string): boolean {
  return installedSha.length >= 7 && latestSha.toLowerCase().startsWith(installedSha.toLowerCase())
}

/** POST /admin/manifest/plugins/:name/check-update —— 解析上游最新 commit，只查不装 */
export async function checkPluginUpdate(name: string, scope: RequestScope, deps: AdminDeps): Promise<Response> {
  const db = scope.env.DB ?? null
  if (!db) return error('未绑定 D1，无法检查更新', 503)
  const existing = await getManifestPluginRecord(db, name)
  if (!existing) return error(`未安装或为仓库内置插件（内置插件请改仓库后重新构建）：${name}`, 404)
  const git = parseGitSource(existing.source)
  if (!git) return error(`来源不是 git 形式，无法自动检查更新：${existing.source}`, 400)

  let latestSha: string
  try {
    latestSha = await resolveLatestCommit(git.owner, git.repo, deps.options.fetchImpl)
  } catch (err) {
    return error((err as Error).message, 502)
  }
  const latestSource = gitSourceAt(git, latestSha)
  const upToDate = sameCommit(latestSha, git.sha)
  let latestVersion: string | null = null
  // 批量更新前让人看见新增权限与新增 DO 类。
  let newPermissions: string[] = []
  let newDurableObjects: string[] = []
  let diff: ReturnType<typeof pluginUpdateDiff>
  if (!upToDate) {
    const fetched = await fetchDeclaredManifest({ ...git, sha: latestSha }, deps.options.fetchImpl)
    // 上游暂时不可用时让面板取消勾选，避免把未知的新增权限和 DO 当成空列表。
    if (!fetched.ok && fetched.status === 502) return error(fetched.error, fetched.status)
    if (fetched.ok) {
      const declared = fetched.manifest
      const mismatch = pluginNameMismatch(name, declared.name)
      if (mismatch) return error(mismatch.error, mismatch.status, mismatch.code)
      latestVersion = declared.version
      const live = deps.registry.get(name)?.manifest
      const previous = existing.manifest ?? live ?? null
      diff = pluginUpdateDiff(previous, declared, scope.snapshot, deps)
      newPermissions = (declared.permissions ?? []).filter((p) => !(previous?.permissions ?? []).includes(p))
      const knownDo = knownDurableObjects(live, existing.manifest)
      newDurableObjects = (declared.durableObjects ?? []).filter((c) => !knownDo.has(c))
    }
  }
  return json({
    ok: true,
    name,
    current: existing.source,
    currentVersion: existing.version,
    latestSha,
    latestVersion,
    upToDate,
    latestSource,
    newPermissions,
    newDurableObjects,
    diff,
  })
}

/** POST /admin/manifest/plugins/:name/update —— 升级到上游最新 commit 并自动触发构建 */
export async function updatePlugin(name: string, scope: RequestScope, deps: AdminDeps): Promise<Response> {
  const db = scope.env.DB ?? null
  if (!db) return error('未绑定 D1，无法更新插件', 503)
  const existing = await getManifestPlugin(db, name)
  if (!existing) return error(`未安装或为仓库内置插件（内置插件请改仓库后重新构建）：${name}`, 404)
  const git = parseGitSource(existing.source)
  if (!git) return error(`来源不是 git 形式，无法自动更新：${existing.source}`, 400)

  let latestSha: string
  try {
    latestSha = await resolveLatestCommit(git.owner, git.repo, deps.options.fetchImpl)
  } catch (err) {
    return error((err as Error).message, 502)
  }
  if (sameCommit(latestSha, git.sha)) return json({ ok: true, name, upToDate: true, current: existing.source })

  const latestSource = gitSourceAt(git, latestSha)
  const outcome = await installFromSource(latestSource, scope, deps, name, existing.source)
  if (!outcome.ok) return error(outcome.error, outcome.status, outcome.code)

  // 就地触发构建：换钉子之后不构建，新版永远不会上线
  const build = await buildAfterChange(scope, deps, outcome.hash)
  return json({
    ok: true,
    name,
    upToDate: false,
    previous: { version: existing.version, source: existing.source },
    latestSource,
    plugin: outcome.plugin,
    install: outcome.install,
    build,
    ...(outcome.warnings.length > 0 ? { warnings: outcome.warnings } : {}),
  })
}
