import path from 'node:path'
import { parseArgs } from 'node:util'
import { QFlareBotClient } from './client.js'
import { DEBUG_COMMANDS } from './commands/debug.js'
import { LIFECYCLE_COMMANDS } from './commands/lifecycle.js'
import { OPS_COMMANDS } from './commands/ops.js'
import { COMMON_VALUE_FLAGS, type RemoteCommandDef } from './commands/shared.js'

const ALL_COMMANDS: readonly RemoteCommandDef[] = [...LIFECYCLE_COMMANDS, ...DEBUG_COMMANDS, ...OPS_COMMANDS]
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
): QFlareBotClient {
  const baseUrl = (typeof values['url'] === 'string' && values['url']) || env['QFLAREBOT_URL'] || ''
  const token = (typeof values['token'] === 'string' && values['token']) || env['QFLAREBOT_TOKEN'] || ''
  const cfAccessClientId =
    (typeof values['cf-access-id'] === 'string' && values['cf-access-id']) || env['CF_ACCESS_CLIENT_ID']
  const cfAccessClientSecret =
    (typeof values['cf-access-secret'] === 'string' && values['cf-access-secret']) || env['CF_ACCESS_CLIENT_SECRET']
  if (!baseUrl) throw new Error('缺少机器人地址：请传 --url <URL> 或设置环境变量 QFLAREBOT_URL')
  if (requireToken && !token) throw new Error('缺少访问令牌：请传 --token <TOKEN> 或设置环境变量 QFLAREBOT_TOKEN')
  return new QFlareBotClient({
    baseUrl,
    token,
    ...(cfAccessClientId ? { cfAccessClientId } : {}),
    ...(cfAccessClientSecret ? { cfAccessClientSecret } : {}),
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
  const client = io.client ?? createClientFromFlags(values, env, def.requireToken !== false)

  return def.run({
    client,
    values,
    positionals,
    cwd,
    env,
    jsonMode,
    log,
    logErr,
    emitJson: (data) => log(JSON.stringify(data, null, 2)),
  })
}
