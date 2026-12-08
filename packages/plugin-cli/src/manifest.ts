import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'
import {
  extractManifest,
  validateManifest,
  type Manifest,
  type PluginDefinition,
} from '@qqbot/sdk'
// 和运行时调度用的是同一份实现；构建工具不依赖运行时，所以它放在 SDK 里
import { cronError } from '@qqbot/sdk/cron'

export interface ExtractManifestOptions {
  /** 入口文件，相对 cwd，默认 src/index.ts */
  entry?: string
  /** 插件根目录（含 package.json），默认 process.cwd() */
  cwd?: string
  /** 内部/测试用：透传给 esbuild 的包名别名 */
  alias?: Record<string, string>
}

/** 清单校验失败；`errors` 为全部错误 */
export class ManifestValidationError extends Error {
  readonly errors: string[]

  constructor(errors: string[]) {
    super(`清单校验失败：\n${errors.map((e) => `  - ${e}`).join('\n')}`)
    this.name = 'ManifestValidationError'
    this.errors = errors
  }
}

// 同目录下的桩文件；vitest 直接跑 src（.ts），构建后跑 dist（.js），扩展名跟随当前文件
const here = fileURLToPath(import.meta.url)
const STUB_PATH = path.join(path.dirname(here), 'stubs', `cloudflare-workers${path.extname(here)}`)

/**
 * 框架内部的包不许打进插件：插件的能力都从 ctx / session 上取（运行时注入），import 了 @qqbot/runtime
 * 之类会把第二份运行时打进来，状态与主运行时各管各的。@qqbot/sdk（及子路径）是契约本身，照常放行。
 *
 * 在解析阶段按 import 路径拦，而不是看打包后的文件路径：工作区里的包是软链接，
 * 解析出来的真实路径里没有 node_modules，按路径看会漏掉。
 */
export const frameworkGuard: esbuild.Plugin = {
  name: 'qqbot-framework-guard',
  setup(build) {
    build.onResolve({ filter: /^@qqbot\// }, (args) => {
      if (args.path === '@qqbot/sdk' || args.path.startsWith('@qqbot/sdk/')) return undefined
      return {
        errors: [{ text: `插件不能 import 框架内部的包 ${args.path}：能力都从 ctx / session 上取，只有 @qqbot/sdk 可以打包进插件` }],
      }
    })
  },
}

/** SDK 在产物里的虚拟命名空间：产物注释写成 `// qqbot-sdk:src/plugin.ts`，见 sdkNamespace */
const SDK_NAMESPACE = 'qqbot-sdk'

/** SDK 包根目录：从入口往上找最近的 package.json；找不到就用入口所在目录 */
function packageRootOf(file: string): string {
  let dir = path.dirname(file)
  for (;;) {
    if (existsSync(path.join(dir, 'package.json'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return path.dirname(file)
    dir = parent
  }
}

const LOADERS: Record<string, esbuild.Loader> = {
  '.ts': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.tsx': 'tsx',
  '.js': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.jsx': 'jsx',
  '.json': 'json',
}

function readSdkExports(root: string): Record<string, unknown> | undefined {
  try {
    const raw = readFileSync(path.join(root, 'package.json'), 'utf8')
    const pkg = JSON.parse(raw) as { exports?: unknown }
    if (pkg.exports && typeof pkg.exports === 'object' && !Array.isArray(pkg.exports)) {
      return pkg.exports as Record<string, unknown>
    }
  } catch {}
  return undefined
}

function extractExportTarget(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    for (const cond of ['workerd', 'worker', 'browser', 'import', 'default']) {
      const target = extractExportTarget(record[cond])
      if (target) return target
    }
  }
  return undefined
}

/**
 * 把 alias 指过去的 SDK（含 `@qqbot/sdk/*` 子路径）解析进固定的虚拟命名空间，让产物与构建机无关。
 *
 * SDK 一律用机器人仓库（或 plugin-cli 自带）的那一份，经 alias 指向一个绝对路径。esbuild 会把每个输入文件
 * 相对 absWorkingDir 的路径写进产物注释：git 插件解包在构建机的临时目录里，SDK 却在机器人仓库里，
 * 注释就成了 `// ../../../../opt/buildhome/repo/packages/sdk/src/plugin.ts`——同一组插件换一台机器、
 * 换个仓库位置，plugin.js 的 integrity 就不同，投影哈希跟着变。放进虚拟命名空间后路径只相对 SDK 自己的
 * 包根目录，产物只取决于 SDK 的内容与目录结构。
 *
 * 同时接管 `@qqbot/sdk` 与 `@qqbot/sdk/*`（不能把 `@qqbot/sdk` 留在 esbuild 的 alias 里，否则
 * esbuild 前缀替换会把 `@qqbot/sdk/cron` 拼成 `.../index.ts/cron`）：按 SDK 的 `package.json#exports`
 * 解析子路径，入口指向 `src/*.ts` 时顺带把 `dist/*.js` 映射回 `src/*.ts`；SDK 内部的相对 import
 * 用 esbuild 自己的解析规则解析出真实文件，还在 SDK 目录里的继续留在命名空间内，外部的（`cloudflare:*`）原样交还。
 */
export function sdkNamespace(sdkEntry: string): esbuild.Plugin {
  let absEntry = path.resolve(sdkEntry)
  try {
    // 归一化软链（pnpm node_modules、macOS /var -> /private/var 等），确保与 esbuild build.resolve 返回的真实路径同源
    absEntry = realpathSync(absEntry)
  } catch {}
  const root = packageRootOf(absEntry)
  const exportsMap = readSdkExports(root)
  const entryRel = path.relative(root, absEntry).split(path.sep).join('/')
  const isSourceEntry = /^src\/.+\.[cm]?tsx?$/.test(entryRel)

  const resolveSubpath = (subpath: string): { file: string } | { error: string } => {
    const exportKey = `.${subpath}`
    if (exportsMap) {
      if (!Object.hasOwn(exportsMap, exportKey)) {
        return { error: `Package subpath "${exportKey}" is not defined by "exports" in @qqbot/sdk` }
      }
      const target = extractExportTarget(exportsMap[exportKey])
      if (!target) {
        return { error: `Package subpath "${exportKey}" has no usable import target in @qqbot/sdk` }
      }
      const normalized = target.replace(/^\.\//, '')
      if (isSourceEntry && /^dist\/.+\.[cm]?js$/.test(normalized)) {
        const srcCandidate = path.join(root, normalized.replace(/^dist\//, 'src/').replace(/\.([cm]?)js$/, '.$1ts'))
        if (existsSync(srcCandidate)) return { file: srcCandidate }
      }
      const file = path.resolve(root, target)
      const rel = path.relative(root, file)
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return { error: `Package subpath "${exportKey}" resolves outside @qqbot/sdk` }
      }
      return { file }
    }
    const file = path.resolve(path.dirname(absEntry), subpath.slice(1))
    const rel = path.relative(root, file)
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      return { error: `Package subpath "${exportKey}" resolves outside @qqbot/sdk` }
    }
    return { file }
  }

  const toVirtual = (result: esbuild.ResolveResult): esbuild.OnResolveResult => {
    if (result.errors.length > 0) return { errors: result.errors, warnings: result.warnings }
    if (result.external || result.namespace !== 'file') return result
    const rel = path.relative(root, result.path)
    if (rel.startsWith('..') || path.isAbsolute(rel)) return result
    return { path: rel.split(path.sep).join('/'), namespace: SDK_NAMESPACE, sideEffects: result.sideEffects }
  }

  return {
    name: 'qqbot-sdk-namespace',
    setup(build) {
      build.onResolve({ filter: /^@qqbot\/sdk(\/.*)?$/ }, async (args) => {
        const subpath = args.path.slice('@qqbot/sdk'.length)
        if (!subpath) {
          return toVirtual(await build.resolve(absEntry, { kind: args.kind, resolveDir: root }))
        }
        const resolved = resolveSubpath(subpath)
        if ('error' in resolved) return { errors: [{ text: resolved.error }] }
        return toVirtual(await build.resolve(resolved.file, { kind: args.kind, resolveDir: root }))
      })
      build.onResolve({ filter: /.*/, namespace: SDK_NAMESPACE }, async (args) =>
        toVirtual(
          await build.resolve(args.path, { kind: args.kind, resolveDir: args.resolveDir, importer: path.join(root, args.importer) }),
        ),
      )
      build.onLoad({ filter: /.*/, namespace: SDK_NAMESPACE }, async (args) => {
        const file = path.join(root, args.path)
        return { contents: await readFile(file, 'utf8'), loader: LOADERS[path.extname(file)] ?? 'js', resolveDir: path.dirname(file) }
      })
    },
  }
}

export function resolveDefaultAlias(custom?: Record<string, string>): Record<string, string> {
  const merged: Record<string, string> = { ...custom }
  if (!merged['@qqbot/sdk']) {
    try {
      merged['@qqbot/sdk'] = fileURLToPath(import.meta.resolve('@qqbot/sdk'))
    } catch {}
  }
  return merged
}

/**
 * 拆出 `@qqbot/sdk` 交给 sdkNamespace，剩余 alias 原样透传给 esbuild，
 * 避免 esbuild 的前缀 alias 把 `@qqbot/sdk/cron` 错拼成 `.../index.ts/cron`。
 */
export function splitSdkAlias(
  custom?: Record<string, string>,
): { sdkEntry?: string; esbuildAlias?: Record<string, string> } {
  const resolved = resolveDefaultAlias(custom)
  const { '@qqbot/sdk': sdkEntry, ...rest } = resolved
  return {
    ...(sdkEntry ? { sdkEntry } : {}),
    ...(Object.keys(rest).length > 0 ? { esbuildAlias: rest } : {}),
  }
}

/**
 * Node 下无法加载 `cloudflare:*`：workers 指向桩；其余模块的动态 import 保留为外部依赖
 * （处理器内部才执行，抽清单时不会触发），静态 import 则给出明确错误。
 */
const cloudflareStubPlugin: esbuild.Plugin = {
  name: 'qqbot-cloudflare-stub',
  setup(build) {
    build.onResolve({ filter: /^cloudflare:/ }, (args) => {
      if (args.path === 'cloudflare:workers') return { path: STUB_PATH }
      if (args.kind === 'dynamic-import') return { path: args.path, external: true }
      return {
        errors: [
          {
            text: `抽取清单时无法在 Node 中加载 ${args.path}；请改为在处理器内部按需 import()，不要在模块顶层依赖它`,
          },
        ],
      }
    })
  },
}

async function readPackageJson(cwd: string): Promise<{ name?: string; version?: string }> {
  let raw: string
  try {
    raw = await readFile(path.join(cwd, 'package.json'), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw err
  }
  const pkg = JSON.parse(raw) as { name?: unknown; version?: unknown }
  return {
    ...(typeof pkg.name === 'string' ? { name: pkg.name } : {}),
    ...(typeof pkg.version === 'string' ? { version: pkg.version } : {}),
  }
}

/** 约定的包名前缀：`qflarebot-plugin-` 是现在的写法，`qqbot-plugin-` 是改名前的，照样认 */
const PLUGIN_PKG_PREFIXES = ['qflarebot-plugin-', 'qqbot-plugin-']

/**
 * 由包名推出插件 name：去掉 `@scope/`，再去掉约定的前缀（见 PLUGIN_PKG_PREFIXES）。
 * `@me/qflarebot-plugin-hello`、`qflarebot-plugin-hello`、`qqbot-plugin-hello` 都得到 `hello`；不带前缀的包名原样返回。
 */
export function expectedPluginName(pkgName: string): string {
  const unscoped = pkgName.startsWith('@') ? pkgName.slice(pkgName.indexOf('/') + 1) : pkgName
  const prefix = PLUGIN_PKG_PREFIXES.find((p) => unscoped.startsWith(p))
  return prefix ? unscoped.slice(prefix.length) : unscoped
}

/**
 * 写错的 cron 表达式：运行时一次都不会触发它。只警告、不拦构建——以前的构建不查这个，
 * 已装的插件同步上游后不能因为多了这道检查就构建失败。段数不对的 validateManifest 早就当错误拦了。
 */
export function cronWarnings(manifest: Pick<Manifest, 'name' | 'cron'>): string[] {
  const out: string[] = []
  for (const job of manifest.cron) {
    const error = cronError(job.cron)
    if (error) out.push(`${manifest.name}：定时任务「${job.name}」的 cron 表达式「${job.cron}」不合法，运行时不会触发：${error}`)
  }
  return out
}

function isPluginDefinition(value: unknown): value is PluginDefinition<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as { name?: unknown }).name === 'string'
}

/**
 * 把入口打成 Node 可执行的临时 ESM 文件并 import。
 *
 * 返回**整个模块命名空间**而不只是默认导出：`durableObjects` 的键名必须与入口里
 * 真正导出的类名一致（投影生成的 glue 是 `import { <键名> as … } from '插件模块'`），
 * 这件事只有在拿到命名空间时才能在构建期检查出来。见 `assertDurableObjectExports`。
 */
async function loadModule(
  entry: string,
  cwd: string,
  alias: Record<string, string> | undefined,
): Promise<Record<string, unknown>> {
  const tmpFile = path.join(os.tmpdir(), `qqbot-plugin-${process.pid}-${randomUUID()}.mjs`)
  const { sdkEntry, esbuildAlias } = splitSdkAlias(alias)
  try {
    await esbuild.build({
      entryPoints: [entry],
      outfile: tmpFile,
      absWorkingDir: cwd,
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node20',
      legalComments: 'none',
      logLevel: 'warning',
      plugins: [frameworkGuard, cloudflareStubPlugin, ...(sdkEntry ? [sdkNamespace(sdkEntry)] : [])],
      ...(esbuildAlias ? { alias: esbuildAlias } : {}),
    })

    return (await import(pathToFileURL(tmpFile).href)) as Record<string, unknown>
  } catch (error) {
    // 产物是临时的，报错里带着 /tmp 路径对作者没有意义，换成入口文件
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`加载插件入口失败（${path.relative(cwd, entry) || entry}）：${message}`)
  } finally {
    await rm(tmpFile, { force: true })
  }
}

/**
 * `durableObjects` 的键必须与入口模块里**真的导出**的名字一致。
 *
 * 投影器生成的入口是 `import { Agent as _do_P_agent_Agent } from './plugins/agent.js'`，
 * 它按清单里的键名去取导出。插件若写 `durableObjects: { Agent: AgentObject }`
 * （类叫 AgentObject、键叫 Agent），清单里记的是键 `Agent`，而模块只导出 `AgentObject`——构建成功、
 * 部署时 workerd 抛 `does not provide an export named 'Agent'`。
 *
 * 这一步必须在构建期挡住：`project()` 只是拼字符串、不执行 glue，所以构建机发现不了；
 * 而含 DO 的 Worker 又没有版本预览地址，部署前的 `/healthz` 健康检查会被跳过，
 * 于是坏版本一路切到线上。等线上报错时，作者拿到的是一句 workerd 语法错误，很难归因。
 */
function assertDurableObjectExports(def: PluginDefinition<unknown>, mod: Record<string, unknown>): void {
  const declared = Object.keys(def.durableObjects ?? {})
  if (declared.length === 0) return

  const missing = declared.filter((name) => typeof mod[name] !== 'function')
  if (missing.length === 0) return

  // 常见写法是「键写成投影想要的名字，值指向另一个类名」，把可能的候选说出来
  const exported = Object.keys(mod).filter((k) => k !== 'default' && typeof mod[k] === 'function')
  const hint = exported.length
    ? `入口当前导出的类：${exported.join('、')}\n` +
      `  若类名与键名不同，请把类直接命名为 \`${missing[0]}\` 并写成 \`durableObjects: { ${missing[0]} }\`，` +
      '或把键改成与导出一致的名字。'
    : '入口没有导出任何类。'

  throw new Error(
    `插件 ${def.name} 的 durableObjects 键名与入口的导出名不一致：${missing.join('、')}\n` +
      `  投影器会按清单里的键名 import（\`import { ${missing[0]} as … } from '插件模块'\`），` +
      '模块里没有同名导出就会在启动时失败。\n' +
      `  ${hint}`,
  )
}

/** 在 Node 中加载插件入口，抽取并校验清单（不写任何文件） */
export async function extractPluginManifest(options: ExtractManifestOptions = {}): Promise<Manifest> {
  const cwd = path.resolve(options.cwd ?? process.cwd())
  const entry = path.resolve(cwd, options.entry ?? 'src/index.ts')

  const pkg = await readPackageJson(cwd)
  const mod = await loadModule(entry, cwd, options.alias)
  if (!isPluginDefinition(mod['default'])) {
    throw new Error(`入口必须默认导出 definePlugin(...)：${path.relative(cwd, entry)}`)
  }
  const def = mod['default']
  // 先于清单提取：导出名不对的话，后面产出的清单看着完全合法，问题只在部署时才炸
  assertDurableObjectExports(def, mod)
  const manifest = extractManifest(def, pkg)

  const errors = validateManifest(manifest)
  // name 是路由 /p/<name>/、KV 前缀与表前缀，必须与包名对得上，否则装两个包会撞前缀
  if (pkg.name) {
    const expected = expectedPluginName(pkg.name)
    if (manifest.name !== expected) {
      errors.push(
        `name 与包名不一致：package.json 是 "${pkg.name}"，期望 name 为 "${expected}"，实际为 "${manifest.name}"。` +
          `约定包名为 qflarebot-plugin-<name>，definePlugin 里用去掉前缀的短名`,
      )
    }
  }
  if (errors.length > 0) throw new ManifestValidationError(errors)
  // 放在这里而不是 CLI 里：机器人的构建机直接调 buildPlugin，不经过 CLI，告警也得进它的构建日志。
  // 带上插件名，因为一次构建日志里有好几个插件
  for (const warning of cronWarnings(manifest)) console.warn(`  ⚠ ${warning}`)
  return manifest
}
