import { describe, expect, it, vi } from 'vitest'
import { bindings, makeDeployManifest, makePlugin } from './__fixtures__/manifest.js'
import { IntegrityError, computeIntegrity } from './artifacts.js'
import { computeProjectionHash } from './hash.js'
import { project } from './project.js'
import type { ArtifactRef, DeployManifest } from './types.js'

const CODE: Record<string, string> = {
  runtime: 'export function createRuntime() { return {} }',
  foo: 'export class Game {}\nexport default {}',
  bar: 'export default {}',
}

function fetcher() {
  return vi.fn(async (ref: ArtifactRef) => {
    const code = CODE[ref.kind === 'runtime' ? 'runtime' : ref.name]
    if (!code) throw new Error(`no artifact for ${ref.name}`)
    return code
  })
}

async function manifestWithRealIntegrity(): Promise<DeployManifest> {
  const manifest = makeDeployManifest()
  for (const p of manifest.plugins) p.integrity = await computeIntegrity(CODE[p.name] as string)
  return manifest
}

describe('project', () => {
  it('输出入口、runtime 与插件模块，元数据与 hash 一致', async () => {
    const manifest = await manifestWithRealIntegrity()
    const fetchArtifact = fetcher()
    const result = await project({ manifest, fetchArtifact, bindings, compatibilityDate: '2025-09-01' })

    expect(result.mainModule).toBe('index.js')
    expect(Object.keys(result.modules).sort()).toEqual(['index.js', 'plugins/bar.js', 'plugins/foo.js', 'runtime.js'])
    expect(result.modules['runtime.js']).toBe(CODE['runtime'])
    expect(result.modules['plugins/foo.js']).toBe(CODE['foo'])
    expect(result.modules['index.js']).toContain(`const PROJECTION = "sha256-${result.hash}"`)
    expect(result.hash).toBe(await computeProjectionHash(manifest, { core: await computeIntegrity(CODE['runtime'] as string) }))
    expect(result.metadata.annotations['workers/tag']).toBe(result.hash.slice(0, 20))
    expect(result.metadata.exports).toEqual({ P_foo_Game: { type: 'durable-object', storage: 'sqlite' } })
    expect(result.integrity.plugins).toEqual({ foo: manifest.plugins[0]!.integrity, bar: manifest.plugins[1]!.integrity })
    expect(result.integrity.core).toBe(await computeIntegrity(CODE['runtime'] as string))

    const refs = fetchArtifact.mock.calls.map(([ref]) => ref)
    expect(refs[0]).toEqual({ kind: 'runtime', name: '@qqbot/runtime', version: '0.3.0', source: 'npm:@qqbot/runtime' })
    expect(refs.slice(1).map((r) => r.name)).toEqual(['bar', 'foo'])
  })

  it('缺 integrity 时首次拉取计算并写入 hash', async () => {
    const manifest = makeDeployManifest()
    for (const p of manifest.plugins) delete p.integrity
    const result = await project({ manifest, fetchArtifact: fetcher(), bindings, compatibilityDate: '2025-09-01' })
    const expected = await manifestWithRealIntegrity()
    expect(result.integrity.plugins['foo']).toBe(expected.plugins[0]!.integrity)
    expect(result.hash).toBe(await computeProjectionHash(expected, { core: result.integrity.core }))
  })

  // 回归：运行时从机器人仓库现编，改了代码不一定改版本号——以前哈希只看版本号，换了运行时哈希却不变
  it('runtime 版本号不变、代码变了，投影哈希跟着变', async () => {
    const manifest = await manifestWithRealIntegrity()
    const before = await project({ manifest, fetchArtifact: fetcher(), bindings, compatibilityDate: '2025-09-01' })
    const changed = vi.fn(async (ref: ArtifactRef) =>
      ref.kind === 'runtime' ? `${CODE['runtime']}\n// 修了个 bug` : (CODE[ref.name] as string),
    )
    const after = await project({ manifest, fetchArtifact: changed, bindings, compatibilityDate: '2025-09-01' })
    expect(after.hash).not.toBe(before.hash)
    // 同样的输入再投一次，哈希不变
    const again = await project({ manifest, fetchArtifact: fetcher(), bindings, compatibilityDate: '2025-09-01' })
    expect(again.hash).toBe(before.hash)
  })

  it('integrity 不匹配时抛 IntegrityError', async () => {
    const manifest = makeDeployManifest()
    await expect(
      project({ manifest, fetchArtifact: fetcher(), bindings, compatibilityDate: '2025-09-01' }),
    ).rejects.toThrow(IntegrityError)
  })

  it('core.source 与 compatibilityFlags/message 透传', async () => {
    const manifest = await manifestWithRealIntegrity()
    manifest.core.source = 'file:../runtime/dist/runtime.js'
    const fetchArtifact = fetcher()
    const result = await project({
      manifest,
      fetchArtifact,
      bindings,
      compatibilityDate: '2025-09-01',
      compatibilityFlags: ['nodejs_compat'],
      message: 'msg',
    })
    expect(fetchArtifact.mock.calls[0]?.[0].source).toBe('file:../runtime/dist/runtime.js')
    expect(result.metadata.compatibility_flags).toEqual(['nodejs_compat'])
    expect(result.metadata.annotations['workers/message']).toBe('msg')
  })

  it('插件名重复时在拉取前就报错', async () => {
    const manifest = makeDeployManifest()
    manifest.plugins.push(makePlugin('foo'))
    const fetchArtifact = fetcher()
    await expect(project({ manifest, fetchArtifact, bindings, compatibilityDate: '2025-09-01' })).rejects.toThrow('重复')
    expect(fetchArtifact).not.toHaveBeenCalled()
  })
})

describe('ui 制品', () => {
  it('清单含 ui 时拉取 ui.js、胶水导入并传给 createRuntime、参与哈希', async () => {
    const { project } = await import('./project.js')
    const { makeDeployManifest, bindings } = await import('./__fixtures__/manifest.js')
    const seeded = makeDeployManifest()
    // 夹具里的 integrity 是占位值，这里让 project() 自己计算
    const MANIFEST = { ...seeded, plugins: seeded.plugins.map(({ integrity: _i, ...p }) => p) }
    const fetched: string[] = []
    const fetchArtifact = async (ref: { kind: string; name: string }) => {
      fetched.push(`${ref.kind}:${ref.name}`)
      return ref.kind === 'plugin' ? ref.name : `// ${ref.kind}`
    }
    const base = { fetchArtifact, bindings, compatibilityDate: '2026-09-01' }
    const withUi = await project({ ...base, manifest: { ...MANIFEST, ui: { version: '0.1.0' } } })
    const without = await project({ ...base, manifest: MANIFEST })

    expect(fetched).toContain('ui:@qqbot/ui')
    expect(withUi.modules['ui.js']).toBe('// ui')
    expect(withUi.modules['index.js']).not.toContain("import ui from './ui.js'")
    expect(withUi.modules['index.js']).toContain("createRuntime({ plugins, projection: PROJECTION, ui: () => import('./ui.js') })")
    expect(withUi.integrity.ui).toMatch(/^sha256-/)
    expect(without.modules['ui.js']).toBeUndefined()
    expect(without.modules['index.js']).not.toContain('ui')
    expect(withUi.hash).not.toBe(without.hash)
  })

  it('ui 版本号不变、制品内容变了，投影哈希跟着变', async () => {
    const { project } = await import('./project.js')
    const { makeDeployManifest, bindings } = await import('./__fixtures__/manifest.js')
    const seeded = makeDeployManifest()
    const manifest = { ...seeded, ui: { version: '0.1.0' }, plugins: seeded.plugins.map(({ integrity: _i, ...p }) => p) }
    const fetcherWithUi = (ui: string) => async (ref: { kind: string; name: string }) =>
      ref.kind === 'plugin' ? ref.name : ref.kind === 'ui' ? ui : '// runtime'
    const base = { bindings, compatibilityDate: '2026-09-01', manifest }
    const a = await project({ ...base, fetchArtifact: fetcherWithUi('// ui v1') })
    const b = await project({ ...base, fetchArtifact: fetcherWithUi('// ui v1，改了个按钮') })
    expect(a.hash).not.toBe(b.hash)
  })
})
