import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { makeManifest } from './__fixtures__/manifest.js'
import { type RawDeployManifest, buildProject } from './build.js'
import { parseJsonc } from './jsonc.js'

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'qqbot-projector-build-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe('buildProject', () => {
  it('支持清单文件路径与内联 / file: / 同目录推导 / 远程 fetchImpl 四种插件清单来源', async () => {
    await withTempDir(async (dir) => {
      await mkdir(path.join(dir, 'runtime'), { recursive: true })
      await mkdir(path.join(dir, 'plugins/inline'), { recursive: true })
      await mkdir(path.join(dir, 'plugins/by-ref'), { recursive: true })
      await mkdir(path.join(dir, 'plugins/by-sibling'), { recursive: true })

      await writeFile(path.join(dir, 'runtime/runtime.js'), 'export function createRuntime() { return {} }', 'utf8')
      await writeFile(path.join(dir, 'plugins/inline/plugin.js'), 'export default { name: "inline" }', 'utf8')
      await writeFile(path.join(dir, 'plugins/by-ref/plugin.js'), 'export default { name: "byref" }', 'utf8')
      await writeFile(path.join(dir, 'plugins/by-ref/custom.json'), JSON.stringify(makeManifest({ name: 'byref', version: '1.0.0' })), 'utf8')
      await writeFile(path.join(dir, 'plugins/by-sibling/plugin.js'), 'export default { name: "sibling" }', 'utf8')
      await writeFile(path.join(dir, 'plugins/by-sibling/manifest.json'), JSON.stringify(makeManifest({ name: 'sibling', version: '1.0.0' })), 'utf8')

      const remoteManifest = makeManifest({ name: 'remote', version: '1.0.0', buttons: [] })
      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input)
        if (url === 'https://cdn.example.test/remote/manifest.json') {
          return new Response(JSON.stringify(remoteManifest), { status: 200 })
        }
        if (url === 'https://cdn.example.test/remote/plugin.js') {
          return new Response('export default { name: "remote" }', { status: 200 })
        }
        return new Response('not found', { status: 404 })
      }

      const rawManifest: RawDeployManifest = {
        core: { version: '0.9.1', source: 'file:./runtime/runtime.js' },
        plugins: [
          {
            name: 'inline',
            version: '1.0.0',
            source: 'file:./plugins/inline/plugin.js',
            enabled: true,
            manifest: makeManifest({ name: 'inline', version: '1.0.0' }),
          },
          {
            name: 'byref',
            version: '1.0.0',
            source: 'file:./plugins/by-ref/plugin.js',
            enabled: true,
            manifest: 'file:./plugins/by-ref/custom.json',
          },
          {
            name: 'sibling',
            version: '1.0.0',
            source: 'file:./plugins/by-sibling/plugin.js',
            enabled: true,
          },
          {
            name: 'remote',
            version: '1.0.0',
            source: 'url:https://cdn.example.test/remote/plugin.js',
            enabled: true,
          },
        ],
      }

      const manifestPath = path.join(dir, 'qqbot.manifest.json')
      const wranglerPath = path.join(dir, 'wrangler.jsonc')
      const outDir = path.join(dir, 'dist')
      await writeFile(manifestPath, JSON.stringify(rawManifest, null, 2), 'utf8')
      await writeFile(
        wranglerPath,
        `// base wrangler config
{
  "name": "test-bot",
  "compatibility_date": "2026-01-01",
  "compatibility_flags": ["nodejs_compat"],
  "kv_namespaces": [{ "binding": "KV", "id": "kv-1" }],
  "d1_databases": [{ "binding": "DB", "database_id": "d1-1" }],
}
`,
        'utf8',
      )

      const result = await buildProject({ manifest: manifestPath, wranglerPath, outDir, fetchImpl })

      expect(result.warnings).toEqual([])
      expect(result.bindings.kv.namespaceId).toBe('kv-1')
      expect(result.bindings.d1.databaseId).toBe('d1-1')
      expect(result.wranglerOut).toBe(path.join(dir, 'wrangler.generated.jsonc'))
      expect(result.manifest.plugins.map((p) => p.name)).toEqual(['inline', 'byref', 'sibling', 'remote'])

      const projectionJson = JSON.parse(await readFile(path.join(outDir, 'projection.json'), 'utf8')) as {
        hash: string
        bindings: Record<string, string>
        metadata: { compatibility_flags?: string[] }
      }
      expect(projectionJson.hash).toBe(result.projection.hash)
      expect(projectionJson.bindings).toEqual({ kv: 'resolved', d1: 'resolved', r2: 'skipped' })
      expect(projectionJson.metadata.compatibility_flags).toEqual(['nodejs_compat'])
      expect(await readFile(path.join(outDir, 'plugins/remote.js'), 'utf8')).toBe('export default { name: "remote" }')

      const generatedRaw = await readFile(result.wranglerOut, 'utf8')
      expect(generatedRaw.startsWith('// 由 @qqbot/projector 生成，勿手改\n')).toBe(true)
      const generated = parseJsonc<{ main: string; name: string }>(generatedRaw)
      expect(generated.name).toBe('test-bot')
      expect(generated.main).toBe('dist/index.js')
    })
  })

  it('支持直接传入已解析清单对象，并在缺少 compatibility_date 时兜底今天并记录提醒', async () => {
    await withTempDir(async (dir) => {
      await writeFile(path.join(dir, 'runtime.js'), 'export function createRuntime() { return {} }', 'utf8')
      const wranglerPath = path.join(dir, 'wrangler.jsonc')
      const outDir = path.join(dir, 'out')
      await writeFile(
        wranglerPath,
        JSON.stringify({
          name: 'inline-bot',
          kv_namespaces: [{ binding: 'KV', id: 'kv-2' }],
          d1_databases: [{ binding: 'DB', database_id: 'd1-2' }],
        }),
        'utf8',
      )

      const result = await buildProject({
        manifest: { core: { version: '0.9.1', source: 'file:./runtime.js' }, plugins: [] },
        manifestDir: dir,
        wranglerPath,
        outDir,
      })

      expect(result.warnings).toContainEqual(expect.stringContaining('compatibility_date'))
      expect(result.projection.metadata.compatibility_date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(await readFile(path.join(outDir, 'runtime.js'), 'utf8')).toBe('export function createRuntime() { return {} }')
    })
  })

  it('插件 manifest 字符串引用非 file: 协议时报错', async () => {
    await withTempDir(async (dir) => {
      const wranglerPath = path.join(dir, 'wrangler.jsonc')
      await writeFile(wranglerPath, '{}', 'utf8')
      await expect(
        buildProject({
          manifest: {
            core: { version: '0.9.1', source: 'file:./runtime.js' },
            plugins: [
              {
                name: 'bad',
                version: '1.0.0',
                source: 'npm:@qqbot/plugin-bad',
                enabled: true,
                manifest: 'url:https://example.test/manifest.json',
              },
            ],
          },
          manifestDir: dir,
          wranglerPath,
          outDir: path.join(dir, 'dist'),
        }),
      ).rejects.toThrow('只支持 file: 引用')
    })
  })
})
