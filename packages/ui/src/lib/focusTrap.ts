/** 对话框、抽屉共用：Tab 在容器里循环，打开时把焦点移进去 */

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
const AUTOFOCUSABLE = `${FOCUSABLE}, area[href], [tabindex], [contenteditable]:not([contenteditable="false"])`

function readStyle(el: HTMLElement): { style: Pick<CSSStyleDeclaration, 'display' | 'visibility'> | undefined; computed: boolean } {
  const view = el.ownerDocument?.defaultView
  if (view && typeof view.getComputedStyle === 'function') return { style: view.getComputedStyle(el), computed: true }
  if (typeof getComputedStyle === 'function') return { style: getComputedStyle(el), computed: true }
  return { style: el.style, computed: false }
}

/**
 * 判断元素在容器内是否可见且可参与焦点遍历。
 * 不用 `offsetParent !== null`：`position: fixed` 元素的 `offsetParent` 在浏览器里同样为 null。
 */
function isVisible(el: HTMLElement, root: HTMLElement): boolean {
  let cur: HTMLElement | null = el
  let sawVisible = false
  let hasComputed = false

  while (cur) {
    if (cur.hidden || cur.inert || cur.hasAttribute?.('hidden') || cur.hasAttribute?.('inert')) return false
    const { style, computed } = readStyle(cur)
    if (computed) hasComputed = true
    if (style) {
      if (style.display === 'none') return false
      if (style.visibility === 'hidden' || style.visibility === 'collapse') {
        if (!sawVisible) return false
      } else if (style.visibility === 'visible') {
        sawVisible = true
      }
    }
    if (cur === root) break
    cur = cur.parentElement ?? null
  }
  return hasComputed ? true : el.offsetParent !== null || el.style?.position === 'fixed'
}

function isNativeDisabled(el: HTMLElement): boolean {
  return (el as HTMLButtonElement).disabled === true || Boolean(el.hasAttribute?.('disabled')) || Boolean(el.matches?.(':disabled'))
}

function isDisabled(el: HTMLElement): boolean {
  return isNativeDisabled(el) || el.getAttribute?.('aria-disabled') === 'true'
}

function canAutofocus(el: HTMLElement, root: HTMLElement): boolean {
  if (isDisabled(el) || !isVisible(el, root)) return false
  if (typeof HTMLElement !== 'undefined' && el instanceof HTMLElement) return el.matches(AUTOFOCUSABLE)
  return true
}

function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (el) => !isNativeDisabled(el) && (isVisible(el, root) || el === document.activeElement),
  )
}

/** 优先带 data-autofocus 且可聚焦的元素，没有就第一个能聚焦的，再兜底到容器本身 */
export function focusFirst(root: HTMLElement): void {
  const auto = root.querySelector<HTMLElement>('[data-autofocus]:not(:disabled):not([aria-disabled="true"])')
  const candidates = [auto && canAutofocus(auto, root) ? auto : null, ...focusables(root), root]
  const realDom = typeof HTMLElement !== 'undefined' && root instanceof HTMLElement
  const prev = realDom ? document.activeElement : null
  const tried = new Set<HTMLElement>()
  for (const el of candidates) {
    if (!el || tried.has(el)) continue
    tried.add(el)
    el.focus({ preventScroll: true })
    if (!realDom || el.contains(document.activeElement) || (document.activeElement !== prev && root.contains(document.activeElement))) return
  }
}

/** 在 keydown 里调用：Tab / Shift+Tab 到头时绕回另一端 */
export function trapTab(e: KeyboardEvent, root: HTMLElement): void {
  if (e.key !== 'Tab') return
  const list = focusables(root)
  if (!list.length) {
    e.preventDefault()
    return
  }
  const first = list[0]!
  const last = list[list.length - 1]!
  const active = document.activeElement
  const inside = !!active && root.contains(active)
  // 初始焦点可以在容器本身或标题这类不参与 Tab 顺序的元素上。
  const beforeFirst = inside && Boolean(first.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_PRECEDING)
  if (e.shiftKey && (!inside || active === first || beforeFirst)) {
    e.preventDefault()
    last.focus()
  } else if (!e.shiftKey && (!inside || active === last)) {
    e.preventDefault()
    first.focus()
  }
}
