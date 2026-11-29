import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { renameSync, rmSync, statSync, unwatchFile, watchFile, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ADMIN_LOGIN_RATE_LIMIT_PERIOD, applyAdminLoginRateLimitPeriod } from '@qqbot/projector'
import { experimental_getWranglerCommands, experimental_readRawConfig, unstable_getVarsForDev, unstable_readConfig } from 'wrangler'

const require = createRequire(import.meta.url)
const wranglerBin = join(dirname(require.resolve('wrangler/package.json')), 'bin/wrangler.js')
const configOptions = { useRedirectIfAvailable: true }

function readFrom(cwd, read) {
  const previous = process.cwd()
  if (cwd === previous) return read()
  try {
    process.chdir(cwd)
    return read()
  } finally {
    process.chdir(previous)
  }
}

function findEntryScript(command, args) {
  const { registry, globalFlags } = experimental_getWranglerCommands()
  const { args: commandFlags, positionalArgs } = registry.subtree.get(command).definition
  const options = {}
  const arrays = new Set()
  for (const [name, flag] of Object.entries({ ...globalFlags, ...commandFlags })) {
    if (positionalArgs.includes(name)) continue
    for (const option of [name, ...[flag.alias].flat().filter(Boolean)]) {
      const type = flag.type === 'boolean' ? 'boolean' : 'string'
      options[option] = option.length === 1 ? { type, short: option } : { type }
      if (flag.array || flag.type === 'array') arrays.add(option)
    }
  }

  const { tokens, values } = parseArgs({ args, options, strict: false, allowNegative: true, tokens: true })
  let array = false
  let boolean = false
  for (const token of tokens) {
    if (token.kind === 'option-terminator') break
    if (token.kind === 'option') {
      array = arrays.has(token.name)
      boolean = options[token.name]?.type === 'boolean' && !token.inlineValue && !token.rawName.startsWith('--no-')
      continue
    }
    // Wrangler 的数组选项会继续读取值，布尔选项也可接显式的 true / false。
    if (array) continue
    if (boolean && (token.value === 'true' || token.value === 'false')) {
      boolean = false
      continue
    }
    // deploy 的目录位置参数表示静态资源目录，此时配置发现仍以工作目录为准。
    if (command === 'deploy' && statSync(token.value, { throwIfNoEntry: false })?.isDirectory()) break
    return token.value
  }
  return values.script
}

function readDeployConfig(config, script, env, envFiles) {
  // 明确指定的环境优先。Wrangler 也允许从 .env / --env-file 选择 CLOUDFLARE_ENV。
  const selected = env ?? process.env.CLOUDFLARE_ENV ?? unstable_getVarsForDev(
    undefined, envFiles ?? ['.env', '.env.local'], {}, undefined, true, { required: ['CLOUDFLARE_ENV'] },
  ).CLOUDFLARE_ENV?.value
  return unstable_readConfig({ config, script, env: selected }, { ...configOptions, hideWarnings: true })
}

async function runWrangler(command, args) {
  const child = spawn(process.execPath, [wranglerBin, command, ...args], { stdio: 'inherit' })
  const stop = () => child.kill()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    const [code] = await once(child, 'exit')
    process.exitCode = code ?? 1
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

function prepareDevConfig(source, cleanups) {
  const generated = join(dirname(source), `.wrangler-seed-${randomUUID()}.jsonc`)
  const pending = `${generated}.tmp`
  const refresh = () => {
    const { rawConfig } = experimental_readRawConfig({ config: source })
    applyAdminLoginRateLimitPeriod(rawConfig)
    for (const env of Object.values(rawConfig.env ?? {})) applyAdminLoginRateLimitPeriod(env)
    writeFileSync(pending, JSON.stringify(rawConfig, null, 2), { mode: 0o600 })
    renameSync(pending, generated)
  }
  const sourceChanged = () => {
    try {
      refresh()
    } catch (err) {
      console.error(`Wrangler 配置更新失败（${source}）：${err.message}`)
    }
  }
  cleanups.push(() => {
    unwatchFile(source, sourceChanged)
    rmSync(generated, { force: true })
    rmSync(pending, { force: true })
  })
  refresh()
  // 同一个配置文件同时更新绑定和窗口。放在源文件旁，保留入口、资源和 .dev.vars 的相对位置。
  watchFile(source, { interval: 250 }, sourceChanged)
  return generated
}

async function main(command, args) {
  const { tokens, values } = parseArgs({
    args,
    strict: false,
    allowPositionals: true,
    tokens: true,
    options: {
      config: { type: 'string', short: 'c', multiple: true },
      env: { type: 'string', short: 'e' },
      'env-file': { type: 'string', multiple: true },
      cwd: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  })
  if (values.help || values.version) return await runWrangler(command, args)

  const cwd = resolve(values.cwd ?? '.')
  const inputs = values.config ?? [undefined]
  const script = values.config === undefined ? readFrom(cwd, () => findEntryScript(command, args)) : undefined
  if (command === 'deploy') {
    const config = readFrom(cwd, () => readDeployConfig(inputs.at(-1), script, values.env, values['env-file']))
    const period = applyAdminLoginRateLimitPeriod(config)
    const separator = tokens.find((token) => token.kind === 'option-terminator')?.index ?? args.length
    const derived = period === undefined ? [] : [`--var=${ADMIN_LOGIN_RATE_LIMIT_PERIOD}:${period}`]
    // 部署继续使用源配置，Wrangler 自动预配资源时会把 ID 写回该文件。
    return await runWrangler(command, [...args.slice(0, separator), ...derived, ...args.slice(separator)])
  }

  const sources = readFrom(cwd, () => inputs.map((config) => {
    const { configPath } = experimental_readRawConfig({ config, script }, configOptions)
    return configPath && resolve(configPath)
  }))
  if (sources.some((source) => !source)) return await runWrangler(command, args)
  const configIndexes = new Set()
  for (const token of tokens) {
    if (token.kind !== 'option' || token.name !== 'config') continue
    configIndexes.add(token.index)
    if (!token.inlineValue) configIndexes.add(token.index + 1)
  }
  const cleanups = []
  try {
    const generated = sources.map((source) => `--config=${prepareDevConfig(source, cleanups)}`)
    await runWrangler(command, [...generated, ...args.filter((_, index) => !configIndexes.has(index))])
  } finally {
    for (const cleanup of cleanups) cleanup()
  }
}

const [, , command, ...args] = process.argv
await main(command, args)
