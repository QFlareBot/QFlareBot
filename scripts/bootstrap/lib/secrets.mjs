/** Worker 的运行时密钥：管理密钥的规则、BUILD_TOKEN 沿用还是新生成、wrangler secret bulk 写入 */

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { BootstrapError, cfFetch } from './cf.mjs'
import { redactIds } from './redact.mjs'

/** Worker 名称约束：小写字母/数字开头，仅含小写字母、数字和连字符，最长 63 字符（同时阻止 --flag 参数注入） */
export const WORKER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/

/** 校验 Worker 名称；合格为 null，不合格返回说明 */
export function workerNameProblem(name) {
  if (typeof name !== 'string' || !WORKER_NAME_RE.test(name)) {
    return 'Worker 名称不合法：只能包含小写字母、数字和连字符，须以小写字母或数字开头，长度 1–63'
  }
  return null
}

/** 面板登录密钥的最短长度：面板挂在公网上，太短的密码经不起猜 */
export const ADMIN_TOKEN_MIN_LENGTH = 12

/**
 * 管理密钥必须由用户自己给，引导不代为生成。
 *
 * 生成出来的值没有安全的途径交到用户手上：公开仓库的 Actions 日志与 Step Summary
 * 谁都能看，向导页面也只是一条临时隧道。用户自己定、自己记，引导全程只把它写进
 * Worker Secret，不回显、不输出。
 *
 * @returns {string | null} 不合格时的说明；合格为 null
 */
export function adminTokenProblem(token) {
  if (!token) return '缺少管理密钥 ADMIN_TOKEN：它就是面板登录密码，请自己设置一个（引导不会代为生成）'
  if (token.length < ADMIN_TOKEN_MIN_LENGTH) {
    return `管理密钥至少 ${ADMIN_TOKEN_MIN_LENGTH} 个字符：面板在公网上，太短的密码容易被猜中`
  }
  return null
}

/** Worker 上已有的 secret 名（值本来也读不到） */
export async function listWorkerSecretNames(token, accountId, workerName) {
  const result = await cfFetch(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(workerName)}/secrets`)
  return (result ?? []).map((s) => s.name)
}

/**
 * 这个名字的 Worker 部署过没有，上面有哪些 secret。重跑引导靠它决定走哪条部署路径、
 * 哪些东西沿用（管理密钥、构建 token）。脚本不存在时 Cloudflare 回 404；其余失败照常抛，不猜。
 *
 * @returns {Promise<{ exists: boolean, secretNames: string[] }>}
 */
export async function inspectWorker(token, accountId, workerName) {
  try {
    return { exists: true, secretNames: await listWorkerSecretNames(token, accountId, workerName) }
  } catch (err) {
    if (err instanceof BootstrapError && err.status === 404) return { exists: false, secretNames: [] }
    throw err
  }
}

/**
 * 这次该给 Worker 写哪个 BUILD_TOKEN。
 *
 * 它在构建 trigger 的 MANIFEST_TOKEN 里有一份副本，而 Worker 往 trigger 写只写一次（KV 打标）。
 * 所以 Worker 上已经有了就**沿用、不轮换**：重跑换掉它，trigger 那份不会跟着变，之后每次构建
 * 拉清单都 401、硬失败。显式给了（BUILD_TOKEN secret）才覆盖——那是用户自己在对齐两边。
 *
 * @returns {{ value: string, reused: false } | { value: null, reused: true }}
 */
export function resolveBuildToken({ explicit, existingSecretNames }) {
  if (explicit) return { value: explicit, reused: false }
  if (existingSecretNames.includes('BUILD_TOKEN')) return { value: null, reused: true }
  return { value: randomBytes(32).toString('base64url'), reused: false }
}

/** 部署后写 Worker secrets（wrangler secret bulk，stdin 传 JSON）；token 仅用于 wrangler 鉴权 */
export async function writeSecrets({ repoRoot, secrets, token, accountId, workerName, onOutput }) {
  const entries = Object.entries(secrets).filter(([, v]) => typeof v === 'string' && v.length > 0)
  if (!entries.length) return
  if (workerName !== undefined && workerName !== '') {
    const problem = workerNameProblem(workerName)
    if (problem) throw new BootstrapError(problem)
  }
  const payload = JSON.stringify(Object.fromEntries(entries))
  const seedDir = path.join(repoRoot, 'apps', 'seed')
  const args = ['exec', 'wrangler', 'secret', 'bulk']
  if (workerName) args.push('--name', workerName)

  await new Promise((resolve, reject) => {
    const child = spawn('pnpm', args, {
      cwd: seedDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CLOUDFLARE_API_TOKEN: token,
        ...(accountId ? { CLOUDFLARE_ACCOUNT_ID: accountId } : {}),
      },
    })
    const pipe = (input, output) => {
      createInterface({ input, crlfDelay: Infinity }).on('line', (line) => {
        const clean = redactIds(line)
        output.write(`${clean}\n`)
        onOutput?.(clean)
      })
    }
    pipe(child.stdout, process.stdout)
    pipe(child.stderr, process.stderr)
    child.stdin.on('error', () => {})
    child.stdin.end(payload)
    child.on('error', (err) => reject(new BootstrapError(`wrangler secret bulk 启动失败：${err.message}`)))
    child.on('close', (code) => {
      if (code !== 0) reject(new BootstrapError(`wrangler secret bulk 失败（退出码 ${code}）`))
      else resolve()
    })
  })
}
