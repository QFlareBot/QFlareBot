/**
 * 嵌入式静态资源：面板构建产物以"路径 → 内容"表的形式打进 bundle，
 * 由运行时直接返回。同一套函数也供插件的 serveAssets 使用。
 */

export interface AssetFile {
  body: string
  type: string
  /** 二进制文件以 base64 存放 */
  encoding?: 'base64'
}

export interface AssetBundle {
  files: Record<string, AssetFile>
  /** 目录请求与 SPA 回退返回的文件，默认 index.html */
  index?: string
  /** 内容指纹，作为 ETag 与不可变缓存的依据 */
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

/** 仅对 assets/ 下带内容哈希的 Vite 产物启用永久缓存，避免 apple-touch-icon.png 等根路径文件误判 */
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

export function serveAsset(bundle: AssetBundle, request: Request, subPath: string): Response | null {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null
  const index = bundle.index ?? 'index.html'
  let path = subPath.replace(/^\/+/, '')
  if (!path || path.endsWith('/')) path += index
  let file = lookup(bundle.files, path)
  // SPA 回退：无扩展名的路径回到 index
  if (!file && !path.includes('.')) {
    path = index
    file = lookup(bundle.files, index)
  }
  if (!file) return null

  const etag = `"${bundle.version ?? 'dev'}:${path}"`
  const cacheControl = isFingerprinted(path) ? IMMUTABLE : REVALIDATE
  if (etagMatches(request.headers.get('if-none-match'), etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        etag,
        'cache-control': cacheControl,
        'access-control-allow-origin': '*',
      },
    })
  }

  const headers: Record<string, string> = {
    'content-type': file.type,
    etag,
    'cache-control': cacheControl,
    'x-content-type-options': 'nosniff',
    // 插件页面跑在 sandbox iframe（opaque origin）里，模块脚本按跨域加载；面板资源是公开的，放开即可
    'access-control-allow-origin': '*',
  }
  if (path === index) headers['content-security-policy'] = "frame-ancestors 'none'"
  return new Response(request.method === 'HEAD' ? null : decode(file), { headers })
}
