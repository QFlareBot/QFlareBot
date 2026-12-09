import { describe, expect, it } from 'vitest'
import {
  API_VERSION,
  COMMAND_CATALOG_CONTRACT_VERSION,
  CORE_COMMANDS_SERVICE,
  definePlugin,
  extractManifest,
  validateManifest,
} from './index.js'

describe('core.commands 契约与保留名校验', () => {
  it('导出版本常量与保留服务名', () => {
    expect(API_VERSION).toBe(7)
    expect(CORE_COMMANDS_SERVICE).toBe('core.commands')
    expect(COMMAND_CATALOG_CONTRACT_VERSION).toBe(1)
  })

  it('拒绝插件以普通服务方式提供 core.commands，允许在 depends 中声明依赖', () => {
    const provider = extractManifest(
      definePlugin({
        name: 'spoof',
        version: '1.0.0',
        services: { [CORE_COMMANDS_SERVICE]: () => ({}) },
      }),
    )
    expect(validateManifest(provider).join('\n')).toContain('保留服务名')

    const consumer = extractManifest(
      definePlugin({
        name: 'help-consumer',
        version: '1.0.0',
        apiVersion: 7,
        depends: { [CORE_COMMANDS_SERVICE]: '*' },
      }),
    )
    expect(validateManifest(consumer)).toEqual([])
  })
})
