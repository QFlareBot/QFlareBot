import { afterEach, describe, expect, it, vi } from 'vitest'
import { focusFirst, trapTab } from './focusTrap.js'

interface StubElOptions {
  focus?: ReturnType<typeof vi.fn>
  position?: number
  offsetParent?: object | null
  parentElement?: HTMLElement | null
  hidden?: boolean
  inert?: boolean
  attrs?: Record<string, string>
  computed?: { display?: string; visibility?: string; position?: string }
}

function makeEl(focusFn: ReturnType<typeof vi.fn> | StubElOptions = vi.fn(), position = 0) {
  const opts: StubElOptions = typeof focusFn === 'function' ? { focus: focusFn, position } : focusFn
  const attrs = opts.attrs ?? {}
  return {
    offsetParent: 'offsetParent' in opts ? opts.offsetParent : {},
    parentElement: opts.parentElement ?? null,
    hidden: opts.hidden ?? false,
    inert: opts.inert ?? false,
    hasAttribute: (name: string) => name in attrs,
    focus: opts.focus ?? vi.fn(),
    compareDocumentPosition: vi.fn(() => opts.position ?? 0),
    __computed: opts.computed,
  } as unknown as HTMLElement & { __computed?: { display?: string; visibility?: string; position?: string } }
}

function makeEvent(shiftKey = false) {
  const preventDefault = vi.fn()
  return {
    event: { key: 'Tab', shiftKey, preventDefault } as unknown as KeyboardEvent,
    preventDefault,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('trapTab', () => {
  it('焦点在容器外时，正向 Tab 也拉回第一个可聚焦元素，Shift+Tab 拉回最后一个', () => {
    const firstFocus = vi.fn()
    const lastFocus = vi.fn()
    const first = makeEl(firstFocus)
    const last = makeEl(lastFocus)
    const outside = makeEl()

    vi.stubGlobal('Node', { DOCUMENT_POSITION_PRECEDING: 2 })
    vi.stubGlobal('document', { activeElement: outside })

    const root = {
      querySelectorAll: () => [first, last],
      contains: (el: unknown) => el === first || el === last,
    } as unknown as HTMLElement

    const fwd = makeEvent(false)
    trapTab(fwd.event, root)
    expect(fwd.preventDefault).toHaveBeenCalledTimes(1)
    expect(firstFocus).toHaveBeenCalledTimes(1)
    expect(lastFocus).not.toHaveBeenCalled()

    const back = makeEvent(true)
    trapTab(back.event, root)
    expect(back.preventDefault).toHaveBeenCalledTimes(1)
    expect(lastFocus).toHaveBeenCalledTimes(1)
  })

  it('在首尾元素上循环折返', () => {
    const firstFocus = vi.fn()
    const lastFocus = vi.fn()
    const first = makeEl(firstFocus)
    const last = makeEl(lastFocus)

    vi.stubGlobal('Node', { DOCUMENT_POSITION_PRECEDING: 2 })
    const doc = { activeElement: last }
    vi.stubGlobal('document', doc)

    const root = {
      querySelectorAll: () => [first, last],
      contains: (el: unknown) => el === first || el === last,
    } as unknown as HTMLElement

    const fwd = makeEvent(false)
    trapTab(fwd.event, root)
    expect(fwd.preventDefault).toHaveBeenCalledTimes(1)
    expect(firstFocus).toHaveBeenCalledTimes(1)

    doc.activeElement = first
    const back = makeEvent(true)
    trapTab(back.event, root)
    expect(back.preventDefault).toHaveBeenCalledTimes(1)
    expect(lastFocus).toHaveBeenCalledTimes(1)
  })

  it('position: fixed 元素即使 offsetParent 为 null 也保持可聚焦与参与 Tab 循环', () => {
    const fixedFocus = vi.fn()
    const normalFocus = vi.fn()
    const root = makeEl({ computed: { display: 'block', visibility: 'visible' } })
    const fixedBtn = makeEl({
      focus: fixedFocus,
      offsetParent: null,
      parentElement: root,
      computed: { display: 'inline-flex', visibility: 'visible', position: 'fixed' },
    })
    const normalBtn = makeEl({
      focus: normalFocus,
      parentElement: root,
      computed: { display: 'inline-flex', visibility: 'visible' },
    })

    vi.stubGlobal('Node', { DOCUMENT_POSITION_PRECEDING: 2 })
    vi.stubGlobal('getComputedStyle', (el: { __computed?: Record<string, string> }) => ({
      display: 'block',
      visibility: 'visible',
      ...el.__computed,
    }))
    const doc = { activeElement: normalBtn }
    vi.stubGlobal('document', doc)

    Object.assign(root, {
      querySelector: () => null,
      querySelectorAll: () => [fixedBtn, normalBtn],
      contains: (el: unknown) => el === fixedBtn || el === normalBtn,
    })

    focusFirst(root)
    expect(fixedFocus).toHaveBeenCalledTimes(1)

    const fwd = makeEvent(false)
    trapTab(fwd.event, root)
    expect(fwd.preventDefault).toHaveBeenCalledTimes(1)
    expect(fixedFocus).toHaveBeenCalledTimes(2)
  })

  it('过滤 display:none、visibility:hidden、hidden 与 inert 及其后代，但允许 visibility:visible 子项覆盖', () => {
    const visibleFocus = vi.fn()
    const overrideFocus = vi.fn()
    const hiddenFocus = vi.fn()

    const root = makeEl({ computed: { display: 'block', visibility: 'visible' } })
    const displayNoneWrap = makeEl({ parentElement: root, computed: { display: 'none', visibility: 'visible' } })
    const hiddenWrap = makeEl({ parentElement: root, hidden: true })
    const inertWrap = makeEl({ parentElement: root, inert: true })
    const visHiddenWrap = makeEl({ parentElement: root, computed: { display: 'block', visibility: 'hidden' } })

    const selfNone = makeEl({ focus: hiddenFocus, parentElement: root, computed: { display: 'none', visibility: 'visible' } })
    const ancNone = makeEl({ focus: hiddenFocus, parentElement: displayNoneWrap, computed: { display: 'inline-block', visibility: 'visible' } })
    const selfVisHidden = makeEl({ focus: hiddenFocus, parentElement: root, computed: { display: 'inline-block', visibility: 'hidden' } })
    const ancHidden = makeEl({ focus: hiddenFocus, parentElement: hiddenWrap, computed: { display: 'inline-block', visibility: 'visible' } })
    const ancInert = makeEl({ focus: hiddenFocus, parentElement: inertWrap, computed: { display: 'inline-block', visibility: 'visible' } })
    const okBtn = makeEl({ focus: visibleFocus, parentElement: root, computed: { display: 'inline-block', visibility: 'visible' } })
    const overrideBtn = makeEl({ focus: overrideFocus, parentElement: visHiddenWrap, computed: { display: 'inline-block', visibility: 'visible' } })

    vi.stubGlobal('Node', { DOCUMENT_POSITION_PRECEDING: 2 })
    vi.stubGlobal('getComputedStyle', (el: { __computed?: Record<string, string> }) => ({
      display: 'block',
      visibility: 'visible',
      ...el.__computed,
    }))
    vi.stubGlobal('document', { activeElement: overrideBtn })

    const all = [selfNone, ancNone, selfVisHidden, ancHidden, ancInert, okBtn, overrideBtn]
    Object.assign(root, {
      querySelector: () => selfNone, // data-autofocus 落在隐藏元素上时应回退到第一个可见项
      querySelectorAll: () => all,
      contains: (el: unknown) => all.includes(el as HTMLElement),
    })

    focusFirst(root)
    expect(hiddenFocus).not.toHaveBeenCalled()
    expect(visibleFocus).toHaveBeenCalledTimes(1)

    const fwd = makeEvent(false)
    trapTab(fwd.event, root)
    expect(visibleFocus).toHaveBeenCalledTimes(2)
    expect(hiddenFocus).not.toHaveBeenCalled()

    vi.stubGlobal('document', { activeElement: okBtn })
    const back = makeEvent(true)
    trapTab(back.event, root)
    expect(overrideFocus).toHaveBeenCalledTimes(1)
  })
})
