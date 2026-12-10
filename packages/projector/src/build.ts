import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createHttpFetcher, fetchPluginManifest, parseSource } from './artifacts.js'
import { parseJsonc } from './jsonc.js'
import { project } from './project.js'
import type { BaseBindings, DeployManifest, FetchArtifact, InstalledPlugin, Projection } from './types.js'
import { type WranglerConfig, deriveBindings, generateWranglerConfig, resolveState } from './wrangler.js'

type PluginManifest = InstalledPlugin['manifest']

export type RawInstalledPlugin = Omit<InstalledPlugin, 'manifest'> & {
  manifest?: PluginManifest | string
}

export type RawDeployManifest = Omit<DeployManifest, 'plugins'> & {
  plugins: RawInstalledPlugin[]
}

export interface BuildProjectOptions {
  /** 部署清单文件路径，或已解析的原始清单对象 */
  manifest: string | RawDeployManifest
  /** 解析 file: 路径的基准目录；manifest 为文件路径时默认取其所在目录 */
  manifestDir?: string
  wranglerPath: string
  outDir: string
  fetchImpl?: typeof fetch
}

export interface BuildProjectResult {
  manifest: DeployManifest
  projection: Projection
  bindings: BaseBindings
  wranglerOut: string
  warnings: string[]
}

/** file: 读磁盘（相对清单所在目录），其余走 HTTP */
function createLocalFetcher(manifestDir: string, fetchImpl?: typeof fetch): FetchArtifact {
  const http = createHttpFetcher(fetchImpl)
  return async (ref) => {
    const { scheme, value } = parseSource(ref.source)
    if (scheme !== 'file') return http(ref)
    return readFile(path.resolve(manifestDir, value), 'utf8')
  }
}

/**
 * 补齐每个插件的 `manifest`，三种来源：
 *   1. 清单里内联的对象，原样用；
 *   2. 写成 `file:` 的字符串引用，从磁盘读（免得手抄构建产物）；
 *   3. 没写：按 source 推导——`file:` 取同目录的 manifest.json，远程源按 URL 规则去拉。
 */
async function resolveLocalManifest(
  raw: RawDeployManifest,
  manifestDir: string,
  fetchImpl?: typeof fetch,
): Promise<DeployManifest> {
  const readJson = async (p: string): Promise<PluginManifest> => JSON.parse(await readFile(p, 'utf8')) as PluginManifest
  const plugins = await Promise.all(
    raw.plugins.map(async (p): Promise<InstalledPlugin> => {
      const ref = p.manifest
      if (ref && typeof ref === 'object') return { ...p, manifest: ref }
      if (typeof ref === 'string') {
        const { scheme, value } = parseSource(ref)
        if (scheme !== 'file') throw new Error(`插件 ${p.name} 的 manifest 写成字符串时只支持 file: 引用；远程源直接省略这个字段即可`)
        return { ...p, manifest: await readJson(path.resolve(manifestDir, value)) }
      }
      const { scheme, value } = parseSource(p.source)
      if (scheme === 'file') return { ...p, manifest: await readJson(path.resolve(manifestDir, path.dirname(value), 'manifest.json')) }
      return { ...p, manifest: await fetchPluginManifest({ kind: 'plugin', name: p.name, version: p.version, source: p.source }, fetchImpl) }
    }),
  )
  return { ...raw, plugins }
}

/** 本地投影流水线：解析清单与 wrangler.jsonc，写出 dist/*、projection.json 与 wrangler.generated.jsonc */
export async function buildProject(opts: BuildProjectOptions): Promise<BuildProjectResult> {
  const wranglerPath = path.resolve(opts.wranglerPath)
  const outDir = path.resolve(opts.outDir)
  const rawManifest =
    typeof opts.manifest === 'string'
      ? (JSON.parse(await readFile(path.resolve(opts.manifest), 'utf8')) as RawDeployManifest)
      : opts.manifest
  const manifestDir = path.resolve(
    opts.manifestDir ?? (typeof opts.manifest === 'string' ? path.dirname(path.resolve(opts.manifest)) : path.dirname(wranglerPath)),
  )

  const manifest = await resolveLocalManifest(rawManifest, manifestDir, opts.fetchImpl)
  const wranglerConfig = parseJsonc<WranglerConfig>(await readFile(wranglerPath, 'utf8'))
  const { bindings, warnings } = deriveBindings(wranglerConfig)

  const compatibilityDate = wranglerConfig.compatibility_date ?? new Date().toISOString().slice(0, 10)
  if (!wranglerConfig.compatibility_date) warnings.push(`wrangler 配置缺少 compatibility_date，使用今天：${compatibilityDate}`)

  const projection = await project({
    manifest,
    fetchArtifact: createLocalFetcher(manifestDir, opts.fetchImpl),
    bindings,
    compatibilityDate,
    ...(wranglerConfig.compatibility_flags ? { compatibilityFlags: wranglerConfig.compatibility_flags } : {}),
  })

  for (const [name, code] of Object.entries(projection.modules)) {
    const file = path.join(outDir, name)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, code, 'utf8')
  }
  await writeFile(
    path.join(outDir, 'projection.json'),
    JSON.stringify(
      {
        hash: projection.hash,
        integrity: projection.integrity,
        metadata: projection.metadata,
        // 部署阶段的护栏要靠它区分「没解析出来」与「显式跳过」，metadata 里看不出来
        bindings: resolveState(bindings),
      },
      null,
      2,
    ),
    'utf8',
  )

  const wranglerDir = path.dirname(wranglerPath)
  const generated = generateWranglerConfig({
    base: wranglerConfig,
    projection,
    mainPath: path.relative(wranglerDir, path.join(outDir, 'index.js')).split(path.sep).join('/'),
    bindings,
    warnings,
  })
  const wranglerOut = path.join(wranglerDir, 'wrangler.generated.jsonc')
  await writeFile(wranglerOut, `// 由 @qqbot/projector 生成，勿手改\n${JSON.stringify(generated, null, 2)}\n`, 'utf8')

  return { manifest, projection, bindings, wranglerOut, warnings }
}
