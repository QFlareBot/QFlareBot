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
const MAX_FOOTER_BYTES = 300
const OVERVIEW_DESC_MAX_CHARS = 60
const DETAIL_DESC_MAX_CHARS = 240
const DETAIL_USAGE_MAX_CHARS = 120
const NOT_FOUND_QUERY_MAX_CHARS = 64

const encoder = new TextEncoder()
const byteLength = (text: string): number => encoder.encode(text).length
const joinParts = (parts: readonly string[]): string => parts.filter(Boolean).join('\n\n')

/** 折叠换行（含 CR/LF 与 Unicode 行分隔符）并压缩多余空白，防止破坏列表或逃逸行内代码 */
const singleLine = (text: string): string =>
  text.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()

/** 按 Unicode 码点规范化并截断，避免劈开代理对/emoji */
function cleanText(text: string | undefined, maxChars?: number): string {
  if (!text) return ''
  const s = singleLine(text)
  if (!s || maxChars === undefined) return s
  if (maxChars <= 0) return ''
  const chars = Array.from(s)
  return chars.length <= maxChars ? s : `${chars.slice(0, maxChars - 1).join('')}…`
}

/** 转义 Markdown 行内语法字符，以及行首或整行触发列表/Setext 标题/分隔线的 - / + / = */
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

/** 安全的行内代码包裹，折叠换行并兼容内容本身出现反引号的情况 */
function inlineCode(text: string): string {
  const safe = text.replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ')
  const maxTicks = Math.max(0, ...(safe.match(/`+/g) ?? []).map((m) => m.length))
  const fence = '`'.repeat(maxTicks + 1)
  const padded = safe.startsWith('`') || safe.endsWith('`') ? ` ${safe} ` : safe
  return `${fence}${padded}${fence}`
}

const fmtText = (text: string, md: boolean): string => (md ? escapeMarkdown(text) : text)
const fmtCode = (text: string, md: boolean): string => (md ? inlineCode(text) : text)

/** 在格式化前按码点裁剪原文，确保格式化后不超 UTF-8 字节上限且不破坏转义/围栏 */
function fitText(raw: string, maxBytes: number, format: (s: string) => string = (s) => s): string {
  if (maxBytes <= 0 || !raw) return ''
  const full = format(raw)
  if (byteLength(full) <= maxBytes) return full
  const chars = Array.from(raw)
  let lo = 1
  let hi = chars.length - 1
  let best = ''
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const candidate = format(`${chars.slice(0, mid).join('')}…`)
    if (byteLength(candidate) <= maxBytes) {
      best = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

/** 兜底保护：极端输入下按完整行截断，保证最终消息 <= MAX_MESSAGE_BYTES 且 Markdown 闭合 */
function clampMessage(content: string, fallback = '内容过长，无法完整显示。'): string {
  if (byteLength(content) <= MAX_MESSAGE_BYTES) return content
  const kept: string[] = []
  for (const line of content.split('\n')) {
    if (byteLength([...kept, line, '…'].join('\n')) > MAX_MESSAGE_BYTES) break
    kept.push(line)
  }
  return kept.length > 0 ? `${kept.join('\n')}\n…` : fallback
}

function reply(content: string, markdown: boolean): OutgoingMessage {
  const safe = clampMessage(content)
  return markdown ? { markdown: { content: safe } } : safe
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
        const md = session.scene === 'group' || session.scene === 'c2c'
        const query = argText.trim()

        if (!query) return renderOverview(catalog.plugins, 1, prefix, md)

        if (stripLeadingPrefix(query, catalog.prefixes).hadPrefix) {
          const cmds = findCommands(catalog.commands, query, catalog.prefixes)
          return cmds.length > 0
            ? renderCommandDetails(cmds, prefix, md)
            : renderNotFound(query, prefix, md)
        }

        const plugin = findPlugin(catalog.plugins, query)
        const commands = findCommands(catalog.commands, query, catalog.prefixes)
        if (plugin) {
          const others = commands.filter((c) => c.plugin !== plugin.plugin)
          return renderPluginDetail(plugin, 1, prefix, md, others, query)
        }
        if (commands.length > 0) return renderCommandDetails(commands, prefix, md)

        // 未命中任何插件或指令时，再按页码翻页，避免遮挡数字命名的插件或指令
        const page = parsePositivePage(query)
        if (page !== null) return renderOverview(catalog.plugins, page, prefix, md, query)

        const pluginPage = parsePluginPageQuery(query)
        const pagedPlugin = pluginPage && findPlugin(catalog.plugins, pluginPage.pluginQuery)
        if (pluginPage && pagedPlugin) {
          const others = findCommands(catalog.commands, pluginPage.pluginQuery, catalog.prefixes)
            .filter((c) => c.plugin !== pagedPlugin.plugin)
          return renderPluginDetail(
            pagedPlugin, pluginPage.page, prefix, md, others, pluginPage.pluginQuery, query,
          )
        }

        return renderNotFound(query, prefix, md)
      },
    },
  },
})

const parsePositivePage = (text: string): number | null =>
  /^[1-9]\d{0,3}$/.test(text) ? Number(text) : null

function parsePluginPageQuery(query: string): { pluginQuery: string; page: number } | null {
  const match = /^(.+?)[ \t]+([1-9]\d{0,3})$/.exec(query)
  const pluginQuery = match?.[1]?.trim()
  return match && pluginQuery ? { pluginQuery, page: Number(match[2]) } : null
}

function findPlugin(
  plugins: readonly PluginCommandCatalog[],
  query: string,
): PluginCommandCatalog | undefined {
  const lower = singleLine(query).toLowerCase()
  if (!lower) return undefined
  return (
    plugins.find((p) => singleLine(p.plugin).toLowerCase() === lower) ??
    plugins.find((p) => singleLine(p.displayName).toLowerCase() === lower)
  )
}

function stripLeadingPrefix(query: string, prefixes: readonly string[]) {
  for (const prefix of prefixes.filter(Boolean).sort((a, b) => b.length - a.length)) {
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

function formatPluginTitle(
  plugin: string,
  displayName: string,
  md: boolean,
  opts: { bold?: boolean; bracket?: boolean; continuation?: boolean; maxBytes?: number } = {},
): string {
  const safeId = singleLine(plugin)
  const safeName = singleLine(displayName)
  const maxBytes = opts.maxBytes ?? 200
  const suffix = opts.continuation ? '（续）' : ''
  const wrap = (name: string, id?: string) => {
    const head = opts.bold && md ? `**${escapeMarkdown(name)}**` : fmtText(name, md)
    const body = `${head}${id && id !== name ? `（${fmtText(id, md)}）` : ''}${suffix}`
    return opts.bracket && !md ? `【${body}】` : body
  }
  const full = wrap(safeName, safeId)
  return byteLength(full) <= maxBytes ? full : fitText(safeName, maxBytes, (s) => wrap(s))
}

function formatCommandLine(
  cmd: CommandCatalogEntry,
  prefix: string,
  md: boolean,
  owner?: string,
  maxBytes = 400,
): string {
  const fullName = `${prefix}${singleLine(cmd.name)}`
  const badge = PERMISSION_BADGE[cmd.permission] ? ` ${PERMISSION_BADGE[cmd.permission]}` : ''
  const desc = cleanText(cmd.description, OVERVIEW_DESC_MAX_CHARS)
  const head = `- ${fmtCode(fullName, md)}${badge}${owner ? ` · ${owner}` : ''}`
  const full = desc ? `${head} — ${fmtText(desc, md)}` : head
  if (byteLength(full) <= maxBytes) return full
  if (desc) {
    const trimmed = fitText(desc, maxBytes, (s) => `${head} — ${fmtText(s, md)}`)
    if (trimmed) return trimmed
  }
  return byteLength(head) <= maxBytes
    ? head
    : fitText(fullName, maxBytes, (s) => `- ${fmtCode(s, md)}`)
}

function formatCommandBlock(
  cmd: CommandCatalogEntry,
  prefix: string,
  md: boolean,
  includePlugin: boolean,
  maxBytes: number,
): string {
  const fullName = `${prefix}${singleLine(cmd.name)}`
  const badge = PERMISSION_BADGE[cmd.permission] ? ` ${PERMISSION_BADGE[cmd.permission]}` : ''
  const bullet = md ? '- ' : '  '
  const desc = cleanText(cmd.description, DETAIL_DESC_MAX_CHARS)
  const lines = [
    includePlugin
      ? `${fmtCode(fullName, md)}${badge}`
      : `${fmtCode(fullName, md)}${badge}${desc ? ` — ${fmtText(desc, md)}` : ''}`,
  ]
  if (includePlugin) {
    const owner = formatPluginTitle(cmd.plugin, cmd.pluginDisplayName, md)
    if (owner) lines.push(`${bullet}所属插件：${owner}`)
    if (desc) lines.push(`${bullet}说明：${fmtText(desc, md)}`)
  }
  const aliases = cmd.aliases.map(singleLine).filter(Boolean)
  if (aliases.length > 0) {
    lines.push(`${bullet}别名：${aliases.map((a) => fmtCode(`${prefix}${a}`, md)).join('、')}`)
  }
  const usage = cleanText(cmd.usage, DETAIL_USAGE_MAX_CHARS)
  if (usage) lines.push(`${bullet}用法：${fmtCode(usage, md)}`)
  lines.push(`${bullet}权限：${PERMISSION_LABEL[cmd.permission]}`)
  if (cmd.scenes?.length) {
    lines.push(`${bullet}场景：${cmd.scenes.map((s) => SCENE_LABEL[s] ?? s).join('、')}`)
  }
  if (cmd.bare) lines.push(`${bullet}触发：支持不带前缀直接触发`)
  const block = lines.join('\n')
  return byteLength(block) <= maxBytes
    ? block
    : formatCommandLine(cmd, prefix, md, undefined, maxBytes)
}

function packWithOmit(
  items: readonly string[],
  sep: string,
  maxBytes: number,
  omitLabel: (omitted: number, kept: number) => string,
): string[] {
  const reserve = byteLength(sep) + byteLength(omitLabel(items.length, 1))
  const kept: string[] = []
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    if (!item) continue
    const next = [...kept, item].join(sep)
    if (byteLength(next) + (i + 1 < items.length ? reserve : 0) > maxBytes) break
    kept.push(item)
  }
  const omitted = items.length - kept.length
  if (omitted > 0) {
    const label = omitLabel(omitted, kept.length)
    if (byteLength([...kept, label].join(sep)) <= maxBytes) kept.push(label)
  }
  return kept
}

function formatOtherCommandsSection(
  commands: readonly CommandCatalogEntry[],
  query: string,
  prefix: string,
  md: boolean,
  maxBytes: number,
): string {
  const heading = md ? '**其他插件中的同名指令**' : '【其他插件中的同名指令】'
  const availAfterHeading = maxBytes - byteLength(heading) - 1
  if (availAfterHeading < 0) return ''
  const q = cleanText(query, NOT_FOUND_QUERY_MAX_CHARS)
  const rawHint = prefix && q ? `发送 ${fmtCode(`${prefix}helps ${prefix}${q}`, md)} 查看指令详情` : ''
  const hint = rawHint && byteLength(rawHint) <= Math.floor(availAfterHeading / 2) ? rawHint : ''
  const budget = Math.max(0, availAfterHeading - (hint ? byteLength(hint) + 1 : 0))
  const lineMax = Math.min(300, Math.max(0, commands.length > 1 ? budget - 40 : budget))
  const lines = commands.map((cmd) => {
    const owner = formatPluginTitle(cmd.plugin, cmd.pluginDisplayName, md, { maxBytes: 120 })
    return formatCommandLine(cmd, prefix, md, owner, lineMax)
  })
  const packed = packWithOmit(lines, '\n', budget, (n, kept) =>
    kept > 0 ? `… 其余 ${n} 条同名指令已省略` : `… 共 ${n} 条同名指令已省略`,
  )
  return [heading, ...packed, ...(hint ? [hint] : [])].join('\n')
}

function chunkLinesWithHeading(
  lines: readonly string[],
  heading: string,
  contHeading: string,
  budget: number,
): string[] {
  const chunks: string[] = []
  let cur: string[] = []
  for (const line of lines) {
    const next = cur.length === 0 ? [heading, line].filter(Boolean) : [...cur, line]
    if (cur.length > 0 && byteLength(next.join('\n')) > budget) {
      chunks.push(cur.join('\n'))
      cur = [contHeading, line].filter(Boolean)
    } else {
      cur = next
    }
  }
  if (cur.length > 0) chunks.push(cur.join('\n'))
  return chunks
}

function paginateBlocks(
  blocks: readonly string[],
  opts: {
    firstHeader: string
    contHeader: string
    singleFooter?: string
    pageCmd: (nextPage: number) => string
    footerExtra?: string
    md: boolean
  },
): string[] {
  const single = joinParts([opts.firstHeader, ...blocks, opts.singleFooter ?? ''])
  if (byteLength(single) <= MAX_MESSAGE_BYTES) return [single]

  const buildNav = (page: number, total: number) => {
    const target = opts.pageCmd(page < total ? page + 1 : 1)
    const action = page < total ? '查看下一页' : '返回首页'
    const nav = `（第 ${page}/${total} 页，发送 ${fmtCode(target, opts.md)} ${action}）`
    return opts.footerExtra ? `${nav}\n${opts.footerExtra}` : nav
  }
  const sampleBytes = byteLength(buildNav(1, 2)) + 16
  const useFullFooter = sampleBytes <= MAX_FOOTER_BYTES
  const footerReserve = useFullFooter ? sampleBytes : 32

  const pages: string[][] = []
  let current: string[] = []
  for (const block of blocks) {
    if (!block) continue
    const header = pages.length === 0 ? opts.firstHeader : opts.contHeader
    const budget = MAX_MESSAGE_BYTES - byteLength(header) - footerReserve - (header ? 4 : 2)
    if (current.length > 0 && byteLength(joinParts([...current, block])) > budget) {
      pages.push(current)
      current = [block]
    } else {
      current.push(block)
    }
  }
  if (current.length > 0) pages.push(current)

  if (pages.length <= 1) {
    const body = joinParts([opts.firstHeader, ...(pages[0] ?? [])])
    const withFooter = joinParts([body, opts.singleFooter ?? ''])
    return [byteLength(withFooter) <= MAX_MESSAGE_BYTES ? withFooter : clampMessage(body)]
  }

  return pages.map((sections, i) => {
    const page = i + 1
    const header = i === 0 ? opts.firstHeader : opts.contHeader
    const body = joinParts([header, ...sections])
    const full = useFullFooter ? joinParts([body, buildNav(page, pages.length)]) : ''
    if (full && byteLength(full) <= MAX_MESSAGE_BYTES) return full
    const short = joinParts([body, `（第 ${page}/${pages.length} 页）`])
    return byteLength(short) <= MAX_MESSAGE_BYTES ? short : clampMessage(body)
  })
}

function renderPagedBlocks(
  blocks: readonly string[],
  page: number,
  opts: Parameters<typeof paginateBlocks>[1] & { rawQuery: string; prefix: string },
): OutgoingMessage {
  const pages = paginateBlocks(blocks, opts)
  if (page >= 1 && page <= pages.length) return reply(pages[page - 1]!, opts.md)
  if (pages.length <= 1) return renderNotFound(opts.rawQuery, opts.prefix, opts.md)
  const full = `页码 ${page} 超出范围（共 ${pages.length} 页），发送 ${fmtCode(opts.pageCmd(1), opts.md)} 查看首页。`
  const short = `页码 ${page} 超出范围（共 ${pages.length} 页）。`
  return reply(byteLength(full) <= MAX_MESSAGE_BYTES ? full : short, opts.md)
}

function renderOverview(
  plugins: readonly PluginCommandCatalog[],
  page: number,
  prefix: string,
  md: boolean,
  rawQuery?: string,
): OutgoingMessage {
  if (plugins.length === 0) {
    return page === 1
      ? reply('当前会话没有可用的指令。', md)
      : renderNotFound(rawQuery ?? String(page), prefix, md)
  }

  const header = md ? '**可用指令**' : '可用指令'
  const rawHint = `发送 ${fmtCode(`${prefix}helps <插件名或指令名>`, md)} 查看详细用法`
  const hint = byteLength(rawHint) <= 180 ? rawHint : ''
  const chunkBudget = MAX_MESSAGE_BYTES - byteLength(header) - MAX_FOOTER_BYTES - 4
  const splitLimit =
    plugins.length === 1
      ? MAX_MESSAGE_BYTES - byteLength(header) - (hint ? byteLength(hint) + 2 : 0) - 2
      : chunkBudget

  const blocks = plugins.flatMap((plugin) => {
    const heading = formatPluginTitle(plugin.plugin, plugin.displayName, md, { bold: true, bracket: true })
    const contHeading = formatPluginTitle(plugin.plugin, plugin.displayName, md, {
      bold: true, bracket: true, continuation: true,
    })
    const lines = plugin.commands.map((cmd) => formatCommandLine(cmd, prefix, md)).filter(Boolean)
    if (lines.length === 0) return heading ? [heading] : []
    const whole = [heading, ...lines].filter(Boolean).join('\n')
    return byteLength(whole) <= splitLimit
      ? [whole]
      : chunkLinesWithHeading(lines, heading, contHeading, chunkBudget)
  })

  return renderPagedBlocks(blocks, page, {
    firstHeader: header,
    contHeader: header,
    singleFooter: hint,
    pageCmd: (p) => `${prefix}helps ${p}`,
    footerExtra: hint,
    rawQuery: rawQuery ?? String(page),
    prefix,
    md,
  })
}

function renderPluginDetail(
  plugin: PluginCommandCatalog,
  page: number,
  prefix: string,
  md: boolean,
  otherCommands: readonly CommandCatalogEntry[],
  query: string,
  rawQuery?: string,
): OutgoingMessage {
  const heading = formatPluginTitle(plugin.plugin, plugin.displayName, md, { bold: true })
  const contHeader = formatPluginTitle(plugin.plugin, plugin.displayName, md, { bold: true, continuation: true })
  const rawDesc = cleanText(plugin.description, DETAIL_DESC_MAX_CHARS)
  const desc = rawDesc ? fitText(rawDesc, 360, (s) => fmtText(s, md)) : ''
  const firstHeader = [heading, desc].filter(Boolean).join('\n')

  const maxHeaderBytes = Math.max(byteLength(firstHeader), byteLength(contHeader))
  const blockBudget =
    plugin.commands.length + (otherCommands.length > 0 ? 1 : 0) <= 1
      ? MAX_MESSAGE_BYTES - byteLength(firstHeader) - (firstHeader ? 2 : 0)
      : MAX_MESSAGE_BYTES - maxHeaderBytes - MAX_FOOTER_BYTES - 4

  const blocks = plugin.commands
    .map((cmd) => formatCommandBlock(cmd, prefix, md, false, blockBudget))
    .filter(Boolean)
  if (otherCommands.length > 0) {
    const other = formatOtherCommandsSection(otherCommands, query, prefix, md, blockBudget)
    if (other) blocks.push(other)
  }

  const pluginId = singleLine(plugin.plugin)
  return renderPagedBlocks(blocks, page, {
    firstHeader,
    contHeader,
    pageCmd: (p) => `${prefix}helps ${pluginId} ${p}`,
    rawQuery: rawQuery ?? query,
    prefix,
    md,
  })
}

function renderCommandDetails(
  commands: readonly CommandCatalogEntry[],
  prefix: string,
  md: boolean,
): OutgoingMessage {
  const cap = commands.length > 1 ? MAX_MESSAGE_BYTES - 48 : MAX_MESSAGE_BYTES
  const blocks = commands.map((cmd) => formatCommandBlock(cmd, prefix, md, true, cap))
  const kept = packWithOmit(blocks, '\n\n', MAX_MESSAGE_BYTES, (n) => `… 其余 ${n} 条同名指令已省略`)
  return reply(kept.join('\n\n'), md)
}

function renderNotFound(query: string, prefix: string, md: boolean): OutgoingMessage {
  const q = cleanText(query, NOT_FOUND_QUERY_MAX_CHARS)
  const head = md
    ? `未找到与 ${inlineCode(q)} 匹配的插件或指令`
    : `未找到与「${q}」匹配的插件或指令`
  const full = `${head}，发送 ${fmtCode(`${prefix}helps`, md)} 查看全部可用指令。`
  if (byteLength(full) <= MAX_MESSAGE_BYTES) return reply(full, md)
  const short = `${head}。`
  return reply(byteLength(short) <= MAX_MESSAGE_BYTES ? short : '未找到匹配的插件或指令。', md)
}
