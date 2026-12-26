import type { Manifest } from '@qqbot/sdk'
import { doExportName } from './doName.js'
import { projectionId } from './hash.js'
import type { DeployManifest, DurableObjectExport } from './types.js'

export { doExportName }

/** 与 @qqbot/sdk 的清单校验一致；同时保证模块文件名安全 */
const PLUGIN_NAME = /^[a-z0-9][a-z0-9-_]{0,63}$/
const JS_IDENT = /^[A-Za-z_$][\w$]*$/

export const RUNTIME_MODULE = 'runtime.js'
export const UI_MODULE = 'ui.js'

export function pluginModulePath(name: string): string {
  return `plugins/${name}.js`
}

export function sortPlugins<T extends { name: string }>(plugins: readonly T[]): T[] {
  return [...plugins].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/** 校验插件名唯一且合法、DO 类名可作为 JS 标识符 */
export function assertPluginsValid(plugins: ReadonlyArray<{ name: string; manifest: Manifest }>): void {
  const seen = new Set<string>()
  for (const p of plugins) {
    if (!PLUGIN_NAME.test(p.name)) throw new Error(`插件名非法：${p.name}`)
    if (seen.has(p.name)) throw new Error(`插件名重复：${p.name}`)
    seen.add(p.name)
    // 先挡一道，否则下面取字段只会得到一句没有上下文的 "Cannot read properties of undefined"
    if (!p.manifest?.durableObjects) {
      throw new Error(`插件 ${p.name} 没有清单：请在部署清单里内联 manifest 对象，或让投影器按 source 拉 manifest.json`)
    }
    for (const cls of p.manifest.durableObjects) {
      if (!JS_IDENT.test(cls)) throw new Error(`插件 ${p.name} 的 Durable Object 类名非法：${cls}`)
    }
  }
}

/** 收集全部插件的 DO 类，按插件名、类名排序；导出名冲突时抛错 */
export function collectDurableObjects(
  plugins: ReadonlyArray<{ name: string; manifest: Manifest }>,
): DurableObjectExport[] {
  const out: DurableObjectExport[] = []
  const names = new Map<string, string>()
  for (const p of sortPlugins(plugins)) {
    for (const className of [...p.manifest.durableObjects].sort()) {
      const exportName = doExportName(p.name, className)
      const prev = names.get(exportName)
      if (prev) throw new Error(`Durable Object 导出名冲突：${exportName}（${prev} 与 ${p.name}）`)
      names.set(exportName, p.name)
      out.push({ plugin: p.name, className, exportName })
    }
  }
  return out
}

/** 生成入口模块 index.js */
export function generateGlue(opts: { manifest: DeployManifest; hash: string }): string {
  const plugins = sortPlugins(opts.manifest.plugins)
  assertPluginsValid(plugins)
  const durableObjects = collectDurableObjects(plugins)

  const lines: string[] = [
    '// 由 @qqbot/projector 生成，勿手改',
    durableObjects.length
      ? `import { createRuntime, durableScope } from './${RUNTIME_MODULE}'`
      : `import { createRuntime } from './${RUNTIME_MODULE}'`,
  ]
  // DO 类不能裸重导出：平台 `new Room(state, env)` 时给的是未加前缀的裸 env，
  // 插件在里面建的数据框架清不掉。durableScope 给类挂上作用域工厂，
  // PluginDurableObject 的构造器取来把 env 换成本插件的作用域上下文。
  for (const d of durableObjects) {
    const local = `_do_${d.exportName}`
    lines.push(`import { ${d.className} as ${local} } from './${pluginModulePath(d.plugin)}'`)
    lines.push(`export const ${d.exportName} = durableScope(${local}, ${JSON.stringify(d.plugin)})`)
  }
  // 主模块的命名导出只能是处理器或 DO 类，投影哈希不能 export
  lines.push('', `const PROJECTION = ${JSON.stringify(projectionId(opts.hash))}`, '')

  lines.push('const plugins = [')
  for (const p of plugins) {
    // 出处只在构建机写了的时候才带：老清单与本地投影没有，运行时按「出处未知」处理
    const origin = p.origin ? `, origin: ${JSON.stringify({ from: p.origin.from, source: p.origin.source })}` : ''
    lines.push(
      `  { manifest: ${JSON.stringify(p.manifest)}${origin}, load: () => import('./${pluginModulePath(p.name)}') },`,
    )
  }
  // 面板静态资源按需加载：webhook 与定时任务冷启动时不必解析整个 ui.js
  const runtimeArgs = opts.manifest.ui
    ? `plugins, projection: PROJECTION, ui: () => import('./${UI_MODULE}')`
    : 'plugins, projection: PROJECTION'
  const build = opts.manifest.core.build
  const info = build ? `, frameworkBuild: ${JSON.stringify(build)}` : ''
  lines.push(']', '', `export default createRuntime({ ${runtimeArgs}${info} })`, '')
  return lines.join('\n')
}
