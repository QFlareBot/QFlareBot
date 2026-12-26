import {
  COMMON_OPTIONS,
  extractActorFields,
  isJsonObject,
  parseJsonArg,
  parsePositiveNumber,
  printLogs,
  printOutbox,
  type RemoteCommandDef,
} from './shared.js'

const debugCommand: RemoteCommandDef = {
  name: 'debug',
  options: {
    ...COMMON_OPTIONS,
    scene: { type: 'string' },
    target: { type: 'string' },
    user: { type: 'string' },
    'user-name': { type: 'string' },
    'group-nickname': { type: 'string' },
    guild: { type: 'string' },
    'message-id': { type: 'string' },
    role: { type: 'string' },
    admin: { type: 'boolean' },
    'no-admin': { type: 'boolean' },
    at: { type: 'boolean' },
    'no-at': { type: 'boolean' },
    button: { type: 'string' },
    'button-data': { type: 'string' },
    interaction: { type: 'string' },
    'raw-type': { type: 'string' },
    quote: { type: 'string' },
    'quote-id': { type: 'string' },
    'quote-ref': { type: 'string' },
    mention: { type: 'string', multiple: true },
    attachment: { type: 'string', multiple: true },
    raw: { type: 'string' },
  },
  help: `用法：qqbot-plugin debug [消息内容] [选项]
  --scene <group|c2c|guild|guild_dm>   场景（默认 group）
  --target <id>                        群/频道/用户 openid（默认读 QFLAREBOT_DEBUG_TARGET）
  --user <id>                          发送者 openid（默认读 QFLAREBOT_DEBUG_USER）
  --user-name <名称>                   发送者昵称
  --group-nickname <群名片>            发送者群昵称
  --guild <id>                         频道 guild_id
  --message-id <id>                    自定义消息 ID
  --role <owner|admin|member>          群角色
  --admin / --no-admin                 显式模拟 Bot 管理员或非管理员（不改真实名单）
  --at / --no-at                       是否 @ 本机器人（--no-at 走全量消息事件）
  --button <id>                        模拟按键点击（--button-data <data>）
  --interaction <button|menu|数字>     交互类型
  --raw-type <事件名>                  指定原始 QQ 事件类型（如 GROUP_ADD_ROBOT）
  --quote <正文> / --quote-id <id> / --quote-ref <refIndex>   模拟引用消息
  --mention <openid>                   可重复，添加被 @ 用户
  --attachment <url[;contentType]>     可重复，添加附件
  --raw <JSON|@文件>                   追加原始事件 d 字段`,
  async run(ctx) {
    const content = ctx.positionals.join(' ')
    const actor = extractActorFields(ctx.values, ctx.env)
    const body: Record<string, unknown> = {
      ...(actor.scene ? { scene: actor.scene } : {}),
      ...(actor.targetId ? { targetId: actor.targetId } : {}),
      ...(actor.userId ? { userId: actor.userId } : {}),
      ...(actor.memberRole ? { memberRole: actor.memberRole } : {}),
      ...(actor.adminOverride !== undefined ? { asBotAdmin: actor.adminOverride } : {}),
    }
    if (typeof ctx.values['user-name'] === 'string') body['userName'] = ctx.values['user-name']
    if (typeof ctx.values['group-nickname'] === 'string') body['groupNickname'] = ctx.values['group-nickname']
    if (typeof ctx.values['guild'] === 'string') body['guildId'] = ctx.values['guild']
    if (typeof ctx.values['message-id'] === 'string') body['messageId'] = ctx.values['message-id']
    if (ctx.values['no-at']) body['atMe'] = false
    else if (ctx.values['at']) body['atMe'] = true
    if (typeof ctx.values['button'] === 'string') body['buttonId'] = ctx.values['button']
    if (typeof ctx.values['button-data'] === 'string') body['buttonData'] = ctx.values['button-data']
    if (typeof ctx.values['interaction'] === 'string') {
      const raw = ctx.values['interaction'].trim()
      body['interactionType'] = /^-?\d+$/.test(raw) ? Number(raw) : raw
    }
    if (typeof ctx.values['raw-type'] === 'string') body['rawType'] = ctx.values['raw-type']
    if (content) body['content'] = content
    if (
      ctx.values['quote'] !== undefined ||
      ctx.values['quote-id'] !== undefined ||
      ctx.values['quote-ref'] !== undefined
    ) {
      body['quote'] = {
        ...(typeof ctx.values['quote'] === 'string' ? { content: ctx.values['quote'] } : {}),
        ...(typeof ctx.values['quote-id'] === 'string' ? { messageId: ctx.values['quote-id'] } : {}),
        ...(typeof ctx.values['quote-ref'] === 'string' ? { refIndex: ctx.values['quote-ref'] } : {}),
      }
    }
    const mentions = ctx.values['mention'] as string[] | undefined
    if (mentions?.length) body['mentions'] = mentions.map((id) => ({ id }))

    const attachments = ctx.values['attachment'] as string[] | undefined
    if (attachments?.length) {
      body['attachments'] = attachments.map((spec) => {
        const idx = spec.indexOf(';')
        return idx === -1 ? { url: spec } : { url: spec.slice(0, idx), contentType: spec.slice(idx + 1) }
      })
    }
    if (typeof ctx.values['raw'] === 'string') {
      const extra = parseJsonArg(ctx.values['raw'], ctx.cwd)
      if (!isJsonObject(extra)) {
        throw new Error('--raw 必须是 JSON 对象')
      }
      body['raw'] = extra
    }

    const res = await ctx.client.testEvent(body)
    if (ctx.jsonMode) {
      ctx.emitJson(res)
      return res.errors.length > 0 ? 1 : 0
    }
    ctx.log(
      `事件：${res.session.event} (${res.session.scene}:${res.session.targetId ?? ''}) · 耗时 ${res.durationMs} ms`,
    )
    ctx.log(`命中：${res.matched.length ? res.matched.map((m) => `${m.plugin}/${m.kind}:${m.name}`).join(', ') : '无'}`)
    if (res.denied.length) {
      ctx.log(`权限拒绝：${res.denied.map((d) => `${d.plugin}/${d.kind}:${d.name}`).join(', ')}`)
    }
    if (res.outbox.length) {
      ctx.log(`回复（${res.outbox.length}）：`)
      printOutbox(res.outbox, ctx.log)
    }
    if (res.streams?.length) {
      // 单流直接读完整文本。多流或旧服务端交错分片时逐片列出，避免拼错。
      if (res.streams.every((s, i) => s.index === i && s.msgSeq === res.streams[0]!.msgSeq)) {
        ctx.log(`流式回复：${res.streams.map((s) => s.content).join('')}`)
      } else {
        for (const s of res.streams) ctx.log(`流式分片（${s.msgSeq ?? '-'}/${s.index}）：${s.content}`)
      }
    } else if (!res.outbox.length) ctx.log('回复：无')
    if (res.apiCalls?.length) {
      ctx.log(`ctx.api 干跑拦截（${res.apiCalls.length}）：${res.apiCalls.map((c) => c.method).join(', ')}`)
    }
    if (res.logs?.length) {
      ctx.log(`日志（${res.logs.length}）：`)
      printLogs(res.logs, ctx.log)
    }
    if (res.errors.length) {
      ctx.logErr(`错误（${res.errors.length}）：`)
      for (const e of res.errors) ctx.logErr(`  - ${e.plugin} (${e.stage}): ${e.message}`)
      return 1
    }
    return 0
  },
}

const cronCommand: RemoteCommandDef = {
  name: 'cron',
  options: {
    ...COMMON_OPTIONS,
    all: { type: 'boolean' },
    at: { type: 'string' },
    force: { type: 'boolean' },
  },
  help: `用法：qqbot-plugin cron <插件名> [任务名] [选项]
  --all              依次执行该插件全部定时任务
  --at <ISO|毫秒>    模拟触发时间（默认当前时间；线上环境切勿传未来时间）
  --force            安全模式或插件禁用时强制调试`,
  async run(ctx) {
    const plugin = ctx.positionals[0]
    const job = ctx.positionals[1]
    if (!plugin) throw new Error('请指定插件名，例如：qqbot-plugin cron hello [job]')
    const body: Record<string, unknown> = { plugin }
    if (job) body['job'] = job
    if (ctx.values['all']) body['all'] = true
    if (ctx.values['force']) body['force'] = true
    if (typeof ctx.values['at'] === 'string') {
      const asNum = Number(ctx.values['at'])
      body['scheduledAt'] = Number.isFinite(asNum) && ctx.values['at'].trim() !== '' ? asNum : ctx.values['at']
    }
    const res = await ctx.client.debugCron(body)
    if (ctx.jsonMode) {
      ctx.emitJson(res)
      return res.ok ? 0 : 1
    }
    ctx.log(`定时任务（${plugin} · 耗时 ${res.durationMs} ms）：`)
    for (const j of res.jobs) {
      ctx.log(`  - ${j.name}: ${j.ok ? '成功' : `失败 (${j.error ?? ''})`} (${j.durationMs} ms)`)
    }
    printOutbox(res.outbox, ctx.log)
    printLogs(res.logs, ctx.log)
    if (res.errors.length) {
      ctx.logErr(`错误（${res.errors.length}）：`)
      for (const e of res.errors) ctx.logErr(`  - ${e.job || plugin} (${e.stage}): ${e.message}`)
    }
    return res.ok ? 0 : 1
  },
}

const toolCommand: RemoteCommandDef = {
  name: 'tool',
  options: {
    ...COMMON_OPTIONS,
    input: { type: 'string' },
    scene: { type: 'string' },
    target: { type: 'string' },
    user: { type: 'string' },
    role: { type: 'string' },
    admin: { type: 'boolean' },
    'no-admin': { type: 'boolean' },
    caller: { type: 'string' },
    'call-id': { type: 'string' },
    timeout: { type: 'string' },
  },
  help: `用法：qqbot-plugin tool <list|call> [工具ID] [选项]
  tool list     列出所有已注册工具
  tool call <id> [--input <JSON|@文件>] [--scene ...] [--target ...] [--user ...] [--role ...] [--admin|--no-admin] [--caller <插件>] [--call-id <id>] [--timeout <毫秒>]`,
  async run(ctx) {
    const sub = ctx.positionals[0]
    if (sub === 'list') {
      const res = await ctx.client.tools()
      if (ctx.jsonMode) {
        ctx.emitJson(res)
        return 0
      }
      for (const t of res.tools) {
        ctx.log(`- ${t.id} [${t.available ? '可用' : '不可用'}] (${t.permission}) ${t.description ?? ''}`)
      }
      return 0
    }
    if (sub === 'call') {
      const id = ctx.positionals[1]
      if (!id) throw new Error('请指定工具 ID，例如：qqbot-plugin tool call weather.query --input \'{"city":"北京"}\'')
      const input = typeof ctx.values['input'] === 'string' ? parseJsonArg(ctx.values['input'], ctx.cwd) : {}
      const fields = extractActorFields(ctx.values, ctx.env)
      const actor: Record<string, unknown> = {
        ...(fields.scene ? { scene: fields.scene } : {}),
        ...(fields.targetId ? { targetId: fields.targetId } : {}),
        ...(fields.userId ? { userId: fields.userId } : {}),
        ...(fields.memberRole ? { memberRole: fields.memberRole } : {}),
        ...(fields.adminOverride !== undefined ? { isBotAdmin: fields.adminOverride } : {}),
      }
      const timeoutMs =
        typeof ctx.values['timeout'] === 'string' ? parsePositiveNumber(ctx.values['timeout'], '--timeout') : undefined
      const res = await ctx.client.callTool(id, {
        input,
        ...(Object.keys(actor).length > 0 ? { actor } : {}),
        ...(typeof ctx.values['caller'] === 'string' ? { caller: ctx.values['caller'] } : {}),
        ...(typeof ctx.values['call-id'] === 'string' ? { callId: ctx.values['call-id'] } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      })
      if (ctx.jsonMode) {
        ctx.emitJson(res)
        return res.result.status === 'success' ? 0 : 1
      }
      ctx.log(`工具 ${id} → ${res.result.status}（${res.durationMs} ms）`)
      if (res.result.output !== undefined) ctx.log(JSON.stringify(res.result.output, null, 2))
      if (res.result.error) ctx.logErr(`错误 [${res.result.error.code}]：${res.result.error.message}`)
      printLogs(res.logs, ctx.log)
      return res.result.status === 'success' ? 0 : 1
    }
    throw new Error('用法：qqbot-plugin tool <list|call> [工具ID]')
  },
}

const routeCommand: RemoteCommandDef = {
  name: 'route',
  options: {
    ...COMMON_OPTIONS,
    body: { type: 'string' },
    query: { type: 'string', multiple: true },
  },
  help: `用法：qqbot-plugin route <GET|POST|PUT|PATCH|DELETE> <插件名> <路径> [选项]
  --body <JSON|@文件>   请求体
  --query <k=v>         查询参数（可重复）`,
  async run(ctx) {
    const method = ctx.positionals[0]
    const plugin = ctx.positionals[1]
    const routePath = ctx.positionals[2]
    if (!method || !plugin || !routePath) throw new Error(routeCommand.help)
    const query: Array<[string, string]> = []
    for (const pair of (ctx.values['query'] as string[] | undefined) ?? []) {
      const eq = pair.indexOf('=')
      if (eq <= 0) throw new Error(`--query 应为 key=value 格式，收到：${pair}`)
      query.push([pair.slice(0, eq), pair.slice(eq + 1)])
    }
    const body = typeof ctx.values['body'] === 'string' ? parseJsonArg(ctx.values['body'], ctx.cwd) : undefined
    const res = await ctx.client.pluginRoute(method, plugin, routePath, {
      ...(body !== undefined ? { body } : {}),
      ...(query.length > 0 ? { query } : {}),
    })
    if (ctx.jsonMode) {
      ctx.emitJson(res)
      return res.ok ? 0 : 1
    }
    ctx.log(`HTTP ${res.status}${res.contentType ? ` (${res.contentType})` : ''}`)
    ctx.log(typeof res.body === 'string' ? res.body : JSON.stringify(res.body, null, 2))
    return res.ok ? 0 : 1
  },
}

export const DEBUG_COMMANDS: readonly RemoteCommandDef[] = [debugCommand, cronCommand, toolCommand, routeCommand]
