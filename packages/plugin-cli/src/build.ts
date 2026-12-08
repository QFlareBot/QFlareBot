import { stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import * as esbuild from 'esbuild'
import type { Manifest } from '@qqbot/sdk'
import {
  extractPluginManifest,
  frameworkGuard,
  sdkNamespace,
  splitSdkAlias,
  type ExtractManifestOptions,
} from './manifest.js'

export interface BuildPluginOptions extends ExtractManifestOptions {
  /** 输出目录，相对 cwd，默认 dist */
  out?: string
  minify?: boolean
  /** 是否产出独立的 plugin.js.map（默认 true） */
  sourcemap?: boolean
}

export interface BuildPluginResult {
  manifest: Manifest
  /** plugin.js 的绝对路径 */
  outFile: string
  /** plugin.js 字节数 */
  size: number
  /** 打进 plugin.js 的第三方包（来自 node_modules，框架自己的包不算），给作者与构建日志核对用 */
  thirdPartyPackages: string[]
}

/**
 * 打进产物的第三方包：看 esbuild metafile 的输入里有没有来自 node_modules 的文件。
 * 取最后一段 node_modules/ 之后的包名，pnpm 的 .pnpm/<pkg>@<ver>/node_modules/<pkg>/ 布局也认得出。
 * 比看 import 语句可靠：只写类型、被 esbuild 摇掉的 import 不会进 inputs，不会误报。
 * 框架自己的包（@qqbot/*）不列：SDK 是契约本身，其余在解析阶段就被 frameworkGuard 挡下了。
 */
export function bundledPackages(metafile: esbuild.Metafile): string[] {
  const found = new Set<string>()
  for (const input of Object.keys(metafile.inputs)) {
    const normalized = input.split('\\').join('/')
    const at = normalized.lastIndexOf('node_modules/')
    if (at < 0) continue
    const [first = '', second = ''] = normalized.slice(at + 'node_modules/'.length).split('/')
    const name = first.startsWith('@') ? `${first}/${second}` : first
    if (name && !name.startsWith('@qqbot/')) found.add(name)
  }
  return [...found].sort()
}

/** 制品必须自包含：除 `cloudflare:*` 外不允许留下任何未打包的 import */
function findBareImports(metafile: esbuild.Metafile): string[] {
  const main = Object.values(metafile.outputs).find((o) => o.entryPoint !== undefined)
  if (!main) return []
  return [...new Set(main.imports.filter((i) => i.external && !i.path.startsWith('cloudflare:')).map((i) => i.path))]
}

/** 打包为 `<out>/plugin.js`（默认附 .map）并写出 `<out>/manifest.json` */
export async function buildPlugin(options: BuildPluginOptions = {}): Promise<BuildPluginResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd())
  const entry = path.resolve(cwd, options.entry ?? 'src/index.ts')
  const outDir = path.resolve(cwd, options.out ?? 'dist')
  const outFile = path.join(outDir, 'plugin.js')
  // alias 指到的 SDK 走虚拟命名空间（见 sdkNamespace），不能留在 esbuild 的 alias 里；
  // 没指（解析不到 SDK）就照常从插件自己的 node_modules 解析，那时路径本来就在插件目录里、与机器无关
  const { sdkEntry, esbuildAlias } = splitSdkAlias(options.alias)

  // 先抽清单：定义或校验有问题时不留下半成品
  const manifest = await extractPluginManifest({
    entry,
    cwd,
    ...(options.alias ? { alias: options.alias } : {}),
  })

  const result = await esbuild.build({
    entryPoints: [entry],
    outfile: outFile,
    absWorkingDir: cwd,
    bundle: true,
    format: 'esm',
    target: 'es2022',
    platform: 'browser',
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:*'],
    sourcemap: options.sourcemap === false ? false : 'external',
    legalComments: 'none',
    minify: options.minify ?? false,
    metafile: true,
    logLevel: 'warning',
    plugins: sdkEntry ? [frameworkGuard, sdkNamespace(sdkEntry)] : [frameworkGuard],
    ...(esbuildAlias ? { alias: esbuildAlias } : {}),
  })

  const bare = findBareImports(result.metafile)
  if (bare.length > 0) {
    throw new Error(`plugin.js 含未打包的外部依赖：${bare.join(', ')}；插件制品必须自包含，请检查依赖是否已安装`)
  }

  await writeFile(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  const { size } = await stat(outFile)
  return { manifest, outFile, size, thirdPartyPackages: bundledPackages(result.metafile) }
}
