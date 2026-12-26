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

/** 保存时报告冲突。运行时跳过失效项，插件升级新增的原生命令始终优先。 */
export function checkAliases({ registry, snapshot, commandPrefixes }: AliasContext, owner: string, value: unknown, preview?: Manifest) {
  const prefixes = effectiveCommandPrefixes(snapshot, commandPrefixes)
  const rows = aliasRows(value)
  const aliases: CommandAlias[] = []
  const taken = new Set<string>()
  const native: string[] = []
  const targets = new Set<string>()
  let error = ''
  if (value !== null && (!Array.isArray(value) || rows.length !== value.length)) error = '指令别名格式错误'
  for (const entry of registry.all()) {
    const manifest = preview?.name === entry.manifest.name ? preview : entry.manifest
    const commands = Array.isArray(manifest.commands) ? manifest.commands : []
    for (const cmd of commands) {
      if (typeof cmd?.name !== 'string') continue
      if (manifest.name === owner) targets.add(cmd.name)
      native.push(commandKey(cmd.name))
      if (Array.isArray(cmd.aliases)) {
        for (const a of cmd.aliases) if (typeof a === 'string') native.push(commandKey(a))
      }
    }
    if (manifest.name !== owner) {
      for (const r of aliasRows(snapshot.plugins[manifest.name]?.commandAliases)) {
        if (commands.some((cmd) => cmd?.name === r.command)) taken.add(commandKey(r.alias))
      }
    }
  }
  for (const row of rows) {
    const alias = row.alias.trim().replace(/\s+/g, ' ')
    const key = commandKey(alias)
    const args = row.args?.trim()
    if (!alias || alias.startsWith('/')) error ||= '请填写不带 / 的指令别名'
    // 例如同时支持 ! 和 !x 时，! + xping 会被解析成 !x + ping。
    else if (prefixes.some((p) => matchingPrefixes(p + alias, prefixes)[0] !== p)) error ||= `「${alias}」与命令前缀冲突`
    else if (!targets.has(row.command)) error ||= `找不到原指令「${row.command}」`
    // 例如「help 天气」也不能占用，否则最长匹配会截走原本传给 help 的参数。
    else if (taken.has(key) || native.some((name) => key === name || key.startsWith(name + ' '))) {
      error ||= `「${alias}」与已有指令或别名冲突`
    } else {
      taken.add(key)
      aliases.push({ alias, command: row.command, ...(args ? { args } : {}) })
    }
  }
  return { aliases, error }
}

/** 只预览当前有效、替换一份清单后才失效的规则。新原生命令也可能占用其他插件的别名。 */
export function invalidatedAliases(context: AliasContext, preview: Manifest) {
  const affected: Array<{ plugin: string; alias: string; command: string }> = []
  for (const { manifest: { name } } of context.registry.all()) {
    const before = aliasesFor(context, name)
    if (!before.length) continue
    const after = checkAliases(context, name, context.snapshot.plugins[name]?.commandAliases, preview).aliases
    for (const { alias, command } of before) {
      if (!after.some((row) => row.alias === alias && row.command === command)) affected.push({ plugin: name, alias, command })
    }
  }
  return affected
}

// 按快照缓存，懒加载预筛、实际分发和帮助目录使用同一份结果。
const cache = new WeakMap<Snapshot, { registry: PluginRegistry; defaults: readonly string[]; byPlugin: Map<string, CommandAlias[]> }>()
const none: readonly CommandAlias[] = []

export function aliasesFor(context: AliasContext, name: string): readonly CommandAlias[] {
  const { registry, snapshot, commandPrefixes: defaults } = context
  const value = snapshot.plugins[name]?.commandAliases
  if (!Array.isArray(value) || !value.length) return none
  let entry = cache.get(snapshot)
  if (entry?.registry !== registry || entry.defaults !== defaults) {
    entry = { registry, defaults, byPlugin: new Map() }
    cache.set(snapshot, entry)
  }
  let aliases = entry.byPlugin.get(name)
  if (!aliases) {
    aliases = checkAliases(context, name, value).aliases
    entry.byPlugin.set(name, aliases)
  }
  return aliases
}
