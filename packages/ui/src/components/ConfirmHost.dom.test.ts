import { mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { nextTick } from 'vue'
import { useConfirm, useConfirmHost } from '../composables/useConfirm.js'
import ConfirmHost from './ConfirmHost.vue'

let wrapper: VueWrapper | null = null

afterEach(() => {
  useConfirmHost().settle(null)
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

function mountHost() {
  wrapper = mount(ConfirmHost, { attachTo: document.body })
  return wrapper
}

describe('ConfirmHost', () => {
  it('危险确认带勾选项时给复选框加 .qb-checkbox--danger，勾选后确认返回 { checked: true }', async () => {
    mountHost()
    const confirm = useConfirm()

    const promise = confirm({
      title: '卸载插件',
      message: '卸载后不可自动恢复',
      confirmText: '确认卸载',
      cancelText: '再想想',
      danger: true,
      checkbox: { label: '同时清空数据' },
    })
    await nextTick()

    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!
    expect(dialog).not.toBeNull()

    const checkbox = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    expect(checkbox.classList.contains('qb-checkbox--danger')).toBe(true)

    const buttons = [...dialog.querySelectorAll<HTMLButtonElement>('button')]
    const cancelBtn = buttons.find((b) => b.textContent?.includes('再想想'))!
    const confirmBtn = buttons.find((b) => b.textContent?.includes('确认卸载'))!
    // 危险操作默认聚焦取消，避免回车误删
    expect(cancelBtn.hasAttribute('data-autofocus')).toBe(true)
    expect(confirmBtn.hasAttribute('data-autofocus')).toBe(false)

    checkbox.checked = true
    checkbox.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()

    confirmBtn.click()
    await expect(promise).resolves.toEqual({ checked: true })
  })

  it('非危险确认默认聚焦确认按钮，点取消与按 Escape 都返回 null', async () => {
    mountHost()
    const confirm = useConfirm()

    const first = confirm({ title: '切换机器人', confirmText: '切换', cancelText: '取消' })
    await nextTick()

    const dialog1 = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!
    const buttons = [...dialog1.querySelectorAll<HTMLButtonElement>('button')]
    const cancelBtn = buttons.find((b) => b.textContent?.includes('取消'))!
    const confirmBtn = buttons.find((b) => b.textContent?.includes('切换'))!
    expect(confirmBtn.hasAttribute('data-autofocus')).toBe(true)
    expect(cancelBtn.hasAttribute('data-autofocus')).toBe(false)

    cancelBtn.click()
    await expect(first).resolves.toBeNull()
    await nextTick()

    const second = confirm({ title: '再次确认' })
    await nextTick()
    const dialog2 = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!
    dialog2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await expect(second).resolves.toBeNull()
  })

  it('非危险确认带勾选项时，勾选后使用中性强调高亮且不套危险样式', async () => {
    mountHost()
    const confirm = useConfirm()

    const promise = confirm({
      title: '同步配置',
      checkbox: { label: '同时刷新缓存' },
    })
    await nextTick()

    const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!
    const label = dialog.querySelector<HTMLLabelElement>('label')!
    const checkbox = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    expect(checkbox.classList.contains('qb-checkbox--danger')).toBe(false)

    checkbox.checked = true
    checkbox.dispatchEvent(new Event('change', { bubbles: true }))
    await nextTick()

    expect(label.classList.contains('border-accent/40')).toBe(true)
    expect(label.classList.contains('bg-surface-muted')).toBe(true)
    expect(label.classList.contains('bg-danger-bg')).toBe(false)
    expect(checkbox.classList.contains('qb-checkbox--danger')).toBe(false)

    const buttons = [...dialog.querySelectorAll<HTMLButtonElement>('button')]
    const confirmBtn = buttons.find((b) => b.textContent?.includes('确定'))!
    confirmBtn.click()
    await expect(promise).resolves.toEqual({ checked: true })
  })
})
