import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent } from 'vue'
import { api } from '../../api/client.js'
import type { ApiTokenScopeMeta, ApiTokenSummary } from '../../api/types.js'
import { useConfirmHost } from '../../composables/useConfirm.js'
import { useToast } from '../../composables/useToast.js'
import ConfirmHost from '../ConfirmHost.vue'
import QDialog from '../ui/QDialog.vue'
import ApiTokensCard from './ApiTokensCard.vue'

const SCOPES: ApiTokenScopeMeta[] = [
  { scope: 'debug', label: '调试与模拟', description: '模拟事件与定时任务', defaultChecked: true },
  { scope: 'plugins:write', label: '插件管理', description: '安装与卸载插件', defaultChecked: true },
  { scope: 'qq:send', label: '真实发送 QQ 消息', description: '向真实群聊发消息', defaultChecked: false, highRisk: true },
]

const EXISTING: ApiTokenSummary = {
  id: 'tok-1',
  name: '已有令牌',
  prefix: 'qfb_exist123',
  scopes: ['debug'],
  createdAt: 1_700_000_000_000,
  expiresAt: null,
  lastUsedAt: null,
}

const EXPIRED: ApiTokenSummary = {
  id: 'tok-exp',
  name: '旧令牌',
  prefix: 'qfb_old00000',
  scopes: ['debug'],
  createdAt: 1_600_000_000_000,
  expiresAt: 1_600_100_000_000,
  lastUsedAt: null,
}

const HostApp = defineComponent({
  components: { ApiTokensCard, ConfirmHost },
  template: '<ApiTokensCard /><ConfirmHost />',
})

let wrapper: VueWrapper | null = null

afterEach(() => {
  useConfirmHost().settle(null)
  const { toasts, dismiss } = useToast()
  for (const t of [...toasts.value]) dismiss(t.id)
  wrapper?.unmount()
  wrapper = null
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

async function mountWithTokens(tokens: ApiTokenSummary[] = [EXISTING]) {
  vi.spyOn(api, 'tokens').mockResolvedValue({ ok: true, available: true, scopes: SCOPES, tokens })
  wrapper = mount(HostApp, { attachTo: document.body })
  await flushPromises()
  return wrapper
}

async function withMockClipboard(fn: (writeText: ReturnType<typeof vi.fn>) => Promise<void>): Promise<void> {
  const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  try {
    await fn(writeText)
  } finally {
    if (origClipboard) Object.defineProperty(navigator, 'clipboard', origClipboard)
    else delete (navigator as { clipboard?: unknown }).clipboard
  }
}

describe('ApiTokensCard', () => {
  it('展示令牌列表、前缀、权限标签与已过期徽章', async () => {
    const app = await mountWithTokens([EXISTING, EXPIRED])
    expect(app.text()).toContain('已有令牌')
    expect(app.text()).toContain('qfb_exist123…')
    expect(app.text()).toContain('永不过期')
    expect(app.text()).toContain('旧令牌')
    expect(app.text()).toContain('已过期')
  })

  it('支持切换权限与选「永不过期」创建令牌；明文弹窗不可误关且可复制明文与一键登录命令', async () => {
    await withMockClipboard(async (writeText) => {
      const createSpy = vi.spyOn(api, 'createToken').mockResolvedValue({
        ok: true,
        token: 'qfb_new_secret_plaintext_token_1234567890',
        record: {
          id: 'tok-2',
          name: 'Agent Dev',
          prefix: 'qfb_new_secr',
          scopes: ['debug', 'qq:send'],
          createdAt: 1_700_000_100_000,
          expiresAt: null,
          lastUsedAt: null,
        },
      })

      const app = await mountWithTokens([EXISTING])
      const newBtn = app.findAll('button').find((b) => b.text().includes('新建令牌'))!
      await newBtn.trigger('click')
      await flushPromises()

      const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
      const checkboxes = [...dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
      expect(checkboxes.map((c) => c.checked)).toEqual([true, true, false])

      // 取消 plugins:write，勾选 qq:send，通过 QSelect 下拉选「永不过期」
      checkboxes[1]!.dispatchEvent(new Event('change'))
      checkboxes[2]!.dispatchEvent(new Event('change'))
      dialog.querySelector<HTMLButtonElement>('#token-expiry')!.click()
      await flushPromises()
      const neverOption = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
        el.textContent?.includes('永不过期'),
      )!
      neverOption.click()
      await flushPromises()

      const nameInput = dialog.querySelector<HTMLInputElement>('#token-name')!
      nameInput.value = 'Agent Dev'
      nameInput.dispatchEvent(new Event('input'))
      await flushPromises()

      dialog.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
      await flushPromises()

      expect(createSpy).toHaveBeenCalledWith({
        name: 'Agent Dev',
        scopes: ['debug', 'qq:send'],
        expiresInDays: null,
      })

      // 一次性明文弹窗：展示一键持久化登录命令与临时导出区块；Esc 与遮罩点击不可关闭
      const revealDialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
      const expectedLoginCmd = `npx qqbot-plugin login --url '${window.location.origin}' --token 'qfb_new_secret_plaintext_token_1234567890'`
      expect(revealDialog.textContent).toContain('qfb_new_secret_plaintext_token_1234567890')
      expect(revealDialog.textContent).toContain(expectedLoginCmd)
      expect(revealDialog.textContent).toContain('~/.config/qflarebot/credentials.json')
      expect(revealDialog.textContent).toContain('QFLAREBOT_TOKEN')

      revealDialog.parentElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      revealDialog.parentElement!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      await flushPromises()
      expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()

      // 复制明文令牌按钮与独立的一键登录命令复制按钮各自写入对应内容
      const copyBtn = [...revealDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '复制')!
      copyBtn.click()
      await flushPromises()
      expect(writeText).toHaveBeenCalledWith('qfb_new_secret_plaintext_token_1234567890')

      const copyLoginBtn = [...revealDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('复制登录命令'),
      )!
      copyLoginBtn.click()
      await flushPromises()
      expect(writeText).toHaveBeenCalledWith(expectedLoginCmd)
      expect(copyLoginBtn.textContent).toContain('已复制')

      // 点「我已保存」关闭弹窗，真实 QDialog 的 open 变为 false
      const dialogs = app.findAllComponents(QDialog)
      const revealQDialog = dialogs[1]!
      const doneBtn = [...revealDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('我已保存'),
      )!
      doneBtn.click()
      await flushPromises()
      expect(revealQDialog.props('open')).toBe(false)
      expect(app.text()).toContain('Agent Dev')
    })
  })

  it('一键登录命令与临时导出命令均对含单引号的令牌做 POSIX 安全转义', async () => {
    await withMockClipboard(async (writeText) => {
      vi.spyOn(api, 'createToken').mockResolvedValue({
        ok: true,
        token: "qfb_quote'test",
        record: { ...EXISTING, id: 'tok-quote', name: 'Quote Test' },
      })

      const app = await mountWithTokens([EXISTING])
      await app.findAll('button').find((b) => b.text().includes('新建令牌'))!.trigger('click')
      await flushPromises()

      const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
      const nameInput = dialog.querySelector<HTMLInputElement>('#token-name')!
      nameInput.value = 'Quote Test'
      nameInput.dispatchEvent(new Event('input'))
      await flushPromises()
      dialog.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
      await flushPromises()

      const revealDialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
      const copyLoginBtn = [...revealDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('复制登录命令'),
      )!
      copyLoginBtn.click()
      await flushPromises()
      expect(writeText).toHaveBeenCalledWith(
        `npx qqbot-plugin login --url '${window.location.origin}' --token 'qfb_quote'\\''test'`,
      )

      const copyEnvBtn = [...revealDialog.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('复制命令'),
      )!
      copyEnvBtn.click()
      await flushPromises()
      expect(writeText).toHaveBeenCalledWith(
        `export QFLAREBOT_URL='${window.location.origin}'\nexport QFLAREBOT_TOKEN='qfb_quote'\\''test'`,
      )
    })
  })

  it('明文弹窗离场动画期间保留内容不闪空，触发 @after-leave 后立即清空明文', async () => {
    vi.spyOn(api, 'tokens').mockResolvedValue({ ok: true, available: true, scopes: SCOPES, tokens: [EXISTING] })
    vi.spyOn(api, 'createToken').mockResolvedValue({
      ok: true,
      token: 'qfb_leave_transition_secret_token_000000000',
      record: { ...EXISTING, id: 'tok-leave', name: 'Leave Test' },
    })

    // 用持续渲染 slot 的桩模拟离场动画中仍在 DOM 上的对话框，确保前后断言能真实区分明文是否已清空
    const LeavingDialogStub = defineComponent({
      name: 'QDialog',
      props: { open: Boolean, dismissible: Boolean, size: String, labelledby: String },
      emits: ['close', 'afterLeave'],
      template: '<div class="dialog-stub" :data-open="String(open)"><slot /></div>',
    })

    wrapper = mount(ApiTokensCard, {
      attachTo: document.body,
      global: { stubs: { QDialog: LeavingDialogStub } },
    })
    await flushPromises()

    await wrapper.findAll('button').find((b) => b.text().includes('新建令牌'))!.trigger('click')
    await flushPromises()
    const nameInput = wrapper.find<HTMLInputElement>('#token-name')
    await nameInput.setValue('Leave Test')
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    const revealStub = wrapper.findAllComponents(LeavingDialogStub)[1]!
    expect(revealStub.props('open')).toBe(true)
    expect(revealStub.text()).toContain('qfb_leave_transition_secret_token_000000000')

    // 点击「我已保存」开始离场：open 变 false，但离场完成前明文仍在（不闪空）
    await revealStub.findAll('button').find((b) => b.text().includes('我已保存'))!.trigger('click')
    await flushPromises()
    expect(revealStub.props('open')).toBe(false)
    expect(revealStub.text()).toContain('qfb_leave_transition_secret_token_000000000')

    // 离场过渡结束触发 afterLeave：内存中的明文必须被清空
    revealStub.vm.$emit('afterLeave')
    await flushPromises()
    expect(revealStub.text()).not.toContain('qfb_leave_transition_secret_token_000000000')
  })

  it('确认后吊销令牌并从列表移除；吊销失败时弹错误 toast 并保留原条目', async () => {
    const deleteSpy = vi
      .spyOn(api, 'deleteToken')
      .mockRejectedValueOnce(new Error('吊销接口超时'))
      .mockResolvedValueOnce({ ok: true, id: 'tok-1' })

    const app = await mountWithTokens([EXISTING])

    // 第一次吊销失败：保留条目并弹错误 toast
    await app.findAll('button').find((b) => b.text().includes('吊销'))!.trigger('click')
    await flushPromises()
    const confirmBtns1 = [...document.body.querySelector<HTMLElement>('[role="alertdialog"]')!.querySelectorAll<HTMLButtonElement>('button')]
    confirmBtns1.at(-1)!.click()
    await flushPromises()

    expect(useToast().toasts.value.some((t) => t.level === 'error' && t.message.includes('吊销接口超时'))).toBe(true)
    expect(app.text()).toContain('已有令牌')

    // 第二次吊销成功：移出列表
    await app.findAll('button').find((b) => b.text().includes('吊销'))!.trigger('click')
    await flushPromises()
    const confirmBtns2 = [...document.body.querySelector<HTMLElement>('[role="alertdialog"]')!.querySelectorAll<HTMLButtonElement>('button')]
    confirmBtns2.at(-1)!.click()
    await flushPromises()

    expect(deleteSpy).toHaveBeenCalledTimes(2)
    expect(app.text()).not.toContain('已有令牌')
  })

  it('创建失败弹错误 toast 保持弹窗；创建中不可 Esc 关闭；卸载后在途响应不触发幽灵 toast', async () => {
    let resolveInFlight!: (value: Awaited<ReturnType<typeof api.createToken>>) => void
    vi.spyOn(api, 'createToken')
      .mockRejectedValueOnce(new Error('数量已达上限'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveInFlight = resolve
          }),
      )

    const app = await mountWithTokens([EXISTING])
    await app.findAll('button').find((b) => b.text().includes('新建令牌'))!.trigger('click')
    await flushPromises()

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
    const nameInput = dialog.querySelector<HTMLInputElement>('#token-name')!
    nameInput.value = 'Retry Token'
    nameInput.dispatchEvent(new Event('input'))
    await flushPromises()

    const form = dialog.querySelector<HTMLFormElement>('form')!
    form.dispatchEvent(new Event('submit', { cancelable: true }))
    await flushPromises()
    expect(useToast().toasts.value.some((t) => t.level === 'error' && t.message.includes('数量已达上限'))).toBe(true)
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()

    // 第二次提交进入 creating=true，期间 Esc 不可关闭
    const { toasts, dismiss } = useToast()
    for (const t of [...toasts.value]) dismiss(t.id)
    form.dispatchEvent(new Event('submit', { cancelable: true }))
    await flushPromises()
    dialog.parentElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()

    // 在途期间卸载组件，随后响应到达不得弹出幽灵 toast
    app.unmount()
    wrapper = null
    resolveInFlight({
      ok: true,
      token: 'qfb_ghost_plaintext_token_0000000000000000',
      record: { ...EXISTING, id: 'tok-ghost', name: 'Ghost' },
    })
    await flushPromises()
    expect(useToast().toasts.value).toHaveLength(0)
  })

  it('未绑定 D1 时展示提示并隐藏新建按钮', async () => {
    vi.spyOn(api, 'tokens').mockResolvedValueOnce({ ok: true, available: false, scopes: SCOPES, tokens: [] })
    wrapper = mount(HostApp, { attachTo: document.body })
    await flushPromises()

    expect(wrapper.text()).toContain('未绑定 D1')
    expect(wrapper.findAll('button').some((b) => b.text().includes('新建令牌'))).toBe(false)
  })

  it('加载失败展示重试按钮，点击可重新加载', async () => {
    const spy = vi
      .spyOn(api, 'tokens')
      .mockRejectedValueOnce(new Error('网络中断'))
      .mockResolvedValueOnce({ ok: true, available: true, scopes: SCOPES, tokens: [EXISTING] })
    wrapper = mount(HostApp, { attachTo: document.body })
    await flushPromises()
    expect(wrapper.text()).toContain('网络中断')

    await wrapper.findAll('button').find((b) => b.text().includes('重试'))!.trigger('click')
    await flushPromises()
    expect(spy).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('已有令牌')
  })
})
