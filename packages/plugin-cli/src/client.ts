import { execFileSync } from 'node:child_process'
import {
  RemoteApiError,
  type BuildsListResponse,
  type CheckPluginUpdateResponse,
  type DebugCronResponse,
  type HealthzResult,
  type InstallPluginResponse,
  type IssueBridgeResponse,
  type LiveDebugToggleResponse,
  type LiveEventsResponse,
  type LogsResponse,
  type ManagedPluginsResponse,
  type PatchPluginResponse,
  type PluginRouteResponse,
  type PurgeOrphanAllResponse,
  type PurgeOrphanBatchResponse,
  type QFlareBotClientOptions,
  type SetServiceResponse,
  type SnapshotResponse,
  type StatusResponse,
  type StorageReportResponse,
  type TestEventResponse,
  type ToolCallResponse,
  type ToolsListResponse,
  type TriggerBuildResponse,
  type UninstallPluginResponse,
  type UpdatePluginResponse,
  type WaitForBuildOptions,
  type WaitForBuildResult,
  type WhoamiResponse,
} from './types.js'

export {
  CliCommandError,
  RemoteApiError,
  type BuildOutcome,
  type HealthzResult,
  type InstallRecord,
  type PluginRouteResponse,
  type QFlareBotClientOptions,
  type RemoteApiErrorDetails,
  type WaitForBuildOptions,
  type WaitForBuildResult,
} from './types.js'

const MAX_CONSECUTIVE_SYNC_ERRORS = 3
const MAX_CONSECUTIVE_TRANSIENT_ERRORS = 3
const MAX_PURGE_BATCHES = 50
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_BUILD_TIMEOUT_MS = 300_000
const DEFAULT_BUILD_POLL_MS = 3_000

/** 从 GitHub remote URL（SSH / HTTPS，兼容 www.github.com）解析 owner 与 repo */
export function parseGitHubRemote(remoteUrl: string): { owner: string; repo: string } | null {
  const s = remoteUrl.trim()
  const ssh = /^git@github\.com:([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/i.exec(s)
  if (ssh) return { owner: ssh[1]!, repo: ssh[2]! }
  const https =
    /^(?:https?|ssh):\/\/(?:[^@]+@)?(?:www\.)?github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i.exec(s)
  if (https) return { owner: https[1]!, repo: https[2]! }
  return null
}

/**
 * 从本地 Git 仓库推导当前提交对应的 `git:<owner>/<repo>@<sha>[#<subdir>]`，
 * 使用 `git rev-parse --show-prefix` 避免 macOS `/tmp` 软链导致的相对路径失效，
 * 并附带未提交改动 / 未推送 HEAD 提醒。
 */
export function detectLocalGitSourceWithWarnings(cwd: string): { source: string; warnings: string[] } {
  const runGit = (args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const sha = runGit(['rev-parse', 'HEAD'])
  const remoteUrl = runGit(['remote', 'get-url', 'origin'])
  const gh = parseGitHubRemote(remoteUrl)
  if (!gh) {
    throw new Error(`origin 远端不是 GitHub 仓库（${remoteUrl}），请显式传入 source`)
  }
  const prefix = runGit(['rev-parse', '--show-prefix']).replace(/^\/+|\/+$/g, '')
  const warnings: string[] = []
  try {
    const dirty = runGit(['status', '--porcelain'])
    if (dirty) warnings.push('本地工作区有未提交改动：远端构建只会拉取已推送的 commit')
  } catch {
    // 忽略状态探测失败
  }
  try {
    const remoteBranches = runGit(['branch', '-r', '--contains', sha])
    if (!remoteBranches) {
      warnings.push(`当前 HEAD (${sha.slice(0, 8)}) 尚未出现在任何远端跟踪分支中，若未 git push 远端安装将 400/404`)
    }
  } catch {
    // 无远端跟踪分支时不阻断
  }
  return {
    source: `git:${gh.owner}/${gh.repo}@${sha}${prefix ? `#${prefix}` : ''}`,
    warnings,
  }
}

/** 从本地 Git 仓库推导当前提交对应的 `git:<owner>/<repo>@<sha>[#<subdir>]` */
export function detectLocalGitSource(cwd: string): string {
  return detectLocalGitSourceWithWarnings(cwd).source
}

function isHealthzPayload(value: unknown): value is HealthzResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { ok?: unknown }).ok === 'boolean' &&
    typeof (value as { runtime?: unknown }).runtime === 'string'
  )
}

export class QFlareBotClient {
  private readonly baseUrl: string
  private readonly adminPath: string
  private readonly token: string
  private readonly cfAccessClientId?: string
  private readonly cfAccessClientSecret?: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(opts: QFlareBotClientOptions) {
    const trimmed = opts.baseUrl.trim().replace(/\/+$/, '')
    if (!trimmed) throw new Error('缺少目标地址：请传 --url 或设置环境变量 QFLAREBOT_URL')
    this.baseUrl = trimmed
    this.adminPath = (opts.adminPath ?? '/admin').replace(/\/+$/, '')
    this.token = opts.token.trim()
    if (opts.cfAccessClientId) this.cfAccessClientId = opts.cfAccessClientId
    if (opts.cfAccessClientSecret) this.cfAccessClientSecret = opts.cfAccessClientSecret
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  }

  private headers(hasBody: boolean, includeAuth = true): Record<string, string> {
    const h: Record<string, string> = {}
    if (includeAuth && this.token) h.authorization = `Bearer ${this.token}`
    if (hasBody) h['content-type'] = 'application/json'
    if (this.cfAccessClientId && this.cfAccessClientSecret) {
      h['cf-access-client-id'] = this.cfAccessClientId
      h['cf-access-client-secret'] = this.cfAccessClientSecret
    }
    return h
  }

  private async fetchRaw(
    method: string,
    url: string,
    body: unknown,
    includeAuth: boolean,
  ): Promise<{ res: Response; text: string; contentType: string }> {
    const res = await this.fetchImpl(url, {
      method: method.toUpperCase(),
      headers: this.headers(body !== undefined, includeAuth),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    const text = await res.text()
    return { res, text, contentType: res.headers.get('content-type') ?? '' }
  }

  async request<T>(method: string, subPath: string, body?: unknown, opts: { rawPath?: boolean; auth?: boolean } = {}): Promise<T> {
    const fullPath = opts.rawPath ? subPath : `${this.adminPath}${subPath}`
    const { res, text } = await this.fetchRaw(method, `${this.baseUrl}${fullPath}`, body, opts.auth !== false)
    let data: unknown = {}
    if (text) {
      try {
        data = JSON.parse(text) as unknown
      } catch {
        data = { raw: text }
      }
    }
    if (!res.ok) {
      const obj = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {}
      const msg = typeof obj['error'] === 'string' ? obj['error'] : `HTTP ${res.status}`
      throw new RemoteApiError(res.status, msg, {
        ...(typeof obj['code'] === 'string' ? { code: obj['code'] } : {}),
        ...(Array.isArray(obj['fields']) ? { fields: obj['fields'] as Array<{ path: string; message: string }> } : {}),
        ...(Array.isArray(obj['requiredScopes']) ? { requiredScopes: obj['requiredScopes'] as string[] } : {}),
        ...(Array.isArray(obj['availableJobs']) ? { availableJobs: obj['availableJobs'] as string[] } : {}),
        body: data,
      })
    }
    return data as T
  }

  /**
   * `/healthz?plugins=1` 在有插件加载失败时返回 HTTP 503 且正文是结构化 `HealthzResult`。
   * 这里识别该 503 载荷并直接返回，而不是抛错被上层吞掉。
   */
  async healthz(checkPlugins = false): Promise<HealthzResult> {
    try {
      return await this.request<HealthzResult>('GET', `/healthz${checkPlugins ? '?plugins=1' : ''}`, undefined, {
        rawPath: true,
        auth: false,
      })
    } catch (err) {
      if (err instanceof RemoteApiError && err.status === 503 && isHealthzPayload(err.body)) {
        return err.body
      }
      throw err
    }
  }

  /** 调用插件 HTTP 路由 `/p/<plugin><subPath>`（自动携带 Bearer 令牌与 CF Access 头） */
  async pluginRoute(
    method: string,
    plugin: string,
    subPath: string,
    opts: { body?: unknown; query?: Record<string, string> | Array<[string, string]> } = {},
  ): Promise<PluginRouteResponse> {
    const cleanSub = subPath.startsWith('/') ? subPath : `/${subPath}`
    const urlObj = new URL(`${this.baseUrl}/p/${encodeURIComponent(plugin)}${cleanSub}`)
    if (opts.query) {
      const entries = Array.isArray(opts.query) ? opts.query : Object.entries(opts.query)
      for (const [k, v] of entries) urlObj.searchParams.append(k, v)
    }
    const { res, text, contentType } = await this.fetchRaw(method, urlObj.toString(), opts.body, true)
    let body: unknown = text
    if (contentType.includes('application/json') && text) {
      try {
        body = JSON.parse(text) as unknown
      } catch {
        body = text
      }
    }
    return { status: res.status, ok: res.ok, contentType, body }
  }

  whoami() {
    return this.request<WhoamiResponse>('GET', '/tokens/self')
  }

  status() {
    return this.request<StatusResponse>('GET', '/status')
  }

  managedPlugins() {
    return this.request<ManagedPluginsResponse>('GET', '/manifest/plugins')
  }

  installPlugin(source: string, opts: { dryRun?: boolean; build?: boolean } = {}) {
    return this.request<InstallPluginResponse>('POST', '/manifest/plugins', {
      source,
      ...(opts.dryRun ? { dryRun: true } : {}),
      ...(opts.build === false ? { build: false } : {}),
    })
  }

  checkPluginUpdate(name: string) {
    return this.request<CheckPluginUpdateResponse>('POST', `/manifest/plugins/${encodeURIComponent(name)}/check-update`)
  }

  updatePlugin(name: string) {
    return this.request<UpdatePluginResponse>('POST', `/manifest/plugins/${encodeURIComponent(name)}/update`)
  }

  uninstallPlugin(name: string, opts: { purge?: boolean; build?: boolean } = {}) {
    const qs = new URLSearchParams()
    if (opts.purge) qs.set('purge', 'true')
    if (opts.build === false) qs.set('build', 'false')
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    return this.request<UninstallPluginResponse>('DELETE', `/manifest/plugins/${encodeURIComponent(name)}${suffix}`)
  }

  builds() {
    return this.request<BuildsListResponse>('GET', '/builds')
  }

  triggerBuild(branch?: string) {
    return this.request<TriggerBuildResponse>('POST', '/builds', branch ? { branch } : undefined)
  }

  async waitForBuild(buildUuid: string, opts: WaitForBuildOptions = {}): Promise<WaitForBuildResult> {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS
    const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_BUILD_POLL_MS
    const startedAt = Date.now()
    let lastStatus = 'building'
    let lastCfStatus: string | null = null
    let consecutiveSyncErrors = 0
    let consecutiveTransientErrors = 0

    while (Date.now() - startedAt < timeoutMs) {
      let resp: BuildsListResponse
      try {
        resp = await this.builds()
        consecutiveTransientErrors = 0
      } catch (err) {
        const isTransient = !(err instanceof RemoteApiError) || err.status >= 500 || err.status === 429
        if (!isTransient || ++consecutiveTransientErrors >= MAX_CONSECUTIVE_TRANSIENT_ERRORS) throw err
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs))
        continue
      }

      const matched = resp.builds.find((b) => b.buildUuid === buildUuid)
      if (matched) {
        lastStatus = matched.status
        lastCfStatus = matched.cfStatus
        opts.onTick?.({ status: matched.status, cfStatus: matched.cfStatus, elapsedMs: Date.now() - startedAt })
        if (matched.status === 'ok') {
          let health: HealthzResult | undefined
          let healthWarning: string | undefined
          try {
            health = await this.healthz(true)
          } catch (err) {
            healthWarning = `构建已成功，但 /healthz?plugins=1 探测失败：${err instanceof Error ? err.message : String(err)}`
          }
          const pluginErrors = (health?.pluginErrors ?? []).map((e) => ({ name: e.name, error: e.message }))
          return {
            ok: health ? health.ok : true,
            buildUuid,
            status: 'ok',
            cfStatus: matched.cfStatus,
            commitHash: matched.commitHash,
            error: health && !health.ok ? '构建完成但健康检查发现插件加载失败' : null,
            pluginErrors,
            ...(health ? { health } : {}),
            ...(healthWarning ? { healthWarning } : {}),
          }
        }
        if (matched.status === 'failed') {
          const pluginErrors: Array<{ name: string; error: string }> = []
          try {
            const managed = await this.managedPlugins()
            for (const p of managed.plugins) {
              if (p.buildError) pluginErrors.push({ name: p.name, error: p.buildError })
            }
          } catch {
            // 无 plugins:read 或读取失败时退回账本错误
          }
          return {
            ok: false,
            buildUuid,
            status: 'failed',
            cfStatus: matched.cfStatus,
            commitHash: matched.commitHash,
            error: matched.error ?? `构建失败（${matched.cfStatus ?? 'failed'}）`,
            pluginErrors,
          }
        }
      }

      if (resp.syncError) {
        if (++consecutiveSyncErrors >= MAX_CONSECUTIVE_SYNC_ERRORS) {
          return {
            ok: false,
            buildUuid,
            status: 'failed',
            cfStatus: lastCfStatus,
            commitHash: null,
            error: `构建状态持续无法同步：${resp.syncError}`,
            pluginErrors: [],
          }
        }
      } else {
        consecutiveSyncErrors = 0
      }

      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs))
    }

    return {
      ok: false,
      buildUuid,
      status: 'timeout',
      cfStatus: lastCfStatus,
      commitHash: null,
      error: `等待构建超时（${Math.round(timeoutMs / 1000)} 秒），最后状态：${lastStatus}`,
      pluginErrors: [],
    }
  }

  patchPlugin(name: string, patch: { enabled?: boolean; config?: unknown; priority?: number; groups?: unknown }) {
    return this.request<PatchPluginResponse>('PATCH', `/plugins/${encodeURIComponent(name)}`, patch)
  }

  issueBridgeToken(name: string) {
    return this.request<IssueBridgeResponse>('POST', `/plugins/${encodeURIComponent(name)}/bridge`)
  }

  setServiceProvider(service: string, provider: string | null) {
    return this.request<SetServiceResponse>('PUT', `/services/${encodeURIComponent(service)}`, { provider })
  }

  tools() {
    return this.request<ToolsListResponse>('GET', '/tools')
  }

  callTool(id: string, body: Record<string, unknown>) {
    return this.request<ToolCallResponse>('POST', `/tools/${encodeURIComponent(id)}/call`, body)
  }

  testEvent(body: Record<string, unknown>) {
    return this.request<TestEventResponse>('POST', '/test-event', body)
  }

  debugCron(body: Record<string, unknown>) {
    return this.request<DebugCronResponse>('POST', '/debug/cron', body)
  }

  logs(opts: { limit?: number; since?: number; before?: number } = {}) {
    const qs = new URLSearchParams()
    if (opts.limit !== undefined) qs.set('limit', String(opts.limit))
    if (opts.since !== undefined) qs.set('since', String(opts.since))
    if (opts.before !== undefined) qs.set('before', String(opts.before))
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    return this.request<LogsResponse>('GET', `/logs${suffix}`)
  }

  events(opts: { limit?: number; before?: number } = {}) {
    const qs = new URLSearchParams()
    if (opts.limit !== undefined) qs.set('limit', String(opts.limit))
    if (opts.before !== undefined) qs.set('before', String(opts.before))
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    return this.request<LiveEventsResponse>('GET', `/events${suffix}`)
  }

  setLiveDebug(on: boolean) {
    return this.request<LiveDebugToggleResponse>('POST', '/live', { on })
  }

  clearEvents() {
    return this.request<{ ok: true }>('DELETE', '/events')
  }

  storage() {
    return this.request<StorageReportResponse>('GET', '/storage')
  }

  purgeOrphan(name: string, opts: { all: true }): Promise<PurgeOrphanAllResponse>
  purgeOrphan(name: string, opts?: { all?: false }): Promise<PurgeOrphanBatchResponse>
  purgeOrphan(name: string, opts?: { all?: boolean }): Promise<PurgeOrphanBatchResponse | PurgeOrphanAllResponse>
  async purgeOrphan(
    name: string,
    opts: { all?: boolean } = {},
  ): Promise<PurgeOrphanBatchResponse | PurgeOrphanAllResponse> {
    const subPath = `/storage/orphans/${encodeURIComponent(name)}`
    if (!opts.all) {
      return this.request<PurgeOrphanBatchResponse>('DELETE', subPath)
    }
    const batches: PurgeOrphanBatchResponse[] = []
    for (let i = 0; i < MAX_PURGE_BATCHES; i++) {
      const res = await this.request<PurgeOrphanBatchResponse>('DELETE', subPath)
      batches.push(res)
      if (res.done) break
    }
    return { ok: true, plugin: name, batches, done: batches.at(-1)?.done === true }
  }

  snapshot() {
    return this.request<SnapshotResponse>('GET', '/snapshot')
  }

  patchSnapshot(patch: Record<string, unknown>) {
    return this.request<SnapshotResponse>('PATCH', '/snapshot', patch)
  }
}
