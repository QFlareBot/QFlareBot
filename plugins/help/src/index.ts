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
const DETAIL_TRIM_DESC_MAX_CHARS = 80
const DETAIL_TRIM_USAGE_MAX_CHARS = 60
const DETAIL_TRIM_MAX_ALIASES = 3
const NOT_FOUND_QUERY_MAX_CHARS = 64
const SEARCH_PAGE_SIZE = 5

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
      usage: '/helps [插件名、指令名或关键词] [页码]',
      handler({ session, ctx, argText }) {
        const service = ctx.service<CoreCommandsService>(CORE_COMMANDS_SERVICE)
        const catalog = service.list()
        // 保留首选前缀，解析时按最长匹配。消息开头的空白会被运行时去掉。
        const prefixes = catalog.prefixes.filter((p) => p === p.trimStart())
        const prefix = prefixes[0] ?? ''
        prefixes.sort((a, b) => b.length - a.length)
        const command = (text: string) => withPrefix(text, prefixes, prefix)
        const helps = (args = '') => command(args ? `helps ${args}` : 'helps')
        // 只有分页才需要检查重名。预估页脚和实际输出共用同一份集合。
        let names: ReturnType<typeof pageNames> | undefined
        const pageCmd = (page: number, term = '', innerPrefix?: string) => {
          // 无权使用的子命令也参与最长匹配。只用于避让，不加入展示目录。
          names ??= pageNames(service.list({ includeUnpermitted: true }).commands, innerPrefix ? [] : catalog.plugins)
          const start = term ? `${term} ` : ''
          // 每次换一个不同的页码写法，同时避开帮助参数和分派器优先匹配的完整子命令。
          for (let i = 0; i <= names.taken.size; i++) {
            const text = start + (i ? `第${'0'.repeat(i - 1)}${page}页` : page)
            const args = innerPrefix === undefined ? text : withPrefix(text, prefixes, innerPrefix)
            const full = commandKey(`helps ${args}`)
            if (names.taken.has(commandKey(text)) || names.taken.has(full)) continue
            if (innerPrefix === undefined && stripLeadingPrefix(args, prefixes).queryPrefix) return ''
            if (names.children.some((name) => full.startsWith(name + ' '))) return ''
            return helps(args)
          }
          return ''
        }
        // 群聊、单聊的原生 markdown 对所有机器人开放；频道与频道私聊需单独开通，统一发纯文本
        const md = session.scene === 'group' || session.scene === 'c2c'
        const query = argText.trim()
        const opts = { command, md, helps, pageCmd, rawQuery: query }
        if (!query) return renderOverview(catalog.plugins, 1, opts)

        // 先保留完整插件名、指令和别名，再把末尾的数字当页码。
        const { text, queryPrefix } = stripLeadingPrefix(query, prefixes)
        const plugins = queryPrefix ? [] : catalog.plugins
        const plugin = findPlugin(plugins, query)
        if (plugin) return renderPluginDetail(plugin, 1, opts, catalog.commands, query)
        const commands = findCommands(catalog.commands, text)
        if (commands.length) return renderCommandDetails(commands, opts)

        const normalized = singleLine(text)
        const paged = parsePageQuery(normalized, !queryPrefix)
        if (paged && !paged.term) return renderOverview(catalog.plugins, paged.page, opts)
        const term = paged?.term ?? normalized
        const owner = paged && findPlugin(plugins, term)
        if (paged && owner) return renderPluginDetail(owner, paged.page, opts, catalog.commands, term)

        let search = searchCommands(catalog.commands, term, paged?.page)
        // 裸数字可能属于「gpt 4」这样的短语。显式「第4页」不能被相似拼写截走。
        if (paged && search.page > search.total) {
          const phrase = searchCommands(catalog.commands, normalized)
          if (phrase.hasKeywords || (!paged.explicit && phrase.hits.length)) search = phrase
        }
        return renderSearch(search, { ...opts, pageCmd: (p) => pageCmd(p, search.term, queryPrefix) })
      },
    },
  },
})

const parsePositivePage = (text: string): number | null =>
  /^[1-9]\d{0,3}$/.test(text) ? Number(text) : null

function parsePageQuery(query: string, allowOverview: boolean) {
  const split = query.lastIndexOf(' ')
  if (split < 0 && !allowOverview) return null
  const suffix = query.slice(split + 1)
  const explicit = /^第0*([1-9]\d*)页$/.exec(suffix)
  const page = parsePositivePage(explicit?.[1] ?? suffix)
  return page === null ? null : { term: split < 0 ? '' : query.slice(0, split), page, explicit: !!explicit }
}

// 用完整的指令和参数验证前缀。空格仍有歧义时改用最长前缀。
function withPrefix(text: string, prefixes: readonly string[], prefix: string) {
  if (stripLeadingPrefix(prefix + text, prefixes).text === text) return prefix + text
  if (prefix && stripLeadingPrefix(`${prefix} ${text}`, prefixes).text === text) return `${prefix} ${text}`
  return (prefixes[0] ?? '') + text
}

function pageNames(commands: readonly CommandCatalogEntry[], plugins: readonly PluginCommandCatalog[]) {
  const taken = new Set<string>()
  const children: string[] = []
  for (const cmd of commands) {
    for (const name of [cmd.name, ...cmd.aliases]) {
      const key = commandKey(name)
      if (key.startsWith('helps ')) children.push(key)
      else if (cmd.permitted === false) continue
      taken.add(key)
    }
  }
  for (const plugin of plugins) {
    taken.add(commandKey(plugin.plugin))
    taken.add(commandKey(plugin.displayName))
  }
  return { taken, children }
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
  for (const prefix of prefixes) {
    if (!query.startsWith(prefix)) continue
    const text = query.slice(prefix.length).trimStart()
    if (text) return { text, queryPrefix: prefix }
  }
  return { text: query, queryPrefix: '' }
}

function findCommands(commands: readonly CommandCatalogEntry[], query: string): CommandCatalogEntry[] {
  const target = commandKey(query)
  if (!target) return []
  return commands.filter(
    (cmd) =>
      commandKey(cmd.name) === target ||
      cmd.aliases.some((alias) => commandKey(alias) === target),
  )
}

/** 至少三个字才提示拼写相近的指令。去掉相同的前后缀，允许增删改一个字或相邻两字颠倒。 */
function oneTypo(query: string, name: string): boolean {
  if (query.length > 64 || Math.abs(query.length - name.length) > 2) return false
  const a = [...query]
  const b = [...name]
  const n = Math.min(a.length, b.length)
  if (n < 3) return false
  let start = 0
  let end = 0
  while (start < n && a[start] === b[start]) start++
  while (end < n - start && a.at(-1 - end) === b.at(-1 - end)) end++
  if (Math.max(a.length, b.length) - start - end === 1) return true
  return a.length === b.length && n - start - end === 2 && a[start] === b[start + 1] && a[start + 1] === b[start]
}

function searchCommands(commands: readonly CommandCatalogEntry[], term: string, page = 1) {
  const key = commandKey(term)
  const names: CommandCatalogEntry[] = []
  const descriptions: CommandCatalogEntry[] = []
  const similar: CommandCatalogEntry[] = []
  for (const cmd of commands) {
    const keys = [cmd.name, ...cmd.aliases].map(commandKey)
    if (keys.some((k) => k.includes(key))) names.push(cmd)
    else if (cmd.description && commandKey(cmd.description).includes(key)) descriptions.push(cmd)
    else if (keys.some((k) => oneTypo(key, k))) similar.push(cmd)
  }
  const hasKeywords = names.length + descriptions.length > 0
  const hits = hasKeywords ? [...names, ...descriptions] : similar
  return { hits, hasKeywords, term, page, total: Math.ceil(hits.length / SEARCH_PAGE_SIZE) }
}

function renderSearch(search: ReturnType<typeof searchCommands>, opts: PageNavOpts) {
  const { hits, hasKeywords, page, total } = search
  return renderPage(page, total, opts, (bodyBudget) => {
    const { md } = opts
    const title = hasKeywords ? '相关指令' : '你可能想找'
    const heading = md ? `**${title}**` : title
    const start = (page - 1) * SEARCH_PAGE_SIZE
    const visible = hits.slice(start, start + SEARCH_PAGE_SIZE)
    const budget = bodyBudget - byteLength(heading) - 2 - (visible.length - 1)
    const lineBytes = Math.floor(budget / visible.length)
    const lines = visible.map((cmd) => {
      const owner = formatPluginTitle(cmd.plugin, cmd.pluginDisplayName, md, { maxBytes: 120 })
      return formatCommandLine(cmd, opts, owner, lineBytes)
    })
    return joinParts([heading, lines.join('\n')])
  })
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
  { command, md }: HelpOptions,
  owner?: string,
  maxBytes = 400,
): string {
  const fullName = command(singleLine(cmd.name))
  const badge = PERMISSION_BADGE[cmd.permission] ? ` ${PERMISSION_BADGE[cmd.permission]}` : ''
  const desc = cleanText(cmd.description, OVERVIEW_DESC_MAX_CHARS)
  const suffix = `${badge}${owner ? ` · ${owner}` : ''}`
  const head = `- ${fmtCode(fullName, md)}${suffix}`
  const full = desc ? `${head} — ${fmtText(desc, md)}` : head
  if (byteLength(full) <= maxBytes) return full
  if (desc) {
    const trimmed = fitText(desc, maxBytes, (s) => `${head} — ${fmtText(s, md)}`)
    if (trimmed) return trimmed
  }
  if (byteLength(head) <= maxBytes) return head
  if (suffix) {
    const withSuffix = fitText(fullName, maxBytes, (s) => `- ${fmtCode(s, md)}${suffix}`)
    if (withSuffix) return withSuffix
  }
  return fitText(fullName, maxBytes, (s) => `- ${fmtCode(s, md)}`)
}

function formatCommandBlock(
  cmd: CommandCatalogEntry,
  opts: HelpOptions,
  includePlugin: boolean,
  maxBytes: number,
): string {
  const { command, md } = opts
  const fullName = command(singleLine(cmd.name))
  const badge = PERMISSION_BADGE[cmd.permission] ? ` ${PERMISSION_BADGE[cmd.permission]}` : ''
  const bullet = md ? '- ' : '  '
  const owner = includePlugin ? formatPluginTitle(cmd.plugin, cmd.pluginDisplayName, md) : ''
  const aliases = cmd.aliases.map(singleLine).filter(Boolean)

  const render = (descMax: number, usageMax: number, aliasLimit?: number): string => {
    const desc = cleanText(cmd.description, descMax)
    const lines = [
      includePlugin
        ? `${fmtCode(fullName, md)}${badge}`
        : `${fmtCode(fullName, md)}${badge}${desc ? ` — ${fmtText(desc, md)}` : ''}`,
    ]
    if (includePlugin) {
      if (owner) lines.push(`${bullet}所属插件：${owner}`)
      if (desc) lines.push(`${bullet}说明：${fmtText(desc, md)}`)
    }
    if (aliases.length > 0) {
      const capped = aliasLimit !== undefined && aliases.length > aliasLimit
      const shown = capped ? aliases.slice(0, aliasLimit) : aliases
      const tail = capped ? ` 等 ${aliases.length} 个` : ''
      lines.push(`${bullet}别名：${shown.map((a) => fmtCode(command(a), md)).join('、')}${tail}`)
    }
    const usage = cleanText(cmd.usage, usageMax)
    if (usage) lines.push(`${bullet}用法：${fmtCode(usage, md)}`)
    lines.push(`${bullet}权限：${PERMISSION_LABEL[cmd.permission]}`)
    if (cmd.scenes?.length) {
      lines.push(`${bullet}场景：${cmd.scenes.map((s) => SCENE_LABEL[s] ?? s).join('、')}`)
    }
    if (cmd.bare) lines.push(`${bullet}触发：支持不带前缀直接触发`)
    return lines.join('\n')
  }

  const full = render(DETAIL_DESC_MAX_CHARS, DETAIL_USAGE_MAX_CHARS)
  if (byteLength(full) <= maxBytes) return full

  const trimmed = render(DETAIL_TRIM_DESC_MAX_CHARS, DETAIL_TRIM_USAGE_MAX_CHARS, DETAIL_TRIM_MAX_ALIASES)
  if (byteLength(trimmed) <= maxBytes) return trimmed

  const fallbackOwner = includePlugin
    ? formatPluginTitle(cmd.plugin, cmd.pluginDisplayName, md, {
        maxBytes: Math.min(160, Math.max(0, Math.floor(maxBytes / 2))),
      })
    : undefined
  return formatCommandLine(cmd, opts, fallbackOwner || undefined, maxBytes)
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
  opts: HelpOptions,
  maxBytes: number,
): string {
  const { command, md, helps } = opts
  const heading = md ? '**其他插件中的同名指令**' : '【其他插件中的同名指令】'
  const availAfterHeading = maxBytes - byteLength(heading) - 1
  if (availAfterHeading < 0) return ''
  const q = cleanText(query, NOT_FOUND_QUERY_MAX_CHARS)
  const target = command(q)
  const rawHint = q && target !== q ? `发送 ${fmtCode(helps(target), md)} 查看指令详情` : ''
  const hint = rawHint && byteLength(rawHint) <= Math.floor(availAfterHeading / 2) ? rawHint : ''
  const budget = Math.max(0, availAfterHeading - (hint ? byteLength(hint) + 1 : 0))
  const lineMax = Math.min(300, Math.max(0, commands.length > 1 ? budget - 40 : budget))
  const lines = commands.map((cmd) => {
    const owner = formatPluginTitle(cmd.plugin, cmd.pluginDisplayName, md, { maxBytes: 120 })
    return formatCommandLine(cmd, opts, owner, lineMax)
  })
  const packed = packWithOmit(lines, '\n', budget, (n, kept) =>
    kept > 0 ? `… 其余 ${n} 条同名指令已省略` : `… 共 ${n} 条同名指令已省略`,
  )
  return [heading, ...packed, ...(hint ? [hint] : [])].join('\n')
}

type PageBlock = string | { text: string; forceNewPage?: boolean }

interface HelpOptions {
  md: boolean
  rawQuery: string
  command: (name: string) => string
  helps: (args?: string) => string
  pageCmd: (page: number, term?: string) => string
}

interface PageNavOpts extends HelpOptions {
  footerExtra?: string
}

function buildPageNav(page: number, total: number, opts: PageNavOpts): string {
  const target = opts.pageCmd(page < total ? page + 1 : 1)
  if (!target) return `（第 ${page}/${total} 页）`
  const action = page < total ? '查看下一页' : '返回首页'
  const nav = `（第 ${page}/${total} 页，发送 ${fmtCode(target, opts.md)} ${action}）`
  return opts.footerExtra ? `${nav}\n${opts.footerExtra}` : nav
}

function sampleFooterReserve(opts: PageNavOpts): number {
  const sampleBytes = byteLength(buildPageNav(1, 2, opts)) + 16
  return sampleBytes <= MAX_FOOTER_BYTES ? sampleBytes : 32
}

function chunkLinesWithHeading(
  lines: readonly string[],
  heading: string,
  contHeading: string,
  budget: number,
): PageBlock[] {
  const chunks: PageBlock[] = []
  let cur: string[] = []
  for (const line of lines) {
    const next = cur.length === 0 ? [heading, line].filter(Boolean) : [...cur, line]
    if (cur.length > 0 && byteLength(next.join('\n')) > budget) {
      chunks.push({ text: cur.join('\n'), forceNewPage: chunks.length > 0 })
      cur = [contHeading, line].filter(Boolean)
    } else {
      cur = next
    }
  }
  if (cur.length > 0) chunks.push({ text: cur.join('\n'), forceNewPage: chunks.length > 0 })
  return chunks
}

function paginateBlocks(
  blocks: readonly PageBlock[],
  opts: PageNavOpts & {
    firstHeader: string
    contHeader: string
    singleFooter?: string
  },
): string[] {
  const items = blocks
    .map((b) => (typeof b === 'string' ? { text: b, forceNewPage: false } : b))
    .filter((b) => Boolean(b.text))

  if (!items.some((b) => b.forceNewPage)) {
    const single = joinParts([opts.firstHeader, ...items.map((b) => b.text), opts.singleFooter ?? ''])
    if (byteLength(single) <= MAX_MESSAGE_BYTES) return [single]
  }

  const footerReserve = sampleFooterReserve(opts)

  const pages: string[][] = []
  let current: string[] = []
  for (const block of items) {
    const header = pages.length === 0 ? opts.firstHeader : opts.contHeader
    const budget = MAX_MESSAGE_BYTES - byteLength(header) - footerReserve - (header ? 4 : 2)
    if (
      current.length > 0 &&
      (block.forceNewPage || byteLength(joinParts([...current, block.text])) > budget)
    ) {
      pages.push(current)
      current = [block.text]
    } else {
      current.push(block.text)
    }
  }
  if (current.length > 0) pages.push(current)

  if (pages.length <= 1) {
    const body = joinParts([opts.firstHeader, ...(pages[0] ?? [])])
    const withFooter = joinParts([body, opts.singleFooter ?? ''])
    return [byteLength(withFooter) <= MAX_MESSAGE_BYTES ? withFooter : clampMessage(body)]
  }

  return pages.map((sections, i) => joinParts([i === 0 ? opts.firstHeader : opts.contHeader, ...sections]))
}

function renderPagedBlocks(
  blocks: readonly PageBlock[],
  page: number,
  opts: Parameters<typeof paginateBlocks>[1],
): OutgoingMessage {
  const pages = paginateBlocks(blocks, opts)
  return renderPage(page, pages.length, opts, () => pages[page - 1]!)
}

function renderPage(
  page: number,
  total: number,
  opts: PageNavOpts,
  bodyFor: (budget: number) => string,
): OutgoingMessage {
  if (page < 1 || page > total) {
    if (total <= 1) return renderNotFound(opts)
    const target = opts.pageCmd(1)
    const full = `页码 ${page} 超出范围（共 ${total} 页），发送 ${fmtCode(target, opts.md)} 查看首页。`
    const short = `页码 ${page} 超出范围（共 ${total} 页）。`
    return reply(target && byteLength(full) <= MAX_MESSAGE_BYTES ? full : short, opts.md)
  }
  if (total === 1) return reply(bodyFor(MAX_MESSAGE_BYTES), opts.md)
  const nav = buildPageNav(page, total, opts)
  const navBytes = byteLength(nav)
  const footerReserve = navBytes <= MAX_FOOTER_BYTES ? navBytes : 32
  const body = bodyFor(MAX_MESSAGE_BYTES - footerReserve - 2)
  const full = navBytes <= MAX_FOOTER_BYTES ? joinParts([body, nav]) : ''
  if (full && byteLength(full) <= MAX_MESSAGE_BYTES) return reply(full, opts.md)
  const short = joinParts([body, `（第 ${page}/${total} 页）`])
  return reply(byteLength(short) <= MAX_MESSAGE_BYTES ? short : body, opts.md)
}

function renderOverview(
  plugins: readonly PluginCommandCatalog[],
  page: number,
  opts: HelpOptions,
): OutgoingMessage {
  const { md, helps } = opts
  if (plugins.length === 0) {
    return page === 1
      ? reply('当前会话没有可用的指令。', md)
      : renderNotFound(opts)
  }

  const header = md ? '**可用指令**' : '可用指令'
  const rawHint = `发送 ${fmtCode(helps('<插件名、指令或关键词>'), md)} 查找指令`
  const hint = byteLength(rawHint) <= 180 ? rawHint : ''
  const pageOpts = {
    firstHeader: header,
    contHeader: header,
    singleFooter: hint,
    ...opts,
    footerExtra: hint,
  }

  const sections = plugins.map((plugin) => {
    const heading = formatPluginTitle(plugin.plugin, plugin.displayName, md, { bold: true, bracket: true })
    const lines = plugin.commands.map((cmd) => formatCommandLine(cmd, opts)).filter(Boolean)
    const whole = lines.length === 0 ? heading : [heading, ...lines].filter(Boolean).join('\n')
    return { plugin, heading, lines, whole }
  })

  const unsplit = sections.map((s) => s.whole).filter(Boolean)
  if (byteLength(joinParts([header, ...unsplit, hint])) <= MAX_MESSAGE_BYTES) {
    return renderPagedBlocks(unsplit, page, pageOpts)
  }

  const footerReserve = sampleFooterReserve(pageOpts)
  const bodyBudget = MAX_MESSAGE_BYTES - byteLength(header) - footerReserve - (header ? 4 : 2)
  const blocks: PageBlock[] = sections.flatMap(({ plugin, heading, lines, whole }) => {
    if (lines.length === 0) return heading ? [heading] : []
    if (byteLength(whole) <= bodyBudget) return [whole]
    const contHeading = formatPluginTitle(plugin.plugin, plugin.displayName, md, {
      bold: true, bracket: true, continuation: true,
    })
    return chunkLinesWithHeading(lines, heading, contHeading, bodyBudget)
  })

  return renderPagedBlocks(blocks, page, pageOpts)
}

function renderPluginDetail(
  plugin: PluginCommandCatalog,
  page: number,
  opts: HelpOptions,
  commands: readonly CommandCatalogEntry[],
  query: string,
): OutgoingMessage {
  const { md } = opts
  const term = singleLine(query)
  const id = singleLine(plugin.plugin)
  const otherMatches = (name: string) => findCommands(commands, name).filter((c) => c.plugin !== plugin.plugin)
  const otherCommands = otherMatches(term)
  // 优先用 ID 翻页，除非换名会增减其他插件的同名指令。
  const useId = id !== term && !otherCommands.length && !otherMatches(id).length
  const heading = formatPluginTitle(plugin.plugin, plugin.displayName, md, { bold: true })
  const contHeader = formatPluginTitle(plugin.plugin, plugin.displayName, md, { bold: true, continuation: true })
  const rawDesc = cleanText(plugin.description, DETAIL_DESC_MAX_CHARS)
  const desc = rawDesc ? fitText(rawDesc, 360, (s) => fmtText(s, md)) : ''
  const firstHeader = [heading, desc].filter(Boolean).join('\n')
  const pageOpts = {
    firstHeader,
    contHeader,
    ...opts,
    pageCmd: (p: number) => (useId && opts.pageCmd(p, id)) || opts.pageCmd(p, term),
  }

  const maxHeaderBytes = Math.max(byteLength(firstHeader), byteLength(contHeader))
  const blockBudget =
    plugin.commands.length + (otherCommands.length > 0 ? 1 : 0) <= 1
      ? MAX_MESSAGE_BYTES - byteLength(firstHeader) - (firstHeader ? 2 : 0)
      : MAX_MESSAGE_BYTES - maxHeaderBytes - sampleFooterReserve(pageOpts) - (maxHeaderBytes > 0 ? 4 : 2)

  const blocks = plugin.commands
    .map((cmd) => formatCommandBlock(cmd, opts, false, blockBudget))
    .filter(Boolean)
  if (otherCommands.length > 0) {
    const other = formatOtherCommandsSection(otherCommands, query, opts, blockBudget)
    if (other) blocks.push(other)
  }

  return renderPagedBlocks(blocks, page, pageOpts)
}

function renderCommandDetails(
  commands: readonly CommandCatalogEntry[],
  opts: HelpOptions,
): OutgoingMessage {
  const cap = commands.length > 1 ? MAX_MESSAGE_BYTES - 48 : MAX_MESSAGE_BYTES
  const blocks = commands.map((cmd) => formatCommandBlock(cmd, opts, true, cap))
  const kept = packWithOmit(blocks, '\n\n', MAX_MESSAGE_BYTES, (n) => `… 其余 ${n} 条同名指令已省略`)
  return reply(kept.join('\n\n'), opts.md)
}

function renderNotFound({ rawQuery, md, helps }: HelpOptions): OutgoingMessage {
  const q = cleanText(rawQuery, NOT_FOUND_QUERY_MAX_CHARS)
  const head = md
    ? `未找到与 ${inlineCode(q)} 匹配的插件或指令`
    : `未找到与「${q}」匹配的插件或指令`
  const full = `${head}，发送 ${fmtCode(helps(), md)} 查看全部可用指令。`
  if (byteLength(full) <= MAX_MESSAGE_BYTES) return reply(full, md)
  const short = `${head}。`
  return reply(byteLength(short) <= MAX_MESSAGE_BYTES ? short : '未找到匹配的插件或指令。', md)
}
