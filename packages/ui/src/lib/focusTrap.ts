/** 对话框、抽屉共用：Tab 在容器里循环，打开时把焦点移进去 */

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
const AUTOFOCUSABLE = `${FOCUSABLE}, area[href], [tabindex], [contenteditable]:not([contenteditable="false"])`

function readStyle(el: HTMLElement): CSSStyleDeclaration {
  const view = el.ownerDocument.defaultView
  return view ? view.getComputedStyle(el) : getComputedStyle(el)
}

/**
 * 判断元素在容器内是否可见且可参与焦点遍历。
 * 不用 `offsetParent !== null`：`position: fixed` 元素的 `offsetParent` 在浏览器里同样为 null。
 */
function isVisible(el: HTMLElement, root: HTMLElement): boolean {
  let cur: HTMLElement | null = el
  let sawVisible = false

  while (cur) {
    if (cur.hidden || cur.inert || cur.hasAttribute('hidden') || cur.hasAttribute('inert')) return false
    const style = readStyle(cur)
    if (style.display === 'none') return false
    if (style.visibility === 'hidden' || style.visibility === 'collapse') {
      if (!sawVisible) return false
    } else if (style.visibility === 'visible') {
      sawVisible = true
    }
    if (cur === root) break
    cur = cur.parentElement
  }
  return true
}

function isNativeDisabled(el: HTMLElement): boolean {
  return (el as HTMLButtonElement).disabled === true || el.hasAttribute('disabled') || el.matches(':disabled')
}

function isDisabled(el: HTMLElement): boolean {
  return isNativeDisabled(el) || el.getAttribute('aria-disabled') === 'true'
}

function canAutofocus(el: HTMLElement, root: HTMLElement): boolean {
  return !isDisabled(el) && isVisible(el, root) && el.matches(AUTOFOCUSABLE)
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
  const prev = document.activeElement
  const tried = new Set<HTMLElement>()
  for (const el of candidates) {
    if (!el || tried.has(el)) continue
    tried.add(el)
    el.focus({ preventScroll: true })
    if (el.contains(document.activeElement) || (document.activeElement !== prev && root.contains(document.activeElement))) return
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
