import {
  CORE_COMMANDS_SERVICE,
  commandKey,
  definePlugin,
  type CommandCatalogEntry,
  type CoreCommandsService,
  type OutgoingMessage,
  type PermissionTier,
  type PluginCommandCatalog,
  type Scene,
} from '@qqbot/sdk'

const PERMISSION_BADGE: Partial<Record<PermissionTier, string>> = {
  group_admin: '[群管]',
  bot_admin: '[超管]',
}

const PERMISSION_LABEL: Record<PermissionTier, string> = {
  member: '所有成员',
  group_admin: '群主/群管理员',
  bot_admin: 'Bot 管理员',
}

const SCENE_LABEL: Record<Scene, string> = {
  group: '群聊',
  c2c: '单聊',
  guild: '频道',
  guild_dm: '频道私聊',
  unknown: '其他',
}

/** 插件名、描述、用户输入都可能带 markdown 符号 */
const escapeMarkdown = (text: string) => text.replace(/[\\`*_~[\]()#>|<]/g, '\\$&')

/** 安全的行内代码包裹，兼容内容里本身出现反引号的情况 */
function inlineCode(text: string): string {
  const matches = text.match(/`+/g)
  const fence = '`'.repeat((matches ? Math.max(...matches.map((m) => m.length)) : 0) + 1)
  const padded = text.startsWith('`') || text.endsWith('`') ? ` ${text} ` : text
  return `${fence}${padded}${fence}`
}

/**
 * 内置的指令帮助插件：通过框架内置服务 `core.commands` 汇总当前会话可用的全部指令，
 * 自动按插件启用状态、群范围、场景和用户权限过滤。
 * 主命令命名为 `helps`，刻意避开 Agent / 第三方插件常用的 `/help`。
 */
export default definePlugin({
  name: 'help',
  displayName: '指令帮助',
  description: '查看当前会话可用的全部指令，按插件分组并自动按权限与群范围过滤',
  apiVersion: 7,
  depends: { [CORE_COMMANDS_SERVICE]: '*' },
  commands: {
    helps: {
      aliases: ['指令', '命令'],
      description: '查看当前可用指令列表或指令详情',
      usage: '/helps [插件名或指令名]',
      handler({ session, ctx, argText }) {
        const catalog = ctx.service<CoreCommandsService>(CORE_COMMANDS_SERVICE).list()
        const prefix = catalog.prefixes[0] ?? ''
        // 群聊、单聊的原生 markdown 对所有机器人开放；频道与频道私聊需单独开通，统一发纯文本
        const useMarkdown = session.scene === 'group' || session.scene === 'c2c'
        const query = argText.trim()

        if (!query) {
          return renderOverview(catalog.plugins, prefix, useMarkdown)
        }

        const plugin = findPlugin(catalog.plugins, query)
        if (plugin) {
          return renderPluginDetail(plugin, prefix, useMarkdown)
        }

        const commands = findCommands(catalog.commands, query, catalog.prefixes)
        if (commands.length > 0) {
          return renderCommandDetails(commands, prefix, useMarkdown)
        }

        return renderNotFound(query, prefix, useMarkdown)
      },
    },
  },
})

function reply(content: string, markdown: boolean): OutgoingMessage {
  return markdown ? { markdown: { content } } : content
}

function findPlugin(plugins: readonly PluginCommandCatalog[], query: string): PluginCommandCatalog | undefined {
  const lower = query.toLowerCase()
  return (
    plugins.find((p) => p.plugin.toLowerCase() === lower) ??
    plugins.find((p) => p.displayName.toLowerCase() === lower)
  )
}

function stripLeadingPrefix(query: string, prefixes: readonly string[]): string {
  const sorted = [...prefixes].filter((p) => p.length > 0).sort((a, b) => b.length - a.length)
  for (const prefix of sorted) {
    if (!query.startsWith(prefix)) continue
    const rest = query.slice(prefix.length).trim()
    if (rest) return rest
  }
  return query
}

function findCommands(
  commands: readonly CommandCatalogEntry[],
  query: string,
  prefixes: readonly string[],
): CommandCatalogEntry[] {
  const target = commandKey(stripLeadingPrefix(query, prefixes))
  if (!target) return []
  return commands.filter(
    (cmd) => commandKey(cmd.name) === target || cmd.aliases.some((alias) => commandKey(alias) === target),
  )
}

function pluginHeading(plugin: string, displayName: string, markdown: boolean): string {
  if (markdown) {
    const title = `**${escapeMarkdown(displayName)}**`
    return displayName !== plugin ? `${title}（${escapeMarkdown(plugin)}）` : title
  }
  return displayName !== plugin ? `${displayName}（${plugin}）` : displayName
}

function pluginLabel(plugin: string, displayName: string, markdown: boolean): string {
  const safeDisplay = markdown ? escapeMarkdown(displayName) : displayName
  const safePlugin = markdown ? escapeMarkdown(plugin) : plugin
  return displayName !== plugin ? `${safeDisplay}（${safePlugin}）` : safeDisplay
}

function renderOverview(
  plugins: readonly PluginCommandCatalog[],
  prefix: string,
  markdown: boolean,
): OutgoingMessage {
  if (plugins.length === 0) {
    return reply('当前会话没有可用的指令。', markdown)
  }

  const sections: string[] = [markdown ? '**可用指令**' : '可用指令']
  for (const plugin of plugins) {
    const heading = markdown
      ? pluginHeading(plugin.plugin, plugin.displayName, true)
      : `【${pluginHeading(plugin.plugin, plugin.displayName, false)}】`
    const lines = [heading]
    for (const cmd of plugin.commands) {
      const name = `${prefix}${cmd.name}`
      const formattedName = markdown ? inlineCode(name) : name
      const badge = PERMISSION_BADGE[cmd.permission]
      const oneLineDesc = cmd.description?.trim().replace(/\s*\n+\s*/g, ' ')
      const desc = oneLineDesc ? ` — ${markdown ? escapeMarkdown(oneLineDesc) : oneLineDesc}` : ''
      lines.push(`- ${formattedName}${badge ? ` ${badge}` : ''}${desc}`)
    }
    sections.push(lines.join('\n'))
  }

  const hintCmd = `${prefix}helps <插件名或指令名>`
  sections.push(
    markdown ? `发送 ${inlineCode(hintCmd)} 查看详细用法` : `发送 ${hintCmd} 查看详细用法`,
  )
  return reply(sections.join('\n\n'), markdown)
}

function renderCommandMetaLines(
  cmd: CommandCatalogEntry,
  prefix: string,
  markdown: boolean,
  options: { includePlugin?: boolean; includeDescription?: boolean },
): string[] {
  const lines: string[] = []
  const bullet = markdown ? '- ' : '  '
  if (options.includePlugin) {
    lines.push(`${bullet}所属插件：${pluginLabel(cmd.plugin, cmd.pluginDisplayName, markdown)}`)
  }
  if (options.includeDescription && cmd.description?.trim()) {
    const desc = cmd.description.trim()
    lines.push(`${bullet}说明：${markdown ? escapeMarkdown(desc) : desc}`)
  }
  if (cmd.aliases.length > 0) {
    const aliases = cmd.aliases
      .map((alias) => {
        const full = `${prefix}${alias}`
        return markdown ? inlineCode(full) : full
      })
      .join('、')
    lines.push(`${bullet}别名：${aliases}`)
  }
  if (cmd.usage?.trim()) {
    const usage = cmd.usage.trim()
    lines.push(`${bullet}用法：${markdown ? inlineCode(usage) : usage}`)
  }
  lines.push(`${bullet}权限：${PERMISSION_LABEL[cmd.permission]}`)
  if (cmd.scenes && cmd.scenes.length > 0) {
    const scenes = cmd.scenes.map((scene) => SCENE_LABEL[scene] ?? scene).join('、')
    lines.push(`${bullet}场景：${scenes}`)
  }
  if (cmd.bare) {
    lines.push(`${bullet}触发：支持不带前缀直接触发`)
  }
  return lines
}

function renderPluginDetail(
  plugin: PluginCommandCatalog,
  prefix: string,
  markdown: boolean,
): OutgoingMessage {
  const headerLines = [pluginHeading(plugin.plugin, plugin.displayName, markdown)]
  if (plugin.description?.trim()) {
    const desc = plugin.description.trim()
    headerLines.push(markdown ? escapeMarkdown(desc) : desc)
  }
  const sections: string[] = [headerLines.join('\n')]

  for (const cmd of plugin.commands) {
    const full = `${prefix}${cmd.name}`
    const formattedName = markdown ? inlineCode(full) : full
    const badge = PERMISSION_BADGE[cmd.permission]
    const desc = cmd.description?.trim()
    const title = `${formattedName}${badge ? ` ${badge}` : ''}${desc ? ` — ${markdown ? escapeMarkdown(desc) : desc}` : ''}`
    sections.push([title, ...renderCommandMetaLines(cmd, prefix, markdown, {})].join('\n'))
  }
  return reply(sections.join('\n\n'), markdown)
}

function renderCommandDetails(
  commands: readonly CommandCatalogEntry[],
  prefix: string,
  markdown: boolean,
): OutgoingMessage {
  const sections = commands.map((cmd) => {
    const full = `${prefix}${cmd.name}`
    const formattedName = markdown ? inlineCode(full) : full
    const badge = PERMISSION_BADGE[cmd.permission]
    const title = `${formattedName}${badge ? ` ${badge}` : ''}`
    return [
      title,
      ...renderCommandMetaLines(cmd, prefix, markdown, { includePlugin: true, includeDescription: true }),
    ].join('\n')
  })
  return reply(sections.join('\n\n'), markdown)
}

function renderNotFound(query: string, prefix: string, markdown: boolean): OutgoingMessage {
  const helpsCmd = `${prefix}helps`
  if (markdown) {
    return reply(
      `未找到与 ${inlineCode(query)} 匹配的插件或指令，发送 ${inlineCode(helpsCmd)} 查看全部可用指令。`,
      true,
    )
  }
  return reply(`未找到与「${query}」匹配的插件或指令，发送 ${helpsCmd} 查看全部可用指令。`, false)
}
