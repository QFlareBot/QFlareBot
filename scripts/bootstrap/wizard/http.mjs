/** 向导服务的 HTTP 小工具：Cookie、JSON 请求体与响应 */

import { BootstrapError } from '../lib.mjs'

const MAX_BODY_BYTES = 1024 * 1024

export function parseCookies(req) {
  const list = Object.create(null)
  const rc = req.headers.cookie
  if (rc) {
    for (const cookie of rc.split(';')) {
      const eq = cookie.indexOf('=')
      if (eq === -1) continue
      const name = cookie.slice(0, eq).trim()
      if (!name) continue
      const raw = cookie.slice(eq + 1).trim()
      try {
        list[name] = decodeURIComponent(raw)
      } catch {
        list[name] = raw
      }
    }
  }
  return list
}

export function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let settled = false
    const finish = (err, value) => {
      if (settled) return
      settled = true
      if (err) reject(err)
      else resolve(value)
    }
    req.on('data', (chunk) => {
      if (settled) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > limit) {
        const err = new BootstrapError('请求体过大')
        err.httpStatus = 413
        finish(err)
        req.destroy()
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (settled) return
      if (total === 0) return finish(null, {})
      try {
        const raw = Buffer.concat(chunks, total).toString('utf8')
        finish(null, raw ? JSON.parse(raw) : {})
      } catch {
        finish(new BootstrapError('请求体不是合法 JSON'))
      }
    })
    req.on('error', (err) => finish(err))
    req.on('aborted', () => finish(new BootstrapError('请求体传输中断')))
    req.on('close', () => {
      if (!settled && !req.complete) finish(new BootstrapError('请求体传输中断'))
    })
  })
}

export function json(res, status, body) {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

/** 请求体里的字符串字段：去掉首尾空白，不是字符串就当没填 */
export function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}
