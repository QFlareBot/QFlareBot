import { mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { nextTick } from 'vue'
import { focusFirst } from '../../lib/focusTrap.js'
import QDialog from './QDialog.vue'

let wrapper: VueWrapper | null = null

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('QDialog', () => {
  it('Teleport 到 document.body，设 aria-modal="true"，按 Escape 发 close，关闭后把焦点还给打开者', async () => {
    const opener = document.createElement('button')
    opener.textContent = '打开对话框'
    document.body.appendChild(opener)
    opener.focus()
    expect(document.activeElement).toBe(opener)

    const host = document.createElement('div')
    document.body.appendChild(host)

    wrapper = mount(QDialog, {
      props: { open: false, labelledby: 'dlg-title' },
      slots: {
        default: '<h2 id="dlg-title">确认操作</h2><button type="button" data-autofocus>确定</button>',
      },
      attachTo: host,
    })

    await wrapper.setProps({ open: true })
    await nextTick()

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog).not.toBeNull()
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.getAttribute('aria-labelledby')).toBe('dlg-title')
    // 确实 Teleport 到 body，而不是留在挂点 host 里
    expect(host.contains(dialog)).toBe(false)
    expect(dialog.contains(document.activeElement)).toBe(true)

    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(wrapper.emitted('close')).toHaveLength(1)

    await wrapper.setProps({ open: false })
    await nextTick()
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('data-autofocus 按钮被禁用时（如 0 项可装的预检框），焦点落到下一个可用按钮且 Esc / Tab 正常生效', async () => {
    const opener = document.createElement('button')
    opener.textContent = '触发按钮'
    document.body.appendChild(opener)
    opener.focus()

    wrapper = mount(QDialog, {
      props: { open: false, labelledby: 'preview-title' },
      slots: {
        default:
          '<h2 id="preview-title">安装预检</h2><button type="button" id="cancel-btn">取消</button><button type="button" id="confirm-btn" disabled data-autofocus>确认安装 0 个</button>',
      },
      attachTo: document.body,
    })

    await wrapper.setProps({ open: true })
    await nextTick()

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
    const cancelBtn = dialog.querySelector<HTMLButtonElement>('#cancel-btn')!
    expect(document.activeElement).toBe(cancelBtn)

    // Tab 停留在对话框内，不漏到遮罩后面
    const tabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    document.activeElement!.dispatchEvent(tabEvent)
    expect(tabEvent.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(cancelBtn)

    // Escape 从当前焦点冒泡关闭对话框
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('所有按钮都禁用或 data-autofocus 不可聚焦时回退到对话框面板本身，Esc 仍能关闭', async () => {
    const opener = document.createElement('button')
    document.body.appendChild(opener)
    opener.focus()

    wrapper = mount(QDialog, {
      props: { open: true, labelledby: 'all-disabled-title' },
      slots: {
        default:
          '<h2 id="all-disabled-title">处理中</h2><button type="button" disabled>取消</button><button type="button" disabled data-autofocus>确认</button>',
      },
      attachTo: document.body,
    })
    await nextTick()

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
    expect(document.activeElement).toBe(dialog)

    const tabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    document.activeElement!.dispatchEvent(tabEvent)
    expect(tabEvent.defaultPrevented).toBe(true)

    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('带 tabindex="-1" 的可见 data-autofocus 标题仍正常聚焦，无 tabindex 的普通元素则回退到首个按钮', async () => {
    wrapper = mount(QDialog, {
      props: { open: true, labelledby: 'release-title' },
      slots: {
        default: '<h2 id="release-title" tabindex="-1" data-autofocus>框架版本</h2><button type="button" id="ok">关闭</button>',
      },
      attachTo: document.body,
    })
    await nextTick()
    expect(document.activeElement).toBe(document.body.querySelector('#release-title'))

    wrapper.unmount()
    wrapper = mount(QDialog, {
      props: { open: true, labelledby: 'div-title' },
      slots: {
        default: '<div id="plain" data-autofocus>不可聚焦</div><button type="button" id="fallback-btn">确定</button>',
      },
      attachTo: document.body,
    })
    await nextTick()
    expect(document.activeElement).toBe(document.body.querySelector('#fallback-btn'))
  })

  it('首个候选控件未能接收焦点时，继续尝试后续可聚焦元素而非直接回退到容器', () => {
    const root = document.createElement('div')
    root.tabIndex = -1
    const first = document.createElement('button')
    const second = document.createElement('button')
    first.focus = () => {}
    root.append(first, second)
    document.body.appendChild(root)

    focusFirst(root)
    expect(document.activeElement).toBe(second)
  })
})
