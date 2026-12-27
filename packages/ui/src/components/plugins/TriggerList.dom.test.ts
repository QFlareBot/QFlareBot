import { mount } from '@vue/test-utils'
import { expect, it } from 'vitest'
import type { PluginInfo } from '../../api/types.js'
import TriggerList from './TriggerList.vue'

const plugin: PluginInfo = {
  name: 'reader', displayName: '分享解析', version: '1.0.0', installed: true, enabled: true,
  description: '', priority: 0, groups: null, config: null, configSchema: null, permissions: [], error: null,
  origin: null, removing: false, depends: [], services: [], dependents: [], ui: null,
  commands: [], events: [], buttons: [], cron: [], routes: [],
}

it('仅声明卡片规则时分开展示各条条件，区分全部卡片和未声明触发器', async () => {
  const cards = [
    { type: 'tuwen', tag: '网易云音乐', scenes: ['group'] },
    { type: 'miniapp', source: '哔哩哔哩' },
    {},
  ]
  const view = mount(TriggerList, { props: { plugin: { ...plugin, cards } } })
  expect(view.text()).not.toContain('没有声明触发器')
  expect(view.findAll('dd > span').map((line) => line.text())).toEqual([
    '#1 类型 tuwen · 标签 网易云音乐 · 群聊',
    '#2 类型 miniapp · 来源 哔哩哔哩',
    '#3 全部卡片',
  ])

  await view.setProps({ plugin })
  expect(view.text()).toContain('没有声明触发器')
  view.unmount()
})
