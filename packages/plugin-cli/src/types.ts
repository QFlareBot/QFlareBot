/**
 * 远程管理 API 与 CLI 共享的强类型响应协议与错误类型，与 `packages/runtime` 端点返回结构保持一致。
 */

export interface QFlareBotClientOptions {
  baseUrl: string
  token: string
  adminPath?: string
  cfAccessClientId?: string
  cfAccessClientSecret?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export interface RemoteApiErrorDetails {
  code?: string
  fields?: Array<{ path: string; message: string }>
  requiredScopes?: string[]
  availableJobs?: string[]
  body?: unknown
}

export class RemoteApiError extends Error {
  readonly code?: string
  readonly fields?: Array<{ path: string; message: string }>
  readonly requiredScopes?: string[]
  readonly availableJobs?: string[]
  readonly body?: unknown

  constructor(
    readonly status: number,
    message: string,
    details: RemoteApiErrorDetails = {},
  ) {
    super(message)
    this.name = 'RemoteApiError'
    if (details.code !== undefined) this.code = details.code
    if (details.fields !== undefined) this.fields = details.fields
    if (details.requiredScopes !== undefined) this.requiredScopes = details.requiredScopes
    if (details.availableJobs !== undefined) this.availableJobs = details.availableJobs
    if (details.body !== undefined) this.body = details.body
  }
}

/** CLI 命令执行期包装错误：在不修改原异常对象的前提下附带本地告警等上下文 */
export class CliCommandError extends Error {
  readonly localWarnings: string[]
  override readonly cause?: unknown

  constructor(message: string, opts: { cause?: unknown; localWarnings?: string[] } = {}) {
    super(message)
    this.name = 'CliCommandError'
    this.cause = opts.cause
    this.localWarnings = opts.localWarnings ?? []
  }
}

export interface InstallRecord {
  id: string
  action: 'install' | 'upgrade' | 'uninstall' | 'build'
  name: string | null
  source: string | null
  manifestHash: string
  buildUuid: string | null
  cfStatus: string | null
  status: 'pending' | 'building' | 'ok' | 'failed'
  commitHash: string | null
  error: string | null
  ts: number
}

export type BuildOutcome = { buildUuid: string } | { skipped: true; reason: string } | { error: string }

export interface HealthzResult {
  ok: boolean
  runtime: string
  projection: string | null
  plugins: number
  pluginErrors?: Array<{ name: string; message: string }>
}

export interface WaitForBuildOptions {
  timeoutMs?: number
  pollIntervalMs?: number
  onTick?: (info: { status: string; cfStatus: string | null; elapsedMs: number }) => void
}

export interface WaitForBuildResult {
  ok: boolean
  buildUuid: string
  status: 'ok' | 'failed' | 'timeout'
  cfStatus: string | null
  commitHash: string | null
  error: string | null
  pluginErrors: Array<{ name: string; error: string }>
  health?: HealthzResult
  healthWarning?: string
}

export interface PluginRouteResponse {
  status: number
  ok: boolean
  contentType: string
  body: unknown
}

export interface WhoamiResponse {
  ok: true
  kind: 'admin' | 'api_token'
  token?: {
    id: string
    name: string
    prefix: string
    scopes: string[]
    expiresAt: number | null
    lastUsedAt: number | null
  }
}

export interface StatusPluginInfo {
  name: string
  version: string
  enabled: boolean
  priority: number
  groups: unknown
  config: unknown
  error: string | null
  installed?: boolean
  removing?: boolean
  origin?: { from: 'd1' | 'repo'; source: string } | null
  [key: string]: unknown
}

export interface StatusResponse {
  ok: true
  runtime: string
  frameworkBuild?: { builtAt: number; commit?: string; repository?: string }
  projection?: string | null
  snapshot: { revision?: number; safeMode?: boolean; [key: string]: unknown }
  bot: { appId?: string; name?: string } | null
  stats?: unknown
  services?: unknown
  plugins: StatusPluginInfo[]
  [key: string]: unknown
}

export interface ManagedPluginEntry {
  name: string
  version: string
  source: string
  state: 'deployed' | 'differs' | 'not_deployed'
  buildError: string | null
  live: { version: string; source: string | null; from: string | null } | null
  manifest?: unknown
  lastRecord?: unknown
  addedAt?: number
  updatedAt?: number
  [key: string]: unknown
}

export interface ManagedPluginsResponse {
  ok: true
  hash: string
  liveHash: string | null
  inSync: boolean | null
  building: boolean
  plugins: ManagedPluginEntry[]
  removing: Array<{ name: string; version: string; source: string }>
}

export interface PluginSummaryRef {
  name: string
  version: string
  source: string
}

export interface InstallPluginResponse {
  ok: true
  dryRun?: boolean
  plugin: PluginSummaryRef
  previous?: PluginSummaryRef
  hash?: string
  install?: InstallRecord
  build?: BuildOutcome
  warnings?: string[]
}

export interface CheckPluginUpdateResponse {
  ok: true
  upToDate: boolean
  current: string
  currentVersion?: string
  latestVersion?: string | null
  latestSource?: string
}

export interface UpdatePluginResponse {
  ok: true
  upToDate?: boolean
  latestSource?: string
  build?: BuildOutcome
  warnings?: string[]
}

export interface UninstallPluginResponse {
  ok: true
  removed?: PluginSummaryRef
  build?: BuildOutcome
  warnings?: string[]
}

export interface BuildsListResponse {
  ok: true
  builds: InstallRecord[]
  syncError?: string
}

export interface TriggerBuildResponse {
  ok: true
  buildUuid: string
  branch: string
  hash: string
  install: InstallRecord
}

export interface CapturedLog {
  ts: number
  level: 'debug' | 'info' | 'warn' | 'error'
  scope: string
  message: string
  data?: unknown
}

export interface DryRunOutboxItem {
  target: { scene: string; id: string }
  message: unknown
  options?: { msgSeq?: number; [key: string]: unknown }
}

export interface TestEventResponse {
  ok: true
  durationMs: number
  session: {
    event: string
    scene: string
    targetId?: string
    userId?: string
    [key: string]: unknown
  }
  matched: Array<{ plugin: string; kind: string; name: string }>
  denied: Array<{ plugin: string; kind: string; name: string }>
  errors: Array<{ plugin: string; stage: string; message: string }>
  outbox: DryRunOutboxItem[]
  acks: Array<{ interactionId: string; code: number }>
  recalls: string[]
  streams: Array<{ index: number; content: string; final: boolean; msgSeq?: number }>
  typing?: Array<{ userOpenid: string; seconds?: number }>
  apiCalls?: Array<{ method: string; args?: unknown }>
  logs?: CapturedLog[]
}

export interface DebugCronResponse {
  ok: boolean
  plugin: string
  scheduledAt: number
  durationMs: number
  jobs: Array<{ name: string; ok: boolean; durationMs: number; error?: string }>
  errors: Array<{ job: string; stage: string; message: string }>
  outbox: DryRunOutboxItem[]
  apiCalls: Array<{ method: string; args?: unknown }>
  logs: CapturedLog[]
}

export interface ToolsListResponse {
  ok: true
  policy: unknown
  tools: Array<{
    id: string
    owner: string
    available: boolean
    permission: string
    description?: string
    [key: string]: unknown
  }>
}

export interface ToolCallResponse {
  ok: true
  tool: { id: string; owner: string; revision: string }
  durationMs: number
  result: {
    status: string
    output?: unknown
    error?: { code: string; message: string; retryable?: boolean }
  }
  outbox: DryRunOutboxItem[]
  apiCalls: Array<{ method: string; args?: unknown }>
  logs: CapturedLog[]
}

export interface PatchPluginResponse {
  ok: true
  plugin?: string
  revision?: number
}

export interface IssueBridgeResponse {
  ok: true
  token: string
}

export interface SetServiceResponse {
  ok: true
  services: unknown[]
}

export interface LiveEventRecord {
  ts: number
  event: string
  scene: string
  target_id: string
  content?: string | null
}

export interface LiveEventsResponse {
  ok: true
  events: LiveEventRecord[]
}

export interface LiveDebugToggleResponse {
  ok: true
  until: number
}

export interface DispatchLogEvent {
  ts: number
  event: string
  outbox: number
  failed: number
  content?: string | null
}

export type LogsResponse =
  | { ok: true; available: true; events: DispatchLogEvent[]; sampled: boolean; queriedUntil: number; queriedSince?: number }
  | { ok: true; available: false; reason: string; message?: string; events: [] }

export interface StorageUsageItem {
  plugin: string
  kvKeys: number
  tables: unknown[]
  r2Objects: number
}

export interface StorageReportResponse {
  ok: true
  plugins: StorageUsageItem[]
  orphans: StorageUsageItem[]
}

export interface PurgeOrphanBatchResponse {
  ok: true
  plugin: string
  done: boolean
  kvRemaining?: number
  r2Remaining?: number
}

export interface PurgeOrphanAllResponse {
  ok: true
  plugin: string
  done: boolean
  batches: PurgeOrphanBatchResponse[]
}

export interface SnapshotResponse {
  ok: true
  snapshot: { revision: number; [key: string]: unknown }
}
