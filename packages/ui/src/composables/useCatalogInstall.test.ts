import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError } from '../api/client.js'
import type { InstallPreview } from '../api/types.js'
import type { CatalogPlugin } from '../lib/catalog.js'
import { useCatalogInstall } from './useCatalogInstall.js'

const pushRoute = vi.fn()
const refreshStatus = vi.fn()
const pushToast = vi.fn()

vi.mock('vue-router', () => ({ useRouter: () => ({ push: pushRoute }) }))
vi.mock('./useStatus.js', () => ({ useStatus: () => ({ refresh: refreshStatus }) }))
vi.mock('./useToast.js', () => ({ useToast: () => ({ push: pushToast }) }))

function pinnedSource(name: string): string {
  return `git:me/${name}@${'a'.repeat(40)}`
}

function catalog(name: string, fields: Partial<CatalogPlugin> = {}): CatalogPlugin {
  return { name, repo: `me/${name}`, installUrl: `https://github.com/me/${name}`, ...fields }
}

function preview(name: string, missing?: string[], services: string[] = []): InstallPreview {
  return {
    ok: true, dryRun: true, plugin: { name, version: '1.0.0', source: pinnedSource(name) },
    manifest: { name, version: '1.0.0', permissions: [], services, depends: [], durableObjects: [], commands: [] },
    dependencies: {},
    warnings: [], durableObjects: null, ...(missing ? { missingDependencies: missing } : {}),
  }
}

function setup(previews: Record<string, InstallPreview | Error>, opts?: Parameters<typeof useCatalogInstall>[0]) {
  const preflight = vi.spyOn(api, 'previewInstall').mockImplementation(async (rawUrl) => {
    const result = previews[rawUrl]!
    if (result instanceof Error) throw result
    return result
  })
  const write = vi.spyOn(api, 'installPlugin').mockResolvedValue({} as Awaited<ReturnType<typeof api.installPlugin>>)
  const build = vi.spyOn(api, 'triggerBuild').mockResolvedValue({} as Awaited<ReturnType<typeof api.triggerBuild>>)
  return { install: useCatalogInstall(opts), preflight, write, build }
}

afterEach(() => {
  pushRoute.mockReset()
  refreshStatus.mockReset()
  pushToast.mockReset()
  vi.restoreAllMocks()
})

describe('插件市场批量预检', () => {
  it('直接把原始 GitHub 链接交给后端预检，再把服务端钉死的 commit source 按依赖顺序写入并只构建一次', async () => {
    const agent = preview('agent', ['llm'])
    agent.manifest.depends = ['llm', 'optional-memory', 'core.tools']
    agent.durableObjects = { required: false, message: 'AgentSession 随 Worker 部署' }
    agent.warnings = ['可选服务 optional-memory 缺失']
    // 旧目录混合必需/可选服务，提供者条目甚至没有 services。
    const { install, preflight, write, build } = setup({
      'https://github.com/me/agent': agent,
      'https://github.com/me/llm': preview('llm', []),
    })
    await install.startPreview([catalog('agent', { depends: ['optional-memory', 'core.tools', 'llm'] }), catalog('llm')])
    expect(preflight.mock.calls).toEqual([
      ['https://github.com/me/agent', { batchPreview: true }],
      ['https://github.com/me/llm', { batchPreview: true }],
    ])
    expect(install.rows.value!.map((r) => r.plugin.name)).toEqual(['llm', 'agent'])
    expect(install.rows.value![1]!.preview).toMatchObject({ durableObjects: agent.durableObjects, warnings: agent.warnings })
    expect(install.installableRows.value.map((r) => r.plugin.name)).toEqual(['llm', 'agent'])
    expect(write).not.toHaveBeenCalled()
    await install.confirm()
    expect(write.mock.calls).toEqual([
      [pinnedSource('llm'), { build: false }],
      [pinnedSource('agent'), { build: false }],
    ])
    expect(build).toHaveBeenCalledTimes(1)
    expect(pushRoute).toHaveBeenCalledWith('/plugins')
  })

  it('暂存（stage / build: false）只写入清单、不触发构建也不跳转，并触发 onMutated 刷新', async () => {
    const onMutated = vi.fn()
    const { install, write, build } = setup(
      {
        'https://github.com/me/agent': preview('agent', ['llm']),
        'https://github.com/me/llm': preview('llm', []),
      },
      { onMutated },
    )
    await install.startPreview([catalog('agent'), catalog('llm')])
    await install.stage()
    expect(write.mock.calls).toEqual([
      [pinnedSource('llm'), { build: false }],
      [pinnedSource('agent'), { build: false }],
    ])
    expect(build).not.toHaveBeenCalled()
    expect(pushRoute).not.toHaveBeenCalled()
    expect(install.rows.value).toBeNull()
    expect(onMutated).toHaveBeenCalledWith(['llm', 'agent'])
    expect(pushToast).toHaveBeenCalledWith(expect.stringContaining('已暂存 llm、agent 到待构建清单'), 'success')
  })

  it('只有已就绪的真实服务提供者能解锁消费者，缺失、失败、相互依赖的插件保持阻塞', async () => {
    const { install, write, build } = setup({
      'https://github.com/me/one': preview('one', ['two']),
      'https://github.com/me/two': preview('two', ['one']),
      'https://github.com/me/consumer': preview('consumer', ['render']),
      'https://github.com/me/renderer': new Error('清单校验失败'),
      'https://github.com/me/solo': preview('solo', ['absent']),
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

  it('声明了 Durable Object 的提供者直接按依赖顺序解锁消费者，仅展示提醒、不阻断也不再传确认标记', async () => {
    const provider = preview('renderer', [], ['render'])
    provider.durableObjects = { required: false, message: 'RenderWorker 随主模块求值' }
    const { install, write, build } = setup({
      'https://github.com/me/consumer': preview('consumer', ['render']),
      'https://github.com/me/renderer': provider,
    })
    await install.startPreview([catalog('consumer'), catalog('renderer')])
    expect(install.installableRows.value.map((r) => r.plugin.name)).toEqual(['renderer', 'consumer'])
    expect(install.rows.value![0]!.preview?.durableObjects).toEqual(provider.durableObjects)
    await install.confirm()
    expect(write.mock.calls).toEqual([
      [pinnedSource('renderer'), { build: false }],
      [pinnedSource('consumer'), { build: false }],
    ])
    expect(build).toHaveBeenCalledTimes(1)
  })

  it('预检接口报错时直接记为该行错误，不延后重试', async () => {
    const { install, write, build } = setup({
      'https://github.com/me/broken': new ApiError(409, '与已装插件冲突'),
      'https://github.com/me/ok': preview('ok', []),
    })
    await install.startPreview([catalog('broken'), catalog('ok')])
    expect(install.installableRows.value.map((r) => r.plugin.name)).toEqual(['ok'])
    const broken = install.rows.value!.find((r) => r.plugin.name === 'broken')!
    expect(broken.error).toBe('与已装插件冲突')
    await install.confirm()
    expect(write.mock.calls).toEqual([[pinnedSource('ok'), { build: false }]])
    expect(build).toHaveBeenCalledTimes(1)
  })
})
