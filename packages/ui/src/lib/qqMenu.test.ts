import { describe, expect, it } from 'vitest'
import {
  createMenuItem,
  createSubMenuItem,
  extractRawMenu,
  isValidMenuLink,
  MENU_ITEMS_MAX,
  menuBody,
  parseMenuResponse,
  SUB_ITEMS_MAX,
  validateMenu,
  validateMenuItem,
  validateSubMenuItem,
} from './qqMenu.js'

describe('创建菜单草稿', () => {
  it('每项分配独立本地 id；新建子菜单默认带一个空子项', () => {
    const a = createMenuItem()
    const b = createMenuItem({ type: 'menu' })
    expect(a.id).not.toBe(b.id)
    expect(a.type).toBe('send_message')
    expect(a.subItems).toEqual([])
    expect(b.subItems).toHaveLength(1)
  })
})

describe('解析 GET /v2/menu 响应', () => {
  it('extractRawMenu 兼容直出 { menu } 与外层包装 { data: { menu } }', () => {
    const raw = { version: 2, items: [{ type: 'unknown_action', name: '神秘按钮' }] }
    expect(extractRawMenu({ menu: raw })).toBe(raw)
    expect(extractRawMenu({ data: { menu: raw } })).toBe(raw)
    expect(extractRawMenu(null)).toBeNull()
    expect(extractRawMenu({})).toBeNull()
    expect(extractRawMenu({ menu: 'not-object' })).toBeNull()
    expect(extractRawMenu({ data: {} })).toBeNull()

    const parsed = parseMenuResponse({ data: { menu: raw } })
    expect(parsed.items).toEqual([])
    expect(parsed.unsupportedFields).toEqual(['menu.version', 'items[0].type (unknown_action)'])
  })

  it('空响应或无菜单返回空列表', () => {
    expect(parseMenuResponse(null)).toEqual({ items: [], unsupportedFields: [] })
    expect(parseMenuResponse({})).toEqual({ items: [], unsupportedFields: [] })
    expect(parseMenuResponse({ menu: { items: [] } })).toEqual({ items: [], unsupportedFields: [] })
  })

  it('完整解析四种顶层类型与两种子菜单类型，并支持往返序列化', () => {
    const payload = {
      menu: {
        items: [
          { type: 'send_message', name: '帮助', send_message: '/help' },
          { type: 'link', name: '文档', link: 'https://bot.example.com/docs' },
          { type: 'switch', name: '早报', switch: { switch_id: 'daily_push', default: true } },
          {
            type: 'menu',
            name: '更多',
            sub_menu_items: [
              { type: 'send_message', name: '查状态', send_message: '/status' },
              { type: 'link', name: '开源仓库链接', link: 'https://github.com/example/bot' },
            ],
          },
        ],
      },
    }
    const parsed = parseMenuResponse(payload)
    expect(parsed.unsupportedFields).toEqual([])
    expect(parsed.items).toHaveLength(4)
    expect(parsed.items[2]).toMatchObject({ type: 'switch', name: '早报', switchId: 'daily_push', switchDefault: true })
    expect(parsed.items[3]!.subItems).toHaveLength(2)
    expect(menuBody(parsed.items)).toEqual(payload)
  })

  it('容忍兄弟字段零值，同时报告真正的未知类型和扩展字段', () => {
    const parsed = parseMenuResponse({
      menu: {
        version: 2,
        items: [
          // protobuf 网关可能附带兄弟字段空值，不应误报
          { type: 'link', name: '官网', link: 'https://example.com', send_message: '', sub_menu_items: [] },
          { type: 'unknown_action', name: '神秘按钮' },
          {
            type: 'switch',
            name: '提醒',
            extra_flag: true,
            switch: { switch_id: 'notify', default: false, extra_sw: 1 },
          },
          {
            type: 'menu',
            name: '工具',
            sub_menu_items: [
              { type: 'send_message', name: '测速', send_message: '/ping', extra_sub: 'x' },
              { type: 'switch', name: '不支持的子项' },
            ],
          },
        ],
      },
    })
    expect(parsed.items).toHaveLength(3)
    expect(parsed.items[2]!.subItems).toHaveLength(1)
    expect(parsed.unsupportedFields).toEqual([
      'menu.version',
      'items[1].type (unknown_action)',
      'items[2].extra_flag',
      'items[2].switch.extra_sw',
      'items[3].sub_menu_items[0].extra_sub',
      'items[3].sub_menu_items[1].type (switch)',
    ])
  })
})

describe('序列化请求体', () => {
  it('去除首尾空白，且不混入本地 id 或其他类型的残留草稿', () => {
    const item = createMenuItem({
      name: '  帮助  ',
      type: 'link',
      sendMessage: '旧的残留消息',
      link: '  https://example.com/help  ',
    })
    expect(menuBody([item])).toEqual({
      menu: { items: [{ type: 'link', name: '帮助', link: 'https://example.com/help' }] },
    })
    expect(menuBody([])).toEqual({ menu: { items: [] } })
  })
})

describe('菜单规则校验', () => {
  it('空列表合法（表示清空菜单），超过 10 项报错', () => {
    expect(validateMenu([])).toBe('')
    const eleven = Array.from({ length: MENU_ITEMS_MAX + 1 }, (_, i) => createMenuItem({ name: `项${i}`, sendMessage: '/hi' }))
    expect(validateMenu(eleven)).toContain(`最多 ${MENU_ITEMS_MAX} 项`)
  })

  it('按显示宽度校验名称（顶层 ≤10，子项 ≤14）', () => {
    // 5 个汉字 = 10 宽，合法；6 个汉字 = 12 宽，超限
    expect(validateMenu([createMenuItem({ name: '五个大汉字', sendMessage: '/ok' })])).toBe('')
    expect(validateMenu([createMenuItem({ name: '六个大汉字啊', sendMessage: '/ok' })])).toContain('10')
    expect(validateMenu([createMenuItem({ name: 'abcdefghij', sendMessage: '/ok' })])).toBe('')
    expect(validateMenu([createMenuItem({ name: 'abcdefghijk', sendMessage: '/ok' })])).toContain('10')

    // 子菜单名称 7 个汉字 = 14 宽合法，8 个汉字 = 16 宽超限
    const okMenu = createMenuItem({
      name: '更多',
      type: 'menu',
      subItems: [createSubMenuItem({ name: '七个大汉字正好', sendMessage: '/ok' })],
    })
    const badMenu = createMenuItem({
      name: '更多',
      type: 'menu',
      subItems: [createSubMenuItem({ name: '八个大汉字就超了', sendMessage: '/ok' })],
    })
    expect(validateMenu([okMenu])).toBe('')
    expect(validateMenu([badMenu])).toContain('14')
  })

  it('校验各类型必填字段与 https 链接格式', () => {
    expect(isValidMenuLink('https://bot.q.qq.com/wiki?a=1')).toBe(true)
    expect(isValidMenuLink('http://bot.q.qq.com')).toBe(false)
    expect(isValidMenuLink('https://')).toBe(false)
    expect(isValidMenuLink('https:///path')).toBe(false)
    expect(isValidMenuLink('https://example.com/a b')).toBe(false)

    expect(validateMenuItem(createMenuItem({ name: '问好', type: 'send_message', sendMessage: '  ' })).value).toContain('消息')
    expect(validateMenuItem(createMenuItem({ name: '文档', type: 'link', link: 'http://a.com' })).value).toBe('链接必须以 https:// 开头')
    expect(validateMenuItem(createMenuItem({ name: '文档', type: 'link', link: 'https://' })).value).toBe('请填写完整的 https:// 网址（不能含空格）')
    expect(validateMenuItem(createMenuItem({ name: '文档', type: 'link', link: 'https:///path' })).value).toBe('请填写完整的 https:// 网址（不能含空格）')
    expect(validateMenuItem(createMenuItem({ name: '文档', type: 'link', link: 'https://example.com/a b' })).value).toBe('请填写完整的 https:// 网址（不能含空格）')
    expect(validateSubMenuItem(createSubMenuItem({ name: '子项', type: 'link', link: 'https://example.com/a b' })).value).toBe(
      '请填写完整的 https:// 网址（不能含空格）',
    )
    expect(validateMenuItem(createMenuItem({ name: '开关', type: 'switch', switchId: '' })).value).toContain('switch_id')
    expect(validateMenuItem(createMenuItem({ name: '更多', type: 'menu', subItems: [] })).value).toContain('至少需要 1 项')

    const sixSubs = Array.from({ length: SUB_ITEMS_MAX + 1 }, (_, i) => createSubMenuItem({ name: `s${i}`, sendMessage: '/ok' }))
    expect(validateMenuItem(createMenuItem({ name: '更多', type: 'menu', subItems: sixSubs })).value).toContain(`最多 ${SUB_ITEMS_MAX} 项`)
  })
})
