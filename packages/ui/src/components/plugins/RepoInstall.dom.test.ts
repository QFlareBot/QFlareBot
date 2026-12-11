import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { api } from '../../api/client.js'
import type { InstallPluginResult, InstallPreview, Status } from '../../api/types.js'
import type { BuildState } from '../../composables/useBuildState.js'
import { resetStatus } from '../../composables/useStatus.js'
import { useToast } from '../../composables/useToast.js'
import RepoInstall from './RepoInstall.vue'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const previewFixture = (
  name: string,
  version: string,
  source: string,
  extra: Partial<InstallPreview> & { services?: string[] } = {},
): InstallPreview => {
  const { services = [], ...rest } = extra
  return {
    ok: true,
    dryRun: true,
    plugin: { name, version, source },
    manifest: { name, version, displayName: name, permissions: [], services, depends: [], durableObjects: [], commands: [] },
    dependencies: {},
    warnings: [],
    durableObjects: null,
    ...rest,
  }
}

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

async function mountRepoInstall(props: { initialSource?: string; build?: BuildState } = {}) {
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
  wrapper = mount(RepoInstall, { props, global: { plugins: [router] } })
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
  it('乱序预检（previewInstall）与过期错误均被序号守卫丢弃，不覆盖最新预检', async () => {
    const slowSource = `git:owner/slow@${'a'.repeat(40)}`
    const fastSource = `git:owner/fast@${'b'.repeat(40)}`
    const slowPreview = deferred<InstallPreview>()
    const fastPreview = deferred<InstallPreview>()
    const staleErr = deferred<InstallPreview>()

    vi.spyOn(api, 'previewInstall').mockImplementation((source) => {
      if (source === 'owner/slow') return slowPreview.promise
      if (source === 'owner/fast') return fastPreview.promise
      return staleErr.promise
    })

    await mountRepoInstall()
    const input = wrapper!.find<HTMLTextAreaElement>('#install-source')
    const form = wrapper!.find('form')

    // #1 慢 previewInstall 在途时改输入触发 #2
    await input.setValue('owner/slow')
    await form.trigger('submit')
    await input.setValue('owner/fast')
    await form.trigger('submit')
    await flushPromises()

    fastPreview.resolve(previewFixture('fast-plugin', '2.0.0', fastSource))
    await flushPromises()
    expect(wrapper!.text()).toContain('fast-plugin@2.0.0')

    // 迟到的 #1 preview 不得覆盖 #2
    slowPreview.resolve(previewFixture('slow-plugin', '1.0.0', slowSource))
    await flushPromises()
    expect(wrapper!.text()).toContain('fast-plugin@2.0.0')
    expect(wrapper!.text()).not.toContain('slow-plugin@1.0.0')

    // #3 改输入作废后再 reject，不回写预览也不弹过期错误 toast
    await input.setValue('owner/broken')
    await form.trigger('submit')
    await input.setValue('owner/other')
    staleErr.reject(new Error('stale error'))
    await flushPromises()
    expect(wrapper!.text()).not.toContain('stale error')
    expect(useToast().toasts.value).toHaveLength(0)
  })

  it('单条安装锁定表单并忽略重入提交；失败后解除禁用保留预检，成功后跳转 /plugins', async () => {
    const source = `git:owner/foo@${'c'.repeat(40)}`
    const previewSpy = vi.spyOn(api, 'previewInstall').mockResolvedValue(previewFixture('foo-plugin', '1.0.0', source))
    const installGate = deferred<InstallPluginResult>()
    vi.spyOn(api, 'installPlugin')
      .mockRejectedValueOnce(new Error('安装失败'))
      .mockReturnValueOnce(installGate.promise)

    const { router } = await mountRepoInstall()
    const input = wrapper!.find<HTMLTextAreaElement>('#install-source')
    const form = wrapper!.find('form')

    await input.setValue('owner/foo')
    await form.trigger('submit')
    await flushPromises()
    expect(previewSpy).toHaveBeenCalledWith('owner/foo', { batchPreview: true })

    const confirmBtn = () => wrapper!.findAll('button').find((b) => b.text().includes('确认安装'))!

    // 第一次失败：解除禁用、保留预检卡片并在行内展示写入失败原因
    await confirmBtn().trigger('click')
    await flushPromises()
    expect(input.element.disabled).toBe(false)
    expect(wrapper!.text()).toContain('foo-plugin@1.0.0')
    expect(wrapper!.text()).toContain('上次写入失败：安装失败')
    expect(useToast().toasts.value.some((t) => t.level === 'error')).toBe(true)

    // 第二次安装进行中：锁定输入与提交，程序重入 submit 不触发二次预检
    await confirmBtn().trigger('click')
    await nextTick()
    expect(input.element.disabled).toBe(true)
    expect(wrapper!.find<HTMLButtonElement>('button[type="submit"]').element.disabled).toBe(true)

    await form.trigger('submit')
    await flushPromises()
    expect(previewSpy).toHaveBeenCalledTimes(1)

    installGate.resolve(installFixture('foo-plugin', '1.0.0', source))
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/plugins')
  })

  it('多行批量预检支持去重/注释、依赖排序、同批重名拦截、单项移除与按顺序一次构建', async () => {
    const provSrc = `git:owner/llm@${'1'.repeat(40)}`
    const consSrc = `git:owner/agent@${'2'.repeat(40)}`
    const dupSrc = `git:other/llm@${'3'.repeat(40)}`

    const previewSpy = vi.spyOn(api, 'previewInstall').mockImplementation(async (raw) => {
      if (raw === 'owner/agent') return previewFixture('agent', '1.0.0', consSrc, { missingDependencies: ['llm'] })
      if (raw === 'owner/llm') return previewFixture('llm', '1.0.0', provSrc, { services: ['llm'] })
      if (raw === 'other/llm') return previewFixture('llm', '2.0.0', dupSrc, { services: ['llm'] })
      throw new Error(`unexpected ${raw}`)
    })
    const installSpy = vi.spyOn(api, 'installPlugin').mockResolvedValue(installFixture('ok', '1.0.0', provSrc))
    const triggerSpy = vi.spyOn(api, 'triggerBuild').mockResolvedValue({ ok: true, buildUuid: 'b-batch', branch: 'main', hash: 'h', install: {} as never })

    const { router } = await mountRepoInstall()
    const input = wrapper!.find<HTMLTextAreaElement>('#install-source')
    await input.setValue([
      '# 依赖提供者在后面，应自动排前面',
      'owner/agent',
      'owner/llm',
      'owner/llm', // 重复行去重
      'other/llm', // 不同链接但解析出同名插件
    ].join('\n'))
    await wrapper!.find('form').trigger('submit')
    await flushPromises()

    expect(previewSpy).toHaveBeenCalledTimes(3)
    const items = () => wrapper!.findAll('li')
    // 顺序：llm（提供者）在前，agent（消费者）次之，重复的 other/llm 标错排最后
    expect(items().map((li) => li.text())).toEqual([
      expect.stringContaining('llm@1.0.0'),
      expect.stringContaining('agent@1.0.0'),
      expect.stringContaining('同批里重复包含了插件 llm'),
    ])

    // 移除第一项（llm@1.0.0）后，原先重名的 other/llm（llm@2.0.0）自动恢复可安装并排到 agent 前面，同时输入框与顶部按钮计数同步
    await items()[0]!.findAll('button').find((b) => b.text() === '移除')!.trigger('click')
    await nextTick()
    expect(items().map((li) => li.text())).toEqual([
      expect.stringContaining('llm@2.0.0'),
      expect.stringContaining('agent@1.0.0'),
    ])
    expect(input.element.value).toBe('owner/agent\nother/llm')
    expect(wrapper!.find('button[type="submit"]').text()).toBe('预检（2）')
    expect(wrapper!.text()).not.toContain('同批里重复包含了插件')

    await wrapper!.findAll('button').find((b) => b.text().includes('确认安装 2 个并构建'))!.trigger('click')
    await flushPromises()
    expect(installSpy.mock.calls).toEqual([
      [dupSrc, { build: false }],
      [consSrc, { build: false }],
    ])
    expect(triggerSpy).toHaveBeenCalledTimes(1)
    expect(router.currentRoute.value.path).toBe('/plugins')
  })

  it('点击「暂存，稍后构建」写 build: false、不触发构建也不跳转，全成功清空输入、部分失败保留剩余行', async () => {
    const srcA = `git:owner/a@${'a'.repeat(40)}`
    const srcB = `git:owner/b@${'b'.repeat(40)}`
    vi.spyOn(api, 'previewInstall').mockImplementation(async (raw) => {
      if (raw === 'owner/a') return previewFixture('a', '1.0.0', srcA)
      if (raw === 'owner/b') return previewFixture('b', '1.0.0', srcB)
      throw new Error('仓库不存在')
    })
    const installSpy = vi.spyOn(api, 'installPlugin').mockResolvedValue(installFixture('a', '1.0.0', srcA))
    const triggerSpy = vi.spyOn(api, 'triggerBuild')
    const refreshManaged = vi.fn().mockResolvedValue(undefined)
    const build = { changes: ref([]), refreshManaged } as unknown as BuildState

    const { router } = await mountRepoInstall({ build })
    const input = wrapper!.find<HTMLTextAreaElement>('#install-source')

    // 1) 一条成功 + 一条预检失败：暂存成功项后保留失败项以便修正
    await input.setValue('owner/a\nowner/missing')
    await wrapper!.find('form').trigger('submit')
    await flushPromises()

    await wrapper!.findAll('button').find((b) => b.text().includes('暂存，稍后构建'))!.trigger('click')
    await flushPromises()
    expect(installSpy).toHaveBeenCalledWith(srcA, { build: false })
    expect(triggerSpy).not.toHaveBeenCalled()
    expect(refreshManaged).toHaveBeenCalledTimes(1)
    expect(router.currentRoute.value.path).toBe('/add-plugin')
    expect(input.element.value).toBe('owner/missing')
    expect(wrapper!.text()).toContain('仓库不存在')

    // 2) 全成功暂存：清空输入与预检卡片
    installSpy.mockClear()
    await input.setValue('owner/b')
    await wrapper!.find('form').trigger('submit')
    await flushPromises()
    await wrapper!.findAll('button').find((b) => b.text().includes('暂存，稍后构建'))!.trigger('click')
    await flushPromises()
    expect(installSpy).toHaveBeenCalledWith(srcB, { build: false })
    expect(triggerSpy).not.toHaveBeenCalled()
    expect(input.element.value).toBe('')
    expect(wrapper!.findAll('li')).toHaveLength(0)
  })

  it('部分暂存：提供者成功且消费者写入失败时，消费者展示错误但不误标缺依赖且可直接重试', async () => {
    const provSrc = `git:owner/llm@${'1'.repeat(40)}`
    const consSrc = `git:owner/agent@${'2'.repeat(40)}`
    vi.spyOn(api, 'previewInstall').mockImplementation(async (raw) => {
      if (raw === 'owner/llm') return previewFixture('llm', '1.0.0', provSrc, { services: ['llm'] })
      if (raw === 'owner/agent') return previewFixture('agent', '1.0.0', consSrc, { missingDependencies: ['llm'] })
      throw new Error(`unexpected ${raw}`)
    })
    const installSpy = vi
      .spyOn(api, 'installPlugin')
      .mockResolvedValueOnce(installFixture('llm', '1.0.0', provSrc))
      .mockRejectedValueOnce(new Error('D1 写入超时'))
      .mockResolvedValueOnce(installFixture('agent', '1.0.0', consSrc))
    const triggerSpy = vi.spyOn(api, 'triggerBuild')

    await mountRepoInstall()
    const input = wrapper!.find<HTMLTextAreaElement>('#install-source')
    await input.setValue('owner/agent\nowner/llm')
    await wrapper!.find('form').trigger('submit')
    await flushPromises()

    const stageBtn = () => wrapper!.findAll('button').find((b) => b.text().includes('暂存，稍后构建'))!
    await stageBtn().trigger('click')
    await flushPromises()

    // llm 已暂存、agent 写入失败但不再被误判为「暂不可安装 / 必需服务尚未就绪」
    expect(input.element.value).toBe('owner/agent')
    expect(wrapper!.text()).toContain('D1 写入超时')
    expect(wrapper!.text()).not.toContain('必需服务尚未就绪')
    expect(wrapper!.text()).not.toContain('暂不可安装')
    expect((stageBtn().element as HTMLButtonElement).disabled).toBe(false)

    // 直接重试暂存 agent 成功并清空
    await stageBtn().trigger('click')
    await flushPromises()
    expect(installSpy.mock.calls).toEqual([
      [provSrc, { build: false }],
      [consSrc, { build: false }],
      [consSrc, { build: false }],
    ])
    expect(triggerSpy).not.toHaveBeenCalled()
    expect(input.element.value).toBe('')
    expect(wrapper!.findAll('li')).toHaveLength(0)
  })

  it('部分暂存：主项成功后，同批里同名重复行保持不可安装并给出明确错误', async () => {
    const src1 = `git:owner/llm@${'1'.repeat(40)}`
    const src2 = `git:other/llm@${'2'.repeat(40)}`
    vi.spyOn(api, 'previewInstall').mockImplementation(async (raw) => {
      if (raw === 'owner/llm') return previewFixture('llm', '1.0.0', src1)
      return previewFixture('llm', '2.0.0', src2)
    })
    vi.spyOn(api, 'installPlugin').mockResolvedValue(installFixture('llm', '1.0.0', src1))
    const build = {
      changes: ref([{ key: 'install:existing', kind: 'install', name: 'existing', title: '安装 existing', source: 'git:a/b@1', record: null, error: null, undo: null }]),
      refreshManaged: vi.fn().mockResolvedValue(undefined),
    } as unknown as BuildState

    await mountRepoInstall({ build })
    const input = wrapper!.find<HTMLTextAreaElement>('#install-source')
    await input.setValue('owner/llm\nother/llm')
    await wrapper!.find('form').trigger('submit')
    await flushPromises()

    // 共 2 行但可装 1 个，且已有待构建改动 → 文案明确标出「1 个」与「一并构建」
    const confirmBtn = () => wrapper!.findAll('button').find((b) => b.text().includes('确认安装'))!
    expect(confirmBtn().text()).toBe('确认安装 1 个并一并构建')

    await wrapper!.findAll('button').find((b) => b.text().includes('暂存，稍后构建'))!.trigger('click')
    await flushPromises()

    expect(input.element.value).toBe('other/llm')
    expect(wrapper!.text()).toContain('同名插件 llm 刚刚已暂存')
    expect(wrapper!.text()).toContain('暂不可安装')
    expect((confirmBtn().element as HTMLButtonElement).disabled).toBe(true)
  })

  it('KeepAlive 复用场景下 initialSource 变化时自动填充并重新预检', async () => {
    const src1 = `git:owner/first@${'a'.repeat(40)}`
    const src2 = `git:owner/second@${'b'.repeat(40)}`
    const previewSpy = vi.spyOn(api, 'previewInstall').mockImplementation(async (raw) => {
      if (raw === 'owner/first') return previewFixture('first', '1.0.0', src1)
      return previewFixture('second', '2.0.0', src2)
    })

    await mountRepoInstall({ initialSource: 'owner/first' })
    await flushPromises()
    expect(wrapper!.text()).toContain('first@1.0.0')

    await wrapper!.setProps({ initialSource: 'owner/second' })
    await flushPromises()
    expect(previewSpy).toHaveBeenCalledWith('owner/second', { batchPreview: true })
    expect(wrapper!.text()).toContain('second@2.0.0')
  })
})
