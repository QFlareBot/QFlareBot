import type { Snapshot } from './types.js'

/** 快照覆盖运行时默认值。旧整包快照可能有非字符串，保留显式空前缀。 */
export function effectiveCommandPrefixes(snapshot: Snapshot, defaults: readonly string[]): string[] {
  const prefixes = Array.isArray(snapshot.commandPrefixes) ? snapshot.commandPrefixes : defaults
  return prefixes.filter((p) => typeof p === 'string')
}

/** 命令解析与别名校验都优先匹配最长前缀。 */
export function matchingPrefixes(content: string, prefixes: readonly string[]): string[] {
  return prefixes.filter((p) => content.startsWith(p)).sort((a, b) => b.length - a.length)
}
