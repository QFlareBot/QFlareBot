import { ref } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError } from '../api/client.js'
import type { ManagedPlugin, PluginInfo } from '../api/types.js'
import type { BuildState } from './useBuildState.js'
import { usePluginUpdates } from './usePluginUpdates.js'

const pluginsRef = ref<PluginInfo[]>([])
const pushSpy = vi.fn()

vi.mock('./useStatus.js', () => ({ useStatus: () => ({ plugins: pluginsRef }) }))
vi.mock('./useToast.js', () => ({ useToast: () => ({ push: pushSpy }) }))

function plugin(name: string, overrides: Partial<PluginInfo> = {}): PluginInfo {
  return {
    name,
    version: '1.0.0',
    displayName: name,
    description: '',
    enabled: true,
    priority: 0,
    groups: null,
    config: null,
    defaultConfig: null,
    configSchema: null,
    permissions: [],
    error: null,
    installed: true,
    origin: { from: 'd1', source: `git:me/qqbot-plugin-${name}@a1b2c3d4e5` },
    removing: false,
    depends: [],
    services: [],
    dependents: [],
    commands: [],
    events: [],
    buttons: [],
    cron: [],
    routes: [],
    ui: null,
    ...overrides,
  }
}

function mockBuild(): BuildState {
  return {
    managedOf: () => undefined,
    refreshAll: vi.fn().mockResolvedValue(undefined),
  } as unknown as BuildState
}

afterEach(() => {
  pluginsRef.value = []
  pushSpy.mockReset()
  vi.restoreAllMocks()
})

describe('usePluginUpdates', () => {
  it('新增 Durable Object 的更新不再跳转或阻塞：默认不自动勾选，可手动勾选批量更新，也可直接单个更新', async () => {
    const game = plugin('game')
    const hello = plugin('hello')
    pluginsRef.value = [game, hello]

    const gameSha = 'f'.repeat(40)
    const helloSha = 'e'.repeat(40)
    vi.spyOn(api, 'checkPluginUpdate').mockImplementation(async (name) => {
      if (name === 'game') {
        return {
          ok: true,
          name: 'game',
          current: 'git:me/qqbot-plugin-game@a1b2c3d4e5',
          latestSha: gameSha,
          latestVersion: '2.0.0',
          upToDate: false,
          latestSource: `git:me/qqbot-plugin-game@${gameSha}`,
          newPermissions: [],
          newDurableObjects: ['Arena'],
        }
      }
      return {
        ok: true,
        name: 'hello',
        current: 'git:me/qqbot-plugin-hello@a1b2c3d4e5',
        latestSha: helloSha,
        latestVersion: '1.1.0',
        upToDate: false,
        latestSource: `git:me/qqbot-plugin-hello@${helloSha}`,
        newPermissions: ['kv'],
        newDurableObjects: [],
      }
    })

    const build = mockBuild()
    const updates = usePluginUpdates(build)
    await updates.checkAll()

    // 普通更新默认勾选，新增 DO 的默认不自动勾选，但允许手动勾选进批量更新
    expect(updates.selected.value.has('hello')).toBe(true)
    expect(updates.selected.value.has('game')).toBe(false)
    expect(updates.available.value['game']?.newDurableObjects).toEqual(['Arena'])

    updates.toggleSelected('game', true)
    expect(updates.selected.value.has('game')).toBe(true)
    expect(updates.selectedCount.value).toBe(2)

    const installSpy = vi.spyOn(api, 'installPlugin').mockImplementation(async (source) => ({
      ok: true,
      plugin: { name: source.includes('game') ? 'game' : 'hello', version: '2.0.0', source },
      hash: 'h',
      install: {} as never,
      build: { buildUuid: 'b-1' },
      warnings: source.includes('game') ? ['game 新增了 Durable Object 类（Arena）'] : undefined,
    }))
    const triggerSpy = vi.spyOn(api, 'triggerBuild').mockResolvedValue({ ok: true, buildUuid: 'b-batch', branch: 'main', hash: 'h', install: {} as never })

    // 单个更新新增 DO 的插件：直接调用 installPlugin，不再拦截或跳转
    await updates.updateOne(game)
    expect(installSpy).toHaveBeenCalledWith(`git:me/qqbot-plugin-game@${gameSha}`, { expectedName: 'game', expectedSource: game.origin!.source })
    expect(updates.available.value['game']).toBeUndefined()
    expect(updates.selected.value.has('game')).toBe(false)
    expect(pushSpy).toHaveBeenCalledWith(expect.stringContaining('Durable Object'), 'warning')

    // 重新检查 game 后勾选批量更新：能与其他插件一起写入并只构建一次
    await updates.checkOne(game)
    updates.toggleSelected('game', true)
    installSpy.mockClear()

    await updates.updateSelected()
    expect(installSpy).toHaveBeenCalledTimes(2)
    expect(installSpy).toHaveBeenCalledWith(`git:me/qqbot-plugin-game@${gameSha}`, { build: false, expectedName: 'game', expectedSource: game.origin!.source })
    expect(installSpy).toHaveBeenCalledWith(`git:me/qqbot-plugin-hello@${helloSha}`, { build: false, expectedName: 'hello', expectedSource: hello.origin!.source })
    expect(triggerSpy).toHaveBeenCalledTimes(1)
    expect(updates.available.value).toEqual({})
    expect(updates.selectedCount.value).toBe(0)
  })

  it('stageSelected 仅写进清单不触发构建，并刷新构建状态；正在卸载的插件不可检查更新', async () => {
    const hello = plugin('hello')
    const dying = plugin('dying', { removing: true })
    pluginsRef.value = [hello, dying]

    const helloSha = 'd'.repeat(40)
    vi.spyOn(api, 'checkPluginUpdate').mockResolvedValue({
      ok: true,
      name: 'hello',
      current: 'git:me/qqbot-plugin-hello@a1b2c3d4e5',
      latestSha: helloSha,
      latestVersion: '1.2.0',
      upToDate: false,
      latestSource: `git:me/qqbot-plugin-hello@${helloSha}`,
      newPermissions: [],
      newDurableObjects: [],
    })

    const build = mockBuild()
    const updates = usePluginUpdates(build)
    expect(updates.canCheck(hello)).toBe(true)
    expect(updates.canCheck(dying)).toBe(false)

    await updates.checkOne(hello)
    expect(updates.selectedCount.value).toBe(1)

    const installSpy = vi.spyOn(api, 'installPlugin').mockResolvedValue({
      ok: true,
      plugin: { name: 'hello', version: '1.2.0', source: `git:me/qqbot-plugin-hello@${helloSha}` },
      hash: 'h',
      install: {} as never,
      build: { skipped: true, reason: '未触发构建' },
    })
    const triggerSpy = vi.spyOn(api, 'triggerBuild').mockResolvedValue({ ok: true, buildUuid: 'b', branch: 'main', hash: 'h', install: {} as never })

    await updates.stageSelected()
    expect(installSpy).toHaveBeenCalledWith(`git:me/qqbot-plugin-hello@${helloSha}`, { build: false, expectedName: 'hello', expectedSource: hello.origin!.source })
    expect(triggerSpy).not.toHaveBeenCalled()
    expect(updates.available.value).toEqual({})
    expect(updates.selectedCount.value).toBe(0)
    expect(build.refreshAll).toHaveBeenCalled()
    expect(pushSpy).toHaveBeenCalledWith(expect.stringContaining('已暂存 1 个插件更新到待构建清单'), 'success')
  })

  it('复查新增 DO 的更新时，只有同一候选且新增类未变才保留手动勾选', async () => {
    const game = plugin('game')
    pluginsRef.value = [game]
    const updates = usePluginUpdates(mockBuild())
    const check = vi.spyOn(api, 'checkPluginUpdate')
    async function recheck(sha: string, classes: string[]) {
      check.mockResolvedValueOnce({
        ok: true, name: 'game', current: game.origin!.source, latestSha: sha, latestVersion: null,
        upToDate: false, latestSource: `git:me/game@${sha}`, newPermissions: [], newDurableObjects: classes,
      })
      await updates.checkAll()
      return updates.selected.value.has('game')
    }
    expect(await recheck('b', [])).toBe(true)
    expect(await recheck('c', ['Arena'])).toBe(false)
    updates.toggleSelected('game', true)
    expect(await recheck('c', ['Arena'])).toBe(true)
    expect(await recheck('d', ['Arena'])).toBe(false)
    updates.toggleSelected('game', true)
    expect(await recheck('d', ['Arena', 'Room'])).toBe(false)
  })

  it('检查失败时清掉过期的勾选，不再同时提示全部已是最新', async () => {
    const hello = plugin('hello')
    pluginsRef.value = [hello]
    vi.spyOn(api, 'checkPluginUpdate').mockResolvedValueOnce({
      ok: true, name: 'hello', current: hello.origin!.source, latestSha: 'abcdef12', latestVersion: '1.1.0',
      upToDate: false, latestSource: 'git:me/hello@abcdef12', newPermissions: [], newDurableObjects: [],
    }).mockRejectedValue(new Error('插件名不一致'))
    const updates = usePluginUpdates(mockBuild())
    await updates.checkOne(hello)
    expect(updates.selectedCount.value).toBe(1)
    pushSpy.mockClear()
    await updates.checkAll()
    expect(updates.selectedCount.value).toBe(0)
    expect(updates.available.value.hello).toBeUndefined()
    expect(pushSpy).toHaveBeenCalledTimes(1)
    expect(pushSpy).toHaveBeenCalledWith(expect.stringContaining('插件名不一致'), 'warning')
  })

  it('旧部署缺少 origin 时，清单迟到或暂时不可用仍保留勾选，确认换版才清除', async () => {
    pluginsRef.value = [plugin('hello', { origin: null })]
    const current = 'git:me/hello@a1b2c3d4'
    const managed = ref<ManagedPlugin>()
    const updates = usePluginUpdates({ ...mockBuild(), managedOf: () => managed.value })
    vi.spyOn(api, 'checkPluginUpdate').mockResolvedValue({
      ok: true, name: 'hello', current, latestSha: 'abcdef12', latestVersion: null,
      upToDate: false, latestSource: 'git:me/hello@abcdef12', newPermissions: [], newDurableObjects: [],
    })
    await updates.checkAll()
    expect(updates.selectedCount.value).toBe(1)
    managed.value = { state: 'deployed', source: current } as ManagedPlugin
    expect(updates.selectedCount.value).toBe(1)
    managed.value = undefined
    expect(updates.selectedCount.value).toBe(1)
    managed.value = { state: 'deployed', source: 'git:me/hello@01234567' } as ManagedPlugin
    expect(updates.selectedCount.value).toBe(0)
    expect(updates.available.value).toEqual({})
  })

  it.each(['卸载', '暂存', '换版'])('刷新后发现插件已%s，清除旧候选，单个和批量均不写入', async (change) => {
    const hello = plugin('hello')
    pluginsRef.value = [hello]
    const build = mockBuild()
    const managed = { state: 'deployed', source: hello.origin!.source } as ManagedPlugin
    build.managedOf = () => managed
    const updates = usePluginUpdates(build)
    const install = vi.spyOn(api, 'installPlugin')
    vi.spyOn(api, 'checkPluginUpdate').mockResolvedValue({
      ok: true, name: 'hello', current: hello.origin!.source, latestSha: 'abcdef12', latestVersion: null,
      upToDate: false, latestSource: 'git:me/qqbot-plugin-hello@abcdef12', newPermissions: [], newDurableObjects: [],
    })
    await updates.checkAll()
    expect(updates.selectedCount.value).toBe(1)
    if (change === '暂存') managed.state = 'differs'
    if (change === '换版') hello.origin = { from: 'd1', source: 'git:me/qqbot-plugin-hello@01234567' }
    pluginsRef.value = change === '卸载' ? [] : [{ ...hello }]
    expect(updates.selectedCount.value).toBe(0)
    expect(updates.available.value).toEqual({})
    await updates.updateOne(hello)
    await updates.stageSelected()
    expect(install).not.toHaveBeenCalled()
  })

  it.each([
    ['单个', 'plugin_name_mismatch'], ['批量', 'plugin_name_mismatch'],
    ['单个', 'plugin_source_changed'], ['批量', 'plugin_source_changed'],
  ])('%s写入时返回 %s，清除失效候选并保留网络失败项', async (mode, code) => {
    const renamed = plugin('renamed')
    const offline = plugin('offline')
    pluginsRef.value = [renamed, offline]
    vi.spyOn(api, 'checkPluginUpdate').mockImplementation(async (name) => ({
      ok: true, name, current: `git:me/qqbot-plugin-${name}@a1b2c3d4e5`, latestSha: 'abcdef12', latestVersion: null,
      upToDate: false, latestSource: `git:me/${name}@abcdef12`, newPermissions: [], newDurableObjects: [],
    }))
    const install = vi.spyOn(api, 'installPlugin').mockImplementation(async (_, opts) => {
      if (opts?.expectedName === 'renamed') throw new ApiError(409, '更新失效', [], code)
      throw new Error('网络不可用')
    })
    const trigger = vi.spyOn(api, 'triggerBuild').mockRejectedValue(new Error('不应构建'))
    const updates = usePluginUpdates(mockBuild())
    await updates.checkAll()
    if (mode === '单个') {
      await updates.updateOne(renamed)
      await updates.updateOne(offline)
    } else {
      await updates.updateSelected()
    }
    expect(install).toHaveBeenCalledTimes(2)
    expect(trigger).not.toHaveBeenCalled()
    expect(Object.keys(updates.available.value)).toEqual(['offline'])
    expect([...updates.selected.value]).toEqual(['offline'])
    expect(pushSpy).toHaveBeenCalledWith(expect.stringContaining('更新失效'), 'error')
  })

  it('单个更新与批量更新互斥，不会并发重叠写入', async () => {
    const a = plugin('a')
    const b = plugin('b')
    pluginsRef.value = [a, b]
    const sha = 'c'.repeat(40)
    vi.spyOn(api, 'checkPluginUpdate').mockImplementation(async (name) => ({
      ok: true,
      name,
      current: `git:me/qqbot-plugin-${name}@a1b2c3d4e5`,
      latestSha: sha,
      latestVersion: '2.0.0',
      upToDate: false,
      latestSource: `git:me/qqbot-plugin-${name}@${sha}`,
      newPermissions: [],
      newDurableObjects: [],
    }))

    const build = mockBuild()
    const updates = usePluginUpdates(build)
    await updates.checkAll()

    let resolveOne!: (res: Awaited<ReturnType<typeof api.installPlugin>>) => void
    const installSpy = vi.spyOn(api, 'installPlugin').mockImplementation(
      () =>
        new Promise((r) => {
          resolveOne = r
        }),
    )

    const pOne = updates.updateOne(a)
    expect(updates.updating.value).toBe('a')
    // 单个更新在途时，重入 updateOne(b) 与 stageSelected() 均被忽略
    await updates.updateOne(b)
    await updates.stageSelected()
    expect(installSpy).toHaveBeenCalledTimes(1)

    resolveOne({
      ok: true,
      plugin: { name: 'a', version: '2.0.0', source: `git:me/qqbot-plugin-a@${sha}` },
      hash: 'h',
      install: {} as never,
      build: { buildUuid: 'b-1' },
    })
    await pOne
    expect(updates.updating.value).toBe('')
  })

  it('检查更新与写入互斥，且检查返回时若插件已不可检查则丢弃结果不污染状态', async () => {
    const a = plugin('a')
    const b = plugin('b')
    pluginsRef.value = [a, b]
    const sha = 'e'.repeat(40)

    let resolveA!: (res: Awaited<ReturnType<typeof api.checkPluginUpdate>>) => void
    const checkSpy = vi
      .spyOn(api, 'checkPluginUpdate')
      .mockImplementationOnce(async () => ({
        ok: true,
        name: 'b',
        current: 'git:me/qqbot-plugin-b@a1b2c3d4e5',
        latestSha: sha,
        latestVersion: '2.0.0',
        upToDate: false,
        latestSource: `git:me/qqbot-plugin-b@${sha}`,
        newPermissions: [],
        newDurableObjects: [],
      }))
      .mockImplementationOnce(() => new Promise((r) => { resolveA = r }))
    const installSpy = vi.spyOn(api, 'installPlugin')

    const build = mockBuild()
    const updates = usePluginUpdates(build)

    // 先检查 b 让它处于可更新并已勾选状态
    await updates.checkOne(b)
    expect(updates.selectedCount.value).toBe(1)

    // 开始检查 a：在途时另一个 checkOne / checkAll / stageSelected / updateOne 均被互斥拦截
    const pCheckA = updates.checkOne(a)
    expect(updates.checkingBusy.value).toBe(true)
    await updates.checkOne(b)
    await updates.checkAll()
    await updates.stageSelected()
    await updates.updateOne(b)
    expect(checkSpy).toHaveBeenCalledTimes(2)
    expect(installSpy).not.toHaveBeenCalled()

    // 在途期间 a 进入卸载中（canCheck 变为 false），随后回包到达应被丢弃、不写入 available/selected 也不弹误导 toast
    pushSpy.mockClear()
    a.removing = true
    resolveA({
      ok: true,
      name: 'a',
      current: 'git:me/qqbot-plugin-a@a1b2c3d4e5',
      latestSha: sha,
      latestVersion: '2.0.0',
      upToDate: false,
      latestSource: `git:me/qqbot-plugin-a@${sha}`,
      newPermissions: [],
      newDurableObjects: [],
    })
    await pCheckA
    expect(updates.checkingBusy.value).toBe(false)
    expect(updates.available.value['a']).toBeUndefined()
    expect(updates.selected.value.has('a')).toBe(false)
    expect(pushSpy).not.toHaveBeenCalled()
  })
})
