/**
 * 插件来源的本地行解析与并发限流工具。
 * 实际的 commit SHA 解析与非默认分支提示统一由后端（走 commits.atom）完成，浏览器端不再请求 api.github.com。
 */

/** 按换行拆分多条来源：去首尾空白、忽略空行与 # 注释行、按出现顺序去重 */
export function parseSourceLines(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/\r?\n/)) {
    const line = part.trim()
    if (!line || line.startsWith('#') || seen.has(line)) continue
    seen.add(line)
    out.push(line)
  }
  return out
}

/** 最多同时 limit 个并发，避免批量预检或检查更新一下子打满上游 */
export async function eachLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items]
  await Promise.all(
    Array.from({ length: Math.min(limit, queue.length) }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await fn(item)
    }),
  )
}
