import type { Route, RouteInput } from './plugin.js'

/**
 * 内联静态资源表。`qqbot-plugin build` 目前不生成它：插件作者自己把前端构建产物转成这张表、
 * 作为普通模块提交进仓库（构建机不跑前端构建），做法可参照面板的 `packages/ui/scripts/pack.mjs`。
 */
export interface AssetFile {
  body: string
  type: string
  encoding?: 'base64'
}

export interface AssetMap {
  files: Record<string, AssetFile>
  index?: string
  version?: string
}

const IMMUTABLE = 'public, max-age=31536000, immutable'
const REVALIDATE = 'no-cache'

const decodedCache = new WeakMap<AssetFile, Uint8Array>()

function decode(file: AssetFile): Uint8Array | string {
  if (file.encoding !== 'base64') return file.body
  let bytes = decodedCache.get(file)
  if (!bytes) {
    bytes = Uint8Array.from(atob(file.body), (c) => c.charCodeAt(0))
    decodedCache.set(file, bytes)
  }
  return bytes
}

/** 仅对 assets/ 下带内容哈希的构建产物启用永久缓存，避免 apple-touch-icon.png 等根路径文件误判 */
function isFingerprinted(path: string): boolean {
  return /(?:^|\/)assets\/.+-[a-zA-Z0-9_-]{8,}\.[a-z0-9]+$/.test(path)
}

function lookup(files: Record<string, AssetFile>, path: string): AssetFile | undefined {
  return Object.hasOwn(files, path) ? files[path] : undefined
}

/** RFC 9110 If-None-Match 弱比较：支持 `*`、逗号分隔列表，以及 Cloudflare 边缘自动压缩附加的 `W/` 前缀 */
export function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false
  const trimmed = header.trim()
  if (trimmed === '*') return true
  const target = etag.startsWith('W/') ? etag.slice(2) : etag
  let i = 0
  while (i < trimmed.length) {
    while (i < trimmed.length && (trimmed[i] === ',' || trimmed[i] === ' ' || trimmed[i] === '\t')) i++
    if (i >= trimmed.length) break
    let start = i
    if (trimmed.startsWith('W/', i)) start = i + 2
    if (trimmed[start] !== '"') {
      const next = trimmed.indexOf(',', i)
      if (next === -1) break
      i = next + 1
      continue
    }
    const end = trimmed.indexOf('"', start + 1)
    if (end === -1) break
    const tag = trimmed.slice(start, end + 1)
    let after = end + 1
    while (after < trimmed.length && (trimmed[after] === ' ' || trimmed[after] === '\t')) after++
    if (after === trimmed.length || trimmed[after] === ',') {
      if (tag === target) return true
      i = after + 1
    } else {
      const next = trimmed.indexOf(',', after)
      if (next === -1) break
      i = next + 1
    }
  }
  return false
}

/**
 * 生成一条服务静态资源的路由：`serveAssets('/ui/*', assets)`。
 * 默认要求面板登录态（`auth: 'admin'`），公开页面传 `{ auth: 'public' }`。
 */
export function serveAssets<C = unknown>(
  path: `${string}/*`,
  assets: AssetMap,
  options: { auth?: 'public' | 'admin' } = {},
): Route<C> {
  const index = assets.index ?? 'index.html'
  return {
    method: 'GET',
    path,
    auth: options.auth ?? 'admin',
    handler({ request, params }: RouteInput<C>) {
      let rel = (params['*'] ?? '').replace(/^\/+/, '')
      if (!rel || rel.endsWith('/')) rel += index
      let file = lookup(assets.files, rel)
      if (!file && !rel.includes('.')) {
        rel = index
        file = lookup(assets.files, index)
      }
      if (!file) return new Response(request.method === 'HEAD' ? null : 'Not Found', { status: 404 })

      const etag = `"${assets.version ?? 'dev'}:${rel}"`
      const cacheControl = isFingerprinted(rel) ? IMMUTABLE : REVALIDATE
      if (etagMatches(request.headers.get('if-none-match'), etag)) {
        return new Response(null, {
          status: 304,
          headers: { etag, 'cache-control': cacheControl },
        })
      }
      return new Response(request.method === 'HEAD' ? null : decode(file), {
        headers: {
          'content-type': file.type,
          etag,
          'cache-control': cacheControl,
          'x-content-type-options': 'nosniff',
        },
      })
    },
  }
}
