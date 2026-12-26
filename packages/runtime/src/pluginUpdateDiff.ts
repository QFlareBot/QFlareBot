import { commandKey, type Manifest } from '@qqbot/sdk'
import { invalidatedAliases } from './commandAliases.js'
import { isPlainObject } from './configSchema.js'
import type { AdminDeps } from './admin.js'
import type { Snapshot } from './types.js'

/** 含路径符号的真实键用括号标明，避免把 ["auth.key"] 和 auth.key 合并。 */
function fieldPath(path: string, key: string): string {
  if (!key || /[.[\]*]/.test(key)) return path + '[' + JSON.stringify(key) + ']'
  return path ? path + '.' + key : key
}

/** 只比较声明为必填的字段路径，不返回 schema、配置值或默认值。 */
function requiredPaths(schema: unknown): Set<string> {
  const paths = new Set<string>()
  const pending = [{ schema, path: '' }]
  while (pending.length) {
    const { schema: node, path } = pending.pop()!
    if (!isPlainObject(node)) continue
    if (Array.isArray(node.required)) {
      for (const key of node.required) if (typeof key === 'string') paths.add(fieldPath(path, key))
    }
    if (isPlainObject(node.properties)) {
      for (const [key, child] of Object.entries(node.properties)) pending.push({ schema: child, path: fieldPath(path, key) })
    }
    if (isPlainObject(node.items)) pending.push({ schema: node.items, path: path + '[]' })
    if (isPlainObject(node.additionalProperties)) pending.push({ schema: node.additionalProperties, path: path ? path + '.*' : '*' })
  }
  return paths
}

/** 检查更新时尚未做安装校验，缺少可靠的对照就不推测指令被删除。 */
function commandNames(manifest: Manifest | null) {
  if (!Array.isArray(manifest?.commands) || !manifest.commands.every((c) => typeof c?.name === 'string')) return null
  return new Map(manifest.commands.map(({ name }) => [commandKey(name), name]))
}

export function pluginUpdateDiff(previous: Manifest | null, next: Manifest, snapshot: Snapshot, deps: AdminDeps) {
  const before = commandNames(previous)
  const after = commandNames(next)
  if (!previous || !before || !after) return undefined
  const required = requiredPaths(previous.configSchema)
  return {
    addedCommands: [...after].filter(([key]) => !before.has(key)).map(([, name]) => name),
    removedCommands: [...before].filter(([key]) => !after.has(key)).map(([, name]) => name),
    addedRequiredConfig: [...requiredPaths(next.configSchema)].filter((path) => !required.has(path)),
    invalidatedAliases: invalidatedAliases({ registry: deps.registry, snapshot, commandPrefixes: deps.options.commandPrefixes }, next),
  }
}
