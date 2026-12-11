import path from 'node:path'
import { parseArgs } from 'node:util'
import { QFlareBotClient } from './client.js'
import { AUTH_COMMANDS } from './commands/auth.js'
import { DEBUG_COMMANDS } from './commands/debug.js'
import { LIFECYCLE_COMMANDS } from './commands/lifecycle.js'
import { OPS_COMMANDS } from './commands/ops.js'
import {
  COMMON_VALUE_FLAGS,
  nonEmptyString,
  resolveCfAccessPair,
  resolveProfileArg,
  type BaseCommandContext,
  type RemoteCommandDef,
} from './commands/shared.js'
import {
  assertValidProfileName,
  normalizeBaseUrl,
  readCredentials,
  resolveCredentialsPath,
  type CredentialProfile,
} from './credentials.js'

const ALL_COMMANDS: readonly RemoteCommandDef[] = [
  ...AUTH_COMMANDS,
  ...LIFECYCLE_COMMANDS,
  ...DEBUG_COMMANDS,
  ...OPS_COMMANDS,
]
const COMMAND_MAP = new Map<string, RemoteCommandDef>(ALL_COMMANDS.map((cmd) => [cmd.name, cmd]))

export const REMOTE_COMMANDS = new Set<string>(COMMAND_MAP.keys())

/** 从全部已注册远程命令自动汇总带值长选项，供子命令抽取与 --json 标志识别共用 */
const ALL_REMOTE_VALUE_FLAGS = new Set<string>(COMMON_VALUE_FLAGS)
for (const cmd of ALL_COMMANDS) {
  for (const [optName, cfg] of Object.entries(cmd.options)) {
    if (cfg?.type === 'string') ALL_REMOTE_VALUE_FLAGS.add(`--${optName}`)
  }
}

export interface RemoteRunIO {
  cwd?: string
  env?: NodeJS.ProcessEnv
  client?: QFlareBotClient
  fetchImpl?: typeof fetch
  log?: (line: string) => void
  error?: (line: string) => void
}

/** 找到第一个位置参数作为子命令，并将其从 argv 中摘出，支持 `qqbot-plugin --url ... status` */
export function extractSubcommand(
  argv: string[],
  extraValueFlags: readonly string[] = [],
): { command: string | undefined; rest: string[] } {
  const valueFlags = new Set<string>([...COMMON_VALUE_FLAGS, ...extraValueFlags])
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') break
    if (arg.startsWith('-')) {
      if (!arg.includes('=') && valueFlags.has(arg) && i + 1 < argv.length) i++
      continue
    }
    return { command: arg, rest: [...argv.slice(0, i), ...argv.slice(i + 1)] }
  }
  return { command: undefined, rest: argv }
}

/** 结构化识别是否传入了顶层 `--json` 选项：跳过 `--` 之后的位置参数与其他带值选项的值 */
export function hasJsonFlag(argv: string[], extraValueFlags: readonly string[] = []): boolean {
  const valueFlags = new Set<string>([...ALL_REMOTE_VALUE_FLAGS, ...extraValueFlags])
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') break
    if (arg === '--json') return true
    if (arg.startsWith('-') && !arg.includes('=') && valueFlags.has(arg)) i++
  }
  return false
}

function createClientFromFlags(
  values: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  requireToken: boolean,
  fetchImpl?: typeof fetch,
): QFlareBotClient {
  const explicitProfile = resolveProfileArg(values, env)
  const explicitUrl = nonEmptyString(values['url']) ?? nonEmptyString(env['QFLAREBOT_URL'])
  const explicitToken = nonEmptyString(values['token']) ?? nonEmptyString(env['QFLAREBOT_TOKEN'])
  // 先校验 CLI / env 层的 CF Access 成对完整性，避免半边参数被延迟或与磁盘旧值混拼
  const explicitCfAccess = resolveCfAccessPair(values, env)
  const hasExplicitCfAccess = Boolean(explicitCfAccess.cfAccessClientId && explicitCfAccess.cfAccessClientSecret)

  const canBypassCorruptFile =
    explicitProfile === undefined &&
    explicitUrl !== undefined &&
    (!requireToken || explicitToken !== undefined)

  let saved: CredentialProfile | null = null
  if (explicitProfile !== undefined) {
    assertValidProfileName(explicitProfile)
    const creds = readCredentials(env)
    const found =
      creds && Object.hasOwn(creds.profiles, explicitProfile) ? creds.profiles[explicitProfile] : undefined
    if (!found) {
      throw new Error(
        `未找到名为「${explicitProfile}」的已保存 profile（路径：${resolveCredentialsPath(env)}）。请先运行 qqbot-plugin login --profile ${explicitProfile} --url <URL> --token <TOKEN>`,
      )
    }
    saved = found
  } else if (canBypassCorruptFile) {
    // 已显式提供目标地址与所需令牌时，仅在未传 CF Access 时尝试补充同主机保存的 CF Access；本地文件损坏不阻断
    if (!hasExplicitCfAccess) {
      try {
        const creds = readCredentials(env)
        saved = creds && Object.hasOwn(creds.profiles, creds.active) ? (creds.profiles[creds.active] ?? null) : null
      } catch {
        saved = null
      }
    }
  } else {
    const creds = readCredentials(env)
    saved = creds && Object.hasOwn(creds.profiles, creds.active) ? (creds.profiles[creds.active] ?? null) : null
  }

  const baseUrl = explicitUrl ?? saved?.url ?? ''
  // 防跨主机串用令牌：仅当目标地址来自已保存凭据或归一化后与已保存地址一致时，才回退读取 saved token 与 CF Access 密钥
  const allowSavedSecrets =
    saved !== null &&
    (explicitUrl === undefined || normalizeBaseUrl(explicitUrl) === normalizeBaseUrl(saved.url))

  const token = explicitToken ?? (allowSavedSecrets && saved ? saved.token : '')
  const cfAccess = hasExplicitCfAccess
    ? explicitCfAccess
    : resolveCfAccessPair(values, env, allowSavedSecrets ? saved : null)

  if (!baseUrl) {
    throw new Error(
      '缺少机器人地址：请传 --url <URL>、设置环境变量 QFLAREBOT_URL，或先运行 qqbot-plugin login --url <URL> --token <TOKEN> 持久化登录',
    )
  }
  if (requireToken && !token) {
    if (saved && !allowSavedSecrets) {
      throw new Error(
        `缺少访问令牌：目标地址（${baseUrl}）与已保存凭据地址（${saved.url}）不一致，已禁止跨主机复用令牌。请传 --token <TOKEN>、设置环境变量 QFLAREBOT_TOKEN，或运行 qqbot-plugin login --url ${baseUrl} --token <TOKEN>`,
      )
    }
    throw new Error(
      '缺少访问令牌：请传 --token <TOKEN>、设置环境变量 QFLAREBOT_TOKEN，或先运行 qqbot-plugin login --url <URL> --token <TOKEN> 持久化登录',
    )
  }
  return new QFlareBotClient({
    baseUrl,
    token,
    ...(cfAccess.cfAccessClientId && cfAccess.cfAccessClientSecret
      ? {
          cfAccessClientId: cfAccess.cfAccessClientId,
          cfAccessClientSecret: cfAccess.cfAccessClientSecret,
        }
      : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
  })
}

export async function runRemoteCommand(
  command: string,
  argv: string[],
  io: RemoteRunIO = {},
): Promise<number> {
  const def = COMMAND_MAP.get(command)
  if (!def) throw new Error(`未知远程命令：${command}`)

  const env = io.env ?? process.env
  const log = io.log ?? ((line: string) => console.log(line))
  const logErr = io.error ?? ((line: string) => console.error(line))

  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: def.options,
  })

  if (values['help']) {
    log(def.help)
    return 0
  }

  const cwd =
    typeof values['cwd'] === 'string'
      ? path.resolve(io.cwd ?? process.cwd(), values['cwd'])
      : (io.cwd ?? process.cwd())
  const jsonMode = values['json'] === true
  const baseCtx: BaseCommandContext = {
    values,
    positionals,
    cwd,
    env,
    jsonMode,
    log,
    logErr,
    emitJson: (data) => log(JSON.stringify(data, null, 2)),
    ...(io.fetchImpl ? { fetchImpl: io.fetchImpl } : {}),
  }

  if (def.needsClient === false) {
    return def.run({
      ...baseCtx,
      ...(io.client ? { client: io.client } : {}),
    })
  }

  const client = io.client ?? createClientFromFlags(values, env, def.requireToken !== false, io.fetchImpl)
  return def.run({ ...baseCtx, client })
}
