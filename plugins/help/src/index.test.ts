import { describe, expect, it } from 'vitest'
import {
  COMMAND_CATALOG_CONTRACT_VERSION,
  CORE_COMMANDS_SERVICE,
  extractManifest,
  validateManifest,
  type CommandCatalogEntry,
  type CommandCatalogSnapshot,
  type CoreCommandsService,
  type OutgoingMessage,
  type PluginCommandCatalog,
} from '@qqbot/sdk'
import { runCommand } from '@qqbot/sdk/testing'
import help from './index.js'

const utf8Bytes = (text: string) => new TextEncoder().encode(text).length
const hasLoneSurrogate = (text: string) =>
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)

function makeService(snapshot: CommandCatalogSnapshot, hidden: CommandCatalogEntry[] = []): CoreCommandsService {
  return {
    contractVersion: COMMAND_CATALOG_CONTRACT_VERSION,
    list: (opts) => opts?.includeUnpermitted ? { ...snapshot, commands: [...snapshot.commands, ...hidden] } : snapshot,
  }
}

function buildSnapshot(plugins: PluginCommandCatalog[], prefixes: string[] = ['/']): CommandCatalogSnapshot {
  return { prefixes, plugins, commands: plugins.flatMap((p) => p.commands) }
}

function cmd(
  plugin: string,
  pluginDisplayName: string,
  name: string,
  extra: Partial<Omit<CommandCatalogEntry, 'plugin' | 'pluginDisplayName' | 'name'>> = {},
): CommandCatalogEntry {
  return {
    plugin,
    pluginDisplayName,
    name,
    aliases: [],
    bare: false,
    permission: 'member',
    permitted: true,
    ...extra,
  }
}

async function runHelp(
  snapshot: CommandCatalogSnapshot,
  query = '',
  opts: { command?: string; scene?: 'group' | 'c2c' | 'guild' | 'guild_dm'; hidden?: CommandCatalogEntry[] } = {},
): Promise<string> {
  const scene = opts.scene ?? 'group'
  const session = await runCommand(help, opts.command ?? 'helps', query, {
    session: { scene, targetId: scene === 'guild' || scene === 'guild_dm' ? 'CH1' : 'T1' },
    ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(snapshot, opts.hidden) } },
  })
  const reply: OutgoingMessage | undefined = session.replies[0]
  if (scene === 'guild' || scene === 'guild_dm') {
    expect(typeof reply).toBe('string')
    return reply as string
  }
  if (!reply || typeof reply === 'string') throw new Error('应当回复 markdown')
  return reply.markdown?.content ?? ''
}

const sampleSnapshot = buildSnapshot([
  {
    plugin: 'help',
    displayName: '指令帮助',
    description: '查看当前会话可用的全部指令',
    commands: [cmd('help', '指令帮助', 'helps', { aliases: ['指令', '命令'], description: '查看可用指令', usage: '/helps [插件名或指令名]' })],
  },
  {
    plugin: 'sid',
    displayName: '会话信息',
    description: '查询身份与会话 ID',
    commands: [cmd('sid', '会话信息', 'sid', { aliases: ['id'], description: '查看本会话的身份信息' })],
  },
  {
    plugin: 'mod',
    displayName: '群管工具',
    description: '群聊管理与维护',
    commands: [
      cmd('mod', '群管工具', 'mute', { aliases: ['禁言'], description: '禁言指定成员', usage: '/mute @成员 <分钟>', permission: 'group_admin', scenes: ['group'] }),
      cmd('mod', '群管工具', 'reboot', { description: '重建后台索引', bare: true, permission: 'bot_admin' }),
    ],
  },
  {
    plugin: 'pixiv',
    displayName: '插画助手',
    description: '搜图与随机插画',
    commands: [cmd('pixiv', '插画助手', 'pixiv random', { aliases: ['随机插画'], description: '随机获取一张插画', usage: '/pixiv random [标签]', scenes: ['group', 'c2c'] })],
  },
])

describe('help 内置插件', () => {
  it('清单合法，要求 apiVersion 7，且只注册 helps 不抢占 help', () => {
    const manifest = extractManifest(help, { version: '0.1.0' })
    expect(validateManifest(manifest)).toEqual([])
    expect(manifest.apiVersion).toBe(7)
    expect(manifest.depends).toEqual({ [CORE_COMMANDS_SERVICE]: '*' })
    expect(manifest.commands.map((c) => c.name)).toEqual(['helps'])
    expect(manifest.commands[0]?.aliases).toEqual(['指令', '命令'])
  })

  it('群聊/单聊输出 markdown 总览并支持别名触发，频道/频道私聊回落纯文本，空目录优雅提示', async () => {
    const groupMd = await runHelp(sampleSnapshot)
    expect(groupMd).toContain('**指令帮助**（help）')
    expect(groupMd).toContain('- `/mute` [群管] — 禁言指定成员')
    expect(groupMd).toContain('- `/reboot` [超管] — 重建后台索引')

    expect(await runHelp(sampleSnapshot, '', { command: '指令', scene: 'c2c' })).toContain('**可用指令**')
    expect(await runHelp(sampleSnapshot, '', { command: '命令', scene: 'c2c' })).toContain('**会话信息**')

    for (const scene of ['guild', 'guild_dm'] as const) {
      const text = await runHelp(sampleSnapshot, '', { scene })
      expect(text).toContain('【会话信息（sid）】')
      expect(text).toContain('- /mute [群管] — 禁言指定成员')
    }

    expect(await runHelp(buildSnapshot([]))).toBe('当前会话没有可用的指令。')
    expect(await runHelp(buildSnapshot([]), '', { scene: 'guild' })).toBe('当前会话没有可用的指令。')
  })

  it('支持按插件名/展示名、指令名/别名/子命令/自定义多前缀查找，查无匹配给出提示', async () => {
    const modDetail = await runHelp(sampleSnapshot, 'MOD')
    expect(modDetail).toContain('**群管工具**（mod）')
    expect(modDetail).toContain('别名：`/禁言`')
    expect(modDetail).toContain('触发：支持不带前缀直接触发')
    expect(await runHelp(sampleSnapshot, '会话信息')).toContain('**会话信息**（sid）')

    // 带前缀直接命中命令；别名、子命令多空白、最长前缀优先剥离
    expect(await runHelp(sampleSnapshot, '/sid')).toContain('所属插件：会话信息（sid）')
    expect(await runHelp(sampleSnapshot, 'id')).toContain('`/sid`')
    expect(await runHelp(sampleSnapshot, '/Pixiv   RANDOM')).toContain('`/pixiv random`')

    const customPrefixes = buildSnapshot(sampleSnapshot.plugins, ['!', '!!'])
    const custom = await runHelp(customPrefixes, '!!id')
    expect(custom).toContain('`!sid`')
    expect(custom).toContain('别名：`!id`')

    expect(await runHelp(sampleSnapshot, 'nonexistent')).toContain('`nonexistent`')
    expect(await runHelp(sampleSnapshot, 'nonexistent', { scene: 'guild' })).toContain('nonexistent')
  })

  it('关键词优先匹配指令和别名，再匹配说明；同一条指令只显示一次', async () => {
    const images = buildSnapshot([{
      plugin: 'meme',
      displayName: '表情包',
      commands: [
        cmd('meme', '表情包', '编辑', { description: '支持翻转' }),
        cmd('meme', '表情包', '水平翻转', { aliases: ['左右翻转'], description: '图片左右翻转' }),
        cmd('meme', '表情包', '上下颠倒', { aliases: ['竖直翻转'] }),
      ],
    }], ['!', '!!'])
    const result = await runHelp(images, '翻转', { command: '指令' })
    expect(result).toMatch(/!水平翻转.*表情包.*!上下颠倒.*!编辑/s)
    expect(result.match(/!水平翻转/g)).toHaveLength(1)
    expect(await runHelp(images, '!!翻转', { scene: 'guild' })).toContain('- !水平翻转')
    const exact = await runHelp(images, '竖直翻转')
    expect(exact).toContain('所属插件：表情包')
    expect(exact).not.toContain('!水平翻转')
  })

  it('无关键词匹配时提示拼写相近的指令，短词和无关查询仍报未找到', async () => {
    const snapshot = buildSnapshot(sampleSnapshot.plugins, ['!'])
    for (const word of ['!mte', 'mutte', 'MUTEz', 'muto', 'mtue']) {
      const result = await runHelp(snapshot, word)
      expect(result).toContain('你可能想找')
      expect(result).toContain('`!mute` [群管]')
    }
    expect(await runHelp(sampleSnapshot, '随机插划')).toContain('`/pixiv random`')
    expect(await runHelp(sampleSnapshot, 'xd')).toContain('未找到')
    expect(await runHelp(sampleSnapshot, 'zzzzz')).toContain('未找到')
  })

  it('关键词按名称、别名、说明的匹配顺序每页显示五条，支持别名翻页和越界提示', async () => {
    const images = buildSnapshot([{
      plugin: 'pics', displayName: '图库',
      commands: [
        cmd('pics', '图库', '压缩', { description: '压缩图片', permission: 'group_admin' }),
        ...Array.from({ length: 9 }, (_, i) => cmd('pics', '图库', `图片处理${i}`)),
        cmd('pics', '图库', '裁剪', { aliases: ['图片裁剪'], description: '裁剪图片' }),
      ],
    }])
    const first = await runHelp(images, '图片')
    const second = await runHelp(images, '图片 2')
    const last = await runHelp(images, '图片 3', { command: '指令', scene: 'guild' })
    expect(first).toContain('第 1/3 页，发送 `/helps 图片 2` 查看下一页')
    expect(second).toContain('第 2/3 页，发送 `/helps 图片 3` 查看下一页')
    expect(last).toContain('第 3/3 页，发送 /helps 图片 1 返回首页')
    expect(first.match(/^- .+$/gm)).toHaveLength(5)
    expect(second.match(/^- .+$/gm)).toHaveLength(5)
    expect([first, second].join('\n').match(/图片处理\d/g)).toEqual(
      Array.from({ length: 9 }, (_, i) => `图片处理${i}`),
    )
    expect(second).toContain('`/裁剪` · 图库')
    expect(last.match(/^- .+$/gm)).toEqual(['- /压缩 [群管] · 图库（pics） — 压缩图片'])
    expect(await runHelp(images, '图片 4')).toContain('超出范围（共 3 页）')
    expect(await runHelp(images, '未知关键词 2')).toContain('未找到')
  })

  it('带数字的完整指令及别名优先于翻页，带前缀的多词关键词可绕开同名插件翻页', async () => {
    const images = buildSnapshot([{
      plugin: 'pics', displayName: '编辑 图片',
      commands: [
        cmd('pics', '编辑 图片', '图片 2', { aliases: ['图片 3'] }),
        ...Array.from({ length: 6 }, (_, i) => cmd('pics', '编辑 图片', `编辑 图片工具${i}`)),
      ],
    }], ['!', '!!'])
    for (const query of ['图片 2', '图片 3', '!!图片   3']) {
      expect(await runHelp(images, query)).toContain('所属插件：编辑 图片（pics）')
    }
    expect(await runHelp(images, '图片')).toContain('!helps 图片 第2页')
    expect(await runHelp(images, '图片 第2页')).toContain('`!编辑 图片工具5`')
    expect(await runHelp(images, '编辑 图片 1')).toContain('**编辑 图片**（pics）')
    expect(await runHelp(images, '!!编辑 图片')).toContain('!helps !!编辑 图片 2')
    const second = await runHelp(images, '!!编辑   图片\t2', { command: '命令' })
    expect(second).toContain('`!编辑 图片工具5`')
    expect(second).toContain('!helps !!编辑 图片 1')
  })

  it.each([
    { query: '图', prefixes: ['/'], term: '图', aliases: ['图 第2页'] },
    { query: '! 图', prefixes: ['!', '! 图 第'], term: '图', aliases: [] },
    { query: '! x图', prefixes: ['!', '!x'], term: 'x图', aliases: [] },
    { query: '/', prefixes: ['/'], term: '/', aliases: [] },
    { query: '!x', prefixes: ['!', '!x'], term: 'x', aliases: [] },
    { query: '图', prefixes: ['#'], term: '图', aliases: ['图 第2页', '图 第02页', '2 图'] },
  ])('直接发送搜索页脚可翻页并返回首页（$prefixes，$query）', async ({ query, prefixes, term, aliases }) => {
    const snapshot = buildSnapshot([{
      plugin: 'pics', displayName: '图库',
      commands: [
        ...Array.from({ length: 6 }, (_, i) => cmd('pics', '图库', `处理${i}`, { description: term })),
        cmd('pics', '图库', '图 2', { aliases }),
      ],
    }, {
      plugin: 'other', displayName: '#2 图',
      commands: [cmd('other', '#2 图', '查看')],
    }], prefixes)
    const follow = (reply: string) => {
      const target = /发送 `(.+?)` (?:查看下一页|返回首页)/.exec(reply)?.[1]
      const start = `${prefixes[0]}helps `
      expect(target?.startsWith(start)).toBe(true)
      return runHelp(snapshot, target!.slice(start.length))
    }
    const first = await runHelp(snapshot, query)
    const second = await follow(first)
    expect(second).toContain('第 2/2 页')
    expect(second).toContain('处理5')
    expect(await follow(second)).toBe(first)
    for (const exact of ['图 2', ...aliases]) {
      expect(await runHelp(snapshot, exact)).toContain('所属插件：图库')
    }
    if (prefixes[0] === '#') {
      expect(await runHelp(snapshot, '#2 图')).toContain('所属插件：图库')
    } else {
      expect(await runHelp(snapshot, '#2 图')).toContain('（other）')
    }
  })

  it('显式页码越界时保留首页提示，长关键词也不能跳到同名别名', async () => {
    const long = 'a'.repeat(299)
    const images = buildSnapshot([{
      plugin: 'pics', displayName: '图库',
      commands: [
        ...Array.from({ length: 6 }, (_, i) => cmd('pics', '图库', `图片${i}`, { description: long })),
        cmd('pics', '图库', '工具', { aliases: ['图片 第2页', `${long} 1`] }),
      ],
    }])
    expect(await runHelp(images, '图片 第3页')).toContain('超出范围（共 2 页）')
    const back = await runHelp(images, `${long} 3`)
    expect(back).toContain(`/helps ${long} 第1页`)
    expect(await runHelp(images, `${long} 第1页`)).toContain('第 1/2 页')
  })

  it('帮助指令和参数都要避开更长的前缀', async () => {
    const plugins = [{
      plugin: 'pics', displayName: '图库',
      commands: Array.from({ length: 8 }, (_, i) => cmd('pics', '图库', `图片${i}`, { description: '图'.repeat(60) })),
    }]
    const images = buildSnapshot(plugins, ['!', '!h'])
    for (const query of ['', 'pics', '图片']) {
      expect(await runHelp(images, query, { command: '指令' })).toContain('发送 `! helps ')
    }
    expect(await runHelp(buildSnapshot(plugins, ['!', '!helps 图']), '图片')).toContain('! helps 图片 2')
  })

  it('总览、搜索和详情中的指令与别名使用可触发的前缀', async () => {
    const snapshot = buildSnapshot([{
      plugin: 'demo', displayName: '示例',
      commands: [cmd('demo', '示例', 'hello', { aliases: ['hi', '问好'] })],
    }], ['!', '!h'])
    for (const query of ['', 'hell', 'demo', '! hello']) {
      expect(await runHelp(snapshot, query)).toContain('`! hello`')
    }
    expect(await runHelp(snapshot, 'demo')).toContain('别名：`! hi`、`!问好`')
    expect(await runHelp(snapshot, '! hi', { scene: 'guild' })).toContain('别名：! hi、!问好')
  })

  it('总览和插件详情页脚避开数字别名和展示名，输入原名仍优先查看详情', async () => {
    const aliases = ['1', '2', 'pics 1', 'pics 2', 'pics 第2页']
    const snapshot = buildSnapshot([{
      plugin: 'pics', displayName: '图库',
      commands: Array.from({ length: 9 }, (_, i) => cmd('pics', '图库', `图片${i}`, { description: '图'.repeat(60) })),
    }, {
      plugin: 'other', displayName: '第2页', commands: [cmd('other', '第2页', '查看', { aliases })],
    }])
    for (const term of ['', 'pics ']) {
      const first = await runHelp(snapshot, term.trim())
      expect(first).toContain(`/helps ${term}第02页`)
      const next = await runHelp(snapshot, `${term}第02页`)
      expect(next).toContain('第 2/2 页')
      expect(next).toContain(`/helps ${term}第1页`)
      expect(await runHelp(snapshot, `${term}第1页`)).toEqual(first)
    }
    for (const alias of aliases) expect(await runHelp(snapshot, alias)).toContain('所属插件：第2页')
    expect(await runHelp(snapshot, '第2页')).toContain('**第2页**（other）')
  })

  it('翻页和返回首页都避开其他插件的 helps 子命令，详情沿用已命中的展示名', async () => {
    const snapshot = buildSnapshot([{
      plugin: 'qqadmin', displayName: 'QQ群管',
      commands: Array.from({ length: 8 }, (_, i) => cmd('qqadmin', 'QQ群管', `群管${i}`, { description: '管'.repeat(60) })),
    }, {
      plugin: 'other', displayName: '其他',
      commands: [cmd('other', '其他', 'helps 第2页', { aliases: ['2', 'HELPS  1', 'helps QQ群管 2', 'helps /群管 2'] })],
    }], ['/', 'q'])
    expect(await runHelp(snapshot)).toContain('发送 `/helps 第02页` 查看下一页')
    expect(await runHelp(snapshot, '第02页')).toContain('发送 `/helps 第1页` 返回首页')
    expect(await runHelp(snapshot, '2')).toContain('所属插件：其他')
    const hidden = [cmd('admin', '管理', 'helps 第02页', { permitted: false, description: '管理员专用' })]
    const member = await runHelp(snapshot, '', { hidden })
    expect(member).toContain('发送 `/helps 第002页` 查看下一页')
    expect(member).not.toContain('管理员专用')
    for (const term of ['QQ群管', '/群管']) {
      expect(await runHelp(snapshot, term)).toContain(`发送 \`/helps ${term} 第2页\` 查看下一页`)
      expect(await runHelp(snapshot, `${term} 第2页`)).toContain(`发送 \`/helps ${term} 1\` 返回首页`)
    }
  })

  it('展示名过长或被子命令、前缀截走时用插件 ID 翻页', async () => {
    for (const displayName of ['QQ群管', '演'.repeat(84)]) {
      const plugin = {
        plugin: 'qqadmin', displayName,
        commands: Array.from({ length: 8 }, (_, i) => cmd('qqadmin', displayName, `群管${i}`, { description: '管'.repeat(60) })),
      }
      const hidden = [cmd('other', '其他', 'helps QQ群管', { permitted: false })]
      const snapshot = buildSnapshot([plugin])
      expect(await runHelp(snapshot, displayName, { command: '指令', hidden })).toContain('发送 `/helps qqadmin 2` 查看下一页')
      expect(await runHelp(snapshot, 'qqadmin 2')).toContain('发送 `/helps qqadmin 1` 返回首页')
      expect(await runHelp(buildSnapshot([plugin], ['/', displayName]), displayName)).toContain('/helps qqadmin 2')
    }
  })

  it.each(['图库', 'pics'])('其他插件有同名指令 %s 时保留原查询，避免翻页增减内容', async (name) => {
    const snapshot = buildSnapshot([{
      plugin: 'pics', displayName: '图库',
      commands: Array.from({ length: 8 }, (_, i) => cmd('pics', '图库', `图片${i}`, { description: '图'.repeat(60) })),
    }, { plugin: 'other', displayName: '其他', commands: [cmd('other', '其他', name)] }])
    expect(await runHelp(snapshot, '图库')).toContain('/helps 图库 2')
    expect((await runHelp(snapshot, '图库 2')).includes('其他插件中的同名指令')).toBe(name === '图库')
  })

  it('更短的子命令会截走整段参数时只显示页码，越界时也不提示误触发的指令', async () => {
    const snapshot = buildSnapshot([{
      plugin: 'pics', displayName: '图库',
      commands: [cmd('pics', '图库', 'helps 编辑'), ...Array.from({ length: 6 }, (_, i) => cmd('pics', '图库', `编辑 图片${i}`))],
    }])
    expect(await runHelp(snapshot, '编辑 图片', { command: '指令' })).toContain('（第 1/2 页）')
    expect(await runHelp(snapshot, '编辑 图片 第3页', { command: '指令' })).toBe('页码 3 超出范围（共 2 页）。')
  })

  it('数字页不存在时保留完整短语的拼写建议，有该页时优先翻页', async () => {
    const model = cmd('ai', '助手', 'gpt4')
    const snapshot = buildSnapshot([{ plugin: 'ai', displayName: '助手', commands: [model] }])
    expect(await runHelp(snapshot, 'gpt 4')).toMatch(/你可能想找.*\/gpt4/s)
    const many = buildSnapshot([{
      plugin: 'ai', displayName: '助手',
      commands: [model, ...Array.from({ length: 15 }, (_, i) => cmd('ai', '助手', `gpt-v${i}`))],
    }])
    expect(await runHelp(many, 'gpt 4')).toMatch(/相关指令.*\/gpt-v14.*第 4\/4 页/s)
  })

  it('优先翻到存在的页，页码越界时仍可查找以数字结尾的完整短语', async () => {
    const models = buildSnapshot([{
      plugin: 'ai', displayName: '助手',
      commands: [
        cmd('ai', '助手', '旧版', { description: '使用模型 2' }),
        ...Array.from({ length: 6 }, (_, i) => cmd('ai', '助手', `问答${i}`, { description: '使用模型 4' })),
      ],
    }])
    const page = await runHelp(models, '模型 2')
    expect(page).toContain('第 2/2 页')
    expect(page).not.toContain('/旧版')
    const phrase = await runHelp(models, '模型 4')
    expect(phrase).toContain('/helps 模型 4 2')
    expect(phrase).not.toContain('/旧版')
    expect(await runHelp(models, '模型 4 2')).toContain('`/问答5`')
    expect(await runHelp(models, '模型 2 1')).toContain('`/旧版`')
  })

  it('搜索翻页保留插件归属、转义和字节上限，超长关键词仍显示页码', async () => {
    const long = '🎉'.repeat(100)
    const many = buildSnapshot([{
      plugin: 'pics', displayName: '*图片*',
      commands: Array.from({ length: 10 }, (_, i) => cmd('pics', '*图片*', `img ${i}`, { description: long })),
    }])
    const result = await runHelp(many, 'IMG')
    expect(result.match(/\/img \d/g)).toHaveLength(5)
    expect(result).toContain('\\*图片\\*')
    expect(utf8Bytes(result)).toBeLessThanOrEqual(1500)
    expect(hasLoneSurrogate(result)).toBe(false)
    const last = await runHelp(many, `${long} 2`)
    expect(last.match(/\/img \d/g)).toHaveLength(5)
    expect(last).toContain('（第 2/2 页）')
    expect(utf8Bytes(last)).toBeLessThanOrEqual(1500)
    expect(hasLoneSurrogate(last)).toBe(false)
  })

  it('同名指令在多插件出现时全部展示；/helps help 提示其他插件的 /help，带前缀 /helps /help 直达指令', async () => {
    const withConflict = buildSnapshot([
      ...sampleSnapshot.plugins,
      {
        plugin: 'agent',
        displayName: '智能助手',
        commands: [
          cmd('agent', '智能助手', 'help', { description: '查看智能助手说明', usage: '/help [主题]' }),
          cmd('agent', '智能助手', 'sid', { description: '另一个 sid' }),
        ],
      },
    ])

    const pluginAndOther = await runHelp(withConflict, 'help')
    expect(pluginAndOther).toContain('**指令帮助**（help）')
    expect(pluginAndOther).toContain('其他插件中的同名指令')
    expect(pluginAndOther).toContain('`/help` · 智能助手（agent）')

    const directCmd = await runHelp(withConflict, '/help')
    expect(directCmd).toContain('所属插件：智能助手（agent）')
    expect(directCmd).not.toContain('**指令帮助**')

    const multiSid = await runHelp(withConflict, '/sid')
    expect(multiSid).toContain('所属插件：会话信息（sid）')
    expect(multiSid).toContain('所属插件：智能助手（agent）')

    // 无其他插件冲突时不渲染「其他插件中的同名指令」
    expect(await runHelp(sampleSnapshot, 'sid')).not.toContain('其他插件中的同名指令')
  })

  it('转义 Markdown 注入、行首分隔线/列表符号、折叠元数据换行，同时保持行内 - / + / = 可读且截断超长查询不劈开代理对', async () => {
    const tricky = buildSnapshot([
      {
        plugin: 'my-plugin',
        displayName: '*星_助手* v1-beta\n换行',
        description: '---\n第一行\r\n# 伪造标题',
        commands: [
          cmd('my-plugin', '*星_助手* v1-beta\n换行', 'run', {
            description: '支持 my-plugin、a=1、c++ 与 [链接](https://evil.example)',
            usage: '/run <参数>\n\n[注入](https://evil.example)',
          }),
          cmd('my-plugin', '*星_助手* v1-beta\n换行', 'plus', { description: '+ 行首加号' }),
        ],
      },
    ])

    const detail = await runHelp(tricky, 'my-plugin')
    expect(detail.split('\n').some((line) => /^\s*(?:[-=]\s*)+$/.test(line))).toBe(false)
    expect(detail).toContain('**\\*星\\_助手\\* v1-beta 换行**（my-plugin）')
    expect(detail).toContain('\\# 伪造标题')
    expect(detail).toContain('支持 my-plugin、a=1、c++ 与 \\[链接\\]\\(https://evil.example\\)')
    expect(detail).toContain('\\+ 行首加号')
    expect(detail.split('\n').find((l) => l.includes('用法：'))).toBe('- 用法：`/run <参数> [注入](https://evil.example)`')

    // 未匹配查询折叠 CRLF、安全加倍反引号围栏，并按 code point 截断 emoji
    const injected = await runHelp(sampleSnapshot, 'a\r\n\r\n`[evil](https://evil.example)`')
    expect(injected).not.toMatch(/[\r\n]/)
    expect(injected).toContain('`` a `[evil](https://evil.example)` ``')

    const longEmoji = await runHelp(sampleSnapshot, '🎉'.repeat(80))
    expect(hasLoneSurrogate(longEmoji)).toBe(false)
    expect(longEmoji).not.toContain('🎉'.repeat(64))
  })

  it('总览、插件详情与大量同名指令按 1500 字节分页/省略，页码越界提示，数字查询优先命中真实指令', async () => {
    const manyPlugins: PluginCommandCatalog[] = Array.from({ length: 10 }, (_, pi) => ({
      plugin: `plugin-${pi + 1}`,
      displayName: `功能插件${pi + 1}`,
      commands: Array.from({ length: 4 }, (_, ci) =>
        cmd(`plugin-${pi + 1}`, `功能插件${pi + 1}`, `cmd-${pi + 1}-${ci + 1}`, {
          description: pi === 0 && ci === 0 ? '很长的描述'.repeat(30) : `操作 ${pi + 1}-${ci + 1}`,
        }),
      ),
    }))
    const bigSnap = buildSnapshot(manyPlugins)

    const p1 = await runHelp(bigSnap)
    expect(utf8Bytes(p1)).toBeLessThanOrEqual(1500)
    const totalPages = Number(/第 1\/(\d+) 页/.exec(p1)![1])
    expect(totalPages).toBeGreaterThanOrEqual(2)

    const pages = [p1]
    for (let p = 2; p <= totalPages; p++) {
      const page = await runHelp(bigSnap, String(p))
      expect(utf8Bytes(page)).toBeLessThanOrEqual(1500)
      pages.push(page)
    }
    const all = pages.join('\n')
    expect(all).toContain('`/cmd-1-1`')
    expect(all).toContain('`/cmd-10-4`')
    expect(await runHelp(bigSnap, '99')).toContain('超出范围')
    expect(utf8Bytes(await runHelp(bigSnap, '', { scene: 'guild' }))).toBeLessThanOrEqual(1500)

    // 数字指令 "2" 优先于翻页；单巨型插件详情分页且每页 <= 1500B
    const giantSnap = buildSnapshot([
      {
        plugin: 'giant',
        displayName: '巨型插件',
        commands: Array.from({ length: 24 }, (_, i) =>
          cmd('giant', '巨型插件', `op-${i + 1}`, { aliases: [`别名${i + 1}`], description: `执行第 ${i + 1} 项数据统计与导出操作`, usage: `/op-${i + 1} [选项]` }),
        ),
      },
      { plugin: 'num', displayName: '数字指令', commands: [cmd('num', '数字指令', '2', { description: '数字二专用指令' })] },
    ])
    expect(await runHelp(giantSnap, '2')).toContain('数字二专用指令')

    const d1 = await runHelp(giantSnap, 'giant')
    const dTotal = Number(/第 1\/(\d+) 页/.exec(d1)![1])
    expect(dTotal).toBeGreaterThanOrEqual(2)
    for (let p = 1; p <= dTotal; p++) {
      const dp = p === 1 ? d1 : await runHelp(giantSnap, `giant ${p}`)
      expect(utf8Bytes(dp)).toBeLessThanOrEqual(1500)
      if (p > 1) expect(dp).toContain('（续）')
    }

    // 25 个插件定义同名 /ping 时 <= 1500B 并提示省略
    const manySame = buildSnapshot(
      Array.from({ length: 25 }, (_, i) => ({
        plugin: `dup-${i + 1}`,
        displayName: `重复插件${i + 1}`,
        commands: [cmd(`dup-${i + 1}`, `重复插件${i + 1}`, 'ping', { description: `插件 ${i + 1} 探活命令`, usage: `/ping [目标${i + 1}]` })],
      })),
    )
    const dupReply = await runHelp(manySame, 'ping')
    expect(utf8Bytes(dupReply)).toBeLessThanOrEqual(1500)
    expect(dupReply).toContain('条同名指令已省略')
  })

  it('极端多字节/超长输入下所有渲染路径均满足 <= 1500 字节、无孤代理对、不出现 1/1 页脚、同页不混排（续）且冲突退化保留归属', async () => {
    const longEmoji = '🎉'.repeat(120)
    const extremeSnap = buildSnapshot(
      [
        {
          plugin: 'a'.repeat(300),
          displayName: `超长${longEmoji}`,
          description: '插'.repeat(200),
          commands: Array.from({ length: 14 }, (_, i) =>
            cmd('a'.repeat(300), `超长${longEmoji}`, `cmd-${i}-${'x'.repeat(40)}`, {
              aliases: Array.from({ length: 6 }, (_, a) => `别名${a}-${'超'.repeat(120)}`),
              description: `${'说'.repeat(200)}${longEmoji}`,
              usage: `/cmd ${'参'.repeat(120)}`,
              permission: 'group_admin',
              scenes: ['group', 'c2c'],
            }),
          ),
        },
        {
          plugin: 'alpha',
          displayName: '阿尔法',
          commands: [cmd('alpha', '阿尔法', 'c'.repeat(1450), { description: '超长冲突' })],
        },
        {
          plugin: 'beta',
          displayName: '贝塔',
          commands: [cmd('beta', '贝塔', 'c'.repeat(1450), { description: '超长冲突乙' })],
        },
      ],
      ['/'.repeat(300), '/'],
    )

    for (const scene of ['group', 'guild'] as const) {
      for (const query of ['', '1', '2', 'a'.repeat(300), `/${'c'.repeat(1450)}`, 'missing'.repeat(40)]) {
        const out = await runHelp(extremeSnap, query, { scene })
        expect(utf8Bytes(out), `${scene}:${query.slice(0, 12)}`).toBeLessThanOrEqual(1500)
        expect(hasLoneSurrogate(out)).toBe(false)
        expect(out).not.toContain('第 1/1 页')
        // 同一页不能同时出现同一插件的首块标题和（续）标题
        const lines = out.split('\n')
        const conts = lines.filter((l) => l.endsWith('（续）') || l.endsWith('（续）】'))
        for (const c of conts) {
          expect(lines.includes(c.replace('（续）', ''))).toBe(false)
        }
      }
    }

    // 超长同名冲突退化为单行时仍保留所属插件标识
    const conflictOut = await runHelp(extremeSnap, `/${'c'.repeat(1450)}`)
    expect(utf8Bytes(conflictOut)).toBeLessThanOrEqual(1500)
    expect(conflictOut).toContain('阿尔法（alpha）')
  })
})
