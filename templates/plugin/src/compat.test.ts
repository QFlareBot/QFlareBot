import { expect, it } from 'vitest'
import { validateManifest, type Manifest } from '@qqbot/sdk'
import declared from '../manifest.json'
import plugin from './index.js'

it('声明清单通过当前 SDK 校验，最低契约覆盖显式依赖', () => {
  const manifest = declared as Manifest
  expect(validateManifest(manifest)).toEqual([])

  // 没写 apiVersion 时，重抽清单会填入当前 SDK 版本，允许保留原来的较低声明。
  if (plugin.apiVersion !== undefined) {
    expect(manifest.apiVersion, '请运行 npm run sync 更新 apiVersion').toBeGreaterThanOrEqual(plugin.apiVersion)
  }
  for (const [service, minimum] of Object.entries({ 'core.tools': 5, 'core.commands': 7 })) {
    const range = manifest.depends?.[service]
    if (range !== undefined && range.trim() !== 'optional') {
      expect(manifest.apiVersion, `${service} 要求 apiVersion >= ${minimum}`).toBeGreaterThanOrEqual(minimum)
    }
  }
})
