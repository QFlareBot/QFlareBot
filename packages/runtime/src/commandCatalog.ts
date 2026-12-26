import {
  COMMAND_CATALOG_CONTRACT_VERSION,
  meetsPermission,
  type CommandCatalogEntry,
  type CommandCatalogListOptions,
  type CommandCatalogSnapshot,
  type CoreCommandsService,
  type PermissionTier,
  type PluginCommandCatalog,
  type Scene,
  type ToolActor,
} from '@qqbot/sdk'
import { aliasesFor } from './commandAliases.js'
import { effectiveCommandPrefixes } from './commandPrefixes.js'
import { groupAllowed, isEnabled, sceneAllowed } from './dispatcher.js'
import type { PluginRegistry } from './registry.js'
import type { Snapshot } from './types.js'

export interface CommandCatalogOptions {
  registry: PluginRegistry
  snapshot: () => Snapshot
  commandPrefixes: () => readonly string[]
  actor: () => ToolActor | undefined
}

function normalizePermission(tier: PermissionTier | undefined): PermissionTier {
  return tier === 'bot_admin' || tier === 'group_admin' ? tier : 'member'
}

/**
 * 构造框架内置的 `core.commands` 只读命令目录服务。
 * 过滤规则（启用状态、群范围、场景、权限、生效前缀）与 `dispatcher.ts` 共用同一套判断，
 * 避免帮助列表与真实可触发命令之间发生语义漂移。
 */
export function createCommandCatalog(options: CommandCatalogOptions): CoreCommandsService {
  return {
    contractVersion: COMMAND_CATALOG_CONTRACT_VERSION,
    list(listOptions?: CommandCatalogListOptions): CommandCatalogSnapshot {
      const snapshot = options.snapshot()
      const actor = options.actor()
      const includeUnpermitted = listOptions?.includeUnpermitted === true
      const context = { registry: options.registry, snapshot, commandPrefixes: options.commandPrefixes() }
      const prefixes = effectiveCommandPrefixes(snapshot, context.commandPrefixes)

      // 安全模式下 dispatcher 会跳过全部插件，目录须保持一致返回空列表
      if (snapshot.safeMode) {
        return { prefixes, plugins: [], commands: [] }
      }

      const plugins: PluginCommandCatalog[] = []
      const commands: CommandCatalogEntry[] = []

      for (const registered of options.registry.all()) {
        const { manifest } = registered
        const pluginName = manifest.name
        if (!isEnabled(snapshot, pluginName)) continue
        if (actor && !groupAllowed(snapshot, pluginName, actor)) continue

        const manifestCommands = Array.isArray(manifest.commands) ? manifest.commands : []
        if (manifestCommands.length === 0) continue

        const displayName = manifest.displayName?.trim() || pluginName
        const pluginCommands: CommandCatalogEntry[] = []
        const aliases = aliasesFor(context, pluginName)

        for (const cmd of manifestCommands) {
          if (!cmd || typeof cmd.name !== 'string' || !cmd.name.trim()) continue
          const scenes: Scene[] | undefined = Array.isArray(cmd.scenes) ? [...cmd.scenes] : undefined
          if (actor && !sceneAllowed(scenes, actor)) continue

          const permission = normalizePermission(cmd.permission)
          const permitted = actor ? meetsPermission(actor, permission) : true
          if (!includeUnpermitted && !permitted) continue

          const entry: CommandCatalogEntry = {
            plugin: pluginName,
            pluginDisplayName: displayName,
            name: cmd.name,
            aliases: [
              ...(Array.isArray(cmd.aliases) ? cmd.aliases : []),
              ...aliases.filter((a) => a.command === cmd.name).map((a) => a.alias),
            ],
            ...(typeof cmd.description === 'string' ? { description: cmd.description } : {}),
            ...(cmd.usage !== undefined ? { usage: cmd.usage } : {}),
            bare: cmd.bare === true,
            permission,
            ...(scenes !== undefined ? { scenes } : {}),
            permitted,
          }
          pluginCommands.push(entry)
          commands.push(entry)
        }

        if (pluginCommands.length > 0) {
          plugins.push({
            plugin: pluginName,
            displayName,
            ...(manifest.description !== undefined ? { description: manifest.description } : {}),
            commands: pluginCommands,
          })
        }
      }

      return { prefixes, plugins, commands }
    },
  }
}
