import { CliCommandError, detectLocalGitSourceWithWarnings } from '../client.js'
import type { InstallPluginResponse } from '../types.js'
import {
  COMMON_OPTIONS,
  finalizeBuildMutation,
  maybeWaitForBuild,
  parseTimeoutSeconds,
  printWaitedResult,
  printWarnings,
  type RemoteCommandDef,
} from './shared.js'

const installCommand: RemoteCommandDef = {
  name: 'install',
  options: {
    ...COMMON_OPTIONS,
    'dry-run': { type: 'boolean' },
    'no-build': { type: 'boolean' },
    wait: { type: 'boolean' },
    timeout: { type: 'string' },
  },
  help: `用法：qqbot-plugin install [source] [选项]
  source          git:owner/repo@sha[#subdir]、owner/repo[@branch]、GitHub URL，或 "."（从本地 Git 推导）
  --cwd <目录>    推演本地 Git 来源的目录（默认当前目录）
  --dry-run       只预检不安装
  --no-build      只写 D1 清单，不立即触发构建
  --wait          轮询等待构建完成并检查 /healthz?plugins=1
  --timeout <秒>  等待超时（默认 300）`,
  async run(ctx) {
    const rawArg = ctx.positionals[0]
    let source: string
    const localWarnings: string[] = []
    if (!rawArg || rawArg === '.') {
      const detected = detectLocalGitSourceWithWarnings(ctx.cwd)
      source = detected.source
      localWarnings.push(...detected.warnings)
    } else {
      source = rawArg
    }

    const dryRun = ctx.values['dry-run'] === true
    const build = ctx.values['no-build'] !== true
    const wait = ctx.values['wait'] === true
    const timeoutSec = parseTimeoutSeconds(ctx.values)

    if (!ctx.jsonMode) {
      for (const w of localWarnings) ctx.logErr(`⚠ ${w}`)
    }

    let res: InstallPluginResponse
    try {
      res = await ctx.client.installPlugin(source, { dryRun, build })
    } catch (err) {
      if (localWarnings.length > 0) {
        const message = err instanceof Error ? err.message : String(err)
        throw new CliCommandError(message, { cause: err, localWarnings })
      }
      throw err
    }

    if (dryRun) {
      if (ctx.jsonMode) {
        ctx.emitJson(localWarnings.length ? { ...res, localWarnings } : res)
        return 0
      }
      ctx.log(`预检通过：${res.plugin.name}@${res.plugin.version}`)
      ctx.log(`  来源：${res.plugin.source}`)
      printWarnings(res.warnings, ctx.log)
      return 0
    }

    return finalizeBuildMutation(ctx, res, {
      wait,
      timeoutSec,
      summaryLine: `已${res.previous ? '升级' : '安装'} ${res.plugin.name}@${res.plugin.version}（${res.plugin.source}）`,
      waitSuccessText: '构建成功并已通过健康检查',
      ...(localWarnings.length ? { extraJson: { localWarnings } } : {}),
    })
  },
}

const updateCommand: RemoteCommandDef = {
  name: 'update',
  options: {
    ...COMMON_OPTIONS,
    check: { type: 'boolean' },
    wait: { type: 'boolean' },
    timeout: { type: 'string' },
  },
  help: `用法：qqbot-plugin update <插件名> [选项]
  --check         仅检查上游是否有更新，不安装
  --wait          轮询等待构建完成
  --timeout <秒>  等待超时（默认 300）`,
  async run(ctx) {
    const name = ctx.positionals[0]
    if (!name) throw new Error('请指定插件名，例如：qqbot-plugin update hello')
    if (ctx.values['check']) {
      const res = await ctx.client.checkPluginUpdate(name)
      if (ctx.jsonMode) {
        ctx.emitJson(res)
        return 0
      }
      if (res.upToDate) ctx.log(`${name} 已是最新（${res.current}）`)
      else {
        ctx.log(
          `${name} 有更新：${res.currentVersion ?? '?'} → ${res.latestVersion ?? '?'} (${res.latestSource ?? ''})`,
        )
      }
      return 0
    }

    const res = await ctx.client.updatePlugin(name)
    if (res.upToDate && !ctx.jsonMode) {
      ctx.log(`${name} 已是最新，无需更新`)
      return 0
    }
    return finalizeBuildMutation(ctx, res, {
      wait: ctx.values['wait'] === true,
      timeoutSec: parseTimeoutSeconds(ctx.values),
      summaryLine: `已更新 ${name} → ${res.latestSource ?? ''}`,
      waitSuccessText: '构建成功并已上线',
    })
  },
}

const uninstallCommand: RemoteCommandDef = {
  name: 'uninstall',
  options: {
    ...COMMON_OPTIONS,
    purge: { type: 'boolean' },
    'no-build': { type: 'boolean' },
    wait: { type: 'boolean' },
    timeout: { type: 'string' },
  },
  help: `用法：qqbot-plugin uninstall <插件名> [选项]
  --purge         立即清理插件数据（KV / D1 / R2），即使指定 --no-build 也无法撤回
  --no-build      不触发构建，卸载钩子仍会执行
  --wait          轮询等待构建完成
  --timeout <秒>  等待超时（默认 300）`,
  async run(ctx) {
    const name = ctx.positionals[0]
    if (!name) throw new Error('请指定要卸载的插件名，例如：qqbot-plugin uninstall hello')
    const res = await ctx.client.uninstallPlugin(name, {
      purge: ctx.values['purge'] === true,
      build: ctx.values['no-build'] !== true,
    })
    return finalizeBuildMutation(ctx, res, {
      wait: ctx.values['wait'] === true,
      timeoutSec: parseTimeoutSeconds(ctx.values),
      summaryLine: `已卸载 ${name}${ctx.values['purge'] ? '（同时清理数据）' : '（数据已保留）'}`,
      waitSuccessText: '重建成功，卸载已生效',
    })
  },
}

const buildsCommand: RemoteCommandDef = {
  name: 'builds',
  options: {
    ...COMMON_OPTIONS,
    branch: { type: 'string' },
    wait: { type: 'boolean' },
    timeout: { type: 'string' },
  },
  help: `用法：qqbot-plugin builds [trigger | wait <buildUuid>] [选项]
  builds                    查看最近构建记录
  builds trigger            手动触发一次构建（--branch <分支> --wait）
  builds wait <buildUuid>   断点续等指定构建完成（--timeout <秒>）`,
  async run(ctx) {
    const sub = ctx.positionals[0]
    const timeoutSec = parseTimeoutSeconds(ctx.values)
    if (sub === 'wait') {
      const buildUuid = ctx.positionals[1]
      if (!buildUuid) throw new Error('请指定 buildUuid：qqbot-plugin builds wait <buildUuid>')
      const waited = await maybeWaitForBuild(ctx, { buildUuid }, true, timeoutSec)
      if (ctx.jsonMode) {
        ctx.emitJson(waited)
        return waited?.ok ? 0 : 1
      }
      return waited ? printWaitedResult(waited, '构建成功并已通过健康检查', ctx.log, ctx.logErr) : 1
    }
    if (sub === 'trigger') {
      const branch = typeof ctx.values['branch'] === 'string' ? ctx.values['branch'] : undefined
      const res = await ctx.client.triggerBuild(branch)
      const waited = await maybeWaitForBuild(ctx, { buildUuid: res.buildUuid }, ctx.values['wait'] === true, timeoutSec)
      if (ctx.jsonMode) {
        ctx.emitJson(waited ? { ...res, waited } : res)
        return waited && !waited.ok ? 1 : 0
      }
      ctx.log(`已触发构建：${res.buildUuid}（分支 ${res.branch}）`)
      if (waited) return printWaitedResult(waited, '构建成功并已上线', ctx.log, ctx.logErr)
      return 0
    }
    if (sub !== undefined) throw new Error(buildsCommand.help)

    const res = await ctx.client.builds()
    if (ctx.jsonMode) {
      ctx.emitJson(res)
      return 0
    }
    if (res.syncError) ctx.logErr(`⚠ 同步构建状态失败：${res.syncError}`)
    for (const b of res.builds.slice(0, 15)) {
      const when = new Date(b.ts).toLocaleString('zh-CN', { hour12: false })
      ctx.log(
        `${when}  [${b.status}${b.cfStatus ? `/${b.cfStatus}` : ''}]  ${b.action}${b.name ? ` ${b.name}` : ''}${b.buildUuid ? `  (${b.buildUuid.slice(0, 8)})` : ''}${b.error ? `  ⚠ ${b.error}` : ''}`,
      )
    }
    return 0
  },
}

export const LIFECYCLE_COMMANDS: readonly RemoteCommandDef[] = [
  installCommand,
  updateCommand,
  uninstallCommand,
  buildsCommand,
]
