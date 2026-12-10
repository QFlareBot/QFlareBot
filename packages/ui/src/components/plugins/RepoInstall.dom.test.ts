import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { api } from '../../api/client.js'
import type { InstallPluginResult, InstallPreview, Status } from '../../api/types.js'
import { resetStatus } from '../../composables/useStatus.js'
import { useToast } from '../../composables/useToast.js'
import { resolveSource } from '../../lib/gitSource.js'
import RepoInstall from './RepoInstall.vue'

vi.mock('../../lib/gitSource.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/gitSource.js')>()
  return { ...actual, resolveSource: vi.fn() }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function previewFixture(name: string, version: string, source: string): InstallPreview {
  return {
    ok: true,
    dryRun: true,
    plugin: { name, version, source },
    manifest: {
      name,
      version,
      displayName: `${name} 插件`,
      permissions: [],
      services: [],
      depends: [],
      durableObjects: [],
      commands: [],
    },
    dependencies: {},
    warnings: [],
    durableObjects: null,
  }
}

function installFixture(name: string, version: string, source: string): InstallPluginResult {
  return {
    ok: true,
    plugin: { name, version, source },
    hash: 'h1',
    install: {
      id: 'ins-1',
      action: 'install',
      name,
      source,
      manifestHash: 'h1',
      buildUuid: 'b-1',
      cfStatus: 'queued',
      status: 'building',
      commitHash: null,
      error: null,
      ts: Date.now(),
    },
    build: { buildUuid: 'b-1' },
  }
}

const STATUS_FIXTURE: Status = {
  ok: true,
  runtime: '0.9.0',
  projection: null,
  bot: null,
  webhookPath: '/webhook',
  bindings: { kv: true, d1: true, r2: false },
  snapshot: { revision: 1, safeMode: false, logContent: false },
  stats: null,
  services: [],
  plugins: [],
}

let wrapper: VueWrapper | null = null

async function mountRepoInstall(initialSource?: string) {
  vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/add-plugin', component: { template: '<div />' } },
      { path: '/plugins', component: { template: '<div />' } },
    ],
  })
  await router.push('/add-plugin')
  await router.isReady()
  wrapper = mount(RepoInstall, {
    props: initialSource ? { initialSource } : undefined,
    global: { plugins: [router] },
  })
  return { wrapper, router }
}

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  resetStatus()
  const { toasts, dismiss } = useToast()
  for (const t of [...toasts.value]) dismiss(t.id)
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe('RepoInstall', () => {
  it('乱序预检响应：先发后到的旧预检结果和错误不会覆盖更新的预检结果', async () => {
    const mockedResolve = vi.mocked(resolveSource)
    const slowResolve = deferred<{ source: string }>()
    const fastResolve = deferred<{ source: string }>()
    const slowErrResolve = deferred<{ source: string }>()

    mockedResolve
      .mockReturnValueOnce(slowResolve.promise)
      .mockReturnValueOnce(fastResolve.promise)
      .mockReturnValueOnce(slowErrResolve.promise)

    const slowSource = `git:owner/slow@${'a'.repeat(40)}`
    const fastSource = `git:owner/fast@${'b'.repeat(40)}`
    const fastPreview = previewFixture('fast-plugin', '2.0.0', fastSource)
    const slowPreview = previewFixture('slow-plugin', '1.0.0', slowSource)

    const previewSpy = vi.spyOn(api, 'previewInstall').mockImplementation(async (source) => {
      if (source === fastSource) return fastPreview
      return slowPreview
    })

    await mountRepoInstall()
    const input = wrapper!.find<HTMLInputElement>('#install-source')
    const form = wrapper!.find('form')

    // 发起慢预检 #1
    await input.setValue('owner/slow')
    await form.trigger('submit')
    await nextTick()
    expect(mockedResolve).toHaveBeenCalledWith('owner/slow')

    // 修改输入并立刻发起快预检 #2（输入改动应作废 #1 并解除加载态）
    await input.setValue('owner/fast')
    await nextTick()
    const previewBtn = wrapper!.find<HTMLButtonElement>('button[type="submit"]')
    expect(previewBtn.element.disabled).toBe(false)

    await form.trigger('submit')
    await nextTick()
    expect(mockedResolve).toHaveBeenCalledWith('owner/fast')

    // #2 先返回
    fastResolve.resolve({ source: fastSource })
    await flushPromises()
    expect(wrapper!.text()).toContain('fast-plugin@2.0.0')
    expect(previewBtn.element.disabled).toBe(false)

    // #1 姗姗来迟：应被丢弃，既不调 previewInstall 也不覆盖现有预检
    slowResolve.resolve({ source: slowSource })
    await flushPromises()
    expect(previewSpy).toHaveBeenCalledTimes(1)
    expect(previewSpy).toHaveBeenCalledWith(fastSource)
    expect(wrapper!.text()).toContain('fast-plugin@2.0.0')
    expect(wrapper!.text()).not.toContain('slow-plugin@1.0.0')

    // #3 发起后立刻改输入作废再 reject：不应弹过期错误 toast
    await input.setValue('owner/broken')
    await form.trigger('submit')
    await input.setValue('owner/other')
    slowErrResolve.reject(new Error('过期错误不应弹出'))
    await flushPromises()
    expect(useToast().toasts.value).toHaveLength(0)
  })

  it('乱序 previewInstall 响应：慢预检在 api.previewInstall 阶段后到时不会覆盖新预检', async () => {
    const slowSource = `git:owner/slow@${'1'.repeat(40)}`
    const fastSource = `git:owner/fast@${'2'.repeat(40)}`
    vi.mocked(resolveSource).mockImplementation(async (raw) => ({
      source: raw === 'owner/slow' ? slowSource : fastSource,
    }))
    const slowPreviewReq = deferred<InstallPreview>()
    const fastPreviewReq = deferred<InstallPreview>()
    vi.spyOn(api, 'previewInstall').mockImplementation((source) =>
      source === slowSource ? slowPreviewReq.promise : fastPreviewReq.promise,
    )

    await mountRepoInstall()
    const input = wrapper!.find<HTMLInputElement>('#install-source')
    const form = wrapper!.find('form')

    await input.setValue('owner/slow')
    await form.trigger('submit')
    await flushPromises()

    await input.setValue('owner/fast')
    await form.trigger('submit')
    await flushPromises()

    fastPreviewReq.resolve(previewFixture('fast-plugin', '2.0.0', fastSource))
    await flushPromises()
    expect(wrapper!.text()).toContain('fast-plugin@2.0.0')

    slowPreviewReq.resolve(previewFixture('slow-plugin', '1.0.0', slowSource))
    await flushPromises()
    expect(wrapper!.text()).toContain('fast-plugin@2.0.0')
    expect(wrapper!.text()).not.toContain('slow-plugin@1.0.0')
  })

  it('安装进行中时禁用源码输入框和预检按钮，触发预检也不会清空当前安装中的预检卡片', async () => {
    const source = `git:owner/foo@${'c'.repeat(40)}`
    const mockedResolve = vi.mocked(resolveSource).mockResolvedValue({ source })
    const previewSpy = vi.spyOn(api, 'previewInstall').mockResolvedValue(previewFixture('foo-plugin', '1.0.0', source))
    const installGate = deferred<InstallPluginResult>()
    vi.spyOn(api, 'installPlugin').mockReturnValue(installGate.promise)

    const { router } = await mountRepoInstall()
    const input = wrapper!.find<HTMLInputElement>('#install-source')
    const form = wrapper!.find('form')

    await input.setValue('owner/foo')
    await form.trigger('submit')
    await flushPromises()
    expect(wrapper!.text()).toContain('foo-plugin@1.0.0')

    // 点击安装，进入 installing 状态
    const confirmBtn = wrapper!.findAll('button').find((b) => b.text().includes('确认安装并构建'))!
    await confirmBtn.trigger('click')
    await nextTick()

    const previewBtn = wrapper!.find<HTMLButtonElement>('button[type="submit"]')
    const cancelBtn = wrapper!.findAll<HTMLButtonElement>('button').find((b) => b.text().trim() === '取消')!
    expect(input.element.disabled).toBe(true)
    expect(previewBtn.element.disabled).toBe(true)
    expect(cancelBtn.element.disabled).toBe(true)

    // 安装中即使表单被程序触发 submit，也应直接 no-op，不能清空预检或重发请求
    await form.trigger('submit')
    await flushPromises()
    expect(mockedResolve).toHaveBeenCalledTimes(1)
    expect(previewSpy).toHaveBeenCalledTimes(1)
    expect(wrapper!.text()).toContain('foo-plugin@1.0.0')

    // 安装完成，跳转插件列表
    installGate.resolve(installFixture('foo-plugin', '1.0.0', source))
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/plugins')
  })

  it('安装失败后解除禁用，保留预检卡片便于重试或更换来源', async () => {
    const source = `git:owner/fail@${'d'.repeat(40)}`
    vi.mocked(resolveSource).mockResolvedValue({ source })
    vi.spyOn(api, 'previewInstall').mockResolvedValue(previewFixture('fail-plugin', '1.0.0', source))
    vi.spyOn(api, 'installPlugin').mockRejectedValue(new Error('安装失败'))

    await mountRepoInstall()
    const input = wrapper!.find<HTMLInputElement>('#install-source')
    await input.setValue('owner/fail')
    await wrapper!.find('form').trigger('submit')
    await flushPromises()

    const confirmBtn = wrapper!.findAll('button').find((b) => b.text().includes('确认安装并构建'))!
    await confirmBtn.trigger('click')
    await flushPromises()

    expect(input.element.disabled).toBe(false)
    expect(wrapper!.find<HTMLButtonElement>('button[type="submit"]').element.disabled).toBe(false)
    expect(wrapper!.text()).toContain('fail-plugin@1.0.0')
    expect(useToast().toasts.value.some((t) => t.level === 'error' && t.message === '安装失败')).toBe(true)
  })
})
