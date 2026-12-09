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
const OVERVIEW_HEADING_MAX_BYTES = 240
const OVERVIEW_HINT_MAX_BYTES = 180
const OVERVIEW_FOOTER_MAX_BYTES = 360
const DETAIL_HEADING_MAX_BYTES = 200
const DETAIL_DESC_MAX_BYTES = 480
const DETAIL_FOOTER_MAX_BYTES = 360
const PLUGIN_LABEL_MAX_BYTES = 200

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
  if (maxBytes <= 0) return ''
  if (byteLength(format(raw)) <= maxBytes) return raw
  const chars = Array.from(raw)
  let lo = 0
  let hi = chars.length - 1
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

/**
 * 转义插件名、描述中的 Markdown 语法字符：
 * - 行内语法字符全局转义；
 * - 列表 / Setext 标题 / 分隔线触发符（- / + / =）仅在行首或整行仅由其组成时转义，
 *   避免误伤行内的常规标识、参数与表达式（如 my-plugin、a=1、c++）。
 */
function escapeMarkdown(text: string): string {
  return text
    .replace(/[\\`*_~[\]()#>|<]/g, '\\$&')
    .replace(/^([ \t]*)((?:[-+=][ \t]*)+)$/gm, (_, indent: string, rest: string) =>
      `${indent}${rest.replace(/[-+=]/g, '\\$&')}`,
    )
    .replace(/^([ \t]*)([-+=]+)/gm, (_, indent: string, marks: string) =>
      `${indent}${marks.replace(/./g, '\\$&')}`,
    )
}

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

function formatPluginLabel(
  plugin: string,
  displayName: string,
  markdown: boolean,
  maxBytes: number,
): string {
  const full = pluginLabel(plugin, displayName, markdown)
  if (byteLength(full) <= maxBytes) return full
  const safeDisplay = normalizeSingleLine(displayName)
  const fitted = fitFormattedText(safeDisplay, maxBytes, (s) => pluginLabel(s, s, markdown))
  if (!fitted) return ''
  const candidate = pluginLabel(fitted, fitted, markdown)
  return byteLength(candidate) <= maxBytes ? candidate : ''
}

function formatBoundedHeading(
  plugin: PluginCommandCatalog,
  continuation: boolean,
  maxBytes: number,
  build: (displayName: string, pluginId: string, suffix: string) => string,
): string {
  const suffix = continuation ? '（续）' : ''
  const safePlugin = normalizeSingleLine(plugin.plugin)
  const safeDisplay = normalizeSingleLine(plugin.displayName)
  const full = build(safeDisplay, safePlugin, suffix)
  if (byteLength(full) <= maxBytes) return full
  const fittedDisplay = fitFormattedText(safeDisplay, maxBytes, (s) => build(s, s, suffix))
  if (!fittedDisplay) return ''
  const candidate = build(fittedDisplay, fittedDisplay, suffix)
  return byteLength(candidate) <= maxBytes ? candidate : ''
}

function formatOverviewHeading(
  plugin: PluginCommandCatalog,
  markdown: boolean,
  continuation: boolean,
  maxBytes: number,
): string {
  return formatBoundedHeading(plugin, continuation, maxBytes, (displayName, pluginId, suffix) =>
    markdown
      ? `${pluginHeading(pluginId, displayName, true)}${suffix}`
      : `【${pluginHeading(pluginId, displayName, false)}${suffix}】`,
  )
}

function formatDetailHeading(
  plugin: PluginCommandCatalog,
  markdown: boolean,
  continuation: boolean,
  maxBytes: number,
): string {
  return formatBoundedHeading(
    plugin,
    continuation,
    maxBytes,
    (displayName, pluginId, suffix) => `${pluginHeading(pluginId, displayName, markdown)}${suffix}`,
  )
}

function formatOverviewCommandLine(
  cmd: CommandCatalogEntry,
  prefix: string,
  markdown: boolean,
  maxBytes: number,
): string {
  if (maxBytes <= 0) return ''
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
    const fittedDesc = fitFormattedText(rawDesc, maxBytes, (descStr) => build(fullName, descStr))
    if (fittedDesc) {
      line = build(fullName, fittedDesc)
      if (byteLength(line) <= maxBytes) return line
    }
    line = build(fullName, '')
    if (byteLength(line) <= maxBytes) return line
  }

  const fittedName = fitFormattedText(fullName, maxBytes, (nameStr) => build(nameStr, ''))
  if (fittedName) {
    line = build(fittedName, '')
    if (byteLength(line) <= maxBytes) return line
  }

  const bareBuild = (nameStr: string) => `- ${formatName(nameStr)}`
  const fittedBare = fitFormattedText(fullName, maxBytes, bareBuild)
  if (fittedBare) {
    line = bareBuild(fittedBare)
    if (byteLength(line) <= maxBytes) return line
  }

  return ''
}

function overviewHint(prefix: string, markdown: boolean): string {
  const hintCmd = `${prefix}helps <插件名或指令名>`
  const full = markdown
    ? `发送 ${inlineCode(hintCmd)} 查看详细用法`
    : `发送 ${hintCmd} 查看详细用法`
  return byteLength(full) <= OVERVIEW_HINT_MAX_BYTES ? full : ''
}

const shortPageFooter = (page: number, totalPages: number): string =>
  `（第 ${page}/${totalPages} 页）`

function selectBoundedFooter(
  full: string,
  page: number,
  totalPages: number,
  maxBytes: number,
): string {
  if (maxBytes <= 0) return ''
  if (byteLength(full) <= maxBytes) return full
  const short = shortPageFooter(page, totalPages)
  if (byteLength(short) <= maxBytes) return short
  const compact = `(${page}/${totalPages})`
  return byteLength(compact) <= maxBytes ? compact : ''
}

function estimateMaxFooterBytes(
  buildFull: (page: number, totalPages: number) => string,
  footerMaxBytes: number,
): number {
  const shortMax = Math.max(
    byteLength(shortPageFooter(9998, 9999)),
    byteLength(shortPageFooter(9999, 9999)),
  )
  // 用最短页码 (1/2, 2/2) 判断完整页脚是否可能命中：只有连最短页码都超限时，
  // 所有页才都会回退到短页脚，避免高页码跃迁回退导致低估实际首页页脚字节数。
  const minFull = Math.min(byteLength(buildFull(1, 2)), byteLength(buildFull(2, 2)))
  if (minFull > footerMaxBytes) return shortMax
  const maxRawFull = Math.max(
    byteLength(buildFull(9998, 9999)),
    byteLength(buildFull(9999, 9999)),
  )
  return Math.max(Math.min(maxRawFull, footerMaxBytes), shortMax)
}

function buildOverviewFooterFull(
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
  const hint = overviewHint(prefix, markdown)
  return hint ? `${nav}\n${hint}` : nav
}

function overviewPageFooter(
  page: number,
  totalPages: number,
  prefix: string,
  markdown: boolean,
  maxBytes = OVERVIEW_FOOTER_MAX_BYTES,
): string {
  const full = buildOverviewFooterFull(page, totalPages, prefix, markdown)
  return selectBoundedFooter(full, page, totalPages, Math.min(OVERVIEW_FOOTER_MAX_BYTES, maxBytes))
}

function buildOverviewPages(
  plugins: readonly PluginCommandCatalog[],
  prefix: string,
  markdown: boolean,
): string[] {
  if (plugins.length === 0) return []

  const header = markdown ? '**可用指令**' : '可用指令'
  const singleFooter = overviewHint(prefix, markdown)
  const singleFooterReserve = singleFooter ? byteLength(singleFooter) + 2 : 0
  const singleBodyBudget = Math.max(
    0,
    MAX_MESSAGE_BYTES - byteLength(header) - singleFooterReserve - 2,
  )

  const singleSections: string[] = []
  let fitsSingle = true
  for (const plugin of plugins) {
    const heading = formatOverviewHeading(
      plugin,
      markdown,
      false,
      Math.min(OVERVIEW_HEADING_MAX_BYTES, Math.floor(singleBodyBudget / 2)),
    )
    const lines = heading ? [heading] : []
    const maxLineBytes = Math.max(0, singleBodyBudget - byteLength(heading) - (heading ? 1 : 0))
    for (const cmd of plugin.commands) {
      const line = formatOverviewCommandLine(cmd, prefix, markdown, maxLineBytes)
      if (line) lines.push(line)
    }
    if (lines.length > 0) singleSections.push(lines.join('\n'))
    if (byteLength(singleSections.join('\n\n')) > singleBodyBudget) {
      fitsSingle = false
      break
    }
  }

  if (fitsSingle) {
    const parts = [header, ...singleSections, ...(singleFooter ? [singleFooter] : [])]
    const singlePage = parts.join('\n\n')
    if (byteLength(singlePage) <= MAX_MESSAGE_BYTES) {
      return [singlePage]
    }
  }

  const maxFooterBytes = estimateMaxFooterBytes(
    (page, totalPages) => buildOverviewFooterFull(page, totalPages, prefix, markdown),
    OVERVIEW_FOOTER_MAX_BYTES,
  )
  const bodyBudget = Math.max(0, MAX_MESSAGE_BYTES - byteLength(header) - maxFooterBytes - 4)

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
    const headingLimit = Math.min(OVERVIEW_HEADING_MAX_BYTES, Math.floor(bodyBudget / 2))
    const heading = formatOverviewHeading(plugin, markdown, false, headingLimit)
    const contHeading = formatOverviewHeading(plugin, markdown, true, headingLimit)
    const maxHeadingBytes = Math.max(byteLength(heading), byteLength(contHeading))
    const maxLineBytes = Math.max(0, bodyBudget - maxHeadingBytes - (maxHeadingBytes > 0 ? 1 : 0))
    const cmdLines = plugin.commands
      .map((cmd) => formatOverviewCommandLine(cmd, prefix, markdown, maxLineBytes))
      .filter(Boolean)
    const wholeLines = [...(heading ? [heading] : []), ...cmdLines]
    if (wholeLines.length === 0) continue
    const wholeSection = wholeLines.join('\n')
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
      const headingOverhead = secHeading ? headingBytes + 1 : 0
      const firstLineBytes = byteLength(cmdLines[idx]!)
      const activeSep = currentPage.length > 0 ? 2 : 0
      if (currentPage.length > 0 && currentBytes + activeSep + headingOverhead + firstLineBytes > bodyBudget) {
        flushPage()
      }

      const startSep = currentPage.length > 0 ? 2 : 0
      const chunkLines = secHeading ? [secHeading, cmdLines[idx]!] : [cmdLines[idx]!]
      let chunkBytes = headingOverhead + firstLineBytes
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
  if (totalPages === 0) return [header]
  if (totalPages === 1) {
    const withHint = [header, ...pageBodies[0]!, ...(singleFooter ? [singleFooter] : [])].join('\n\n')
    if (byteLength(withHint) <= MAX_MESSAGE_BYTES) return [withHint]
    return [[header, ...pageBodies[0]!].join('\n\n')]
  }
  return pageBodies.map((sections, index) => {
    const pagePrefix = [header, ...sections].join('\n\n')
    const maxFooterForPage = Math.min(
      OVERVIEW_FOOTER_MAX_BYTES,
      Math.max(0, MAX_MESSAGE_BYTES - byteLength(pagePrefix) - 2),
    )
    const footer = overviewPageFooter(index + 1, totalPages, prefix, markdown, maxFooterForPage)
    if (!footer) return pagePrefix
    const rendered = `${pagePrefix}\n\n${footer}`
    return byteLength(rendered) <= MAX_MESSAGE_BYTES ? rendered : pagePrefix
  })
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
  const msg = markdown
    ? `页码 ${page} 超出范围（共 ${pages.length} 页），发送 ${inlineCode(firstPageCmd)} 查看首页。`
    : `页码 ${page} 超出范围（共 ${pages.length} 页），发送 ${firstPageCmd} 查看首页。`
  return reply(
    byteLength(msg) <= MAX_MESSAGE_BYTES ? msg : `页码 ${page} 超出范围（共 ${pages.length} 页）。`,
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
    const ownerLabel = formatPluginLabel(
      cmd.plugin,
      cmd.pluginDisplayName,
      markdown,
      PLUGIN_LABEL_MAX_BYTES,
    )
    if (ownerLabel) {
      lines.push(`${bullet}所属插件：${ownerLabel}`)
    }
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

  block = build(30, 0, 0)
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
  const headingBytes = byteLength(heading)
  if (maxBytes < headingBytes) return ''

  const rawQuery = truncateChars(normalizeSingleLine(query), NOT_FOUND_QUERY_MAX_CHARS)
  const buildHint = (q: string) => {
    const detailCmd = `${prefix}helps ${prefix}${q}`
    return markdown
      ? `发送 ${inlineCode(detailCmd)} 查看指令详情`
      : `发送 ${detailCmd} 查看指令详情`
  }

  let hint = ''
  if (prefix && rawQuery) {
    const availAfterHeading = maxBytes - headingBytes - 1
    // 预留大部分预算给命令列表与省略提示，防止超长查询挤占条目空间
    const hintCap = Math.min(availAfterHeading, Math.max(0, Math.floor(availAfterHeading * 0.45)))
    if (byteLength(buildHint(rawQuery)) <= hintCap) {
      hint = buildHint(rawQuery)
    } else {
      const fittedQuery = fitFormattedText(rawQuery, hintCap, buildHint)
      if (fittedQuery) {
        const candidateHint = buildHint(fittedQuery)
        if (byteLength(candidateHint) <= hintCap) {
          hint = candidateHint
        }
      }
    }
  }

  const lines = [heading]
  let currentBytes = headingBytes
  let hintReserve = hint ? 1 + byteLength(hint) : 0
  const omitTextOf = (omittedCount: number) => `… 其余 ${omittedCount} 条同名指令已省略`

  let shown = 0
  for (let i = 0; i < otherCommands.length; i += 1) {
    const cmd = otherCommands[i]!
    const remainingAfter = otherCommands.length - (i + 1)
    const extraReserve = remainingAfter > 0 ? 1 + byteLength(omitTextOf(remainingAfter)) : 0

    const full = `${prefix}${normalizeSingleLine(cmd.name)}`
    const formattedName = markdown ? inlineCode(full) : full
    const badge = PERMISSION_BADGE[cmd.permission]
    const owner = formatPluginLabel(cmd.plugin, cmd.pluginDisplayName, markdown, PLUGIN_LABEL_MAX_BYTES)
    const ownerPart = owner ? ` · ${owner}` : ''
    const rawDesc = cleanText(cmd.description, OVERVIEW_DESC_MAX_CHARS)
    const desc = rawDesc ? ` — ${markdown ? escapeMarkdown(rawDesc) : rawDesc}` : ''
    const rawLine = `- ${formattedName}${badge ? ` ${badge}` : ''}${ownerPart}${desc}`

    const formatCandidate = (cap: number) =>
      cap <= 0
        ? ''
        : byteLength(rawLine) <= cap
          ? rawLine
          : formatOverviewCommandLine(cmd, prefix, markdown, cap)

    const availForLine = maxBytes - currentBytes - 1 - hintReserve - extraReserve
    let line = formatCandidate(
      shown === 0 ? availForLine : Math.max(0, maxBytes - headingBytes - 1 - hintReserve),
    )

    // 首条指令在保留末尾提示行时放不下：优先舍弃提示行，尽量保证至少展示一条同名指令
    if (
      shown === 0 &&
      hint &&
      (!line || currentBytes + 1 + byteLength(line) + hintReserve + extraReserve > maxBytes)
    ) {
      hint = ''
      hintReserve = 0
      line = formatCandidate(maxBytes - currentBytes - 1 - extraReserve)
    }

    if (!line) break
    const nextBytes = currentBytes + 1 + byteLength(line)
    if (nextBytes + hintReserve + extraReserve > maxBytes) {
      break
    }
    lines.push(line)
    currentBytes = nextBytes
    shown += 1
  }

  const omitted = otherCommands.length - shown
  if (omitted > 0) {
    const omitLine = shown > 0 ? omitTextOf(omitted) : `… 共 ${omitted} 条同名指令已省略`
    const omitBytes = 1 + byteLength(omitLine)
    if (currentBytes + omitBytes + hintReserve <= maxBytes) {
      lines.push(omitLine)
      currentBytes += omitBytes
    } else if (hint && currentBytes + omitBytes <= maxBytes) {
      hint = ''
      hintReserve = 0
      lines.push(omitLine)
      currentBytes += omitBytes
    }
  }

  if (hint && currentBytes + 1 + byteLength(hint) <= maxBytes) {
    lines.push(hint)
  }
  return lines.join('\n')
}

function buildPluginDetailFooterFull(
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

function pluginDetailFooter(
  pluginId: string,
  page: number,
  totalPages: number,
  prefix: string,
  markdown: boolean,
  maxBytes = DETAIL_FOOTER_MAX_BYTES,
): string {
  const full = buildPluginDetailFooterFull(pluginId, page, totalPages, prefix, markdown)
  return selectBoundedFooter(full, page, totalPages, Math.min(DETAIL_FOOTER_MAX_BYTES, maxBytes))
}

function buildPluginDetailPages(
  plugin: PluginCommandCatalog,
  prefix: string,
  markdown: boolean,
  otherCommands: readonly CommandCatalogEntry[],
  query: string,
): string[] {
  const heading = formatDetailHeading(plugin, markdown, false, DETAIL_HEADING_MAX_BYTES)
  const contHeader = formatDetailHeading(plugin, markdown, true, DETAIL_HEADING_MAX_BYTES)
  const maxFooterBytes = estimateMaxFooterBytes(
    (page, totalPages) =>
      buildPluginDetailFooterFull(plugin.plugin, page, totalPages, prefix, markdown),
    DETAIL_FOOTER_MAX_BYTES,
  )

  const headerLines = heading ? [heading] : []
  const rawPluginDesc = cleanText(plugin.description, DETAIL_DESC_MAX_CHARS)
  if (rawPluginDesc) {
    const descMaxBytes = Math.min(
      DETAIL_DESC_MAX_BYTES,
      Math.max(0, MAX_MESSAGE_BYTES - byteLength(heading) - maxFooterBytes - 400),
    )
    const formatDesc = (text: string) => (markdown ? escapeMarkdown(text) : text)
    const fittedDesc = fitFormattedText(rawPluginDesc, descMaxBytes, formatDesc)
    if (fittedDesc) {
      headerLines.push(formatDesc(fittedDesc))
    }
  }
  const firstHeader = headerLines.join('\n')

  const singlePageBodyBudget = Math.max(
    0,
    MAX_MESSAGE_BYTES - byteLength(firstHeader) - (firstHeader ? 2 : 0),
  )
  const firstBodyBudget = Math.max(
    0,
    MAX_MESSAGE_BYTES - byteLength(firstHeader) - maxFooterBytes - (firstHeader ? 4 : 2),
  )
  const contBodyBudget = Math.max(
    0,
    MAX_MESSAGE_BYTES - byteLength(contHeader) - maxFooterBytes - (contHeader ? 4 : 2),
  )
  const expectedSections = plugin.commands.length + (otherCommands.length > 0 ? 1 : 0)
  const sectionBudget =
    expectedSections <= 1 ? singlePageBodyBudget : Math.min(firstBodyBudget, contBodyBudget)

  const sections = plugin.commands
    .map((cmd) => formatPluginCommandBlock(cmd, prefix, markdown, sectionBudget))
    .filter(Boolean)
  if (otherCommands.length > 0) {
    const otherSection = formatOtherCommandsSection(
      otherCommands,
      query,
      prefix,
      markdown,
      sectionBudget,
    )
    if (otherSection) sections.push(otherSection)
  }

  const singleParts = [...(firstHeader ? [firstHeader] : []), ...sections]
  const singlePage = singleParts.join('\n\n')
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
  if (totalPages <= 1) {
    // 单页绝不附加「第 1/1 页」页脚；极端情况下单块已按 singlePageBodyBudget 裁剪
    const onlyBody = pageBodies[0] ?? []
    const fallback = [...(firstHeader ? [firstHeader] : []), ...onlyBody].join('\n\n')
    if (byteLength(fallback) <= MAX_MESSAGE_BYTES) return [fallback]
    return [firstHeader]
  }

  return pageBodies.map((body, index) => {
    const pageHeader = index === 0 ? firstHeader : contHeader
    const pagePrefix = [...(pageHeader ? [pageHeader] : []), ...body].join('\n\n')
    const sepBytes = pagePrefix ? 2 : 0
    const maxFooterForPage = Math.min(
      DETAIL_FOOTER_MAX_BYTES,
      Math.max(0, MAX_MESSAGE_BYTES - byteLength(pagePrefix) - sepBytes),
    )
    const footer = pluginDetailFooter(
      plugin.plugin,
      index + 1,
      totalPages,
      prefix,
      markdown,
      maxFooterForPage,
    )
    if (!footer) return pagePrefix
    const rendered = pagePrefix ? `${pagePrefix}\n\n${footer}` : footer
    return byteLength(rendered) <= MAX_MESSAGE_BYTES ? rendered : pagePrefix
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
  const msg = markdown
    ? `页码 ${page} 超出范围（共 ${pages.length} 页），发送 ${inlineCode(firstPageCmd)} 查看首页。`
    : `页码 ${page} 超出范围（共 ${pages.length} 页），发送 ${firstPageCmd} 查看首页。`
  return reply(
    byteLength(msg) <= MAX_MESSAGE_BYTES ? msg : `页码 ${page} 超出范围（共 ${pages.length} 页）。`,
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
    if (!block) continue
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
  const rawQuery = truncateChars(normalizeSingleLine(query), NOT_FOUND_QUERY_MAX_CHARS)
  const helpsCmd = `${prefix}helps`
  const buildWithHelps = (q: string) =>
    markdown
      ? `未找到与 ${inlineCode(q)} 匹配的插件或指令，发送 ${inlineCode(helpsCmd)} 查看全部可用指令。`
      : `未找到与「${q}」匹配的插件或指令，发送 ${helpsCmd} 查看全部可用指令。`

  const full = buildWithHelps(rawQuery)
  if (byteLength(full) <= MAX_MESSAGE_BYTES) {
    return reply(full, markdown)
  }

  const fitted = fitFormattedText(rawQuery, MAX_MESSAGE_BYTES, buildWithHelps)
  if (fitted) {
    const candidate = buildWithHelps(fitted)
    if (byteLength(candidate) <= MAX_MESSAGE_BYTES) {
      return reply(candidate, markdown)
    }
  }

  const buildShort = (q: string) =>
    markdown
      ? `未找到与 ${inlineCode(q)} 匹配的插件或指令。`
      : `未找到与「${q}」匹配的插件或指令。`
  const fittedShort = fitFormattedText(rawQuery, MAX_MESSAGE_BYTES, buildShort)
  if (fittedShort) {
    const shortMsg = buildShort(fittedShort)
    if (byteLength(shortMsg) <= MAX_MESSAGE_BYTES) {
      return reply(shortMsg, markdown)
    }
  }

  return reply('未找到匹配的插件或指令。', markdown)
}
