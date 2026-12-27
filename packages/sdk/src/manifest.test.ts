import { describe, expect, it } from 'vitest'
import { CORE_COMMANDS_SERVICE } from './commands.js'
import { API_VERSION, definePlugin } from './plugin.js'
import { extractManifest, validateManifest, type Manifest } from './manifest.js'
import { normalizePlugin } from './normalize.js'

const plugin = definePlugin<{ greeting: string }>({
  name: 'demo',
  description: '示例',
  permissions: ['kv'],
  defaultConfig: { greeting: '你好' },
  commands: {
    hi: {
      aliases: ['hello'],
      description: '打招呼',
      async handler({ session, ctx, args }) {
        await session.reply(`${ctx.config.greeting} ${args.join(' ')}`.trim())
      },
    },
  },
  regex: [{ pattern: '^ping$', flags: 'i', handler: async ({ session }) => void session.reply('pong') }],
  events: [{ event: 'qq.group.robot_added', handler: async () => {} }],
  cron: [{ name: 'daily', cron: '0 9 * * *', handler: async () => {} }],
  routes: [{ method: 'GET', path: '/stats', handler: async () => new Response('ok') }],
  middleware: async (_input, next) => next(),
  services: { greeter: () => ({}) },
})

describe('extractManifest', () => {
  it('去掉函数只留数据，并补齐 version', () => {
    const m = extractManifest(plugin, { version: '1.2.3' })
    expect(m.version).toBe('1.2.3')
    expect(m.apiVersion).toBe(API_VERSION)
    expect(m.commands).toEqual([{ name: 'hi', aliases: ['hello'], description: '打招呼' }])
    expect(m.regex).toEqual([{ pattern: '^ping$', flags: 'i' }])
    expect(m.events).toEqual([{ event: ['qq.group.robot_added'] }])
    expect(m.cron).toEqual([{ name: 'daily', cron: '0 9 * * *' }])
    expect(m.routes).toEqual([{ method: 'GET', path: '/stats' }])
    expect(m.hasMiddleware).toBe(true)
    expect(m.services).toEqual(['greeter'])
    expect(JSON.stringify(m)).not.toContain('handler')
  })

  it('卡片条件可用于预筛，空条件保留为通配规则，旧插件不产生 cards', () => {
    const base = { name: 'reader', version: '1.0.0' }
    const handler = () => {}
    const m = extractManifest({ ...base, cards: [{ source: '知乎', block: true, handler }, { handler }] })
    expect(m.cards).toEqual([{ source: '知乎', block: true }, {}])
    expect(validateManifest(m)).toEqual([])
    expect(validateManifest({ ...m, apiVersion: 7 })).toContainEqual(expect.stringContaining('cards'))
    expect(extractManifest(base)).not.toHaveProperty('cards')
  })

  it('缺 version 时报错', () => {
    expect(() => extractManifest({ name: 'x' })).toThrow('version')
  })
})

describe('validateManifest', () => {
  it('合法清单无错误', () => {
    expect(validateManifest(extractManifest(plugin, { version: '1.0.0' }))).toEqual([])
  })

  it('错误的卡片条件不能被当成通配规则安装', () => {
    const m = extractManifest(plugin, { version: '1.0.0' })
    const cards = [{ soruce: '知乎' }, { tag: ['音乐'] }, { scenes: ['typo'] }, null]
    const errors = validateManifest({ ...m, cards } as unknown as Manifest)
    expect(errors).toEqual([
      expect.stringContaining('soruce'),
      expect.stringContaining('cards[1].tag'),
      expect.stringContaining('cards[2].scenes'),
      expect.stringContaining('cards[3]'),
    ])
  })

  it('发现命令名重复、正则非法与 cron 段数错误', () => {
    const m = extractManifest(plugin, { version: '1.0.0' })
    m.commands.push({ name: 'hello' })
    m.regex.push({ pattern: '(' })
    m.cron.push({ name: 'bad', cron: '* * *' })
    const errors = validateManifest(m)
    expect(errors.some((e) => e.includes('命令名重复'))).toBe(true)
    expect(errors.some((e) => e.includes('正则非法'))).toBe(true)
    expect(errors.some((e) => e.includes('cron'))).toBe(true)
  })

  it('命令名按运行时的匹配规则查重：不分大小写、多个空白算一个', () => {
    const m = extractManifest(plugin, { version: '1.0.0' })
    m.commands.push({ name: 'pixiv random' }, { name: 'Pixiv  RANDOM' }, { name: 'pixiv illust' })
    expect(validateManifest(m).filter((e) => e.includes('命令名重复'))).toEqual(['命令名重复：Pixiv  RANDOM'])
  })

  it('写了更低的 apiVersion 就照写进清单：没用到新能力的插件，老版本机器人也能装', () => {
    expect(extractManifest({ ...plugin, apiVersion: 1 }, { version: '1.0.0' }).apiVersion).toBe(1)
  })

  it('apiVersion 是最低要求：不高于当前契约都能装，高了提示升级机器人', () => {
    const m = extractManifest(plugin, { version: '1.0.0' })
    expect(validateManifest({ ...m, apiVersion: API_VERSION })).toEqual([])
    // 升过契约版本以后，写着 1 的老插件照常能装
    expect(validateManifest({ ...m, apiVersion: 1 })).toEqual([])
    expect(validateManifest({ ...m, apiVersion: API_VERSION + 1 })).toEqual([expect.stringContaining('请先升级机器人')])
    expect(validateManifest({ ...m, apiVersion: 0 })).toEqual([expect.stringContaining('apiVersion 非法')])
    expect(validateManifest({ ...m, apiVersion: 1.5 })).toEqual([expect.stringContaining('apiVersion 非法')])
  })

  it('畸形外部 manifest.json 返回可读错误，不抛 TypeError', () => {
    expect(validateManifest(null as unknown as Manifest)).toEqual(['manifest 必须是对象'])
    expect(validateManifest([] as unknown as Manifest)).toEqual(['manifest 必须是对象'])

    const malformed = {
      name: 123,
      version: null,
      apiVersion: '1',
      services: 'not-array',
      commands: 'not-array',
      regex: null,
      buttons: {},
      cron: 42,
      routes: false,
      ui: {},
      durableObjects: 'Room',
      tools: 'nope',
    } as unknown as Manifest
    const errors = validateManifest(malformed)
    expect(errors.some((e) => e.includes('name 非法'))).toBe(true)
    expect(errors.some((e) => e.includes('version'))).toBe(true)
    expect(errors.some((e) => e.includes('services 必须是数组'))).toBe(true)
    expect(errors.some((e) => e.includes('commands 必须是数组'))).toBe(true)
    expect(errors.some((e) => e.includes('regex 必须是数组'))).toBe(true)
    expect(errors.some((e) => e.includes('buttons 必须是数组'))).toBe(true)
    expect(errors.some((e) => e.includes('cron 必须是数组'))).toBe(true)
    expect(errors.some((e) => e.includes('routes 必须是数组'))).toBe(true)
    expect(errors.some((e) => e.includes('ui 必须是包含字符串 path 的对象'))).toBe(true)
    expect(errors.some((e) => e.includes('durableObjects 必须是数组'))).toBe(true)
    expect(errors.some((e) => e.includes('tools 必须是数组'))).toBe(true)

    const badItems = {
      ...extractManifest(plugin, { version: '1.0.0' }),
      services: [123],
      commands: [null, { name: 42 }, { name: 'ok', aliases: [1] }],
      regex: [null, { pattern: 123 }, { pattern: 'a', flags: 1 }],
      buttons: [null, { id: 1 }, { id: 'b', dataPattern: 123 }],
      cron: [null, { name: 'c', cron: 123 }],
      routes: [null, { method: 'GET', path: 123 }],
      durableObjects: ['Valid_1', '$Ok', 'Not-Ident', '1Bad', 99],
    } as unknown as Manifest
    const itemErrors = validateManifest(badItems)
    expect(itemErrors.some((e) => e.includes('services 条目必须是字符串'))).toBe(true)
    expect(itemErrors.some((e) => e.includes('commands 条目必须是对象'))).toBe(true)
    expect(itemErrors.some((e) => e.includes('aliases 必须是字符串数组'))).toBe(true)
    expect(itemErrors.some((e) => e.includes('regex 条目非法'))).toBe(true)
    expect(itemErrors.some((e) => e.includes('buttons 条目非法'))).toBe(true)
    expect(itemErrors.some((e) => e.includes('dataPattern 必须是字符串'))).toBe(true)
    expect(itemErrors.some((e) => e.includes('cron 条目非法'))).toBe(true)
    expect(itemErrors.some((e) => e.includes('routes 条目非法'))).toBe(true)
    expect(itemErrors.filter((e) => e.includes('Durable Object 类名非法'))).toHaveLength(3)
  })

  it('校验 durableObjects 类名合法性（兼容旧清单省略该字段）', () => {
    const m = extractManifest(plugin, { version: '1.0.0' })
    expect(validateManifest({ ...m, durableObjects: ['Room', '$Agent_1'] })).toEqual([])
    expect(validateManifest({ ...m, durableObjects: undefined as unknown as string[] })).toEqual([])
    expect(validateManifest({ ...m, durableObjects: ['bad-name'] })).toEqual([
      expect.stringContaining('Durable Object 类名非法：bad-name'),
    ])
  })

  it('路由通配只允许末尾单个 /*，拒绝中间通配或多通配', () => {
    const base = extractManifest(plugin, { version: '1.0.0' })
    expect(validateManifest({ ...base, routes: [{ method: 'GET', path: '/files/*' }] })).toEqual([])
    for (const badPath of ['/*/*', '/a/*/b/*', '/a/*/b', '/a**', '/files*']) {
      expect(
        validateManifest({ ...base, routes: [{ method: 'GET', path: badPath }] }),
        badPath,
      ).toEqual([expect.stringContaining('通配只能出现在末尾')])
    }
  })

  it('version 校验严格锚定 semver，拒绝末尾夹带非法字符、前导零与空段', () => {
    const base = extractManifest(plugin, { version: '1.0.0' })
    for (const ok of ['0.0.1', '0.9.1', '1.2.3', '1.2.3-alpha.1', '1.2.3+build.45', '1.2.3-rc.1+sha.abc', '1.0.0-alpha.1+build.123']) {
      expect(validateManifest({ ...base, version: ok }), ok).toEqual([])
    }
    for (const bad of ['1.0.0 garbage', '1.0.0.4', '1.0.0/../../etc', 'v1.0.0', '1.0', '1.0.0-', '1.0.0+', '1.0.0-.', '1.0.0-..alpha', '1.0.0+.', '01.02.03']) {
      expect(validateManifest({ ...base, version: bad }), bad).toEqual([expect.stringContaining('semver')])
    }
  })
})

describe('normalizePlugin', () => {
  it('splitPattern 只拆分合法且不重复的 JS 正则 flags，不误拆路径形式的模式', () => {
    const n = normalizePlugin(
      definePlugin({
        name: 're',
        regex: {
          '/^ping$/i': () => 'pong',
          '/^hi$/gimsu': () => 'hi',
          '/^exact$/': () => 'exact',
          '/api/v1/items': () => 'items',
          '/foo/ii': () => 'dup-flag',
          '/a/uv': () => 'conflict-flag',
        },
      }),
    )
    expect(n.regex.map(({ pattern, flags }) => ({ pattern, flags }))).toEqual([
      { pattern: '^ping$', flags: 'i' },
      { pattern: '^hi$', flags: 'gimsu' },
      { pattern: '^exact$', flags: undefined },
      { pattern: '/api/v1/items', flags: undefined },
      { pattern: '/foo/ii', flags: undefined },
      { pattern: '/a/uv', flags: undefined },
    ])
  })

  it('跳过 commands / regex / events / buttons / cron 中的 undefined 条目', () => {
    const noop = () => {}
    const n = normalizePlugin({
      name: 'sparse',
      commands: { ok: noop, skip: undefined as never },
      regex: { '^a$': noop, '^b$': undefined as never },
      events: { 'qq.group.robot_added': noop, 'qq.group.robot_removed': undefined },
      buttons: { ok: noop, skip: undefined as never },
      cron: { daily: { cron: '0 9 * * *', handler: noop }, off: undefined as never },
    })
    expect(n.commands.map((c) => c.name)).toEqual(['ok'])
    expect(n.regex.map((r) => r.pattern)).toEqual(['^a$'])
    expect(n.events.map((e) => e.event)).toEqual([['qq.group.robot_added']])
    expect(n.buttons.map((b) => b.id)).toEqual(['ok'])
    expect(n.cron.map((c) => c.name)).toEqual(['daily'])

    const nArr = normalizePlugin({
      name: 'sparse-arr',
      regex: [{ pattern: '^a$', handler: noop }, undefined as never],
      events: [{ event: 'qq.group.robot_added', handler: noop }, undefined as never],
      cron: [{ name: 'daily', cron: '0 9 * * *', handler: noop }, undefined as never],
    })
    expect(nArr.regex).toHaveLength(1)
    expect(nArr.events).toHaveLength(1)
    expect(nArr.cron).toHaveLength(1)
  })
})

describe('keyboard builder', async () => {
  const { button, keyboard } = await import('./keyboard.js')
  it('生成符合平台结构的键盘，缺省 visitedLabel 时默认回退为 label', () => {
    const kb = keyboard([[button.command('图片', '/image', { enter: true }), button.callback('确认', 'ok', { id: 'confirm', style: 4, modal: '确定？' })], [button.link('文档', 'https://bot.q.qq.com')]])
    expect(kb).toEqual({
      content: {
        rows: [
          {
            buttons: [
              { render_data: { label: '图片', visited_label: '图片' }, action: { type: 2, data: '/image', enter: true, permission: { type: 2 } } },
              { id: 'confirm', render_data: { label: '确认', visited_label: '确认', style: 4 }, action: { type: 1, data: 'ok', permission: { type: 2 }, modal: { content: '确定？' } } },
            ],
          },
          { buttons: [{ render_data: { label: '文档', visited_label: '文档' }, action: { type: 0, data: 'https://bot.q.qq.com', permission: { type: 2 } } }] },
        ],
      },
    })
  })

  it('显式传入非空 visitedLabel 时原样保留', () => {
    expect(button.callback('确认', 'ok', { visitedLabel: '已确认' }).render_data).toEqual({
      label: '确认',
      visited_label: '已确认',
    })
    expect(button.command('刷新', '/refresh', { visitedLabel: '已刷新' }).render_data).toEqual({
      label: '刷新',
      visited_label: '已刷新',
    })
    expect(button.link('文档', 'https://bot.q.qq.com', { visitedLabel: ' 已查看 ' }).render_data).toEqual({
      label: '文档',
      visited_label: ' 已查看 ',
    })
  })

  it('visitedLabel 为空串、仅空白或非字符串时均回退为 label', () => {
    expect(button.callback('确认', 'ok', { visitedLabel: '' }).render_data.visited_label).toBe('确认')
    expect(button.command('刷新', '/refresh', { visitedLabel: '   ' }).render_data.visited_label).toBe('刷新')
    expect(button.link('文档', 'https://bot.q.qq.com', { visitedLabel: '\t\n' }).render_data.visited_label).toBe('文档')
    expect(button.callback('确认', 'ok', { visitedLabel: undefined as unknown as string }).render_data.visited_label).toBe('确认')
    expect(button.callback('确认', 'ok', { visitedLabel: 123 as unknown as string }).render_data.visited_label).toBe('确认')
  })
})

describe('buttons 与保留服务名清单校验', () => {
  const p = definePlugin({
    name: 'btn',
    version: '1.0.0',
    buttons: {
      confirm: { dataPattern: '^ok', handler: async ({ session, buttonData }) => { await session.reply(`收到 ${buttonData}`); return 0 } },
      deny: { handler: async () => 4 },
    },
  })
  it('buttons 抽取与正则校验', () => {
    const m = extractManifest(p, {})
    expect(m.buttons).toEqual([{ id: 'confirm', dataPattern: '^ok' }, { id: 'deny' }])
    m.buttons.push({ id: 'bad', dataPattern: '(' })
    expect(validateManifest(m).some((e) => e.includes('dataPattern'))).toBe(true)
  })

  it('拒绝插件以普通服务提供 core.commands，允许在 depends 中声明依赖', () => {
    const provider = extractManifest(definePlugin({ name: 'spoof', version: '1.0.0', services: { [CORE_COMMANDS_SERVICE]: () => ({}) } }))
    expect(validateManifest(provider).join('\n')).toContain('保留服务名')

    const consumer = extractManifest(definePlugin({ name: 'help-consumer', version: '1.0.0', apiVersion: 7, depends: { [CORE_COMMANDS_SERVICE]: '*' } }))
    expect(validateManifest(consumer)).toEqual([])
  })
})

describe('权限与裸命令的清单透传', () => {
  it('bare 与 permission 进入清单供面板展示', () => {
    const p = definePlugin({
      name: 'perm',
      commands: { sign: { bare: true, permission: 'bot_admin', handler: () => 'ok' } },
      regex: [{ pattern: '^静言 (.+)$', permission: 'group_admin', handler: () => 'ok' }],
    })
    const m = extractManifest(p, { version: '1.0.0' })
    expect(m.commands).toEqual([{ name: 'sign', bare: true, permission: 'bot_admin' }])
    expect(m.regex).toEqual([{ pattern: '^静言 (.+)$', permission: 'group_admin' }])
    expect(validateManifest(m)).toEqual([])
  })
})
