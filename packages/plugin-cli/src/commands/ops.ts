import { RemoteApiError } from '../client.js'
import type { ManagedPluginsResponse } from '../types.js'
import {
  COMMON_OPTIONS,
  findStatusPlugin,
  isJsonObject,
  parseJsonArg,
  parseNonNegativeInt,
  parseOnOff,
  parsePositiveNumber,
  type RemoteCommandDef,
} from './shared.js'

const whoamiCommand: RemoteCommandDef = {
  name: 'whoami',
  options: { ...COMMON_OPTIONS },
  help: '用法：qqbot-plugin whoami [--url <URL>] [--token <TOKEN>] [--json]',
  async run(ctx) {
    const res = await ctx.client.whoami()
    if (ctx.jsonMode) {
      ctx.emitJson(res)
      return 0
    }
    if (res.kind === 'admin') {
      ctx.log('身份：完整管理员（ADMIN_TOKEN / 会话令牌）')
    } else if (res.token) {
      ctx.log(`身份：API 令牌「${res.token.name}」（${res.token.prefix}…）`)
      ctx.log(`权限：${res.token.scopes.join(', ')}`)
      ctx.log(`有效期：${res.token.expiresAt ? new Date(res.token.expiresAt).toISOString() : '永不过期'}`)
    }
    return 0
  },
}

const healthzCommand: RemoteCommandDef = {
  name: 'healthz',
  requireToken: false,
  options: { ...COMMON_OPTIONS, plugins: { type: 'boolean' } },
  help: '用法：qqbot-plugin healthz [--plugins] [--url <URL>] [--json]',
  async run(ctx) {
    const res = await ctx.client.healthz(ctx.values['plugins'] === true)
    if (ctx.jsonMode) {
      ctx.emitJson(res)
      return res.ok ? 0 : 1
    }
    ctx.log(`健康检查：${res.ok ? '正常' : '异常'}  运行时：v${res.runtime}  插件数：${res.plugins}`)
    for (const e of res.pluginErrors ?? []) ctx.logErr(`  - ${e.name}：${e.message}`)
    return res.ok ? 0 : 1
  },
}

const statusCommand: RemoteCommandDef = {
  name: 'status',
  options: {
    ...COMMON_OPTIONS,
    compact: { type: 'boolean' },
    plugin: { type: 'string' },
  },
  help: `用法：qqbot-plugin status [选项]
  --compact          JSON 输出时裁剪插件 configSchema/commands/config 与 D1 清单 manifest 等冗余字段，仅保留摘要
  --plugin <名称>    仅查看指定插件的运行状态与 D1 清单对照（可与 --compact 组合）`,
  async run(ctx) {
    if (ctx.positionals.length > 0) {
      throw new Error('status 不接受位置参数；查询单个插件请使用 --plugin <插件名>')
    }
    let pluginFilter: string | undefined
    if (typeof ctx.values['plugin'] === 'string') {
      pluginFilter = ctx.values['plugin'].trim()
      if (!pluginFilter) throw new Error('--plugin 不能为空')
    }
    const compact = ctx.values['compact'] === true

    const status = await ctx.client.status()
    let managed: ManagedPluginsResponse | null = null
    let managedForbidden = false
    try {
      managed = await ctx.client.managedPlugins()
    } catch (err) {
      if (err instanceof RemoteApiError && err.status === 403) {
        managedForbidden = true
      } else if (!(err instanceof RemoteApiError && err.status === 503)) {
        throw err
      }
    }

    let plugins = status.plugins
    let filteredManaged = managed
    if (pluginFilter !== undefined) {
      plugins = status.plugins.filter((p) => p.name === pluginFilter)
      if (managed) {
        filteredManaged = {
          ...managed,
          plugins: managed.plugins.filter((p) => p.name === pluginFilter),
          removing: managed.removing.filter((p) => p.name === pluginFilter),
        }
      }
      const matchedManaged =
        (filteredManaged?.plugins.length ?? 0) > 0 || (filteredManaged?.removing.length ?? 0) > 0
      if (plugins.length === 0 && !matchedManaged) {
        throw new Error(
          managedForbidden
            ? `插件不存在：${pluginFilter}（当前令牌无权读取 D1 清单，未能检查未上线插件）`
            : `插件不存在：${pluginFilter}`,
        )
      }
    }

    if (ctx.jsonMode) {
      const outPlugins = compact
        ? plugins.map((p) => ({
            name: p.name,
            version: p.version,
            enabled: p.enabled,
            priority: p.priority,
            error: p.error,
            ...(typeof p.installed === 'boolean' ? { installed: p.installed } : {}),
            ...(p.removing ? { removing: true } : {}),
            ...(p.origin ? { origin: p.origin } : {}),
          }))
        : plugins
      const outManaged =
        filteredManaged && compact
          ? {
              ...filteredManaged,
              plugins: filteredManaged.plugins.map((m) => ({
                name: m.name,
                version: m.version,
                source: m.source,
                state: m.state,
                buildError: m.buildError,
                live: m.live,
              })),
            }
          : filteredManaged
      ctx.emitJson({
        status: { ...status, plugins: outPlugins },
        ...(outManaged ? { managed: outManaged } : {}),
      })
      return 0
    }

    if (pluginFilter !== undefined) {
      if (plugins.length > 0) {
        for (const p of plugins) {
          ctx.log(
            `插件：${p.name}@${p.version} [${p.enabled ? '启用' : '停用'}]  优先级：${p.priority}${p.removing ? '  [待卸载]' : ''}${p.error ? ` ⚠ ${p.error}` : ''}`,
          )
        }
      } else if (filteredManaged && filteredManaged.removing.length > 0) {
        ctx.log(`插件：${pluginFilter} [已不在运行列表]`)
      } else {
        ctx.log(`插件：${pluginFilter} [未上线]`)
      }
      if (filteredManaged) {
        for (const m of filteredManaged.plugins) {
          ctx.log(`D1 清单：${m.name}@${m.version} [${m.state}]  来源：${m.source}${m.buildError ? ` ⚠ ${m.buildError}` : ''}`)
        }
        for (const r of filteredManaged.removing) {
          ctx.log(`D1 清单：${r.name}@${r.version} [待移除]  来源：${r.source}`)
        }
      }
      return 0
    }

    ctx.log(`运行时：v${status.runtime}  安全模式：${status.snapshot?.safeMode ? '开' : '关'}`)
    const build = status.frameworkBuild
    if (build) ctx.log(`框架构建：${[build.repository, build.commit?.slice(0, 7), new Date(build.builtAt).toLocaleString('zh-CN')].filter(Boolean).join(' · ')}`)
    ctx.log(`机器人：${status.bot ? `${status.bot.name || status.bot.appId} (${status.bot.appId})` : '未配置'}`)
    ctx.log(`已加载插件（${plugins.length}）：`)
    for (const p of plugins) {
      ctx.log(`  - ${p.name}@${p.version} [${p.enabled ? '启用' : '停用'}]${p.error ? ` ⚠ ${p.error}` : ''}`)
    }
    if (filteredManaged) {
      const pending = filteredManaged.plugins.filter((p) => p.state !== 'deployed' || p.buildError)
      if (filteredManaged.building || pending.length > 0) {
        ctx.log(
          `D1 清单对照（同步：${filteredManaged.inSync === null ? '未知' : filteredManaged.inSync ? '一致' : '待构建'}${filteredManaged.building ? '，构建中' : ''}）：`,
        )
        for (const p of pending) {
          ctx.log(`  - ${p.name} [${p.state}]${p.buildError ? ` ⚠ ${p.buildError}` : ''}`)
        }
      }
    }
    return 0
  },
}

const pluginCommand: RemoteCommandDef = {
  name: 'plugin',
  options: {
    ...COMMON_OPTIONS,
    merge: { type: 'boolean' },
    priority: { type: 'string' },
    groups: { type: 'string' },
  },
  help: `用法：qqbot-plugin plugin <enable|disable|config|bridge> <插件名> [...]
  plugin enable <name>                  启用插件
  plugin disable <name>                 停用插件
  plugin config <name> [JSON|@文件]     查看或更新插件配置
    --merge                             先读取当前配置再顶层浅合并（避免覆盖未修改字段及 writeOnly 密钥）
    --priority <整数>                   修改优先级
    --groups <JSON|null>                修改生效群范围
  plugin bridge <name>                  签发该插件的 1 小时桥接令牌`,
  async run(ctx) {
    const sub = ctx.positionals[0]
    const name = ctx.positionals[1]
    if (!sub || !name) throw new Error(pluginCommand.help)

    if (sub === 'enable' || sub === 'disable') {
      const res = await ctx.client.patchPlugin(name, { enabled: sub === 'enable' })
      if (ctx.jsonMode) ctx.emitJson(res)
      else ctx.log(`已${sub === 'enable' ? '启用' : '停用'}插件 ${name}`)
      return 0
    }
    if (sub === 'bridge') {
      const res = await ctx.client.issueBridgeToken(name)
      if (ctx.jsonMode) ctx.emitJson(res)
      else ctx.log(res.token)
      return 0
    }
    if (sub === 'config') {
      const configArg = ctx.positionals[2]
      const patch: { config?: unknown; priority?: number; groups?: unknown } = {}
      if (configArg !== undefined) {
        const parsedConfig = parseJsonArg(configArg, ctx.cwd)
        if (ctx.values['merge']) {
          if (!isJsonObject(parsedConfig)) {
            throw new Error('--merge 要求配置补丁是 JSON 对象')
          }
          const found = await findStatusPlugin(ctx.client, name)
          const existing = isJsonObject(found.config) ? found.config : {}
          patch.config = { ...existing, ...parsedConfig }
        } else {
          patch.config = parsedConfig
        }
      }
      if (typeof ctx.values['priority'] === 'string') {
        const n = Number(ctx.values['priority'])
        if (!Number.isInteger(n)) throw new Error('--priority 必须是整数')
        patch.priority = n
      }
      if (typeof ctx.values['groups'] === 'string') {
        patch.groups = ctx.values['groups'] === 'null' ? null : parseJsonArg(ctx.values['groups'], ctx.cwd)
      }
      if (Object.keys(patch).length === 0) {
        const found = await findStatusPlugin(ctx.client, name)
        ctx.emitJson({ ok: true, name: found.name, priority: found.priority, groups: found.groups, config: found.config })
        return 0
      }
      const res = await ctx.client.patchPlugin(name, patch)
      if (ctx.jsonMode) ctx.emitJson(res)
      else ctx.log(`已更新插件 ${name} 配置（revision ${res.revision ?? '?'}）`)
      return 0
    }
    throw new Error(pluginCommand.help)
  },
}

const serviceCommand: RemoteCommandDef = {
  name: 'service',
  options: { ...COMMON_OPTIONS },
  help: '用法：qqbot-plugin service <服务名> <提供者插件名|default>',
  async run(ctx) {
    const serviceName = ctx.positionals[0]
    const provider = ctx.positionals[1]
    if (!serviceName || !provider) throw new Error(serviceCommand.help)
    const res = await ctx.client.setServiceProvider(
      serviceName,
      provider === 'default' || provider === 'null' ? null : provider,
    )
    if (ctx.jsonMode) ctx.emitJson(res)
    else ctx.log(`已设置服务 ${serviceName} 提供者为：${provider}`)
    return 0
  },
}

const logsCommand: RemoteCommandDef = {
  name: 'logs',
  options: {
    ...COMMON_OPTIONS,
    limit: { type: 'string' },
    since: { type: 'string' },
    before: { type: 'string' },
    live: { type: 'boolean' },
    'live-on': { type: 'boolean' },
    'live-off': { type: 'boolean' },
    clear: { type: 'boolean' },
  },
  help: `用法：qqbot-plugin logs [选项]
  --limit <n>     返回条数
  --since <毫秒>  起始时间戳（仅 Workers Logs）
  --before <毫秒> 截止时间戳
  --live          读取 D1 实时调试事件（--live-on / --live-off / --clear）`,
  async run(ctx) {
    if (ctx.values['live-on']) {
      const res = await ctx.client.setLiveDebug(true)
      if (ctx.jsonMode) ctx.emitJson(res)
      else ctx.log(`已开启实时调试至 ${new Date(res.until).toLocaleTimeString('zh-CN', { hour12: false })}`)
      return 0
    }
    if (ctx.values['live-off']) {
      const res = await ctx.client.setLiveDebug(false)
      if (ctx.jsonMode) ctx.emitJson(res)
      else ctx.log('已关闭实时调试')
      return 0
    }
    if (ctx.values['clear']) {
      const res = await ctx.client.clearEvents()
      if (ctx.jsonMode) ctx.emitJson(res)
      else ctx.log('已清空实时调试事件')
      return 0
    }
    const limit = typeof ctx.values['limit'] === 'string' ? parsePositiveNumber(ctx.values['limit'], '--limit') : undefined
    const before =
      typeof ctx.values['before'] === 'string' ? parseNonNegativeInt(ctx.values['before'], '--before') : undefined
    const since =
      typeof ctx.values['since'] === 'string' ? parseNonNegativeInt(ctx.values['since'], '--since') : undefined

    if (ctx.values['live']) {
      const res = await ctx.client.events({
        ...(limit !== undefined ? { limit } : {}),
        ...(before !== undefined ? { before } : {}),
      })
      if (ctx.jsonMode) {
        ctx.emitJson(res)
        return 0
      }
      for (const e of res.events) {
        ctx.log(
          `${new Date(e.ts).toLocaleTimeString('zh-CN', { hour12: false })}  ${e.event}  ${e.scene}:${e.target_id}  ${e.content ?? ''}`,
        )
      }
      return 0
    }

    const res = await ctx.client.logs({
      ...(limit !== undefined ? { limit } : {}),
      ...(before !== undefined ? { before } : {}),
      ...(since !== undefined ? { since } : {}),
    })
    if (ctx.jsonMode) {
      ctx.emitJson(res)
      return res.available ? 0 : 1
    }
    if (!res.available) {
      ctx.logErr(`Workers Logs 不可用：${res.message ?? res.reason}`)
      return 1
    }
    for (const e of res.events) {
      ctx.log(
        `${new Date(e.ts).toLocaleTimeString('zh-CN', { hour12: false })}  ${e.event}  out=${e.outbox} fail=${e.failed}  ${e.content ?? ''}`,
      )
    }
    return 0
  },
}

const storageCommand: RemoteCommandDef = {
  name: 'storage',
  options: { ...COMMON_OPTIONS, all: { type: 'boolean' } },
  help: `用法：qqbot-plugin storage [purge <插件名>] [选项]
  storage                 查看各插件存储占用与孤儿数据
  storage purge <插件名>  清理孤儿数据（--all 循环删至完成）`,
  async run(ctx) {
    if (ctx.positionals[0] === 'purge') {
      const name = ctx.positionals[1]
      if (!name) throw new Error('请指定要清理的孤儿插件名：qqbot-plugin storage purge <插件名>')
      const res = await ctx.client.purgeOrphan(name, { all: ctx.values['all'] === true })
      if (ctx.jsonMode) ctx.emitJson(res)
      else ctx.log(`已清理孤儿数据 ${name}（完成：${res.done ? '是' : '否，可加 --all 继续清理'}）`)
      return 0
    }
    if (ctx.positionals[0] !== undefined) throw new Error(storageCommand.help)
    const res = await ctx.client.storage()
    if (ctx.jsonMode) {
      ctx.emitJson(res)
      return 0
    }
    ctx.log(`已装插件存储（${res.plugins.length}）：`)
    for (const u of res.plugins) ctx.log(`  - ${u.plugin}: KV ${u.kvKeys} · D1 ${u.tables.length} 表 · R2 ${u.r2Objects}`)
    if (res.orphans.length) {
      ctx.log(`孤儿数据（${res.orphans.length}）：`)
      for (const u of res.orphans) {
        ctx.log(`  - ${u.plugin}: KV ${u.kvKeys} · D1 ${u.tables.length} 表 · R2 ${u.r2Objects}`)
      }
    }
    return 0
  },
}

const settingsCommand: RemoteCommandDef = {
  name: 'settings',
  options: {
    ...COMMON_OPTIONS,
    'safe-mode': { type: 'string' },
    'log-content': { type: 'string' },
    prefixes: { type: 'string' },
    'deny-reply': { type: 'string' },
    'public-url': { type: 'string' },
  },
  help: `用法：qqbot-plugin settings [选项]
  不带修改选项时读取当前脱敏快照；带选项时执行 PATCH /admin/snapshot：
  --safe-mode <on|off>
  --log-content <on|off>
  --prefixes <逗号分隔，如 /,!；传 default 恢复默认>
  --deny-reply <文案>
  --public-url <https://域名>`,
  async run(ctx) {
    const patch: Record<string, unknown> = {}
    if (typeof ctx.values['safe-mode'] === 'string') {
      patch['safeMode'] = parseOnOff(ctx.values['safe-mode'], '--safe-mode')
    }
    if (typeof ctx.values['log-content'] === 'string') {
      patch['logContent'] = parseOnOff(ctx.values['log-content'], '--log-content')
    }
    if (typeof ctx.values['prefixes'] === 'string') {
      if (ctx.values['prefixes'].trim().toLowerCase() === 'default') {
        patch['commandPrefixes'] = null
      } else {
        const list = ctx.values['prefixes']
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
        if (list.length === 0) throw new Error('--prefixes 不能为空（恢复默认请传 --prefixes default）')
        patch['commandPrefixes'] = list
      }
    }
    if (typeof ctx.values['deny-reply'] === 'string') patch['permissionDeniedReply'] = ctx.values['deny-reply'] || null
    if (typeof ctx.values['public-url'] === 'string') patch['publicUrl'] = ctx.values['public-url'] || null

    if (Object.keys(patch).length === 0) {
      const res = await ctx.client.snapshot()
      ctx.emitJson(res)
      return 0
    }
    const res = await ctx.client.patchSnapshot(patch)
    if (ctx.jsonMode) ctx.emitJson(res)
    else ctx.log(`已更新运行设置（revision ${res.snapshot.revision}）`)
    return 0
  },
}

export const OPS_COMMANDS: readonly RemoteCommandDef[] = [
  whoamiCommand,
  healthzCommand,
  statusCommand,
  pluginCommand,
  serviceCommand,
  logsCommand,
  storageCommand,
  settingsCommand,
]
