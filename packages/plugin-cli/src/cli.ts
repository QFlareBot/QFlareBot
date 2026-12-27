#!/usr/bin/env node
import path from 'node:path'
import { parseArgs } from 'node:util'
import type { Manifest } from '@qqbot/sdk'
import { buildPlugin } from './build.js'
import { CliCommandError, RemoteApiError } from './client.js'
import { extractPluginManifest, ManifestValidationError } from './manifest.js'
import { panelWarnings } from './panel.js'
import { extractSubcommand, hasJsonFlag, REMOTE_COMMANDS, runRemoteCommand } from './remote.js'

const LOCAL_VALUE_FLAGS = ['--entry', '--out'] as const

const USAGE = `用法：qqbot-plugin <命令> [选项]

本地构建命令：
  build                      打包为 <out>/plugin.js 并生成 <out>/manifest.json
  validate                   只在 Node 中加载入口、抽取并校验清单，不产出文件

凭证与环境配置命令（保存到 ~/.config/qflarebot/credentials.json，权限 0600）：
  login                      校验并保存机器人地址与 API 令牌到本地（--profile / --no-verify）
  logout                     移除当前或指定 profile 凭据（--profile / --all）
  profile [list|use|path]    查看已保存 profile、切换当前激活环境或输出凭证路径

远程调试与管理命令（自动读取本地已保存凭据，亦可用 --profile / --url / --token 或环境变量覆盖）：
  whoami                     检查当前令牌身份与权限范围
  healthz [--plugins]        检查 /healthz（带 --plugins 校验全部插件求值加载）
  status                     查看运行时状态、插件与 D1 清单对照（--compact、--plugin <name>）
  install [source]           安装或预检插件（支持 owner/repo、GitHub URL、"."、--dry-run、--wait）
  update <name>              检查或更新已装插件（--check、--wait）
  uninstall <name>           卸载插件（--purge、--wait）
  builds [trigger|wait]      查看构建记录、手动触发构建或断点续等（--wait）
  debug [content]            模拟事件（干跑：支持 --scene/--role/--admin/--button/--quote/--no-at）
  cron <plugin> [job]        手动触发插件定时任务（干跑）
  tool <list|call>           列出或直接调用插件声明的工具（干跑）
  plugin <动作> <name>       启停（enable/disable）、读写配置（config [--merge]）、签发桥接令牌（bridge）
  route <M> <plugin> <path>  直接调用插件 HTTP 路由 /p/<plugin><path>
  service <svc> <插件>       切换同名服务提供者
  logs                       查看 Workers Logs 或 D1 实时调试事件（--live）
  storage [purge <name>]     查看存储占用或清理孤儿数据
  settings                   读取或修改运行设置（--safe-mode / --log-content / --prefixes）

通用选项：
  --entry <文件>             入口文件，相对 cwd，默认 src/index.ts（build/validate）
  --out <目录>               输出目录，相对 cwd，默认 dist（build）
  --cwd <目录>               工作目录，默认当前目录
  --minify                   压缩 plugin.js（build）
  --url <URL>                机器人地址（默认读 QFLAREBOT_URL 或本地已保存凭据）
  --token <TOKEN>            API 令牌（默认读 QFLAREBOT_TOKEN 或本地已保存凭据）
  --profile <名称>           指定使用的本地凭证 profile（默认读 QFLAREBOT_PROFILE 或当前激活项）
  --cf-access-id <ID>        Cloudflare Access Service Token ID（默认读 CF_ACCESS_CLIENT_ID 或本地已保存凭据）
  --cf-access-secret <SEC>   Cloudflare Access Service Token Secret（默认读 CF_ACCESS_CLIENT_SECRET 或本地已保存凭据）
  --json                     远程命令以 JSON 输出
  -h, --help                 显示帮助（支持 qqbot-plugin <命令> --help）`

function formatSize(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`
}

function printSummary(manifest: Manifest, size?: number, packages: string[] = []): void {
  const rows: Array<[string, string | number]> = [
    ['名称', manifest.name],
    ['版本', manifest.version],
    ['命令', manifest.commands.length],
    ['事件', manifest.events.length],
    ['DO 类', manifest.durableObjects.length],
  ]
  if (manifest.cards?.length) rows.push(['卡片规则', manifest.cards.length])
  if (size !== undefined) rows.push(['plugin.js', formatSize(size)])
  // 打进产物的第三方包：机器人的构建机会按 lockfile 装同样的版本，记得把 lockfile 一起提交
  if (packages.length > 0) rows.push(['第三方包', packages.join('、')])
  for (const [label, value] of rows) console.log(`  ${label}：${value}`)
  // 不拦构建：放不进面板只是少一个点选入口，命令照样能打字触发
  for (const warning of panelWarnings(manifest)) console.warn(`  ⚠ ${warning}`)
}

/** esbuild 的 BuildFailure，详细错误已由 esbuild 自己打印 */
function isEsbuildFailure(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const e = err as { errors?: unknown; warnings?: unknown }
  return Array.isArray(e.errors) && Array.isArray(e.warnings)
}

/** parseArgs 抛出的参数错误（未知选项、缺少值等） */
function isParseArgsError(err: unknown): err is Error {
  return err instanceof TypeError && String((err as { code?: unknown }).code).startsWith('ERR_PARSE_ARGS')
}

async function main(argv: string[]): Promise<number> {
  const { command, rest } = extractSubcommand(argv, LOCAL_VALUE_FLAGS)
  if (command && REMOTE_COMMANDS.has(command)) {
    return runRemoteCommand(command, rest)
  }

  const { values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      entry: { type: 'string' },
      out: { type: 'string' },
      cwd: { type: 'string' },
      minify: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      // 无子命令时允许带通用远程标志（例如 qqbot-plugin --url ... --help / --json --help）
      ...(command === undefined
        ? {
            url: { type: 'string' as const },
            token: { type: 'string' as const },
            profile: { type: 'string' as const },
            'cf-access-id': { type: 'string' as const },
            'cf-access-secret': { type: 'string' as const },
            json: { type: 'boolean' as const },
          }
        : {}),
    },
  })
  if (values.help) {
    console.log(USAGE)
    return 0
  }
  if (command === undefined) {
    console.error(USAGE)
    return 1
  }

  const common = {
    ...(values.entry !== undefined ? { entry: values.entry } : {}),
    ...(values.cwd !== undefined ? { cwd: values.cwd } : {}),
  }

  switch (command) {
    case 'build': {
      const { manifest, outFile, size, thirdPartyPackages } = await buildPlugin({
        ...common,
        ...(values.out !== undefined ? { out: values.out } : {}),
        minify: values.minify ?? false,
      })
      const rel = path.relative(process.cwd(), outFile)
      console.log(`已构建 ${rel.startsWith('..') ? outFile : rel}`)
      printSummary(manifest, size, thirdPartyPackages)
      return 0
    }
    case 'validate': {
      const manifest = await extractPluginManifest(common)
      console.log('清单校验通过')
      printSummary(manifest)
      return 0
    }
    default:
      console.error(`未知命令：${command}\n\n${USAGE}`)
      return 1
  }
}

const rawArgs = process.argv.slice(2)
const wantsJsonError = hasJsonFlag(rawArgs, LOCAL_VALUE_FLAGS)

main(rawArgs).then(
  (code) => {
    process.exitCode = code
  },
  (err: unknown) => {
    const localWarnings = err instanceof CliCommandError && err.localWarnings.length ? err.localWarnings : undefined
    const rootErr = err instanceof CliCommandError && err.cause !== undefined ? err.cause : err
    if (wantsJsonError) {
      const payload =
        rootErr instanceof RemoteApiError
          ? {
              ok: false,
              status: rootErr.status,
              error: rootErr.message,
              ...(rootErr.code ? { code: rootErr.code } : {}),
              ...(rootErr.requiredScopes ? { requiredScopes: rootErr.requiredScopes } : {}),
              ...(rootErr.availableJobs ? { availableJobs: rootErr.availableJobs } : {}),
              ...(rootErr.fields ? { fields: rootErr.fields } : {}),
              ...(localWarnings ? { localWarnings } : {}),
            }
          : {
              ok: false,
              error: rootErr instanceof Error ? rootErr.message : String(rootErr),
              ...(localWarnings ? { localWarnings } : {}),
            }
      console.error(JSON.stringify(payload, null, 2))
    } else if (isParseArgsError(rootErr)) {
      console.error(`${rootErr.message}\n\n${USAGE}`)
    } else if (rootErr instanceof RemoteApiError) {
      console.error(`请求失败（HTTP ${rootErr.status}）：${rootErr.message}`)
      if (rootErr.requiredScopes?.length) console.error(`  需要权限：${rootErr.requiredScopes.join(' 或 ')}`)
      if (rootErr.availableJobs?.length) console.error(`  可选任务：${rootErr.availableJobs.join('、')}`)
      if (rootErr.fields?.length) {
        for (const f of rootErr.fields) console.error(`  - ${f.path}: ${f.message}`)
      }
    } else if (rootErr instanceof ManifestValidationError) {
      console.error(rootErr.message)
    } else if (isEsbuildFailure(rootErr)) {
      console.error('构建失败')
    } else {
      console.error(rootErr instanceof Error ? rootErr.message : String(rootErr))
    }
    process.exitCode = 1
  },
)
