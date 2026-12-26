import { mount, RouterLinkStub } from '@vue/test-utils'
import { ref } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../../api/client.js'
import type { CheckUpdateResult, PluginInfo } from '../../api/types.js'
import type { BuildState } from '../../composables/useBuildState.js'
import { usePluginUpdates } from '../../composables/usePluginUpdates.js'
import PluginRow from './PluginRow.vue'

const plugin: PluginInfo = {
  name: 'demo', displayName: '示例', version: '1.0.0', installed: true, enabled: true,
  description: '', priority: 0, groups: null, config: null, configSchema: null, permissions: [], error: null,
  origin: null, removing: false, depends: [], services: [], dependents: [], ui: null,
  commands: [{ name: 'old' }], events: [], buttons: [], cron: [], routes: [],
}
vi.mock('../../composables/useStatus.js', () => ({ useStatus: () => ({ plugins: ref([plugin]) }) }))
vi.mock('../../composables/useToast.js', () => ({ useToast: () => ({ push: vi.fn() }) }))
afterEach(() => { vi.restoreAllMocks() })

it('批量检查后默认收起预览，保留风险提示，单独复查旧版响应时清掉旧差异', async () => {
  const result: CheckUpdateResult = {
    ok: true, name: 'demo', current: 'git:me/demo@aaaaaaa', upToDate: false,
    latestVersion: '2.0.0', latestSha: 'bbbbbbb', latestSource: 'git:me/demo@bbbbbbb',
    newPermissions: ['kv'], newDurableObjects: ['Room'],
  }
  const check = vi.spyOn(api, 'checkPluginUpdate').mockResolvedValueOnce({
    ...result,
    diff: {
      addedCommands: ['next'], removedCommands: ['old'], addedRequiredConfig: ['bot.token'],
      invalidatedAliases: [{ plugin: 'other', alias: '快捷', command: 'echo' }],
    },
  }).mockResolvedValue(result)
  const build = { managedOf: () => undefined, changes: ref([]) } as unknown as BuildState
  const updates = usePluginUpdates(build)
  const row = mount(PluginRow, {
    props: { plugin, updates, build },
    global: { stubs: { RouterLink: RouterLinkStub } },
  })
  await updates.checkAll()
  expect(row.get('details').attributes('open')).toBeUndefined()
  expect(row.get('summary').text()).toContain('1 个别名将失效')
  expect(row.get('summary').text()).toContain('新增 1 项必填配置')
  expect(row.get('input').element.checked).toBe(false)
  expect(row.text()).toContain('新增权限：kv')
  expect(row.text()).toContain('Durable Object 类（Room）')
  await row.get('summary').trigger('click')
  const preview = row.get('details')
  expect(preview.element.open).toBe(true)
  expect(preview.text()).toMatch(/新增指令\s*next.*移除指令\s*old.*bot\.token.*快捷 → echo/)
  expect(preview.getComponent(RouterLinkStub).props('to')).toBe('/plugins/other')
  expect(check).toHaveBeenCalledTimes(1)
  await updates.checkOne(plugin)
  expect(row.find('details').exists()).toBe(false)
  expect(row.text()).toContain('新增权限：kv')
  row.unmount()
})
