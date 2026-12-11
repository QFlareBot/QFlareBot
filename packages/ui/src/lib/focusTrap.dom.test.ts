import { afterEach, describe, expect, it } from 'vitest'
import { focusFirst, trapTab } from './focusTrap.js'

function makeRoot(html: string): HTMLElement {
  const root = document.createElement('div')
  root.tabIndex = -1
  root.innerHTML = html
  document.body.appendChild(root)
  return root
}

function pressTab(root: HTMLElement, shiftKey = false): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })
  trapTab(ev, root)
  return ev
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('focusTrap', () => {
  it('focusFirst 优先聚焦可见的 data-autofocus（含 tabindex="-1"），跳过禁用、不可聚焦和拒绝聚焦的候选', () => {
    const withTitle = makeRoot('<h2 id="t" tabindex="-1" data-autofocus>标题</h2><button id="b">确定</button>')
    focusFirst(withTitle)
    expect(document.activeElement).toBe(withTitle.querySelector('#t'))

    const disabledAuto = makeRoot('<div id="plain" data-autofocus>普通</div><button id="ok">确定</button>')
    focusFirst(disabledAuto)
    expect(document.activeElement).toBe(disabledAuto.querySelector('#ok'))

    const ariaDisabled = makeRoot('<button id="ok">取消</button><button id="a" aria-disabled="true" data-autofocus>确认</button>')
    focusFirst(ariaDisabled)
    expect(document.activeElement).toBe(ariaDisabled.querySelector('#ok'))

    const allDisabled = makeRoot('<span role="link" aria-disabled="true" data-autofocus>链</span><button disabled>禁</button>')
    focusFirst(allDisabled)
    expect(document.activeElement).toBe(allDisabled)

    const fallback = makeRoot('<button id="first">一</button><button id="second">二</button>')
    fallback.querySelector<HTMLButtonElement>('#first')!.focus = () => {}
    focusFirst(fallback)
    expect(document.activeElement).toBe(fallback.querySelector('#second'))
  })

  it('过滤 display:none / visibility:hidden / hidden / inert 后代，保留 visibility:visible 覆盖与 position:fixed', () => {
    const root = makeRoot(`
      <button id="self-none" style="display:none" data-autofocus>隐藏</button>
      <div style="display:none"><button id="anc-none">祖先隐藏</button></div>
      <div hidden><button id="anc-hidden">hidden</button></div>
      <div inert><button id="anc-inert">inert</button></div>
      <button id="vis-hidden" style="visibility:hidden">不可见</button>
      <button id="fixed" style="position:fixed">固定</button>
      <div style="visibility:hidden"><button id="vis-override" style="visibility:visible">覆写可见</button></div>
    `)
    const fixed = root.querySelector<HTMLButtonElement>('#fixed')!
    const override = root.querySelector<HTMLButtonElement>('#vis-override')!

    focusFirst(root)
    expect(document.activeElement).toBe(fixed)

    override.focus()
    expect(pressTab(root, false).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(fixed)

    expect(pressTab(root, true).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(override)
  })

  it('trapTab 在容器外、标题前与首尾之间循环，无可用控件时拦截 Tab', () => {
    const outside = document.createElement('button')
    document.body.appendChild(outside)
    const root = makeRoot('<h2 id="h" tabindex="-1">标题</h2><button id="first">一</button><button id="last">二</button>')
    const [h, first, last] = ['#h', '#first', '#last'].map((s) => root.querySelector<HTMLElement>(s)!)

    outside.focus()
    expect(pressTab(root, false).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(first)

    outside.focus()
    expect(pressTab(root, true).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(last)

    // 焦点位于首个控件之前的标题上时，Shift+Tab 直接绕到末尾
    h!.focus()
    expect(pressTab(root, true).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(last)

    const empty = makeRoot('<button disabled>禁</button>')
    empty.focus()
    expect(pressTab(empty, false).defaultPrevented).toBe(true)
  })
})
