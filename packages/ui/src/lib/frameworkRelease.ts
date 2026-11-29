export const FRAMEWORK_RELEASES_URL = 'https://github.com/QFlareBot/QFlareBot/releases'
const LATEST_RELEASE_URL = 'https://qflarebot.github.io/latest.json'
const stableVersion = /^\d+\.\d+\.\d+$/
const runtimeVersion = /^v?(\d+\.\d+\.\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

export interface FrameworkRelease {
  version: string
  publishedAt: string
  url: string
  summary: string
}

/** 上游只发正式版提示，同版本号的预发布版也可以更新到正式版。 */
export function hasFrameworkUpdate(current: string, latest: string): boolean | null {
  const match = runtimeVersion.exec(current)
  if (!match || !stableVersion.test(latest)) return null

  const installed = match[1]!.split('.').map(Number)
  const published = latest.split('.').map(Number)
  for (const [index, version] of published.entries()) {
    if (version !== installed[index]) return version > installed[index]!
  }
  return !!match[2]
}

export async function fetchFrameworkRelease(): Promise<FrameworkRelease> {
  const res = await fetch(LATEST_RELEASE_URL, { credentials: 'omit', signal: AbortSignal.timeout(5000) })
  if (!res.ok) throw new Error(`读取框架版本失败：HTTP ${res.status}`)
  const data = await res.json() as Partial<FrameworkRelease> | null
  if (
    typeof data?.version !== 'string' || !stableVersion.test(data.version) ||
    typeof data.publishedAt !== 'string' || !Number.isFinite(Date.parse(data.publishedAt)) ||
    data.url !== `${FRAMEWORK_RELEASES_URL}/tag/v${data.version}` ||
    typeof data.summary !== 'string'
  ) throw new Error('框架版本信息格式不对')

  return { version: data.version, publishedAt: data.publishedAt, url: data.url, summary: data.summary }
}
