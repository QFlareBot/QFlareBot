import { expect, it } from 'vitest'
import { validateManifest, type AnyPluginDefinition, type Manifest } from '@qqbot/sdk'
import declared from '../manifest.json'
import source from './index.js'

// 用服务名检查，旧 SDK 可能还没有导出对应常量。
const minimumApi: Record<string, number> = { 'core.tools': 5, 'core.commands': 7 }

it('声明清单通过当前 SDK 校验，最低契约覆盖显式依赖', () => {
  const plugin: AnyPluginDefinition = source
  const manifest = declared as Manifest
  expect(validateManifest(manifest)).toEqual([])
  expect(manifest.depends ?? {}, '请运行 npm run sync 更新依赖').toEqual(plugin.depends ?? {})

  // 源码没写 apiVersion 时，沿用已发布清单的最低版本。
  const api = plugin.apiVersion ?? manifest.apiVersion
  expect(manifest.apiVersion, '请运行 npm run sync 更新 apiVersion').toBeGreaterThanOrEqual(api)
  for (const [service, range] of Object.entries(plugin.depends ?? {})) {
    if (!service.startsWith('core.') || range.trim() === 'optional') continue
    const minimum = minimumApi[service]
    if (!minimum) throw new Error(`未知的必需框架服务 ${service}`)
    expect(api, `${service} 要求 apiVersion >= ${minimum}`).toBeGreaterThanOrEqual(minimum)
  }
})
