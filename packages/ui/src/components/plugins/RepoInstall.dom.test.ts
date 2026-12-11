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

vi.mock('../../lib/gitSource.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/gitSource.js')>()),
  resolveSource: vi.fn(),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const previewFixture = (name: string, version: string, source: string): InstallPreview => ({
  ok: true,
  dryRun: true,
  plugin: { name, version, source },
  manifest: { name, version, displayName: name, permissions: [], services: [], depends: [], durableObjects: [], commands: [] },
  dependencies: {},
  warnings: [],
  durableObjects: null,
})

const installFixture = (name: string, version: string, source: string): InstallPluginResult => ({
  ok: true,
  plugin: { name, version, source },
  hash: 'h1',
  install: { id: 'ins-1', action: 'install', name, source, manifestHash: 'h1', buildUuid: 'b-1', cfStatus: 'queued', status: 'building', commitHash: null, error: null, ts: Date.now() },
  build: { buildUuid: 'b-1' },
})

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

async function mountRepoInstall() {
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
  wrapper = mount(RepoInstall, { global: { plugins: [router] } })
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
  it('乱序预检（resolveSource / previewInstall）与过期错误均被序号守卫丢弃，不覆盖最新预检', async () => {
    const slowSource = `git:owner/slow@${'a'.repeat(40)}`
    const fastSource = `git:owner/fast@${'b'.repeat(40)}`
    const slowResolve = deferred<{ source: string }>()
    const slowErr = deferred<{ source: string }>()
    const slowPreview = deferred<InstallPreview>()
    const fastPreview = deferred<InstallPreview>()

    vi.mocked(resolveSource)
      .mockReturnValueOnce(slowResolve.promise)
      .mockResolvedValueOnce({ source: slowSource })
      .mockResolvedValueOnce({ source: fastSource })
      .mockReturnValueOnce(slowErr.promise)

    vi.spyOn(api, 'previewInstall').mockImplementation((source) =>
      source === slowSource ? slowPreview.promise : fastPreview.promise,
    )

    await mountRepoInstall()
    const input = wrapper!.find<HTMLInputElement>('#install-source')
    const form = wrapper!.find('form')

    // #1 慢 resolveSource 在途时改输入触发 #2，#2 的 previewInstall 在途时再改输入触发 #3
    await input.setValue('owner/stale')
    await form.trigger('submit')
    await input.setValue('owner/slow')
    await form.trigger('submit')
    await flushPromises()
    await input.setValue('owner/fast')
    await form.trigger('submit')
    await flushPromises()

    fastPreview.resolve(previewFixture('fast-plugin', '2.0.0', fastSource))
    await flushPromises()
    expect(wrapper!.text()).toContain('fast-plugin@2.0.0')

    // 迟到的 #1 resolve 与 #2 preview 均不得覆盖 #3
    slowResolve.resolve({ source: `git:owner/stale@${'c'.repeat(40)}` })
    slowPreview.resolve(previewFixture('slow-plugin', '1.0.0', slowSource))
    await flushPromises()
    expect(wrapper!.text()).toContain('fast-plugin@2.0.0')
    expect(wrapper!.text()).not.toContain('slow-plugin@1.0.0')

    // #4 改输入作废后再 reject，不弹过期错误 toast
    await input.setValue('owner/broken')
    await form.trigger('submit')
    await input.setValue('owner/other')
    slowErr.reject(new Error('stale error'))
    await flushPromises()
    expect(useToast().toasts.value).toHaveLength(0)
  })

  it('安装中锁定表单并忽略重入提交；失败后解除禁用保留预检，成功后跳转 /plugins', async () => {
    const source = `git:owner/foo@${'c'.repeat(40)}`
    const mockedResolve = vi.mocked(resolveSource).mockResolvedValue({ source })
    const previewSpy = vi.spyOn(api, 'previewInstall').mockResolvedValue(previewFixture('foo-plugin', '1.0.0', source))
    const installGate = deferred<InstallPluginResult>()
    vi.spyOn(api, 'installPlugin')
      .mockRejectedValueOnce(new Error('安装失败'))
      .mockReturnValueOnce(installGate.promise)

    const { router } = await mountRepoInstall()
    const input = wrapper!.find<HTMLInputElement>('#install-source')
    const form = wrapper!.find('form')

    await input.setValue('owner/foo')
    await form.trigger('submit')
    await flushPromises()

    const confirmBtn = () => wrapper!.findAll('button').find((b) => b.text().includes('确认安装'))!

    // 第一次失败：解除禁用且保留预检卡片
    await confirmBtn().trigger('click')
    await flushPromises()
    expect(input.element.disabled).toBe(false)
    expect(wrapper!.text()).toContain('foo-plugin@1.0.0')
    expect(useToast().toasts.value.some((t) => t.level === 'error')).toBe(true)

    // 第二次安装进行中：锁定输入与提交，程序重入 submit 不触发二次预检
    await confirmBtn().trigger('click')
    await nextTick()
    expect(input.element.disabled).toBe(true)
    expect(wrapper!.find<HTMLButtonElement>('button[type="submit"]').element.disabled).toBe(true)

    await form.trigger('submit')
    await flushPromises()
    expect(mockedResolve).toHaveBeenCalledTimes(1)
    expect(previewSpy).toHaveBeenCalledTimes(1)

    installGate.resolve(installFixture('foo-plugin', '1.0.0', source))
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/plugins')
  })
})
