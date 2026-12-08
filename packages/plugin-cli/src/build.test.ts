import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { API_VERSION } from '@qqbot/sdk'
import { buildPlugin, bundledPackages } from './build.js'
import { expectedPluginName, extractPluginManifest, ManifestValidationError } from './manifest.js'

// 临时插件里的 `@qqbot/sdk` 直接指向 SDK 源码，不依赖 dist 或 node_modules
const alias = { '@qqbot/sdk': fileURLToPath(new URL('../../sdk/src/index.ts', import.meta.url)) }

const PLUGIN_SOURCE = `
import { definePlugin, PluginDurableObject } from '@qqbot/sdk'

// 必须继承 PluginDurableObject 而不是平台的 DurableObject：前者会把平台给的裸 env
// 换成本插件的作用域上下文（this.plugin），不继承的话构建期就会被 assertDurableObjectsScoped 挡下
export class Counter extends PluginDurableObject {
  async increment() { return 1 }
}

export default definePlugin<{ greeting: string }>({
  name: 'demo',
  description: '测试插件',
  defaultConfig: { greeting: '你好' },
  commands: {
    hello: {
      description: '打招呼',
      aliases: ['hi'],
      async handler({ session, ctx, argText }) {
        await session.reply(\`\${ctx.config.greeting} \${argText}\`.trim())
      },
    },
    // 处理器内部按需 import 的 cloudflare:* 模块：抽清单时不会执行，打包时保留为外部依赖
    sock: {
      async handler() {
        const { connect } = await import('cloudflare:sockets')
        connect('example.com:80')
      },
    },
  },
  events: [{ event: 'qq.group.robot_added', handler: async () => {} }],
  durableObjects: { Counter },
})
`

/** 提取 ESM 顶层 import/export ... from 的模块说明符 */
function importSpecifiers(code: string): string[] {
  const re = /^(?:import|export)\b[^\n]*?\bfrom\s*["']([^"']+)["']|^import\s*["']([^"']+)["']/gm
  return [...code.matchAll(re)].map((m) => m[1] ?? m[2] ?? '')
}

let dir: string

async function writePlugin(source: string, pkg: Record<string, unknown> = {}): Promise<void> {
  const packageJson = { name: 'qflarebot-plugin-demo', version: '1.2.3', type: 'module', ...pkg }
  await writeFile(path.join(dir, 'package.json'), JSON.stringify(packageJson))
  await mkdir(path.join(dir, 'src'), { recursive: true })
  await writeFile(path.join(dir, 'src/index.ts'), source)
}

const exists = (p: string) => access(p).then(() => true, () => false)

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'qqbot-plugin-cli-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('buildPlugin', () => {
  it('产出自包含的 plugin.js 与 manifest.json', async () => {
    await writePlugin(PLUGIN_SOURCE)
    const result = await buildPlugin({ cwd: dir, alias })

    expect(result.outFile).toBe(path.join(dir, 'dist', 'plugin.js'))
    const code = await readFile(result.outFile, 'utf8')
    expect(result.size).toBe(Buffer.byteLength(code))
    expect(await exists(`${result.outFile}.map`)).toBe(true)

    // SDK 被打进 bundle，只剩 cloudflare:* 留作外部依赖
    expect(importSpecifiers(code)).toEqual(['cloudflare:workers'])
    expect(code).toContain('import("cloudflare:sockets")')
    expect(code).toContain('function definePlugin')

    const raw = await readFile(path.join(dir, 'dist', 'manifest.json'), 'utf8')
    expect(raw.startsWith('{\n  "name"')).toBe(true)
    const manifest = JSON.parse(raw)
    expect(manifest).toEqual(result.manifest)
    expect(manifest).toMatchObject({
      name: 'demo',
      version: '1.2.3',
      apiVersion: API_VERSION,
      description: '测试插件',
      defaultConfig: { greeting: '你好' },
      commands: [{ name: 'hello', description: '打招呼', aliases: ['hi'] }, { name: 'sock' }],
      events: [{ event: ['qq.group.robot_added'] }],
      durableObjects: ['Counter'],
    })
    expect(raw).not.toContain('handler')
  })

  it('支持 minify 与自定义 entry/out', async () => {
    await mkdir(path.join(dir, 'lib'), { recursive: true })
    await writePlugin('')
    await writeFile(path.join(dir, 'lib', 'main.ts'), PLUGIN_SOURCE)

    const result = await buildPlugin({ cwd: dir, entry: 'lib/main.ts', out: 'build', minify: true, alias })
    expect(result.outFile).toBe(path.join(dir, 'build', 'plugin.js'))
    expect(await exists(path.join(dir, 'build', 'manifest.json'))).toBe(true)
    expect(await exists(`${result.outFile}.map`)).toBe(true)
    expect(result.manifest.name).toBe('demo')
  })

  it('sourcemap: false 时不生成 .map 文件也不写 sourceMappingURL 注释', async () => {
    await writePlugin(PLUGIN_SOURCE)
    const result = await buildPlugin({ cwd: dir, minify: true, sourcemap: false, alias })
    const code = await readFile(result.outFile, 'utf8')
    expect(await exists(`${result.outFile}.map`)).toBe(false)
    expect(code).not.toContain('sourceMappingURL=')
  })

  it('支持 @qqbot/sdk/* 子路径导出（cron、sqlScope）且保持虚拟命名空间与机器无关', async () => {
    const subpathSource = `
import { definePlugin } from '@qqbot/sdk'
import { cronError } from '@qqbot/sdk/cron'
import { scopeSql } from '@qqbot/sdk/sqlScope'

export default definePlugin({
  name: 'demo',
  commands: {
    check: {
      async handler() {
        return [cronError('0 9 * * *'), scopeSql('SELECT * FROM {notes}', 'demo')]
      },
    },
  },
})
`
    await writePlugin(subpathSource)
    const first = await buildPlugin({ cwd: dir, alias })
    const firstCode = await readFile(first.outFile, 'utf8')
    expect(first.thirdPartyPackages).toEqual([])
    expect(firstCode).toContain('// qqbot-sdk:src/cron.ts')
    expect(firstCode).toContain('// qqbot-sdk:src/sqlScope.ts')
    expect(firstCode).not.toMatch(/^\/\/ \.\.\//m)

    const deeper = path.join(dir, 'nested', 'sub', 'dir')
    await mkdir(path.join(deeper, 'src'), { recursive: true })
    await writeFile(path.join(deeper, 'package.json'), await readFile(path.join(dir, 'package.json'), 'utf8'))
    await writeFile(path.join(deeper, 'src/index.ts'), subpathSource)
    const second = await buildPlugin({ cwd: deeper, alias })
    expect(await readFile(second.outFile, 'utf8')).toBe(firstCode)
  })

  it('sdkNamespace 解析 package.json 条件导出：src 入口映射 dist/*.js → src/*.ts，dist 入口直接按 root 解析', async () => {
    const fakeSdkDir = path.join(dir, 'fake-sdk')
    await mkdir(path.join(fakeSdkDir, 'src'), { recursive: true })
    await mkdir(path.join(fakeSdkDir, 'dist'), { recursive: true })
    await writeFile(
      path.join(fakeSdkDir, 'package.json'),
      JSON.stringify({
        name: '@qqbot/sdk',
        version: '0.0.1',
        type: 'module',
        exports: {
          '.': { types: './dist/index.d.ts', import: './dist/index.js', default: './dist/index.js' },
          './cron': { import: './dist/cron.js', default: './dist/cron.js' },
          './sqlScope': './dist/sqlScope.js',
        },
      }),
    )
    const indexImpl = `export const definePlugin = (def) => def\n`
    await writeFile(path.join(fakeSdkDir, 'src/index.ts'), indexImpl)
    await writeFile(path.join(fakeSdkDir, 'dist/index.js'), indexImpl)
    await writeFile(path.join(fakeSdkDir, 'src/cron.ts'), `export const fromCron = 'SRC_CRON'\n`)
    await writeFile(path.join(fakeSdkDir, 'dist/cron.js'), `export const fromCron = 'DIST_CRON'\n`)
    await writeFile(path.join(fakeSdkDir, 'src/sqlScope.ts'), `export const fromSql = 'SRC_SQL'\n`)
    await writeFile(path.join(fakeSdkDir, 'dist/sqlScope.js'), `export const fromSql = 'DIST_SQL'\n`)

    const pluginDir = path.join(dir, 'plugin-case')
    await mkdir(path.join(pluginDir, 'src'), { recursive: true })
    await writeFile(path.join(pluginDir, 'package.json'), JSON.stringify({ name: 'qflarebot-plugin-demo', version: '1.0.0', type: 'module' }))
    await writeFile(
      path.join(pluginDir, 'src/index.ts'),
      `
import { definePlugin } from '@qqbot/sdk'
import { fromCron } from '@qqbot/sdk/cron'
import { fromSql } from '@qqbot/sdk/sqlScope'
export default definePlugin({ name: 'demo', commands: { hi: () => fromCron + ':' + fromSql } })
`,
    )

    const srcBuilt = await buildPlugin({
      cwd: pluginDir,
      out: 'dist-src',
      alias: { '@qqbot/sdk': path.join(fakeSdkDir, 'src/index.ts') },
    })
    const srcCode = await readFile(srcBuilt.outFile, 'utf8')
    expect(srcCode).toContain('SRC_CRON')
    expect(srcCode).toContain('SRC_SQL')
    expect(srcCode).toContain('// qqbot-sdk:src/cron.ts')
    expect(srcCode).toContain('// qqbot-sdk:src/sqlScope.ts')

    const distBuilt = await buildPlugin({
      cwd: pluginDir,
      out: 'dist-compiled',
      alias: { '@qqbot/sdk': path.join(fakeSdkDir, 'dist/index.js') },
    })
    const distCode = await readFile(distBuilt.outFile, 'utf8')
    expect(distCode).toContain('DIST_CRON')
    expect(distCode).toContain('DIST_SQL')
    expect(distCode).toContain('// qqbot-sdk:dist/cron.js')
    expect(distCode).toContain('// qqbot-sdk:dist/sqlScope.js')
  })

  it('未在 @qqbot/sdk exports 中定义的子路径会明确报错', async () => {
    await writePlugin(`
import { definePlugin } from '@qqbot/sdk'
import { nope } from '@qqbot/sdk/does-not-exist'
export default definePlugin({ name: 'demo', commands: { hi: () => String(nope) } })
`)
    await expect(buildPlugin({ cwd: dir, alias })).rejects.toThrow('does-not-exist')
  })

  // 回归：SDK 经 alias 指向构建机上机器人仓库的绝对路径，esbuild 把它相对插件目录的路径写进产物注释
  // （`// ../../../../opt/buildhome/repo/packages/sdk/src/plugin.ts`），同一组插件换台机器 integrity 就不同
  it('产物与插件目录在哪无关：SDK 在固定的虚拟命名空间里', async () => {
    await writePlugin(PLUGIN_SOURCE)
    const first = await readFile((await buildPlugin({ cwd: dir, alias })).outFile, 'utf8')

    // 同样的源码放到深了三层的另一个目录：相对 SDK 的路径完全不同
    const deeper = path.join(dir, 'a', 'b', 'c')
    await mkdir(path.join(deeper, 'src'), { recursive: true })
    await writeFile(path.join(deeper, 'package.json'), await readFile(path.join(dir, 'package.json'), 'utf8'))
    await writeFile(path.join(deeper, 'src/index.ts'), PLUGIN_SOURCE)
    const second = await readFile((await buildPlugin({ cwd: deeper, alias })).outFile, 'utf8')

    expect(second).toBe(first)
    expect(first).toContain('// qqbot-sdk:src/')
    expect(first).not.toMatch(/^\/\/ \.\.\//m)
    // 内容与以前一样：SDK 照常打进来，cloudflare:* 照常留作外部依赖
    expect(first).toContain('function definePlugin')
    expect(importSpecifiers(first)).toEqual(['cloudflare:workers'])
  })

  it('SDK 在命名空间里照样按 package.json 的 sideEffects 摇树：只用 definePlugin 时不带 DO 基类', async () => {
    await writePlugin(`
import { definePlugin } from '@qqbot/sdk'
export default definePlugin({ name: 'demo', commands: { hi: () => {} } })
`)
    const code = await readFile((await buildPlugin({ cwd: dir, alias })).outFile, 'utf8')
    expect(code).not.toContain('cloudflare:workers')
    expect(code).not.toContain('PluginDurableObject')
  })

  it('入口未默认导出 definePlugin 时报错且不产出文件', async () => {
    await writePlugin(`export const plugin = { name: 'demo' }`)
    await expect(buildPlugin({ cwd: dir, alias })).rejects.toThrow('入口必须默认导出 definePlugin')
    expect(await exists(path.join(dir, 'dist'))).toBe(false)
  })
})

describe('第三方依赖', () => {
  /** 在临时插件目录里放一个假的 npm 包 */
  async function fakePackage(name: string, code = 'export const pad = (s) => ` ${s}`\n'): Promise<void> {
    const pkgDir = path.join(dir, 'node_modules', ...name.split('/'))
    await mkdir(pkgDir, { recursive: true })
    await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module', main: 'index.js' }))
    await writeFile(path.join(pkgDir, 'index.js'), code)
  }

  it('第三方包照常打进 plugin.js，并把包名报出来', async () => {
    await writePlugin(`
import { definePlugin } from '@qqbot/sdk'
import { pad } from 'left-pad'
export default definePlugin({ name: 'demo', commands: { p: () => pad('x') } })
`)
    await fakePackage('left-pad')
    const result = await buildPlugin({ cwd: dir, alias })
    expect(result.thirdPartyPackages).toEqual(['left-pad'])
    // 打进去了，不是留成外部 import（这个插件没用 DO，连 cloudflare:workers 都摇掉了）
    const code = await readFile(result.outFile, 'utf8')
    expect(code).toContain('` ${s}`')
    expect(importSpecifiers(code)).toEqual([])
  })

  it('只 import 类型不算：被 esbuild 摇掉，不进产物', async () => {
    await writePlugin(`
import { definePlugin } from '@qqbot/sdk'
import type { Pad } from 'left-pad'
const nothing: Pad | null = null
export default definePlugin({ name: 'demo', commands: { p: () => String(nothing) } })
`)
    await fakePackage('left-pad')
    expect((await buildPlugin({ cwd: dir, alias })).thirdPartyPackages).toEqual([])
  })

  it('SDK 本身不算第三方', async () => {
    await writePlugin(PLUGIN_SOURCE)
    expect((await buildPlugin({ cwd: dir, alias })).thirdPartyPackages).toEqual([])
  })

  it('框架内部的包不许打进插件：会带进第二份运行时', async () => {
    await writePlugin(`
import { definePlugin } from '@qqbot/sdk'
import { createRuntime } from '@qqbot/runtime'
export default definePlugin({ name: 'demo', commands: { p: () => String(typeof createRuntime) } })
`)
    await fakePackage('@qqbot/runtime', 'export const createRuntime = () => ({})\n')
    await expect(buildPlugin({ cwd: dir, alias })).rejects.toThrow('插件不能 import 框架内部的包 @qqbot/runtime')
  })
})

describe('bundledPackages', () => {
  it('认得出普通、scoped 与 pnpm 布局的包名；框架自己的包不列', () => {
    const inputs = {
      'src/index.ts': {},
      'node_modules/left-pad/index.js': {},
      'node_modules/.pnpm/@scope+x@1.0.0/node_modules/@scope/x/dist/a.js': {},
      '../node_modules/@qqbot/sdk/dist/index.js': {},
    }
    expect(bundledPackages({ inputs, outputs: {} } as never)).toEqual(['@scope/x', 'left-pad'])
  })
})

describe('extractPluginManifest', () => {
  it('version 来自 package.json，缺失时报错', async () => {
    await writePlugin(PLUGIN_SOURCE, { version: undefined })
    await expect(extractPluginManifest({ cwd: dir, alias })).rejects.toThrow('version')
  })

  it('清单校验失败时抛出含全部错误的异常', async () => {
    await writePlugin(`
      import { definePlugin } from '@qqbot/sdk'
      export default definePlugin({
        name: 'Bad Name',
        commands: { a: { aliases: ['b'], handler() {} }, b: { handler() {} } },
        regex: [{ pattern: '(', handler() {} }],
      })
    `)
    const err: unknown = await extractPluginManifest({ cwd: dir, alias }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ManifestValidationError)
    const { errors, message } = err as ManifestValidationError
    // 前三条来自 validateManifest，第四条是 name 与包名不一致
    expect(errors).toHaveLength(4)
    expect(errors.some((e) => e.includes('name 非法'))).toBe(true)
    expect(errors.some((e) => e.includes('命令名重复：b'))).toBe(true)
    expect(errors.some((e) => e.includes('正则非法'))).toBe(true)
    expect(errors.some((e) => e.includes('name 与包名不一致'))).toBe(true)
    expect(message).toContain('name 非法')
    expect(message).toContain('正则非法')
  })

  it('name 与包名不一致时报错', async () => {
    await writePlugin(PLUGIN_SOURCE, { name: 'qflarebot-plugin-other' })
    const err: unknown = await extractPluginManifest({ cwd: dir, alias }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ManifestValidationError)
    expect((err as ManifestValidationError).errors).toEqual([
      expect.stringContaining('期望 name 为 "other"，实际为 "demo"'),
    ])
  })

  it('带 scope 的包名去掉 scope 与前缀后比对', async () => {
    await writePlugin(PLUGIN_SOURCE, { name: '@me/qflarebot-plugin-demo' })
    expect((await extractPluginManifest({ cwd: dir, alias })).name).toBe('demo')
  })

  it('改名前的 qqbot-plugin- 前缀照样认', async () => {
    await writePlugin(PLUGIN_SOURCE, { name: 'qqbot-plugin-demo' })
    expect((await extractPluginManifest({ cwd: dir, alias })).name).toBe('demo')
  })

  it('包名不带约定前缀时要求与 name 完全一致', async () => {
    await writePlugin(PLUGIN_SOURCE, { name: 'demo' })
    expect((await extractPluginManifest({ cwd: dir, alias })).name).toBe('demo')

    await writePlugin(PLUGIN_SOURCE, { name: 'demo-plugin' })
    await expect(extractPluginManifest({ cwd: dir, alias })).rejects.toThrow('name 与包名不一致')
  })
})

describe('expectedPluginName', () => {
  it.each([
    ['qflarebot-plugin-hello', 'hello'],
    ['@me/qflarebot-plugin-hello', 'hello'],
    ['qqbot-plugin-hello', 'hello'],
    ['@me/qqbot-plugin-hello', 'hello'],
    ['@scope/my-plugin', 'my-plugin'],
    ['hello', 'hello'],
    ['qflarebot-plugin-', ''],
    ['qqbot-plugin-', ''],
  ])('%s → %s', (pkgName, expected) => {
    expect(expectedPluginName(pkgName)).toBe(expected)
  })
})

describe('Durable Object 基类强制', () => {
  // 忘了继承的后果是静默的：类照样部署照样跑，但里面的 KV/D1/R2 全是未加前缀的，
  // 建的表框架不认识、卸载时清不掉。跟 D1 表名占位符一样，必须在构建期挡住。
  const BARE_DO_SOURCE = `
import { definePlugin } from '@qqbot/sdk'
import { DurableObject } from 'cloudflare:workers'

export class Counter extends DurableObject {}

export default definePlugin({ name: 'demo', commands: {}, durableObjects: { Counter } })
`

  it('DO 类没继承 PluginDurableObject 时构建失败，并给出改法', async () => {
    await writePlugin(BARE_DO_SOURCE)
    await expect(extractPluginManifest({ cwd: dir, alias })).rejects.toThrow(
      /Durable Object 类必须继承 PluginDurableObject：Counter/,
    )
  })
})

describe('Durable Object 导出名必须与清单键一致', () => {
  /**
   * 投影器生成的入口按**清单里的键名** import（`import { Agent as _do_P_agent_Agent }`），
   * 所以 `durableObjects` 的键必须与入口里真正导出的类名相同。
   *
   * 写错时构建与清单都合法，只会在部署时由 workerd 抛
   * `does not provide an export named 'Agent'`；而含 DO 的 Worker 没有版本预览地址、
   * 健康检查被跳过，坏版本会一路切到线上。必须在构建期挡住。
   */
  const MISMATCHED_SOURCE = `
import { definePlugin, PluginDurableObject } from '@qqbot/sdk'

export class AgentObject extends PluginDurableObject {}

export default definePlugin({ name: 'demo', commands: {}, durableObjects: { Agent: AgentObject } })
`

  it('键名与导出类名不一致时构建失败，并说明投影器如何 import', async () => {
    await writePlugin(MISMATCHED_SOURCE)
    await expect(extractPluginManifest({ cwd: dir, alias })).rejects.toThrow(
      /durableObjects 键名与入口的导出名不一致：Agent/,
    )
  })

  it('报错里给出入口实际导出的类名，便于定位', async () => {
    await writePlugin(MISMATCHED_SOURCE)
    await expect(extractPluginManifest({ cwd: dir, alias })).rejects.toThrow(/AgentObject/)
  })

  it('键名与导出类名一致时正常通过', async () => {
    await writePlugin(`
import { definePlugin, PluginDurableObject } from '@qqbot/sdk'

export class Agent extends PluginDurableObject {}

export default definePlugin({ name: 'demo', commands: {}, durableObjects: { Agent } })
`)
    const manifest = await extractPluginManifest({ cwd: dir, alias })
    expect(manifest.durableObjects).toEqual(['Agent'])
  })

  it('没有 DO 的插件不受影响', async () => {
    await writePlugin(`
import { definePlugin } from '@qqbot/sdk'

export default definePlugin({ name: 'demo', commands: {} })
`)
    const manifest = await extractPluginManifest({ cwd: dir, alias })
    expect(manifest.durableObjects).toEqual([])
  })
})
