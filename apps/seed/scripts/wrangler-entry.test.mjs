import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const execFileAsync = promisify(execFile)
const script = fileURLToPath(new URL('./wrangler-entry.mjs', import.meta.url))

function wranglerEnv() {
  const env = { ...process.env, WRANGLER_SEND_METRICS: 'false' }
  delete env.CLOUDFLARE_ENV
  return env
}

async function readUploadBindings(outfile) {
  const upload = readFileSync(outfile)
  const boundary = upload.subarray(2, upload.indexOf('\r\n')).toString()
  const form = await new Response(upload, { headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } }).formData()
  return JSON.parse(form.get('metadata')).bindings
}

async function readLocalWorker(cwd, entry) {
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const { port } = listener.address()
  await new Promise((resolve, reject) => listener.close((err) => err ? reject(err) : resolve()))

  const child = spawn(process.execPath, [
    script, 'dev', '--ip', '127.0.0.1', '--port', String(port), entry,
    '--local', '--inspector-port', '0', '--show-interactive-dev-session=false',
  ], { cwd, env: wranglerEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
  const closed = once(child, 'exit')
  let output = ''
  child.stdout.on('data', (chunk) => { output += chunk })
  child.stderr.on('data', (chunk) => { output += chunk })
  try {
    const deadline = Date.now() + 20_000
    let lastError
    while (child.exitCode === null && child.signalCode === null) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      try {
        // AbortSignal.timeout 同时约束响应头与响应体读取，必须把 response.json() 也纳入重试捕获。
        const response = await fetch(`http://127.0.0.1:${port}`, {
          signal: AbortSignal.timeout(Math.min(1_500, remaining)),
        })
        if (response.ok) return await response.json()
        lastError = new Error(`HTTP ${response.status}`)
        await response.body?.cancel().catch(() => undefined)
      } catch (error) {
        lastError = error
      }
      const wait = Math.min(100, deadline - Date.now())
      if (wait > 0) await delay(wait)
    }
    const detail = lastError ? `\n最后一次探测失败：${lastError.message ?? lastError}` : ''
    throw new Error(`Wrangler dev 未成功启动：${detail}\n${output}`)
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      const forceKill = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }, 5_000)
      forceKill.unref()
      await closed.finally(() => clearTimeout(forceKill))
    } else {
      await closed
    }
  }
}

it.each([
  { flags: ['--env', 'test'], label: '--env' },
  { flags: ['--env-file', 'deploy.env'], label: '--env-file' },
])('手动部署根据 $label 选择限流窗口，并保留源配置', async ({ flags }) => {
  const cwd = mkdtempSync(join(tmpdir(), 'qflarebot-wrangler-'))
  try {
    const limiter = { name: 'ADMIN_LOGIN_RATE_LIMIT', namespace_id: '1001', simple: { limit: 1, period: 60 } }
    const config = JSON.stringify({
      name: 'qflarebot-wrangler-test',
      main: 'worker.js',
      compatibility_date: '2026-09-01',
      ratelimits: [limiter],
      env: {
        test: {
          ratelimits: [{ ...limiter, simple: { ...limiter.simple, period: 10 } }],
          vars: { ADMIN_LOGIN_RATE_LIMIT_PERIOD: '60', OTHER: 'retained' },
        },
      },
    })
    writeFileSync(join(cwd, 'worker.js'), 'export default { fetch: () => new Response("ok") }')
    writeFileSync(join(cwd, 'wrangler.jsonc'), config)
    writeFileSync(join(cwd, 'deploy.env'), 'CLOUDFLARE_ENV=test\n')

    const outfile = join(cwd, 'worker.upload')
    await execFileAsync(process.execPath, [script, 'deploy', ...flags, '--dry-run', '--outfile', outfile], { cwd, env: wranglerEnv() })

    const bindings = await readUploadBindings(outfile)
    expect(bindings).toEqual(expect.arrayContaining([
      { ...limiter, type: 'ratelimit', simple: { limit: 1, period: 10 } },
      { name: 'ADMIN_LOGIN_RATE_LIMIT_PERIOD', type: 'plain_text', text: '10' },
      { name: 'OTHER', type: 'plain_text', text: 'retained' },
    ]))
    expect(readFileSync(join(cwd, 'wrangler.jsonc'), 'utf8')).toBe(config)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}, 30_000)

it.each(['deploy', 'dev'])('%s 指定入口脚本时从脚本目录查找 Wrangler 配置', async (command) => {
  const cwd = mkdtempSync(join(tmpdir(), 'qflarebot-wrangler-entry-'))
  try {
    const nested = join(cwd, 'other')
    mkdirSync(nested)
    for (const { directory, source, period } of [
      { directory: cwd, source: 'root', period: 60 },
      { directory: nested, source: 'nested', period: 10 },
    ]) {
      writeFileSync(join(directory, 'wrangler.jsonc'), JSON.stringify({
        name: `qflarebot-${source}`,
        main: 'worker.js',
        compatibility_date: '2026-09-01',
        vars: { CONFIG_SOURCE: source },
        ratelimits: [{ name: 'ADMIN_LOGIN_RATE_LIMIT', namespace_id: '1001', simple: { limit: 1, period } }],
      }))
      writeFileSync(join(directory, 'worker.js'),
        'export default { fetch: (_, env) => Response.json({ source: env.CONFIG_SOURCE, period: env.ADMIN_LOGIN_RATE_LIMIT_PERIOD }) }',
      )
    }

    const entry = 'other/worker.js'
    if (command === 'dev') {
      expect(await readLocalWorker(cwd, entry)).toEqual({ source: 'nested', period: '10' })
    } else {
      const outfile = join(cwd, 'worker.upload')
      await execFileAsync(process.execPath, [script, 'deploy', '--outfile', outfile, entry, '--dry-run'], { cwd, env: wranglerEnv() })
      expect(await readUploadBindings(outfile)).toEqual(expect.arrayContaining([
        { name: 'CONFIG_SOURCE', type: 'plain_text', text: 'nested' },
        { name: 'ADMIN_LOGIN_RATE_LIMIT_PERIOD', type: 'plain_text', text: '10' },
      ]))
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}, 30_000)
