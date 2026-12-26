import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { parseArgs } from 'node:util'
import type { QFlareBotClient } from '../client.js'
import type { CredentialProfile } from '../credentials.js'
import type {
  BuildOutcome,
  CapturedLog,
  DryRunOutboxItem,
  StatusPluginInfo,
  TestEventResponse,
  WaitForBuildResult,
} from '../types.js'

export type ParseOptionsConfig = NonNullable<NonNullable<Parameters<typeof parseArgs>[0]>['options']>

export const BASE_CLI_OPTIONS = {
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const satisfies ParseOptionsConfig

export const COMMON_OPTIONS = {
  url: { type: 'string' },
  token: { type: 'string' },
  profile: { type: 'string' },
  'cf-access-id': { type: 'string' },
  'cf-access-secret': { type: 'string' },
  cwd: { type: 'string' },
  ...BASE_CLI_OPTIONS,
} as const satisfies ParseOptionsConfig

export const COMMON_VALUE_FLAGS: readonly string[] = Object.entries(COMMON_OPTIONS)
  .filter(([, cfg]) => cfg.type === 'string')
  .map(([name]) => `--${name}`)

export interface BaseCommandContext {
  values: Record<string, string | boolean | Array<string | boolean> | undefined>
  positionals: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  jsonMode: boolean
  log: (line: string) => void
  logErr: (line: string) => void
  emitJson: (data: unknown) => void
  fetchImpl?: typeof fetch
}

export interface RemoteCommandContext extends BaseCommandContext {
  client: QFlareBotClient
}

export interface LocalAuthCommandContext extends BaseCommandContext {
  client?: QFlareBotClient
}

export type RemoteCommandDef =
  | {
      name: string
      options: ParseOptionsConfig
      help: string
      /** 默认 true；仅 login / logout / profile 等本地凭证命令设为 false */
      needsClient?: true
      /** 默认 true；仅 /healthz 等免认证端点设为 false */
      requireToken?: boolean
      run: (ctx: RemoteCommandContext) => Promise<number>
    }
  | {
      name: string
      options: ParseOptionsConfig
      help: string
      needsClient: false
      run: (ctx: LocalAuthCommandContext) => Promise<number>
    }

export function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** 统一解析 profile 参数：显式 --profile > 非空环境变量 QFLAREBOT_PROFILE */
export function resolveProfileArg(
  values: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (typeof values['profile'] === 'string') return values['profile']
  const fromEnv = env['QFLAREBOT_PROFILE']
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : undefined
}

export interface CfAccessPair {
  cfAccessClientId?: string
  cfAccessClientSecret?: string
}

/**
 * 按层级（CLI flags → 环境变量 → 已保存 profile）成对原子解析 Cloudflare Access Service Token。
 * 任一层级只提供了 id / secret 其中之一即直接报错，禁止跨层级半边混拼或静默吞掉。
 */
export function resolveCfAccessPair(
  values: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  saved?: Pick<CredentialProfile, 'cfAccessClientId' | 'cfAccessClientSecret'> | null,
): CfAccessPair {
  const hasFlagId = typeof values['cf-access-id'] === 'string'
  const hasFlagSecret = typeof values['cf-access-secret'] === 'string'
  if (hasFlagId || hasFlagSecret) {
    const flagId = nonEmptyString(values['cf-access-id'])
    const flagSecret = nonEmptyString(values['cf-access-secret'])
    if (!flagId || !flagSecret) {
      throw new Error('Cloudflare Access 服务令牌需同时提供 --cf-access-id 与 --cf-access-secret')
    }
    return { cfAccessClientId: flagId, cfAccessClientSecret: flagSecret }
  }

  const envId = nonEmptyString(env['CF_ACCESS_CLIENT_ID'])
  const envSecret = nonEmptyString(env['CF_ACCESS_CLIENT_SECRET'])
  if (envId || envSecret) {
    if (!envId || !envSecret) {
      throw new Error(
        'Cloudflare Access 服务令牌需同时提供 --cf-access-id 与 --cf-access-secret（或同时设置环境变量 CF_ACCESS_CLIENT_ID 与 CF_ACCESS_CLIENT_SECRET）',
      )
    }
    return { cfAccessClientId: envId, cfAccessClientSecret: envSecret }
  }

  if (saved) {
    const savedId = nonEmptyString(saved.cfAccessClientId)
    const savedSecret = nonEmptyString(saved.cfAccessClientSecret)
    if (savedId || savedSecret) {
      if (!savedId || !savedSecret) {
        throw new Error('Cloudflare Access 服务令牌需同时提供 --cf-access-id 与 --cf-access-secret')
      }
      return { cfAccessClientId: savedId, cfAccessClientSecret: savedSecret }
    }
  }

  return {}
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseJsonArg(raw: string, cwd: string): unknown {
  const text = raw.startsWith('@') ? readFileSync(path.resolve(cwd, raw.slice(1)), 'utf8') : raw
  try {
    return JSON.parse(text) as unknown
  } catch (err) {
    throw new Error(`JSON 解析失败（${raw}）：${err instanceof Error ? err.message : String(err)}`)
  }
}

export function parseOnOff(raw: string, flag: string): boolean {
  const v = raw.trim().toLowerCase()
  if (v === 'on' || v === 'true' || v === '1') return true
  if (v === 'off' || v === 'false' || v === '0') return false
  throw new Error(`${flag} 应为 on/off 或 true/false，收到：${raw}`)
}

export function parsePositiveNumber(raw: string, flag: string): number {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${flag} 必须是正数，收到：${raw}`)
  return n
}

export function parseNonNegativeInt(raw: string, flag: string): number {
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) throw new Error(`${flag} 必须是非负整数，收到：${raw}`)
  return n
}

export function parseTimeoutSeconds(values: RemoteCommandContext['values'], fallbackSec = 300): number {
  return typeof values['timeout'] === 'string' ? parsePositiveNumber(values['timeout'], '--timeout') : fallbackSec
}

/** 从 CLI 选项与默认环境变量拼装会话/操作人公共字段，供 debug 与 tool call 共用 */
export function extractActorFields(
  values: RemoteCommandContext['values'],
  env: NodeJS.ProcessEnv,
): {
  scene?: string
  targetId?: string
  userId?: string
  memberRole?: string
  adminOverride?: boolean
} {
  const target = (typeof values['target'] === 'string' && values['target']) || env['QFLAREBOT_DEBUG_TARGET']
  const user = (typeof values['user'] === 'string' && values['user']) || env['QFLAREBOT_DEBUG_USER']
  const adminOverride = values['no-admin'] === true ? false : values['admin'] === true ? true : undefined
  return {
    ...(typeof values['scene'] === 'string' ? { scene: values['scene'] } : {}),
    ...(target ? { targetId: target } : {}),
    ...(user ? { userId: user } : {}),
    ...(typeof values['role'] === 'string' ? { memberRole: values['role'] } : {}),
    ...(adminOverride !== undefined ? { adminOverride } : {}),
  }
}

export function formatMessagePreview(msg: unknown): string {
  return typeof msg === 'string' ? msg : JSON.stringify(msg)
}

export function printOutbox(
  outbox: readonly DryRunOutboxItem[],
  log: (line: string) => void,
  streams: TestEventResponse['streams'] = [],
): void {
  const lines = outbox.map((o) => ({
    seq: o.options?.msgSeq,
    text: `  → [${o.target.scene}:${o.target.id}] ${formatMessagePreview(o.message)}`,
  }))
  // 单流显示完整文本，交错流保留分片。旧响应没有序号时仍追加到普通回复后面。
  function insert(seq: number | undefined, text: string) {
    const at = lines.findIndex((line) => seq !== undefined && line.seq !== undefined && line.seq > seq)
    lines.splice(at < 0 ? lines.length : at, 0, { seq, text })
  }
  const first = streams[0]
  if (first && streams.every((s, i) => s.index === i && s.msgSeq === first.msgSeq)) {
    insert(first.msgSeq, `流式回复：${streams.map((s) => s.content).join('')}`)
  } else {
    for (const s of streams) insert(s.msgSeq, `流式分片（${s.msgSeq ?? '-'}/${s.index}）：${s.content}`)
  }
  for (const line of lines) log(line.text)
}

export function printLogs(logs: readonly CapturedLog[] | undefined, log: (line: string) => void): void {
  if (!logs?.length) return
  for (const l of logs) {
    log(`  [${l.level}] ${l.scope}: ${l.message}${l.data !== undefined ? ` ${JSON.stringify(l.data)}` : ''}`)
  }
}

export function printWarnings(warnings: readonly string[] | undefined, log: (line: string) => void): void {
  for (const w of warnings ?? []) log(`  ⚠ ${w}`)
}

export function printBuildOutcome(build: BuildOutcome | undefined, log: (line: string) => void): void {
  if (!build) return
  if ('buildUuid' in build) log(`  构建已触发：${build.buildUuid}`)
  else if ('skipped' in build) log(`  构建已跳过：${build.reason}`)
  else log(`  ⚠ 触发构建失败：${build.error}`)
}

export function isBuildTriggerError(build: BuildOutcome | undefined): build is { error: string } {
  return Boolean(build && 'error' in build)
}

export async function maybeWaitForBuild(
  ctx: Pick<RemoteCommandContext, 'client' | 'jsonMode' | 'log'>,
  build: BuildOutcome | undefined,
  wait: boolean,
  timeoutSec: number,
): Promise<WaitForBuildResult | null> {
  if (!wait || !build || !('buildUuid' in build)) return null
  if (!ctx.jsonMode) ctx.log(`等待构建 ${build.buildUuid} 完成（超时 ${timeoutSec}s）…`)
  let lastPrinted = ''
  return ctx.client.waitForBuild(build.buildUuid, {
    timeoutMs: timeoutSec * 1000,
    onTick: ({ status, cfStatus, elapsedMs }) => {
      if (ctx.jsonMode) return
      const label = `${status}${cfStatus ? `/${cfStatus}` : ''}`
      if (label !== lastPrinted) {
        lastPrinted = label
        ctx.log(`  [${Math.round(elapsedMs / 1000)}s] 状态：${label}`)
      }
    },
  })
}

export function printWaitedResult(
  waited: WaitForBuildResult,
  successText: string,
  log: (line: string) => void,
  logErr: (line: string) => void,
): number {
  if (waited.ok) {
    const message = waited.healthWarning ? '构建成功，健康状态未知' : successText
    log(`${message}${waited.commitHash ? `（commit ${waited.commitHash.slice(0, 8)}）` : ''}`)
    if (waited.healthWarning) logErr(`⚠ ${waited.healthWarning}`)
    return 0
  }
  logErr(`构建未成功：${waited.error ?? waited.status}`)
  for (const pe of waited.pluginErrors) logErr(`  - ${pe.name}：${pe.error}`)
  return 1
}

/** install / update / uninstall 共享的等待构建、输出与退出码收尾逻辑 */
export async function finalizeBuildMutation<T extends { build?: BuildOutcome; warnings?: string[] }>(
  ctx: RemoteCommandContext,
  res: T,
  opts: {
    wait: boolean
    timeoutSec: number
    summaryLine: string
    waitSuccessText: string
    extraJson?: Record<string, unknown>
  },
): Promise<number> {
  const waited = await maybeWaitForBuild(ctx, res.build, opts.wait, opts.timeoutSec)
  const failed = (waited !== null && !waited.ok) || (opts.wait && isBuildTriggerError(res.build))
  if (ctx.jsonMode) {
    ctx.emitJson({
      ...res,
      ...(opts.extraJson ?? {}),
      ...(waited ? { waited } : {}),
    })
    return failed ? 1 : 0
  }
  ctx.log(opts.summaryLine)
  printBuildOutcome(res.build, ctx.log)
  printWarnings(res.warnings, ctx.log)
  if (waited) return printWaitedResult(waited, opts.waitSuccessText, ctx.log, ctx.logErr)
  return failed ? 1 : 0
}

export async function findStatusPlugin(client: QFlareBotClient, name: string): Promise<StatusPluginInfo> {
  const status = await client.status()
  const found = status.plugins.find((p) => p.name === name)
  if (!found) throw new Error(`插件不存在：${name}`)
  return found
}
