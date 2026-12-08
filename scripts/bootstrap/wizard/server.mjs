/**
 * 向导服务：页面文件 + /api。
 *
 * 认领：日志里的向导网址带一次性 sid，第一个带着它打开页面的浏览器拿到专属 Cookie，之后只认
 * 这个 Cookie——别人拿到网址也只能看到「已被接管并锁定」。页面文件本身不含任何账户信息，
 * 谁来都给；锁定页也由它渲染，/api 的 403 带上 gate 告诉页面是缺凭证还是已被接管。
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { BootstrapError } from '../lib.mjs'
import { json, parseCookies } from './http.mjs'
import { log } from './log.mjs'

// 网址里带着 sid：不让它随 Referer 跟着外链出去
const PAGE_HEADERS = { 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' }

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())
}

function isPrefetch(req) {
  const secPurpose = String(req.headers['sec-purpose'] ?? '').toLowerCase()
  const purpose = String(req.headers.purpose ?? '').toLowerCase()
  return secPurpose.includes('prefetch') || secPurpose.includes('prerender') || purpose.includes('prefetch')
}

function isHttpsRequest(req, tunnelOrigin) {
  const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase()
  return proto === 'https' || !!req.socket?.encrypted || !!tunnelOrigin?.startsWith('https://')
}

function sessionCookieHeader(req, cookieValue, tunnelOrigin) {
  const secure = isHttpsRequest(req, tunnelOrigin) ? '; Secure' : ''
  return `wizard_session=${cookieValue}; Path=/; HttpOnly; SameSite=Strict${secure}`
}

function isOriginAllowed(req, tunnelOrigin) {
  const origin = req.headers.origin
  if (origin === undefined) return true
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin !== origin) return false
  if (tunnelOrigin && parsed.origin === tunnelOrigin) return true
  const host = req.headers.host?.trim()
  if (!host) return false
  const expectedScheme = isHttpsRequest(req, tunnelOrigin) ? 'https:' : 'http:'
  try {
    const expected = new URL(`${expectedScheme}//${host}`)
    return parsed.origin === expected.origin
  } catch {
    return false
  }
}

function isJsonContentType(req) {
  const ct = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
  return ct === 'application/json'
}

function sendFile(res, status, file, extra = {}) {
  res.writeHead(status, {
    'content-type': file.type,
    'cache-control': file.immutable ? 'public, max-age=31536000, immutable' : 'no-store',
    ...PAGE_HEADERS,
    ...extra,
  })
  res.end(file.body)
}

/**
 * session：{ id: 网址里的 sid, cookie: 认领后的 Cookie 值, onClaim() }
 * getUi：返回 loadUi 读好的文件表（构建完成之前为 null）
 * getTunnelOrigin：可选，返回隧道 origin（如 https://xxx.trycloudflare.com），用于 Secure Cookie 与 Origin 校验
 */
export function createWizardServer({ session, state, routes, getUi, port, getTunnelOrigin }) {
  return createServer(async (req, res) => {
    try {
      let url
      try {
        url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
      } catch {
        return json(res, 400, { error: '请求地址格式错误' })
      }
      const tunnelOrigin = getTunnelOrigin?.() ?? null
      const authed = !!session.cookie && safeEqual(parseCookies(req).wizard_session, session.cookie)

      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' })
        const ui = getUi()
        if (!ui) return json(res, 503, { error: '向导页面还在构建，稍等几秒刷新' })
        if (url.pathname === '/' || url.pathname === '/index.html') {
          const index = ui.get('/index.html')
          // 只在真实 GET（非 HEAD、非预取）时认领 sid，避免链接预览或浏览器预取抢先锁定会话
          if (req.method === 'GET' && !isPrefetch(req) && !session.cookie && safeEqual(url.searchParams.get('sid'), session.id)) {
            session.cookie = randomBytes(32).toString('hex')
            session.onClaim()
            state.lastActivity = Date.now()
            return sendFile(res, 200, index, { 'set-cookie': sessionCookieHeader(req, session.cookie, tunnelOrigin) })
          }
          if (authed) state.lastActivity = Date.now()
          return sendFile(res, authed ? 200 : 403, index)
        }
        const file = ui.get(url.pathname)
        if (file) {
          if (authed) state.lastActivity = Date.now()
          return sendFile(res, 200, file)
        }
        return json(res, 404, { error: 'not found' })
      }

      // 所有接口一律要求已认领且 Cookie 匹配
      if (!authed) {
        return session.cookie
          ? json(res, 403, { error: '向导已被其他浏览器接管', gate: 'locked' })
          : json(res, 403, { error: '缺少有效的向导凭证（sid）', gate: 'unclaimed' })
      }
      if (req.method === 'POST') {
        if (!isOriginAllowed(req, tunnelOrigin)) {
          return json(res, 403, { error: '拒绝跨源请求' })
        }
        if (!isJsonContentType(req)) {
          return json(res, 415, { error: '请求 Content-Type 必须为 application/json' })
        }
      }
      const handler = routes[`${req.method} ${url.pathname}`]
      if (!handler) return json(res, 404, { error: 'not found' })
      state.lastActivity = Date.now()
      await handler(req, res)
    } catch (err) {
      log(`请求失败：${err.message}`)
      const status = err?.httpStatus ?? (err instanceof BootstrapError ? 400 : 500)
      json(res, status, { error: err.message, hint: err.hint ?? null })
    }
  })
}
