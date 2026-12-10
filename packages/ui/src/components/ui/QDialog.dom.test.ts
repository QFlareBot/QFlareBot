import { mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { nextTick } from 'vue'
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
})
