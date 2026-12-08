import { describe, expect, it, vi } from 'vitest'
import { etagMatches, serveAssets, type AssetMap } from './assets.js'
import type { PluginContext } from './context.js'

const BASE = 'https://bot.test/p/demo/ui'
const ctx = {} as PluginContext

function makeAssets(): AssetMap {
  return {
    version: 'v1',
    index: 'index.html',
    files: {
      'index.html': { body: '<!doctype html><div id=plugin></div>', type: 'text/html; charset=utf-8' },
      'assets/main-Ab12Cd34.js': { body: 'console.log("ok")', type: 'text/javascript; charset=utf-8' },
      'sub/assets/chunk-Ab12_c-4.css': { body: 'body{}', type: 'text/css; charset=utf-8' },
      'assets/plain.js': { body: 'export {}', type: 'text/javascript; charset=utf-8' },
      'apple-touch-icon.png': { body: btoa('ICON-BYTES'), type: 'image/png', encoding: 'base64' },
    },
  }
}

async function call(
  assets: AssetMap,
  wildcard: string,
  init: RequestInit = {},
  options?: { auth?: 'public' | 'admin' },
): Promise<Response> {
  const route = serveAssets('/ui/*', assets, options)
  return await route.handler({
    ctx,
    request: new Request(`${BASE}/${wildcard.replace(/^\/+/, '')}`, init),
    params: { '*': wildcard },
    authenticated: true,
  })
}

describe('etagMatches', () => {
  it('支持强匹配、弱 W/ 前缀、多值列表、通配符 * 与含逗号的实体标签', () => {
    const etag = '"v1:index.html"'
    expect(etagMatches(null, etag)).toBe(false)
    expect(etagMatches('', etag)).toBe(false)
    expect(etagMatches('*', etag)).toBe(true)
    expect(etagMatches(' * ', etag)).toBe(true)
    expect(etagMatches(etag, etag)).toBe(true)
    expect(etagMatches(`W/${etag}`, etag)).toBe(true)
    expect(etagMatches(`"other", W/${etag}, "tail"`, etag)).toBe(true)
    expect(etagMatches('"a,b", "v1:a,b.js"', '"v1:a,b.js"')).toBe(true)
    // RFC 9110：弱前缀 W/ 区分大小写，且闭合引号后不能紧跟非分隔字符
    expect(etagMatches(`w/${etag}`, etag)).toBe(false)
    expect(etagMatches(`${etag}junk`, etag)).toBe(false)
    expect(etagMatches('"v1:other.html"', etag)).toBe(false)
  })
})

describe('serveAssets', () => {
  it('默认 auth 为 admin，支持显式 public 与前导斜杠归一化', async () => {
    const assets = makeAssets()
    expect(serveAssets('/ui/*', assets).auth).toBe('admin')
    expect(serveAssets('/ui/*', assets, { auth: 'public' }).auth).toBe('public')

    const root = await call(assets, '///')
    expect(root.status).toBe(200)
    expect(await root.text()).toContain('id=plugin')

    const slashed = await call(assets, '///assets/main-Ab12Cd34.js')
    expect(slashed.status).toBe(200)
    expect(slashed.headers.get('etag')).toBe('"v1:assets/main-Ab12Cd34.js"')
  })

  it('仅对 assets/ 下带内容哈希的文件设置 immutable，apple-touch-icon.png 等为 no-cache', async () => {
    const assets = makeAssets()
    const hashed = await call(assets, 'assets/main-Ab12Cd34.js')
    expect(hashed.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')

    const nested = await call(assets, 'sub/assets/chunk-Ab12_c-4.css')
    expect(nested.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')

    for (const path of ['', 'apple-touch-icon.png', 'assets/plain.js']) {
      const res = await call(assets, path)
      expect(res.headers.get('cache-control')).toBe('no-cache')
    }
  })

  it('弱 ETag、多 ETag 与 * 返回 304 且携带 etag 与 cache-control 头', async () => {
    const assets = makeAssets()
    const etag = '"v1:assets/main-Ab12Cd34.js"'
    for (const inm of [etag, `W/${etag}`, `"x", W/${etag}`, '*']) {
      const res = await call(assets, 'assets/main-Ab12Cd34.js', { headers: { 'if-none-match': inm } })
      expect(res.status).toBe(304)
      expect(res.body).toBeNull()
      expect(res.headers.get('etag')).toBe(etag)
      expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    }

    const index304 = await call(assets, '', { headers: { 'if-none-match': 'W/"v1:index.html"' } })
    expect(index304.status).toBe(304)
    expect(index304.headers.get('etag')).toBe('"v1:index.html"')
    expect(index304.headers.get('cache-control')).toBe('no-cache')
  })

  it('HEAD 请求返回空响应体（200 与 404）且不触发 base64 解码', async () => {
    const assets = makeAssets()
    const atobSpy = vi.spyOn(globalThis, 'atob')
    try {
      const ok = await call(assets, 'apple-touch-icon.png', { method: 'HEAD' })
      expect(ok.status).toBe(200)
      expect(ok.body).toBeNull()
      expect(ok.headers.get('content-type')).toBe('image/png')
      expect(ok.headers.get('etag')).toBe('"v1:apple-touch-icon.png"')
      expect(ok.headers.get('cache-control')).toBe('no-cache')
      expect(ok.headers.get('x-content-type-options')).toBe('nosniff')
      expect(atobSpy).not.toHaveBeenCalled()

      const missing = await call(assets, 'missing.png', { method: 'HEAD' })
      expect(missing.status).toBe(404)
      expect(missing.body).toBeNull()
    } finally {
      atobSpy.mockRestore()
    }
  })

  it('Object.prototype 属性名不会误返回 200：有 index 时回退，无 index 时 404', async () => {
    const withIndex = makeAssets()
    for (const path of ['toString', 'constructor', 'valueOf', '__proto__']) {
      const res = await call(withIndex, path)
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
      expect(await res.text()).toContain('id=plugin')
    }

    const withoutIndex: AssetMap = {
      version: 'v1',
      files: { 'assets/main-Ab12Cd34.js': { body: '1', type: 'text/javascript' } },
    }
    for (const path of ['toString', 'constructor', 'valueOf', '__proto__']) {
      const res = await call(withoutIndex, path)
      expect(res.status).toBe(404)
    }
  })

  it('base64 二进制资源解码结果按 AssetFile 缓存，多次请求返回完整字节且只解码一次', async () => {
    const assets = makeAssets()
    const atobSpy = vi.spyOn(globalThis, 'atob')
    try {
      const a = await call(assets, 'apple-touch-icon.png')
      const b = await call(assets, 'apple-touch-icon.png')
      expect(new TextDecoder().decode(await a.arrayBuffer())).toBe('ICON-BYTES')
      expect(new TextDecoder().decode(await b.arrayBuffer())).toBe('ICON-BYTES')
      expect(atobSpy).toHaveBeenCalledTimes(1)
    } finally {
      atobSpy.mockRestore()
    }
  })
})
