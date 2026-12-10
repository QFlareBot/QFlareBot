/**
 * QQ 单聊自定义菜单（GET/PUT /v2/menu）的规则、数据整理与校验。
 *
 * 顶层最多 10 项，名称显示宽度 ≤10（约 5 个汉字）；
 * 子菜单（type = menu）下 1～5 项，子项名称显示宽度 ≤14（约 7 个汉字），只支持 send_message 与 link。
 * 空列表合法：保存 `{ menu: { items: [] } }` 表示清空线上菜单。
 */
import { displayWidth } from './qqPanel.js'

export const MENU_ITEMS_MAX = 10
export const MENU_NAME_MAX = 10
export const SUB_ITEMS_MAX = 5
export const SUB_NAME_MAX = 14

export type MenuItemType = 'send_message' | 'link' | 'switch' | 'menu'
export type SubMenuItemType = 'send_message' | 'link'

const MENU_TYPES: readonly MenuItemType[] = ['send_message', 'link', 'switch', 'menu']
const SUB_MENU_TYPES: readonly SubMenuItemType[] = ['send_message', 'link']
const ITEM_SIBLINGS = new Set(['send_message', 'link', 'switch', 'sub_menu_items'])
const SUB_SIBLINGS = new Set(['send_message', 'link'])

export const MENU_TYPE_OPTIONS: Array<{ value: MenuItemType; label: string }> = [
  { value: 'send_message', label: '发送消息' },
  { value: 'link', label: '跳转链接' },
  { value: 'switch', label: '开关按钮' },
  { value: 'menu', label: '子菜单' },
]

export const SUB_MENU_TYPE_OPTIONS: Array<{ value: SubMenuItemType; label: string }> = [
  { value: 'send_message', label: '发送消息' },
  { value: 'link', label: '跳转链接' },
]

export const MENU_TYPE_LABELS: Record<MenuItemType, string> = {
  send_message: '发送消息',
  link: '跳转链接',
  switch: '开关',
  menu: '子菜单',
}

export interface SubMenuDraftItem {
  /** 本地稳定 key，排序或删除时保持列表节点与焦点不串位 */
  id: string
  name: string
  type: SubMenuItemType
  sendMessage: string
  link: string
}

export interface MenuDraftItem {
  /** 本地稳定 key，排序或删除时保持列表节点与焦点不串位 */
  id: string
  name: string
  type: MenuItemType
  sendMessage: string
  link: string
  switchId: string
  switchDefault: boolean
  subItems: SubMenuDraftItem[]
}

export interface ParsedMenuResponse {
  items: MenuDraftItem[]
  /** 平台响应里出现了可视化编辑器暂不支持的类型或扩展字段（提示用户必要时用下方 JSON 编辑） */
  unsupportedFields: string[]
}

export interface SubItemErrors {
  name: string
  value: string
}

export interface MenuItemErrors {
  name: string
  value: string
  subItems: SubItemErrors[]
}

let seq = 0
const genId = () => `menu_${++seq}`
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isZero = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)
const str = (v: unknown) => (typeof v === 'string' ? v : '')

export function createSubMenuItem(init: Partial<Omit<SubMenuDraftItem, 'id'>> = {}): SubMenuDraftItem {
  return {
    id: genId(),
    name: init.name ?? '',
    type: init.type ?? 'send_message',
    sendMessage: init.sendMessage ?? '',
    link: init.link ?? '',
  }
}

export function createMenuItem(init: Partial<Omit<MenuDraftItem, 'id'>> = {}): MenuDraftItem {
  const type = init.type ?? 'send_message'
  return {
    id: genId(),
    name: init.name ?? '',
    type,
    sendMessage: init.sendMessage ?? '',
    link: init.link ?? '',
    switchId: init.switchId ?? '',
    switchDefault: init.switchDefault ?? false,
    subItems: init.subItems !== undefined ? init.subItems : type === 'menu' ? [createSubMenuItem()] : [],
  }
}

function collectExtraKeys(obj: Record<string, unknown>, prefix: string, allowed: Set<string>, siblings: Set<string>, out: string[]) {
  for (const key of Object.keys(obj)) {
    if (allowed.has(key) || (siblings.has(key) && isZero(obj[key]))) continue
    out.push(`${prefix}.${key}`)
  }
}

function parseSubItems(rawList: unknown, itemIndex: number, unsupported: string[]): SubMenuDraftItem[] {
  if (!Array.isArray(rawList)) return []
  const out: SubMenuDraftItem[] = []
  rawList.forEach((raw, j) => {
    const path = `items[${itemIndex}].sub_menu_items[${j}]`
    if (!isRecord(raw)) return void unsupported.push(path)
    if (typeof raw.type !== 'string' || !(SUB_MENU_TYPES as readonly string[]).includes(raw.type)) {
      return void unsupported.push(`${path}.type (${String(raw.type ?? '空')})`)
    }
    const type = raw.type as SubMenuItemType
    collectExtraKeys(raw, path, new Set(['type', 'name', type]), SUB_SIBLINGS, unsupported)
    out.push(createSubMenuItem({ name: str(raw.name), type, sendMessage: type === 'send_message' ? str(raw.send_message) : '', link: type === 'link' ? str(raw.link) : '' }))
  })
  return out
}

/** 从 GET /v2/menu（直出 { menu } 或外层包了 { data: { menu } }）抽出原始 menu 对象 */
export function extractRawMenu(data: unknown): Record<string, unknown> | null {
  const root = isRecord(data) ? data : null
  if (isRecord(root?.menu)) return root.menu
  if (isRecord(root?.data) && isRecord(root.data.menu)) return root.data.menu
  return null
}

/**
 * 解析 GET /v2/menu 的返回体。
 * 容忍 protobuf 风格网关可能带出的兄弟字段零值（空串、空数组、null），但真正的未知类型或扩展字段会记入 unsupportedFields 提醒用户。
 */
export function parseMenuResponse(data: unknown): ParsedMenuResponse {
  const unsupportedFields: string[] = []
  const menu = extractRawMenu(data)
  if (!menu) return { items: [], unsupportedFields }

  for (const key of Object.keys(menu)) if (key !== 'items' && !isZero(menu[key])) unsupportedFields.push(`menu.${key}`)
  if (menu.items === undefined || menu.items === null) return { items: [], unsupportedFields }
  if (!Array.isArray(menu.items)) return { items: [], unsupportedFields: [...unsupportedFields, 'menu.items'] }

  const items: MenuDraftItem[] = []
  menu.items.forEach((raw, i) => {
    const path = `items[${i}]`
    if (!isRecord(raw)) return void unsupportedFields.push(path)
    if (typeof raw.type !== 'string' || !(MENU_TYPES as readonly string[]).includes(raw.type)) {
      return void unsupportedFields.push(`${path}.type (${String(raw.type ?? '空')})`)
    }
    const type = raw.type as MenuItemType
    const payloadKey = type === 'menu' ? 'sub_menu_items' : type
    collectExtraKeys(raw, path, new Set(['type', 'name', payloadKey]), ITEM_SIBLINGS, unsupportedFields)

    const sw = type === 'switch' && isRecord(raw.switch) ? raw.switch : null
    if (sw) collectExtraKeys(sw, `${path}.switch`, new Set(['switch_id', 'default']), new Set(), unsupportedFields)

    items.push(
      createMenuItem({
        name: str(raw.name),
        type,
        sendMessage: type === 'send_message' ? str(raw.send_message) : '',
        link: type === 'link' ? str(raw.link) : '',
        switchId: sw ? str(sw.switch_id) : '',
        switchDefault: sw ? Boolean(sw.default) : false,
        subItems: type === 'menu' ? parseSubItems(raw.sub_menu_items, i, unsupportedFields) : [],
      }),
    )
  })

  return { items, unsupportedFields }
}

/** 草稿转成 PUT /v2/menu 的请求体 */
export function menuBody(items: readonly MenuDraftItem[]): { menu: { items: Array<Record<string, unknown>> } } {
  return {
    menu: {
      items: items.map((item) => {
        const base = { type: item.type, name: item.name.trim() }
        if (item.type === 'send_message') return { ...base, send_message: item.sendMessage.trim() }
        if (item.type === 'link') return { ...base, link: item.link.trim() }
        if (item.type === 'switch') return { ...base, switch: { switch_id: item.switchId.trim(), default: item.switchDefault } }
        return {
          ...base,
          sub_menu_items: item.subItems.map((sub) =>
            sub.type === 'send_message'
              ? { type: 'send_message', name: sub.name.trim(), send_message: sub.sendMessage.trim() }
              : { type: 'link', name: sub.name.trim(), link: sub.link.trim() },
          ),
        }
      }),
    },
  }
}

/** 跳转链接必须是以 https:// 开头的合法网址，不能含空白 */
export function isValidMenuLink(url: string): boolean {
  const s = url.trim()
  if (!s.startsWith('https://') || s.startsWith('https:///') || /\s/.test(s)) return false
  try {
    const u = new URL(s)
    return u.protocol === 'https:' && u.hostname.length > 0
  } catch {
    return false
  }
}

function validateLinkOrMessage(type: SubMenuItemType, sendMessage: string, link: string): string {
  if (type === 'send_message') return sendMessage.trim() ? '' : '请填写要发送的消息内容'
  const s = link.trim()
  if (!s) return '请填写跳转链接'
  if (!s.startsWith('https://')) return '链接必须以 https:// 开头'
  return isValidMenuLink(s) ? '' : '请填写完整的 https:// 网址（不能含空格）'
}

export function validateSubMenuItem(sub: SubMenuDraftItem): SubItemErrors {
  const name = !sub.name.trim() ? '请填写子菜单名称' : displayWidth(sub.name) > SUB_NAME_MAX ? `名称宽度不能超过 ${SUB_NAME_MAX}（约 7 个汉字）` : ''
  return { name, value: validateLinkOrMessage(sub.type, sub.sendMessage, sub.link) }
}

export function validateMenuItem(item: MenuDraftItem): MenuItemErrors {
  const name = !item.name.trim() ? '请填写菜单名称' : displayWidth(item.name) > MENU_NAME_MAX ? `名称宽度不能超过 ${MENU_NAME_MAX}（约 5 个汉字）` : ''
  if (item.type === 'send_message' || item.type === 'link') {
    return { name, value: validateLinkOrMessage(item.type, item.sendMessage, item.link), subItems: [] }
  }
  if (item.type === 'switch') {
    return { name, value: item.switchId.trim() ? '' : '请填写开关标识（switch_id）', subItems: [] }
  }
  const value = !item.subItems.length ? '子菜单至少需要 1 项' : item.subItems.length > SUB_ITEMS_MAX ? `子菜单最多 ${SUB_ITEMS_MAX} 项` : ''
  return { name, value, subItems: item.subItems.map(validateSubMenuItem) }
}

/** 整份菜单校验：空列表合法（表示清空菜单），返回首条错误说明或空串 */
export function validateMenu(items: readonly MenuDraftItem[]): string {
  if (items.length > MENU_ITEMS_MAX) return `自定义菜单最多 ${MENU_ITEMS_MAX} 项，现在有 ${items.length} 项`
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    const label = item.name.trim() ? `「${item.name.trim()}」` : `第 ${i + 1} 项`
    const err = validateMenuItem(item)
    if (err.name) return `${label}：${err.name}`
    if (err.value) return `${label}：${err.value}`
    for (let j = 0; j < err.subItems.length; j++) {
      const sub = item.subItems[j]!
      const subErr = err.subItems[j]!
      const subLabel = sub.name.trim() ? `「${sub.name.trim()}」` : `第 ${j + 1} 个子项`
      if (subErr.name) return `${label} › ${subLabel}：${subErr.name}`
      if (subErr.value) return `${label} › ${subLabel}：${subErr.value}`
    }
  }
  return ''
}
