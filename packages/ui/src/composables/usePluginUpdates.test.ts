import { ref } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import type { PluginInfo } from '../api/types.js'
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
    expect(installSpy).toHaveBeenCalledWith(`git:me/qqbot-plugin-game@${gameSha}`)
    expect(updates.available.value['game']).toBeUndefined()
    expect(updates.selected.value.has('game')).toBe(false)
    expect(pushSpy).toHaveBeenCalledWith(expect.stringContaining('Durable Object'), 'warning')

    // 重新检查 game 后勾选批量更新：能与其他插件一起写入并只构建一次
    await updates.checkOne(game)
    updates.toggleSelected('game', true)
    installSpy.mockClear()

    await updates.updateSelected()
    expect(installSpy).toHaveBeenCalledTimes(2)
    expect(installSpy).toHaveBeenCalledWith(`git:me/qqbot-plugin-game@${gameSha}`, { build: false })
    expect(installSpy).toHaveBeenCalledWith(`git:me/qqbot-plugin-hello@${helloSha}`, { build: false })
    expect(triggerSpy).toHaveBeenCalledTimes(1)
    expect(updates.available.value).toEqual({})
    expect(updates.selectedCount.value).toBe(0)
  })
})
