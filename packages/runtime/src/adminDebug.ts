/**
 * 调试、事件记录、日志与主动发送端点：
 * - GET / DELETE /admin/events, POST /admin/live
 * - GET /admin/logs
 * - POST /admin/send
 * - POST /admin/test-event       模拟事件（干跑，拦截 session 与 ctx.api，捕获插件日志与权限拒绝）
 * - POST /admin/debug/cron       手动触发插件定时任务（干跑）
 * - POST /admin/tools/:id/call   直接调用插件声明的工具（干跑）
 */
import type { OutgoingMessage, Scene, SendTarget, ToolActor } from '@qqbot/sdk'
import type { AdminDeps } from './admin.js'
import { botAdminsOf } from './botAdmins.js'
import { cronImplementation } from './cron.js'
import { isEnabled, normalizedOf } from './dispatcher.js'
import { createDryRunHarness, resolveBotAdminsOverride } from './dryRunHarness.js'
import { clearEvents, listEvents, setLiveDebug } from './events.js'
import { defaultTargetForScene, fakePayload } from './fakePayload.js'
import { error, isPlainObject, json, readJson, readOptionalJsonObject } from './http.js'
import { errorInfo } from './logger.js'
import { listDispatchLogs, LogsUnavailable } from './logs.js'
import type { RequestScope } from './scope.js'
import { profileOf } from './store.js'

export type { CapturedLog, RecordedApiCall, TypingRecord } from './dryRunHarness.js'

export async function handleListEvents(url: URL, scope: RequestScope): Promise<Response> {
  const limit = Number(url.searchParams.get('limit')) || 50
  const before = Number(url.searchParams.get('before')) || undefined
  const events = await listEvents(scope.env, { limit, ...(before ? { before } : {}) })
  return json({ ok: true, events })
}

export async function handleClearEvents(scope: RequestScope): Promise<Response> {
  await clearEvents(scope.env)
  return json({ ok: true })
}

export async function handleSetLiveDebug(request: Request, scope: RequestScope): Promise<Response> {
  const body = await readJson<{ on?: unknown }>(request)
  if (typeof body?.on !== 'boolean') return error('需要 { on: true | false }', 400)
  const until = await setLiveDebug(scope.env, body.on)
  if (until === null) return error('未绑定 D1，实时调试不可用', 503)
  return json({ ok: true, until })
}

export async function handleListLogs(url: URL, scope: RequestScope, deps: AdminDeps): Promise<Response> {
  const limit = Number(url.searchParams.get('limit')) || 50
  const before = Number(url.searchParams.get('before')) || undefined
  const since = Number(url.searchParams.get('since')) || undefined
  try {
    const logs = await listDispatchLogs(scope.env, deps.options.fetchImpl, {
      limit,
      ...(before ? { before } : {}),
      ...(since ? { since } : {}),
    })
    return json({ ok: true, available: true, ...logs })
  } catch (err) {
    if (!(err instanceof LogsUnavailable)) throw err
    return json({ ok: true, available: false, reason: err.reason, message: err.message, events: [] })
  }
}

export async function handleAdminSend(request: Request, scope: RequestScope, deps: AdminDeps): Promise<Response> {
  if (!scope.api) return error('机器人尚未配置 AppID/AppSecret', 503)
  const body = await readJson<{ scene?: string; targetId?: string; message?: OutgoingMessage }>(request)
  const scene = body?.scene as SendTarget['scene'] | undefined
  const targetId = body?.targetId?.trim()
  if (!scene || !targetId || body?.message === undefined) return error('需要 scene、targetId 与 message', 400)
  const result = await scope.api.sendMessage({ scene, id: targetId }, body.message)
  deps.logger.info('面板主动发送', { scene, targetId, ok: result.ok, status: result.status })
  // 和 /qq/* 一样 HTTP 200 内嵌结果，面板才看得到平台给的错误原因，而不是只有「HTTP 502」
  return json({ ok: result.ok, result })
}

export async function handleTestEvent(request: Request, scope: RequestScope): Promise<Response> {
  const parsed = await readOptionalJsonObject(request)
  if (!parsed.ok) return parsed.response
  const body = parsed.body
  const startedAt = Date.now()
  const harness = createDryRunHarness(scope)
  const profile = profileOf(scope.snapshot, scope.bot?.appId)
  const payload = fakePayload(body, { botId: scope.botId, botUserId: profile?.userId ?? '' })

  const userId = (typeof body.userId === 'string' && body.userId) || 'test-user'
  const botAdminsOverride = resolveBotAdminsOverride(scope.snapshot, userId, body.asBotAdmin)

  const dryRunContexts = scope.createDryRunContexts({
    api: harness.api,
    loggerFactory: harness.loggerFactory,
    execCtx: harness.execCtx,
    ...(botAdminsOverride ? { botAdminsOverride } : {}),
  })
  const runtimeLogger = harness.loggerFactory('runtime')

  const { session, report } = await scope.dispatchPayload(payload, harness.sender, {
    contexts: dryRunContexts,
    logger: runtimeLogger,
    explainCommand: harness.loggerFactory('runtime:command').debug,
    ...(botAdminsOverride ? { botAdminsOverride } : {}),
  })
  await harness.flush()

  return json({
    ok: true,
    durationMs: Date.now() - startedAt,
    session: {
      event: session.event,
      rawType: session.rawType,
      scene: session.scene,
      targetId: session.targetId,
      content: session.content,
      displayContent: session.displayContent,
      userId: session.userId,
      memberRole: session.memberRole ?? null,
      isBotAdmin: session.isBotAdmin,
      atMe: session.atMe,
      addressedToOthers: session.addressedToOthers,
      canReply: session.canReply,
      interaction: session.interaction
        ? {
            type: session.interaction.type,
            buttonId: session.interaction.buttonId,
            buttonData: session.interaction.buttonData,
          }
        : null,
    },
    matched: report.matched,
    denied: report.denied,
    errors: report.errors,
    outbox: harness.outbox.messages,
    acks: harness.outbox.acks,
    recalls: harness.outbox.recalls,
    streams: harness.outbox.streams,
    typing: harness.outbox.typing,
    apiCalls: harness.apiCalls,
    logs: harness.logs,
  })
}

/** POST /admin/debug/cron —— 手动触发指定插件的定时任务（干跑，拦截 ctx.api 并捕获日志） */
export async function handleDebugCron(request: Request, scope: RequestScope, deps: AdminDeps): Promise<Response> {
  const parsed = await readOptionalJsonObject(request)
  if (!parsed.ok) return parsed.response
  const body = parsed.body
  const pluginName = typeof body.plugin === 'string' ? body.plugin.trim() : ''
  if (!pluginName) return error('需要指定插件名（plugin）', 400)

  const plugin = deps.registry.get(pluginName)
  if (!plugin) return error(`插件不存在：${pluginName}`, 404)

  const force = body.force === true
  if (scope.snapshot.safeMode && !force) {
    return error('安全模式已开启，定时任务已暂停（传 force: true 可强制调试）', 503)
  }
  if (!isEnabled(scope.snapshot, pluginName) && !force) {
    return error(`插件 ${pluginName} 未启用（传 force: true 可强制调试）`, 409)
  }

  let scheduledAt = Date.now()
  if (body.scheduledAt !== undefined && body.scheduledAt !== null) {
    if (typeof body.scheduledAt === 'number' && Number.isFinite(body.scheduledAt)) {
      scheduledAt = body.scheduledAt
    } else if (typeof body.scheduledAt === 'string' && body.scheduledAt.trim()) {
      const ts = Date.parse(body.scheduledAt)
      if (!Number.isFinite(ts)) return error('scheduledAt 不是有效的时间戳或日期字符串', 400)
      scheduledAt = ts
    } else {
      return error('scheduledAt 应为毫秒时间戳或 ISO 日期字符串', 400)
    }
  }

  const declaredJobs = plugin.manifest.cron ?? []
  if (declaredJobs.length === 0) return error(`插件 ${pluginName} 没有声明定时任务`, 400)

  const jobName = typeof body.job === 'string' ? body.job.trim() : ''
  let selectedJobs = declaredJobs
  if (jobName) {
    const found = declaredJobs.find((j) => j.name === jobName)
    if (!found) {
      return json(
        {
          ok: false,
          error: `插件 ${pluginName} 中不存在定时任务：${jobName}`,
          availableJobs: declaredJobs.map((j) => j.name),
        },
        404,
      )
    }
    selectedJobs = [found]
  } else if (body.all !== true && declaredJobs.length > 1) {
    return json(
      {
        ok: false,
        error: `插件 ${pluginName} 有多个定时任务，请指定 job 或传 all: true`,
        availableJobs: declaredJobs.map((j) => j.name),
      },
      400,
    )
  }

  const startedAt = Date.now()
  const harness = createDryRunHarness(scope)
  const dryRunContexts = scope.createDryRunContexts({
    // 模拟撤回等操作也会返回成功，不能让任务据此领取或删除真实队列。
    readOnlyDb: true,
    api: harness.api,
    loggerFactory: harness.loggerFactory,
    execCtx: harness.execCtx,
  })
  const runtimeLogger = harness.loggerFactory('runtime')

  const def = await plugin.load()
  if (!def) return error(`插件加载失败：${plugin.error?.message ?? pluginName}`, 500)

  const errors: Array<{ job: string; stage: string; message: string }> = []
  const jobs: Array<{ name: string; ok: boolean; durationMs: number; error?: string }> = []

  try {
    await dryRunContexts.ensureReady(plugin, def, runtimeLogger, 'self')
  } catch (err) {
    await harness.flush()
    return json({
      ok: false,
      plugin: pluginName,
      scheduledAt,
      durationMs: Date.now() - startedAt,
      jobs,
      errors: [{ job: '', stage: 'prepare', message: errorInfo(err).message }],
      outbox: harness.outbox.messages,
      apiCalls: harness.apiCalls,
      logs: harness.logs,
    })
  }

  const impls = normalizedOf(def).cron
  for (const job of selectedJobs) {
    const impl = cronImplementation(declaredJobs, impls, job)
    if (!impl) {
      const msg = `清单声明了定时任务 ${job.name}，但插件实现中未找到`
      errors.push({ job: job.name, stage: 'cron', message: msg })
      jobs.push({ name: job.name, ok: false, durationMs: 0, error: msg })
      continue
    }
    const jobStart = Date.now()
    try {
      const ctx = await dryRunContexts.prepare(plugin)
      await impl.handler({ ctx, job: job.name, scheduledAt })
      jobs.push({ name: job.name, ok: true, durationMs: Date.now() - jobStart })
    } catch (err) {
      const msg = errorInfo(err).message
      errors.push({ job: job.name, stage: `cron:${job.name}`, message: msg })
      jobs.push({ name: job.name, ok: false, durationMs: Date.now() - jobStart, error: msg })
    }
  }
  await harness.flush()

  return json({
    ok: errors.length === 0,
    plugin: pluginName,
    scheduledAt,
    durationMs: Date.now() - startedAt,
    jobs,
    errors,
    outbox: harness.outbox.messages,
    apiCalls: harness.apiCalls,
    logs: harness.logs,
  })
}

const VALID_SCENES = new Set<Scene>(['group', 'c2c', 'guild', 'guild_dm'])
const VALID_ROLES = new Set(['owner', 'admin', 'member'])

/** POST /admin/tools/:id/call —— 直接调用插件声明的工具（干跑，拦截 ctx.api 并捕获日志） */
export async function handleCallTool(toolId: string, request: Request, scope: RequestScope): Promise<Response> {
  const parsed = await readOptionalJsonObject(request)
  if (!parsed.ok) return parsed.response
  const body = parsed.body
  const input = 'input' in body ? body.input : 'args' in body ? body.args : {}
  const rawActor = isPlainObject(body.actor) ? body.actor : {}

  const sceneRaw = typeof rawActor.scene === 'string' ? rawActor.scene : 'group'
  if (!VALID_SCENES.has(sceneRaw as Scene)) {
    return error('actor.scene 应为 group、c2c、guild 或 guild_dm', 400)
  }
  const scene = sceneRaw as Scene
  const userId = typeof rawActor.userId === 'string' && rawActor.userId.trim() ? rawActor.userId.trim() : 'test-user'
  const targetId =
    typeof rawActor.targetId === 'string' && rawActor.targetId.trim()
      ? rawActor.targetId.trim()
      : defaultTargetForScene(scene, userId)
  let memberRole: ToolActor['memberRole']
  if (rawActor.memberRole !== undefined && rawActor.memberRole !== null) {
    if (typeof rawActor.memberRole !== 'string' || !VALID_ROLES.has(rawActor.memberRole)) {
      return error('actor.memberRole 应为 owner、admin 或 member', 400)
    }
    memberRole = rawActor.memberRole as ToolActor['memberRole']
  }

  const caller = typeof body.caller === 'string' && body.caller.trim() ? body.caller.trim() : undefined
  const callId = typeof body.callId === 'string' && body.callId.trim() ? body.callId.trim() : undefined
  let timeoutMs: number | undefined
  if (body.timeoutMs !== undefined && body.timeoutMs !== null) {
    if (typeof body.timeoutMs !== 'number' || !Number.isFinite(body.timeoutMs) || body.timeoutMs <= 0) {
      return error('timeoutMs 必须是大于 0 的数字', 400)
    }
    timeoutMs = body.timeoutMs
  }

  const isBotAdmin =
    typeof rawActor.isBotAdmin === 'boolean' ? rawActor.isBotAdmin : botAdminsOf(scope.snapshot).includes(userId)
  const actor: ToolActor = { userId, scene, targetId, memberRole, isBotAdmin }
  const botAdminsOverride = resolveBotAdminsOverride(scope.snapshot, userId, rawActor.isBotAdmin)

  const startedAt = Date.now()
  const harness = createDryRunHarness(scope)
  const dryRunContexts = scope.createDryRunContexts({
    api: harness.api,
    loggerFactory: harness.loggerFactory,
    execCtx: harness.execCtx,
    ...(botAdminsOverride ? { botAdminsOverride } : {}),
  })

  const descriptor = (await dryRunContexts.tools.all()).find((t) => t.id === toolId)
  if (!descriptor) return error(`工具不存在：${toolId}`, 404)

  const result = await dryRunContexts.tools.invokeDirect(toolId, input, {
    actor,
    ...(caller ? { caller } : {}),
    ...(callId ? { callId } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  })
  await harness.flush()

  return json({
    ok: true,
    tool: { id: descriptor.id, owner: descriptor.owner, revision: descriptor.revision },
    actor,
    durationMs: Date.now() - startedAt,
    result,
    outbox: harness.outbox.messages,
    apiCalls: harness.apiCalls,
    logs: harness.logs,
  })
}
