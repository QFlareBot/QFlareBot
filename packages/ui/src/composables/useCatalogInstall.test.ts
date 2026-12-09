import { ref } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError, DEPENDENCIES_MISSING } from '../api/client.js'
import type { InstallPreview } from '../api/types.js'
import type { CatalogPlugin } from '../lib/catalog.js'
import { useCatalogInstall } from './useCatalogInstall.js'

vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('./useStatus.js', () => ({ useStatus: () => ({ refresh: vi.fn() }) }))
vi.mock('./useToast.js', () => ({ useToast: () => ({ push: vi.fn() }) }))

function source(name: string): string {
  return `git:me/${name}@${'a'.repeat(40)}`
}

function catalog(name: string, fields: Partial<CatalogPlugin> = {}): CatalogPlugin {
  return { name, repo: `me/${name}`, installUrl: source(name), ...fields }
}

function preview(name: string, missing?: string[], services: string[] = []): InstallPreview {
  return {
    ok: true, dryRun: true, plugin: { name, version: '1.0.0', source: source(name) },
    manifest: { name, version: '1.0.0', permissions: [], services, depends: [], durableObjects: [], commands: [] },
    warnings: [], durableObjects: null, ...(missing ? { missingDependencies: missing } : {}),
  }
}

function setup(previews: Record<string, InstallPreview | Error>) {
  const preflight = vi.spyOn(api, 'previewInstall').mockImplementation(async (pinned) => {
    const result = previews[pinned]!
    if (result instanceof Error) throw result
    return result
  })
  const write = vi.spyOn(api, 'installPlugin').mockResolvedValue({} as Awaited<ReturnType<typeof api.installPlugin>>)
  const build = vi.spyOn(api, 'triggerBuild').mockResolvedValue({} as Awaited<ReturnType<typeof api.triggerBuild>>)
  return { install: useCatalogInstall(ref(new Set<string>())), preflight, write, build }
}

afterEach(() => vi.restoreAllMocks())

describe('插件市场批量预检', () => {
  it('首次同时装 Agent 和 LLM 以各自固定提交的真实预检决定顺序，DO 提示、可选依赖不阻止一次构建', async () => {
    const agent = preview('agent', ['llm'])
    agent.manifest.depends = ['llm', 'optional-memory', 'core.tools']
    agent.durableObjects = { required: false, message: 'AgentSession 随 Worker 部署' }
    agent.warnings = ['可选服务 optional-memory 缺失']
    // 旧目录混合必需/可选服务，提供者条目甚至没有 services。
    const { install, preflight, write, build } = setup({ [source('agent')]: agent, [source('llm')]: preview('llm', []) })
    await install.startPreview([catalog('agent', { depends: ['optional-memory', 'core.tools', 'llm'] }), catalog('llm')])
    expect(preflight.mock.calls).toEqual([[source('agent'), { batchPreview: true }], [source('llm'), { batchPreview: true }]])
    expect(install.rows.value!.map((r) => r.plugin.name)).toEqual(['llm', 'agent'])
    expect(install.rows.value![1]!.preview).toMatchObject({ durableObjects: agent.durableObjects, warnings: agent.warnings })
    expect(install.installableRows.value.map((r) => r.plugin.name)).toEqual(['llm', 'agent'])
    expect(write).not.toHaveBeenCalled()
    await install.confirm()
    expect(write.mock.calls).toEqual([[source('llm'), { build: false }], [source('agent'), { build: false }]])
    expect(build).toHaveBeenCalledTimes(1)
  })

  it('只有已就绪的真实服务提供者能解锁消费者，缺失、失败、相互依赖的插件保持阻塞', async () => {
    const { install, write, build } = setup({
      [source('one')]: preview('one', ['two']),
      [source('two')]: preview('two', ['one']),
      [source('consumer')]: preview('consumer', ['render']),
      [source('renderer')]: new Error('清单校验失败'),
      [source('solo')]: preview('solo', ['absent']),
    })
    await install.startPreview([catalog('one'), catalog('two'), catalog('consumer'), catalog('renderer', { services: ['render'] }), catalog('solo')])
    expect(install.installableRows.value).toEqual([])
    expect(install.blocked.value.get('consumer')).toEqual(['render'])
    expect(install.blocked.value.get('solo')).toEqual(['absent'])
    expect(install.rows.value![3]!.error).toBe('清单校验失败')
    await install.confirm()
    expect(write).not.toHaveBeenCalled()
    expect(build).not.toHaveBeenCalled()
  })

  it('旧版 DO 确认控制整条依赖链，已确认的提供者先写入，且仅它带确认标记', async () => {
    const provider = preview('renderer', [], ['render'])
    provider.durableObjects = { required: true, message: '请先补迁移' }
    const { install, write } = setup({ [source('consumer')]: preview('consumer', ['render']), [source('renderer')]: provider })
    await install.startPreview([catalog('consumer'), catalog('renderer')])
    expect(install.installableRows.value).toEqual([])
    const row = install.rows.value![1]!
    row.ackDo = true
    expect(install.installableRows.value.map((r) => r.plugin.name)).toEqual(['renderer', 'consumer'])
    row.ackDo = false
    expect(install.installableRows.value).toEqual([])
    row.ackDo = true
    await install.confirm()
    expect(write.mock.calls).toEqual([[source('renderer'), { build: false, acknowledgeDurableObjects: true }], [source('consumer'), { build: false }]])
  })

  it.each([false, true])('旧端在提供者写入后重新预检；索引漏报 DO 时暂停消费者（%s）', async (hasDo) => {
    const consumer = preview('consumer')
    if (hasDo) consumer.durableObjects = { required: false, message: '新增 DO' }
    const { install, preflight, write, build } = setup({})
    preflight.mockImplementation(async (pinned, options) => {
      if (pinned === source('renderer')) return preview('renderer', undefined, ['render'])
      if (options?.batchPreview) throw new ApiError(400, '缺少服务', [], DEPENDENCIES_MISSING)
      expect(write.mock.calls).toEqual([[source('renderer'), { build: false }]])
      return consumer
    })
    await install.startPreview([catalog('consumer', { depends: ['render', 'core.tools'] }), catalog('renderer')])
    expect(install.installableRows.value.map((r) => r.plugin.name)).toEqual(['renderer', 'consumer'])
    await install.confirm()
    expect(preflight).toHaveBeenCalledWith(source('consumer'))
    expect(write.mock.calls.map(([pinned]) => pinned)).toEqual(hasDo ? [source('renderer')] : [source('renderer'), source('consumer')])
    expect(build).toHaveBeenCalledTimes(1)
  })

  it('旧端二次预检发现未在目录声明的新增权限或覆盖已装插件时，暂停消费者写入', async () => {
    for (const mutate of [
      (p: InstallPreview) => { p.manifest.permissions = ['kv', 'network'] },
      (p: InstallPreview) => { p.previous = { version: '0.9.0', source: source('old') } },
    ]) {
      const consumer = preview('consumer')
      consumer.manifest.permissions = ['kv']
      mutate(consumer)
      const { install, preflight, write, build } = setup({})
      preflight.mockImplementation(async (pinned, options) => {
        if (pinned === source('renderer')) return preview('renderer', undefined, ['render'])
        if (options?.batchPreview) throw new ApiError(400, '缺少服务', [], DEPENDENCIES_MISSING)
        return consumer
      })
      await install.startPreview([catalog('consumer', { depends: ['render'], permissions: ['kv'] }), catalog('renderer')])
      await install.confirm()
      expect(write.mock.calls.map(([pinned]) => pinned)).toEqual([source('renderer')])
      expect(build).toHaveBeenCalledTimes(1)
      vi.restoreAllMocks()
    }
  })

  it('旧端延后项仍被阻塞时保留服务端真实报错，仅含内置服务（core.tools / core.commands）时直接报错不延后', async () => {
    const { install, preflight } = setup({})
    preflight.mockRejectedValue(new ApiError(400, '依赖未满足：llm（需先安装提供者）', [], DEPENDENCIES_MISSING))
    await install.startPreview([
      catalog('agent', { depends: ['llm', 'optional-memory'] }),
      catalog('stale', { depends: ['core.tools'] }),
      catalog('help-ext', { depends: ['core.commands'] }),
    ])
    expect(install.installableRows.value).toEqual([])
    const agent = install.rows.value!.find((r) => r.plugin.name === 'agent')!
    expect(agent.deferred).toBe(true)
    expect(agent.deferredError).toBe('依赖未满足：llm（需先安装提供者）')
    expect(install.blocked.value.has('agent')).toBe(true)

    const stale = install.rows.value!.find((r) => r.plugin.name === 'stale')!
    expect(stale.deferred).toBe(false)
    expect(stale.error).toBe('依赖未满足：llm（需先安装提供者）')

    const helpExt = install.rows.value!.find((r) => r.plugin.name === 'help-ext')!
    expect(helpExt.deferred).toBe(false)
    expect(helpExt.error).toBe('依赖未满足：llm（需先安装提供者）')
  })

  it('旧端批量预检把 core.commands 当作内置已就绪依赖，不阻塞其他提供者顺序安装', async () => {
    const consumer = preview('help-ext')
    const { install, preflight, write, build } = setup({})
    preflight.mockImplementation(async (pinned, options) => {
      if (pinned === source('renderer')) return preview('renderer', undefined, ['render'])
      if (options?.batchPreview) throw new ApiError(400, '缺少服务', [], DEPENDENCIES_MISSING)
      return consumer
    })
    await install.startPreview([
      catalog('help-ext', { depends: ['render', 'core.commands'] }),
      catalog('renderer'),
    ])
    expect(install.installableRows.value.map((r) => r.plugin.name)).toEqual(['renderer', 'help-ext'])
    await install.confirm()
    expect(write.mock.calls.map(([pinned]) => pinned)).toEqual([source('renderer'), source('help-ext')])
    expect(build).toHaveBeenCalledTimes(1)
  })
})
