import { afterEach, describe, expect, it, vi } from 'vitest'
import { trapTab } from './focusTrap.js'

function makeEl(focusFn = vi.fn(), position = 0) {
  return {
    offsetParent: {},
    focus: focusFn,
    compareDocumentPosition: vi.fn(() => position),
  } as unknown as HTMLElement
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
})
