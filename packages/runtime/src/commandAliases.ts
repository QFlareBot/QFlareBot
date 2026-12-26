import { commandKey, type Manifest } from '@qqbot/sdk'
import { effectiveCommandPrefixes, matchingPrefixes } from './commandPrefixes.js'
import type { PluginRegistry } from './registry.js'
import type { CommandAlias, Snapshot } from './types.js'

interface AliasContext {
  registry: PluginRegistry
  snapshot: Snapshot
  commandPrefixes: readonly string[]
}

/** 旧整包快照可能未经校验。面板保留已失效的规则，方便升级后改选目标或删除。 */
export function aliasRows(value: unknown): CommandAlias[] {
  if (!Array.isArray(value)) return []
  return value.filter((r) => typeof r?.alias === 'string' && typeof r.command === 'string'
    && (r.args === undefined || typeof r.args === 'string'))
}

/** 同一次预览的所有插件共享这份索引。待更新插件可能只暂存在 D1，还没进线上注册表。 */
function aliasIndex({ registry, snapshot, commandPrefixes }: AliasContext, preview?: Manifest) {
  const manifests = new Map(registry.all().map(({ manifest }) => [manifest.name, manifest]))
  if (preview) manifests.set(preview.name, preview)
  const prefixes = effectiveCommandPrefixes(snapshot, commandPrefixes)
  const native: string[] = []
  const targets = new Map<string, Set<string>>()
  // 同名规则只由自己占用时允许覆盖，多个插件占用时记为 null。
  const owners = new Map<string, string | null>()
  for (const [name, manifest] of manifests) {
    const names = new Set<string>()
    targets.set(name, names)
    const commands = Array.isArray(manifest.commands) ? manifest.commands : []
    for (const cmd of commands) {
      if (typeof cmd?.name !== 'string') continue
      names.add(cmd.name)
      native.push(commandKey(cmd.name))
      if (Array.isArray(cmd.aliases)) {
        for (const a of cmd.aliases) if (typeof a === 'string') native.push(commandKey(a))
      }
    }
    for (const row of aliasRows(snapshot.plugins[name]?.commandAliases)) {
      if (!names.has(row.command)) continue
      const key = commandKey(row.alias)
      if (!owners.has(key)) owners.set(key, name)
      else if (owners.get(key) !== name) owners.set(key, null)
    }
  }
  return { prefixes, native, targets, owners }
}

function checkRows({ prefixes, native, targets, owners }: ReturnType<typeof aliasIndex>, owner: string, value: unknown) {
  const rows = aliasRows(value)
  const commands = targets.get(owner)
  const aliases: CommandAlias[] = []
  const taken = new Set<string>()
  let error = ''
  if (value !== null && (!Array.isArray(value) || rows.length !== value.length)) error = '指令别名格式错误'
  for (const row of rows) {
    const alias = row.alias.trim().replace(/\s+/g, ' ')
    const key = commandKey(alias)
    const args = row.args?.trim()
    const reserved = owners.get(key)
    const takenByOther = reserved !== undefined && reserved !== owner
    if (!alias || alias.startsWith('/')) error ||= '请填写不带 / 的指令别名'
    // 例如同时支持 ! 和 !x 时，! + xping 会被解析成 !x + ping。
    else if (prefixes.some((p) => matchingPrefixes(p + alias, prefixes)[0] !== p)) error ||= `「${alias}」与命令前缀冲突`
    else if (!commands?.has(row.command)) error ||= `找不到原指令「${row.command}」`
    // 例如「help 天气」也不能占用，否则最长匹配会截走原本传给 help 的参数。
    else if (taken.has(key) || takenByOther || native.some((name) => key === name || key.startsWith(name + ' '))) {
      error ||= `「${alias}」与已有指令或别名冲突`
    } else {
      taken.add(key)
      aliases.push({ alias, command: row.command, ...(args ? { args } : {}) })
    }
  }
  return { aliases, error }
}

/** 保存时报告冲突。运行时跳过失效项，插件升级新增的原生命令始终优先。 */
export function checkAliases(context: AliasContext, owner: string, value: unknown) {
  return checkRows(aliasIndex(context), owner, value)
}

/** 只预览当前有效、替换一份清单后才失效的规则。新原生命令也可能占用其他插件的别名。 */
export function invalidatedAliases(context: AliasContext, preview: Manifest) {
  const affected: Array<{ plugin: string; alias: string; command: string }> = []
  let next: ReturnType<typeof aliasIndex> | undefined
  for (const { manifest: { name } } of context.registry.all()) {
    const before = aliasesFor(context, name)
    if (!before.length) continue
    next ??= aliasIndex(context, preview)
    const after = checkRows(next, name, context.snapshot.plugins[name]?.commandAliases).aliases
    const remaining = new Map(after.map(({ alias, command }) => [alias, command]))
    for (const { alias, command } of before) {
      if (remaining.get(alias) !== command) affected.push({ plugin: name, alias, command })
    }
  }
  return affected
}

// 按快照缓存，懒加载预筛、实际分发和帮助目录使用同一份结果。
const cache = new WeakMap<Snapshot, {
  registry: PluginRegistry
  defaults: readonly string[]
  index: ReturnType<typeof aliasIndex>
  byPlugin: Map<string, CommandAlias[]>
}>()
const none: readonly CommandAlias[] = []

export function aliasesFor(context: AliasContext, name: string): readonly CommandAlias[] {
  const { registry, snapshot, commandPrefixes: defaults } = context
  const value = snapshot.plugins[name]?.commandAliases
  if (!Array.isArray(value) || !value.length) return none
  let entry = cache.get(snapshot)
  if (entry?.registry !== registry || entry.defaults !== defaults) {
    entry = { registry, defaults, index: aliasIndex(context), byPlugin: new Map() }
    cache.set(snapshot, entry)
  }
  let aliases = entry.byPlugin.get(name)
  if (!aliases) {
    aliases = checkRows(entry.index, name, value).aliases
    entry.byPlugin.set(name, aliases)
  }
  return aliases
}
