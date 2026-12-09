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

/** QQ 原生 Markdown 单条消息上限约 2,000 字节；留足余量，保证每页/详情稳定送达 */
const MAX_MESSAGE_BYTES = 1500
const OVERVIEW_DESC_MAX_CHARS = 60
const DETAIL_DESC_MAX_CHARS = 240
const DETAIL_USAGE_MAX_CHARS = 120
const NOT_FOUND_QUERY_MAX_CHARS = 64

const encoder = new TextEncoder()
const byteLength = (text: string): number => encoder.encode(text).length

/** 折叠换行（含 CR/LF 与 Unicode 行分隔符）并压缩多余空白，防止多行文本破坏列表或逃逸行内代码 */
const normalizeSingleLine = (text: string): string =>
  text.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()

/** 按 Unicode 码点截断，避免劈开代理对/emoji */
function truncateChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}…`
}

function cleanText(text: string | undefined, maxChars?: number): string {
  if (!text) return ''
  const single = normalizeSingleLine(text)
  if (!single) return ''
  return maxChars !== undefined ? truncateChars(single, maxChars) : single
}

/**
 * 在格式化（转义 / 行内代码包裹）之前按目标 UTF-8 字节预算二分裁剪原文，
 * 避免直接截断已转义的 Markdown 产生悬挂反斜杠或未闭合反引号。
 */
function fitFormattedText(
  raw: string,
  maxBytes: number,
  format: (text: string) => string,
): string {
  if (byteLength(format(raw)) <= maxBytes) return raw
  const chars = Array.from(raw)
  let lo = 0
  let hi = chars.length
  let best = ''
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const candidate = mid === 0 ? '' : `${chars.slice(0, mid).join('')}…`
    if (byteLength(format(candidate)) <= maxBytes) {
      best = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

/** 插件名、描述、用户输入都可能带 markdown 符号 */
const escapeMarkdown = (text: string): string => text.replace(/[\\`*_~[\]()#>|<]/g, '\\$&')

/** 安全的行内代码包裹，折叠换行并兼容内容里本身出现反引号的情况 */
function inlineCode(text: string): string {
  const safe = text.replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ')
  const matches = safe.match(/`+/g)
  const fence = '`'.repeat((matches ? Math.max(...matches.map((m) => m.length)) : 0) + 1)
  const padded = safe.startsWith('`') || safe.endsWith('`') ? ` ${safe} ` : safe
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
      usage: '/helps [插件名、指令名或页码]',
      handler({ session, ctx, argText }) {
        const catalog = ctx.service<CoreCommandsService>(CORE_COMMANDS_SERVICE).list()
        const prefix = catalog.prefixes[0] ?? ''
        // 群聊、单聊的原生 markdown 对所有机器人开放；频道与频道私聊需单独开通，统一发纯文本
        const useMarkdown = session.scene === 'group' || session.scene === 'c2c'
        const query = argText.trim()

        if (!query) {
          return renderOverviewPage(catalog.plugins, 1, prefix, useMarkdown)
        }

        const stripped = stripLeadingPrefix(query, catalog.prefixes)
        if (stripped.hadPrefix) {
          const commands = findCommands(catalog.commands, query, catalog.prefixes)
          if (commands.length > 0) {
            return renderCommandDetails(commands, prefix, useMarkdown)
          }
          return renderNotFound(query, prefix, useMarkdown)
        }

        const plugin = findPlugin(catalog.plugins, query)
        const commands = findCommands(catalog.commands, query, catalog.prefixes)
        if (plugin) {
          const otherCommands = commands.filter((cmd) => cmd.plugin !== plugin.plugin)
          return renderPluginDetailPage(plugin, 1, prefix, useMarkdown, otherCommands, query)
        }

        if (commands.length > 0) {
          return renderCommandDetails(commands, prefix, useMarkdown)
        }

        // 未命中任何插件或指令时，再按页码翻页，避免遮挡数字命名的插件或指令
        const page = parsePositivePage(query)
        if (page !== null) {
          return renderOverviewPage(catalog.plugins, page, prefix, useMarkdown, query)
        }

        const pluginPage = parsePluginPageQuery(query)
        if (pluginPage) {
          const pagedPlugin = findPlugin(catalog.plugins, pluginPage.pluginQuery)
          if (pagedPlugin) {
            const otherCommands = findCommands(
              catalog.commands,
              pluginPage.pluginQuery,
              catalog.prefixes,
            ).filter((cmd) => cmd.plugin !== pagedPlugin.plugin)
            return renderPluginDetailPage(
              pagedPlugin,
              pluginPage.page,
              prefix,
              useMarkdown,
              otherCommands,
              pluginPage.pluginQuery,
              query,
            )
          }
        }

        return renderNotFound(query, prefix, useMarkdown)
      },
    },
  },
})

function reply(content: string, markdown: boolean): OutgoingMessage {
  return markdown ? { markdown: { content } } : content
}

function parsePositivePage(text: string): number | null {
  if (!/^[1-9]\d{0,3}$/.test(text)) return null
  return Number(text)
}

function parsePluginPageQuery(query: string): { pluginQuery: string; page: number } | null {
  const match = /^(.+?)[ \t]+([1-9]\d{0,3})$/.exec(query)
  if (!match) return null
  const pluginQuery = match[1]!.trim()
  if (!pluginQuery) return null
  return { pluginQuery, page: Number(match[2]) }
}

function findPlugin(
  plugins: readonly PluginCommandCatalog[],
  query: string,
): PluginCommandCatalog | undefined {
  const lower = normalizeSingleLine(query).toLowerCase()
  if (!lower) return undefined
  return (
    plugins.find((p) => normalizeSingleLine(p.plugin).toLowerCase() === lower) ??
    plugins.find((p) => normalizeSingleLine(p.displayName).toLowerCase() === lower)
  )
}

function stripLeadingPrefix(
  query: string,
  prefixes: readonly string[],
): { text: string; hadPrefix: boolean } {
  const sorted = [...prefixes].filter((p) => p.length > 0).sort((a, b) => b.length - a.length)
  for (const prefix of sorted) {
    if (!query.startsWith(prefix)) continue
    const rest = query.slice(prefix.length).trim()
    if (rest) return { text: rest, hadPrefix: true }
  }
  return { text: query, hadPrefix: false }
}

function findCommands(
  commands: readonly CommandCatalogEntry[],
  query: string,
  prefixes: readonly string[],
): CommandCatalogEntry[] {
  const target = commandKey(stripLeadingPrefix(query, prefixes).text)
  if (!target) return []
  return commands.filter(
    (cmd) =>
      commandKey(cmd.name) === target ||
      cmd.aliases.some((alias) => commandKey(alias) === target),
  )
}

function pluginHeading(plugin: string, displayName: string, markdown: boolean): string {
  const safePlugin = normalizeSingleLine(plugin)
  const safeDisplay = normalizeSingleLine(displayName)
  if (markdown) {
    const title = `**${escapeMarkdown(safeDisplay)}**`
    return safeDisplay !== safePlugin ? `${title}（${escapeMarkdown(safePlugin)}）` : title
  }
  return safeDisplay !== safePlugin ? `${safeDisplay}（${safePlugin}）` : safeDisplay
}

function pluginLabel(plugin: string, displayName: string, markdown: boolean): string {
  const safePlugin = normalizeSingleLine(plugin)
  const safeDisplay = normalizeSingleLine(displayName)
  const formattedDisplay = markdown ? escapeMarkdown(safeDisplay) : safeDisplay
  const formattedPlugin = markdown ? escapeMarkdown(safePlugin) : safePlugin
  return safeDisplay !== safePlugin ? `${formattedDisplay}（${formattedPlugin}）` : formattedDisplay
}

function formatOverviewHeading(
  plugin: PluginCommandCatalog,
  markdown: boolean,
  continuation: boolean,
  maxBytes: number,
): string {
  const suffix = continuation ? '（续）' : ''
  const build = (displayName: string, pluginId: string) =>
    markdown
      ? `${pluginHeading(pluginId, displayName, true)}${suffix}`
      : `【${pluginHeading(pluginId, displayName, false)}${suffix}】`
  const safePlugin = normalizeSingleLine(plugin.plugin)
  const safeDisplay = normalizeSingleLine(plugin.displayName)
  const full = build(safeDisplay, safePlugin)
  if (byteLength(full) <= maxBytes) return full
  const fittedDisplay = fitFormattedText(safeDisplay, Math.max(24, maxBytes - 16), (s) =>
    build(s, s),
  )
  return build(fittedDisplay, fittedDisplay)
}

function formatOverviewCommandLine(
  cmd: CommandCatalogEntry,
  prefix: string,
  markdown: boolean,
  maxBytes: number,
): string {
  const fullName = `${prefix}${normalizeSingleLine(cmd.name)}`
  const badge = PERMISSION_BADGE[cmd.permission]
  const badgePart = badge ? ` ${badge}` : ''
  const formatName = (value: string) => (markdown ? inlineCode(value) : value)
  const formatDesc = (value: string) => (markdown ? escapeMarkdown(value) : value)
  const rawDesc = cleanText(cmd.description, OVERVIEW_DESC_MAX_CHARS)

  const build = (nameStr: string, descStr: string) => {
    const descPart = descStr ? ` — ${formatDesc(descStr)}` : ''
    return `- ${formatName(nameStr)}${badgePart}${descPart}`
  }

  let line = build(fullName, rawDesc)
  if (byteLength(line) <= maxBytes) return line

  if (rawDesc) {
    const baseNoDesc = build(fullName, '')
    const avail = maxBytes - byteLength(baseNoDesc) - byteLength(' — ')
    if (avail > 6) {
      const fittedDesc = fitFormattedText(rawDesc, avail, formatDesc)
      line = build(fullName, fittedDesc)
      if (byteLength(line) <= maxBytes) return line
    }
    line = baseNoDesc
    if (byteLength(line) <= maxBytes) return line
  }

  const wrapperBytes = byteLength(build('', ''))
  const nameAvail = Math.max(8, maxBytes - wrapperBytes)
  const fittedName = fitFormattedText(fullName, nameAvail, formatName)
  return build(fittedName, '')
}

function overviewHint(prefix: string, markdown: boolean): string {
  const hintCmd = `${prefix}helps <插件名或指令名>`
  return markdown ? `发送 ${inlineCode(hintCmd)} 查看详细用法` : `发送 ${hintCmd} 查看详细用法`
}

function overviewPageFooter(
  page: number,
  totalPages: number,
  prefix: string,
  markdown: boolean,
): string {
  const targetCmd = `${prefix}helps ${page < totalPages ? page + 1 : 1}`
  const action = page < totalPages ? '查看下一页' : '返回首页'
  const nav = markdown
    ? `（第 ${page}/${totalPages} 页，发送 ${inlineCode(targetCmd)} ${action}）`
    : `（第 ${page}/${totalPages} 页，发送 ${targetCmd} ${action}）`
  return `${nav}\n${overviewHint(prefix, markdown)}`
}

function buildOverviewPages(
  plugins: readonly PluginCommandCatalog[],
  prefix: string,
  markdown: boolean,
): string[] {
  if (plugins.length === 0) return []

  const header = markdown ? '**可用指令**' : '可用指令'
  const singleFooter = overviewHint(prefix, markdown)
  const singleBodyBudget = Math.max(
    200,
    MAX_MESSAGE_BYTES - byteLength(header) - byteLength(singleFooter) - 4,
  )

  const singleSections: string[] = []
  let fitsSingle = true
  for (const plugin of plugins) {
    const heading = formatOverviewHeading(plugin, markdown, false, Math.floor(singleBodyBudget / 2))
    const lines = [heading]
    const maxLineBytes = Math.max(80, singleBodyBudget - byteLength(heading) - 1)
    for (const cmd of plugin.commands) {
      lines.push(formatOverviewCommandLine(cmd, prefix, markdown, maxLineBytes))
    }
    singleSections.push(lines.join('\n'))
    if (byteLength(singleSections.join('\n\n')) > singleBodyBudget) {
      fitsSingle = false
      break
    }
  }

  if (fitsSingle) {
    const singlePage = [header, ...singleSections, singleFooter].join('\n\n')
    if (byteLength(singlePage) <= MAX_MESSAGE_BYTES) {
      return [singlePage]
    }
  }

  const maxFooterBytes = Math.max(
    byteLength(overviewPageFooter(9998, 9999, prefix, markdown)),
    byteLength(overviewPageFooter(9999, 9999, prefix, markdown)),
  )
  const bodyBudget = Math.max(200, MAX_MESSAGE_BYTES - byteLength(header) - maxFooterBytes - 4)

  const pageBodies: string[][] = []
  let currentPage: string[] = []
  let currentBytes = 0

  const flushPage = () => {
    if (currentPage.length > 0) {
      pageBodies.push(currentPage)
      currentPage = []
      currentBytes = 0
    }
  }

  const pushSection = (section: string) => {
    const sep = currentPage.length > 0 ? 2 : 0
    currentPage.push(section)
    currentBytes += sep + byteLength(section)
  }

  for (const plugin of plugins) {
    const headingLimit = Math.floor(bodyBudget / 2)
    const heading = formatOverviewHeading(plugin, markdown, false, headingLimit)
    const contHeading = formatOverviewHeading(plugin, markdown, true, headingLimit)
    const maxLineBytes = Math.max(
      80,
      bodyBudget - Math.max(byteLength(heading), byteLength(contHeading)) - 1,
    )
    const cmdLines = plugin.commands.map((cmd) =>
      formatOverviewCommandLine(cmd, prefix, markdown, maxLineBytes),
    )
    const wholeSection = [heading, ...cmdLines].join('\n')
    const wholeBytes = byteLength(wholeSection)
    const sepBytes = currentPage.length > 0 ? 2 : 0

    if (currentBytes + sepBytes + wholeBytes <= bodyBudget) {
      pushSection(wholeSection)
      continue
    }

    if (currentPage.length > 0 && wholeBytes <= bodyBudget) {
      flushPage()
      pushSection(wholeSection)
      continue
    }

    // 单个插件命令数过多超过单页预算：按命令边界拆页，并在续页保留插件标题
    let idx = 0
    let continuation = false
    while (idx < cmdLines.length) {
      const secHeading = continuation ? contHeading : heading
      const headingBytes = byteLength(secHeading)
      const firstLineBytes = byteLength(cmdLines[idx]!)
      const activeSep = currentPage.length > 0 ? 2 : 0
      if (currentPage.length > 0 && currentBytes + activeSep + headingBytes + 1 + firstLineBytes > bodyBudget) {
        flushPage()
      }

      const startSep = currentPage.length > 0 ? 2 : 0
      const chunkLines = [secHeading, cmdLines[idx]!]
      let chunkBytes = headingBytes + 1 + firstLineBytes
      idx += 1

      while (idx < cmdLines.length) {
        const nextLine = cmdLines[idx]!
        const nextBytes = 1 + byteLength(nextLine)
        if (currentBytes + startSep + chunkBytes + nextBytes > bodyBudget) break
        chunkLines.push(nextLine)
        chunkBytes += nextBytes
        idx += 1
      }

      pushSection(chunkLines.join('\n'))
      if (idx < cmdLines.length) {
        flushPage()
        continuation = true
      }
    }
  }

  flushPage()

  const totalPages = pageBodies.length
  return pageBodies.map((sections, index) =>
    [header, ...sections, overviewPageFooter(index + 1, totalPages, prefix, markdown)].join('\n\n'),
  )
}

function renderOverviewPage(
  plugins: readonly PluginCommandCatalog[],
  page: number,
  prefix: string,
  markdown: boolean,
  rawQuery?: string,
): OutgoingMessage {
  if (plugins.length === 0) {
    return page === 1
      ? reply('当前会话没有可用的指令。', markdown)
      : renderNotFound(rawQuery ?? String(page), prefix, markdown)
  }

  const pages = buildOverviewPages(plugins, prefix, markdown)
  if (page >= 1 && page <= pages.length) {
    return reply(pages[page - 1]!, markdown)
  }

  if (pages.length === 1) {
    return renderNotFound(rawQuery ?? String(page), prefix, markdown)
  }

  const firstPageCmd = `${prefix}helps 1`
  return reply(
    markdown
      ? `页码 ${page} 超出范围（共 ${pages.length} 页），发送 ${inlineCode(firstPageCmd)} 查看首页。`
      : `页码 ${page} 超出范围（共 ${pages.length} 页），发送 ${firstPageCmd} 查看首页。`,
    markdown,
  )
}

function renderCommandMetaLines(
  cmd: CommandCatalogEntry,
  prefix: string,
  markdown: boolean,
  options: {
    includePlugin?: boolean
    includeDescription?: boolean
    descMaxChars?: number
    usageMaxChars?: number
    maxAliases?: number
  },
): string[] {
  const lines: string[] = []
  const bullet = markdown ? '- ' : '  '
  if (options.includePlugin) {
    lines.push(`${bullet}所属插件：${pluginLabel(cmd.plugin, cmd.pluginDisplayName, markdown)}`)
  }
  const desc = options.includeDescription
    ? cleanText(cmd.description, options.descMaxChars ?? DETAIL_DESC_MAX_CHARS)
    : ''
  if (desc) {
    lines.push(`${bullet}说明：${markdown ? escapeMarkdown(desc) : desc}`)
  }
  const normalizedAliases = cmd.aliases.map((alias) => normalizeSingleLine(alias)).filter(Boolean)
  if (normalizedAliases.length > 0 && options.maxAliases !== 0) {
    const visibleAliases =
      options.maxAliases !== undefined
        ? normalizedAliases.slice(0, options.maxAliases)
        : normalizedAliases
    const formatted = visibleAliases
      .map((alias) => {
        const full = `${prefix}${alias}`
        return markdown ? inlineCode(full) : full
      })
      .join('、')
    const omitted = normalizedAliases.length - visibleAliases.length
    const suffix = omitted > 0 ? ` 等 ${normalizedAliases.length} 个` : ''
    lines.push(`${bullet}别名：${formatted}${suffix}`)
  }
  const usage = cleanText(cmd.usage, options.usageMaxChars ?? DETAIL_USAGE_MAX_CHARS)
  if (usage) {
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

function formatPluginCommandBlock(
  cmd: CommandCatalogEntry,
  prefix: string,
  markdown: boolean,
  maxBytes: number,
): string {
  const full = `${prefix}${normalizeSingleLine(cmd.name)}`
  const formattedName = markdown ? inlineCode(full) : full
  const badge = PERMISSION_BADGE[cmd.permission]

  const build = (descMaxChars: number, usageMaxChars: number, maxAliases?: number) => {
    const desc = cleanText(cmd.description, descMaxChars)
    const title = `${formattedName}${badge ? ` ${badge}` : ''}${desc ? ` — ${markdown ? escapeMarkdown(desc) : desc}` : ''}`
    return [
      title,
      ...renderCommandMetaLines(cmd, prefix, markdown, {
        usageMaxChars,
        ...(maxAliases !== undefined ? { maxAliases } : {}),
      }),
    ].join('\n')
  }

  let block = build(DETAIL_DESC_MAX_CHARS, DETAIL_USAGE_MAX_CHARS)
  if (byteLength(block) <= maxBytes) return block

  block = build(OVERVIEW_DESC_MAX_CHARS, 60, 3)
  if (byteLength(block) <= maxBytes) return block

  block = build(30, 0, 0)
  if (byteLength(block) <= maxBytes) return block

  return formatOverviewCommandLine(cmd, prefix, markdown, maxBytes)
}

function formatCommandDetailBlock(
  cmd: CommandCatalogEntry,
  prefix: string,
  markdown: boolean,
  maxBytes: number,
): string {
  const full = `${prefix}${normalizeSingleLine(cmd.name)}`
  const formattedName = markdown ? inlineCode(full) : full
  const badge = PERMISSION_BADGE[cmd.permission]
  const title = `${formattedName}${badge ? ` ${badge}` : ''}`

  const build = (descMaxChars: number, usageMaxChars: number, maxAliases?: number) =>
    [
      title,
      ...renderCommandMetaLines(cmd, prefix, markdown, {
        includePlugin: true,
        includeDescription: true,
        descMaxChars,
        usageMaxChars,
        ...(maxAliases !== undefined ? { maxAliases } : {}),
      }),
    ].join('\n')

  let block = build(DETAIL_DESC_MAX_CHARS, DETAIL_USAGE_MAX_CHARS)
  if (byteLength(block) <= maxBytes) return block

  block = build(OVERVIEW_DESC_MAX_CHARS, 60, 3)
  if (byteLength(block) <= maxBytes) return block

  return formatOverviewCommandLine(cmd, prefix, markdown, maxBytes)
}

function formatOtherCommandsSection(
  otherCommands: readonly CommandCatalogEntry[],
  query: string,
  prefix: string,
  markdown: boolean,
  maxBytes: number,
): string {
  const heading = markdown ? '**其他插件中的同名指令**' : '【其他插件中的同名指令】'
  const safeQuery = truncateChars(normalizeSingleLine(query), NOT_FOUND_QUERY_MAX_CHARS)
  const detailCmd = prefix ? `${prefix}helps ${prefix}${safeQuery}` : ''
  const hint = detailCmd
    ? markdown
      ? `发送 ${inlineCode(detailCmd)} 查看指令详情`
      : `发送 ${detailCmd} 查看指令详情`
    : ''

  const lines = [heading]
  const hintReserve = hint ? 1 + byteLength(hint) : 0
  const omitReserve = 1 + byteLength(`… 其余 ${otherCommands.length} 条同名指令已省略`)
  const lineBudget = Math.max(80, maxBytes - byteLength(heading) - hintReserve - 1)
  const firstLineBudget = Math.max(
    60,
    maxBytes - byteLength(heading) - hintReserve - (otherCommands.length > 1 ? omitReserve : 0) - 1,
  )

  let shown = 0
  for (const cmd of otherCommands) {
    const full = `${prefix}${normalizeSingleLine(cmd.name)}`
    const formattedName = markdown ? inlineCode(full) : full
    const badge = PERMISSION_BADGE[cmd.permission]
    const owner = pluginLabel(cmd.plugin, cmd.pluginDisplayName, markdown)
    const rawDesc = cleanText(cmd.description, OVERVIEW_DESC_MAX_CHARS)
    const desc = rawDesc ? ` — ${markdown ? escapeMarkdown(rawDesc) : rawDesc}` : ''
    const rawLine = `- ${formattedName}${badge ? ` ${badge}` : ''} · ${owner}${desc}`
    const currentBudget = shown === 0 ? firstLineBudget : lineBudget
    const line =
      byteLength(rawLine) <= currentBudget
        ? rawLine
        : formatOverviewCommandLine(cmd, prefix, markdown, currentBudget)

    const remainingAfter = otherCommands.length - (shown + 1)
    const extraReserve = remainingAfter > 0 ? omitReserve : 0
    const candidate = [...lines, line].join('\n')
    if (shown > 0 && byteLength(candidate) + hintReserve + extraReserve > maxBytes) {
      lines.push(`… 其余 ${otherCommands.length - shown} 条同名指令已省略`)
      break
    }
    lines.push(line)
    shown += 1
  }

  if (hint) lines.push(hint)
  return lines.join('\n')
}

function pluginDetailFooter(
  pluginId: string,
  page: number,
  totalPages: number,
  prefix: string,
  markdown: boolean,
): string {
  const safePlugin = normalizeSingleLine(pluginId)
  const targetCmd = `${prefix}helps ${safePlugin} ${page < totalPages ? page + 1 : 1}`
  const action = page < totalPages ? '查看下一页' : '返回首页'
  return markdown
    ? `（第 ${page}/${totalPages} 页，发送 ${inlineCode(targetCmd)} ${action}）`
    : `（第 ${page}/${totalPages} 页，发送 ${targetCmd} ${action}）`
}

function buildPluginDetailPages(
  plugin: PluginCommandCatalog,
  prefix: string,
  markdown: boolean,
  otherCommands: readonly CommandCatalogEntry[],
  query: string,
): string[] {
  const heading = pluginHeading(plugin.plugin, plugin.displayName, markdown)
  const headerLines = [heading]
  const pluginDesc = cleanText(plugin.description, DETAIL_DESC_MAX_CHARS)
  if (pluginDesc) {
    headerLines.push(markdown ? escapeMarkdown(pluginDesc) : pluginDesc)
  }
  const firstHeader = headerLines.join('\n')
  const contHeader = `${heading}（续）`

  const maxFooterBytes = Math.max(
    byteLength(pluginDetailFooter(plugin.plugin, 9998, 9999, prefix, markdown)),
    byteLength(pluginDetailFooter(plugin.plugin, 9999, 9999, prefix, markdown)),
  )
  const firstBodyBudget = Math.max(
    200,
    MAX_MESSAGE_BYTES - byteLength(firstHeader) - maxFooterBytes - 4,
  )
  const contBodyBudget = Math.max(
    200,
    MAX_MESSAGE_BYTES - byteLength(contHeader) - maxFooterBytes - 4,
  )
  const blockBudget = Math.min(firstBodyBudget, contBodyBudget)

  const sections = plugin.commands.map((cmd) =>
    formatPluginCommandBlock(cmd, prefix, markdown, blockBudget),
  )
  if (otherCommands.length > 0) {
    sections.push(formatOtherCommandsSection(otherCommands, query, prefix, markdown, blockBudget))
  }

  const singlePage = [firstHeader, ...sections].join('\n\n')
  if (byteLength(singlePage) <= MAX_MESSAGE_BYTES) {
    return [singlePage]
  }

  const pageBodies: string[][] = []
  let current: string[] = []
  let currentBytes = 0

  for (const section of sections) {
    const budget = pageBodies.length === 0 ? firstBodyBudget : contBodyBudget
    const sectionBytes = byteLength(section)
    const sepBytes = current.length > 0 ? 2 : 0
    if (current.length > 0 && currentBytes + sepBytes + sectionBytes > budget) {
      pageBodies.push(current)
      current = [section]
      currentBytes = sectionBytes
    } else {
      current.push(section)
      currentBytes += sepBytes + sectionBytes
    }
  }
  if (current.length > 0) pageBodies.push(current)

  const totalPages = pageBodies.length
  return pageBodies.map((body, index) => {
    const pageHeader = index === 0 ? firstHeader : contHeader
    const footer = pluginDetailFooter(plugin.plugin, index + 1, totalPages, prefix, markdown)
    return [pageHeader, ...body, footer].join('\n\n')
  })
}

function renderPluginDetailPage(
  plugin: PluginCommandCatalog,
  page: number,
  prefix: string,
  markdown: boolean,
  otherCommands: readonly CommandCatalogEntry[],
  query: string,
  rawQuery?: string,
): OutgoingMessage {
  const pages = buildPluginDetailPages(plugin, prefix, markdown, otherCommands, query)
  if (page >= 1 && page <= pages.length) {
    return reply(pages[page - 1]!, markdown)
  }

  if (pages.length === 1) {
    return renderNotFound(rawQuery ?? query, prefix, markdown)
  }

  const safePlugin = normalizeSingleLine(plugin.plugin)
  const firstPageCmd = `${prefix}helps ${safePlugin} 1`
  return reply(
    markdown
      ? `页码 ${page} 超出范围（共 ${pages.length} 页），发送 ${inlineCode(firstPageCmd)} 查看首页。`
      : `页码 ${page} 超出范围（共 ${pages.length} 页），发送 ${firstPageCmd} 查看首页。`,
    markdown,
  )
}

function renderCommandDetails(
  commands: readonly CommandCatalogEntry[],
  prefix: string,
  markdown: boolean,
): OutgoingMessage {
  const omitReserve = 2 + byteLength(`… 其余 ${commands.length} 条同名指令已省略`)
  const singleBudget = MAX_MESSAGE_BYTES
  const blocks = commands.map((cmd) =>
    formatCommandDetailBlock(cmd, prefix, markdown, singleBudget),
  )

  const full = blocks.join('\n\n')
  if (byteLength(full) <= MAX_MESSAGE_BYTES) {
    return reply(full, markdown)
  }

  const kept: string[] = []
  let usedBytes = 0
  for (let i = 0; i < commands.length; i += 1) {
    const remainingAfter = commands.length - (i + 1)
    const reserve = remainingAfter > 0 ? omitReserve : 0
    const block =
      i === 0
        ? formatCommandDetailBlock(commands[i]!, prefix, markdown, MAX_MESSAGE_BYTES - reserve)
        : blocks[i]!
    const sep = kept.length > 0 ? 2 : 0
    if (kept.length > 0 && usedBytes + sep + byteLength(block) + reserve > MAX_MESSAGE_BYTES) {
      break
    }
    kept.push(block)
    usedBytes += sep + byteLength(block)
  }

  const omitted = commands.length - kept.length
  if (omitted > 0) {
    kept.push(`… 其余 ${omitted} 条同名指令已省略`)
  }
  return reply(kept.join('\n\n'), markdown)
}

function renderNotFound(query: string, prefix: string, markdown: boolean): OutgoingMessage {
  const safeQuery = truncateChars(normalizeSingleLine(query), NOT_FOUND_QUERY_MAX_CHARS)
  const helpsCmd = `${prefix}helps`
  if (markdown) {
    return reply(
      `未找到与 ${inlineCode(safeQuery)} 匹配的插件或指令，发送 ${inlineCode(helpsCmd)} 查看全部可用指令。`,
      true,
    )
  }
  return reply(
    `未找到与「${safeQuery}」匹配的插件或指令，发送 ${helpsCmd} 查看全部可用指令。`,
    false,
  )
}
