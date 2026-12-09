import type { PermissionTier } from './plugin.js'
import type { Scene } from './session.js'

/** 框架保留的命令目录服务，不参与普通插件的同名提供者选择。 */
export const CORE_COMMANDS_SERVICE = 'core.commands' as const
export const COMMAND_CATALOG_CONTRACT_VERSION = 1 as const

/** 命令目录中的单条命令元数据（已按当前会话环境做权限判定） */
export interface CommandCatalogEntry {
  /** 所属插件名 */
  plugin: string
  /** 所属插件展示名（缺省回落为 plugin） */
  pluginDisplayName: string
  /** 主命令名（含子命令，如 `pixiv random`） */
  name: string
  /** 命令别名列表 */
  aliases: string[]
  description?: string
  usage?: string
  /** 是否支持不带前缀、不 @ 机器人直接触发 */
  bare: boolean
  /** 权限门槛层级（未声明时归一为 `member`） */
  permission: PermissionTier
  /** 限定生效的场景；未声明表示全部场景 */
  scenes?: Scene[]
  /** 当前会话发起人是否满足本命令的权限门槛；非事件上下文一律为 true */
  permitted: boolean
}

/** 按插件分组的命令目录条目 */
export interface PluginCommandCatalog {
  plugin: string
  displayName: string
  description?: string
  commands: CommandCatalogEntry[]
}

/** 命令目录快照 */
export interface CommandCatalogSnapshot {
  /** 当前生效的命令前缀列表 */
  prefixes: string[]
  /** 按插件注册顺序分组的命令列表（已过滤掉无可用命令的插件） */
  plugins: PluginCommandCatalog[]
  /** 按插件注册顺序与清单声明顺序展平的命令列表 */
  commands: CommandCatalogEntry[]
}

export interface CommandCatalogListOptions {
  /** 为 true 时保留当前会话权限不足的命令（仍带 `permitted: false`）；默认 false */
  includeUnpermitted?: boolean
}

/** 框架内置的 `core.commands` 服务契约（要求 apiVersion >= 7） */
export interface CoreCommandsService {
  readonly contractVersion: typeof COMMAND_CATALOG_CONTRACT_VERSION
  list(options?: CommandCatalogListOptions): CommandCatalogSnapshot
}
