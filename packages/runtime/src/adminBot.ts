/**
 * 机器人凭证与多账号管理端点：
 * - PUT /admin/bot
 * - POST /admin/bot/bind, POST /admin/bot/bind/poll
 * - GET /admin/bot/saved, DELETE /admin/bot/saved/:appId, POST /admin/bot/switch
 */
import { QQBotClient, createBindTask, createTokenProvider, pollBindResult } from '@qqbot/api'
import type { AdminDeps } from './admin.js'
import { error, json, readJson } from './http.js'
import type { RequestScope } from './scope.js'
import {
  botFromSecrets,
  profileOf,
  readSavedBots,
  readSnapshot,
  readStoredBotConfig,
  withSnapshotWrite,
  writeBotConfig,
  writeSavedBots,
} from './store.js'
import type { Snapshot } from './types.js'

/** 验证凭证并取机器人资料后，再一起更新面板保存的账号与归档。 */
async function saveBotCredentials(scope: RequestScope, deps: AdminDeps, appId: string, secret: string): Promise<string | null> {
  const options = { appId, secret, fetchImpl: deps.options.fetchImpl }
  const tokenProvider = createTokenProvider(options)
  try {
    await tokenProvider.get()
  } catch (err) {
    return `QQ 开放平台鉴权失败：${(err as Error).message}`
  }

  let profile: Snapshot['bot']
  try {
    const me = await new QQBotClient({ ...options, tokenProvider }).me()
    profile = {
      appId,
      ...(typeof me.id === 'string' && me.id ? { userId: me.id } : {}),
      name: typeof me.username === 'string' ? me.username : '',
      avatar: typeof me.avatar === 'string' ? me.avatar : '',
    }
  } catch (err) {
    deps.logger.warn('拉取机器人资料失败，用户 ID、名称或头像可能缺失', { error: (err as Error).message })
  }

  const { env } = scope
  // 先拿快照写锁：冲突时凭证和归档都没动。锁内只访问 KV，QQ 请求已完成。
  return withSnapshotWrite(env, async (save) => {
    const [previous, saved, before] = await Promise.all([
      readStoredBotConfig(env, true),
      readSavedBots(env),
      readSnapshot(env, true),
    ])
    const reused = saved.find((b) => b.appId === appId)
    const archive = previous && previous.appId !== appId ? previous : null
    // 换号时只恢复目标账号的归档；老快照没有 appId，它的资料仍属于换下来的账号。
    profile ??= reused
      ? { appId, ...(reused.userId ? { userId: reused.userId } : {}), name: reused.name ?? '', avatar: reused.avatar ?? '' }
      : archive ? undefined : profileOf(before, appId)

    await writeBotConfig(env, { appId, secret })
    if (reused || archive) {
      const rest = saved.filter((b) => b.appId !== appId && b.appId !== archive?.appId)
      if (archive) {
        const oldProfile = profileOf(before, archive.appId)
        rest.unshift({
          ...archive,
          ...(oldProfile?.userId ? { userId: oldProfile.userId } : {}),
          ...(oldProfile?.name ? { name: oldProfile.name } : {}),
          ...(oldProfile?.avatar ? { avatar: oldProfile.avatar } : {}),
          savedAt: Date.now(),
        })
      }
      await writeSavedBots(env, rest)
    }
    const { bot: current, ...snapshot } = before
    if (JSON.stringify(current) !== JSON.stringify(profile)) await save(profile ? { ...snapshot, bot: profile } : snapshot)
    deps.logger.info('机器人凭证已更新', { appId, ...(archive ? { archived: archive.appId } : {}) })
    return null
  })
}

export async function handleSaveBot(request: Request, scope: RequestScope, deps: AdminDeps): Promise<Response> {
  const body = await readJson<{ appId?: string; secret?: string }>(request)
  const appId = body?.appId?.trim()
  const secret = body?.secret?.trim()
  if (!appId || !secret) return error('appId 与 secret 不能为空', 400)
  const problem = await saveBotCredentials(scope, deps, appId, secret)
  if (problem) return error(problem, 400)
  return json({ ok: true, appId })
}

/** 扫码创建：密钥交给面板保管、轮询时带回，Worker 不存任何中间状态（同 AstrBot） */
export async function handleStartBotBind(deps: AdminDeps): Promise<Response> {
  try {
    return json({ ok: true, ...(await createBindTask({ fetchImpl: deps.options.fetchImpl })) })
  } catch (err) {
    return error(`创建扫码任务失败：${(err as Error).message}`, 502)
  }
}

export async function handlePollBotBind(request: Request, scope: RequestScope, deps: AdminDeps): Promise<Response> {
  const body = await readJson<{ taskId?: string; key?: string }>(request)
  const taskId = body?.taskId?.trim()
  const key = body?.key?.trim()
  if (!taskId || !key) return error('需要 taskId 与 key', 400)
  let result
  try {
    result = await pollBindResult(taskId, key, { fetchImpl: deps.options.fetchImpl })
  } catch (err) {
    return error((err as Error).message, 502)
  }
  if (result.status !== 'created') return json({ ok: true, status: result.status })
  const problem = await saveBotCredentials(scope, deps, result.appId, result.secret)
  if (problem) return error(problem, 400)
  return json({ ok: true, status: 'created', appId: result.appId })
}

/** 换下来的机器人：列表不回显 AppSecret，切回时由 Worker 取出来重新验证 */
export async function handleListSavedBots(scope: RequestScope): Promise<Response> {
  const bots = (await readSavedBots(scope.env)).map((b) => ({ appId: b.appId, name: b.name ?? '', savedAt: b.savedAt }))
  return json({ ok: true, bots })
}

export async function handleDeleteSavedBot(appId: string, scope: RequestScope, deps: AdminDeps): Promise<Response> {
  // 与换号共用同一 isolate 写锁，避免并发删除或边删边换号导致 rt:bot_saved 丢失更新；不调用 save()，不递增快照 revision
  return withSnapshotWrite(scope.env, async () => {
    const saved = await readSavedBots(scope.env)
    const rest = saved.filter((b) => b.appId !== appId)
    if (rest.length === saved.length) return error(`已保存的机器人里没有 ${appId}`, 404)
    await writeSavedBots(scope.env, rest)
    deps.logger.info('已删除保存的机器人', { appId })
    return json({ ok: true, appId })
  })
}

export async function handleSwitchBot(request: Request, scope: RequestScope, deps: AdminDeps): Promise<Response> {
  // Worker Secret 优先于 KV，这时切了也不生效，不如直说
  if (botFromSecrets(scope.env)) {
    return error('当前机器人由 Worker Secret（BOT_APPID / BOT_SECRET）提供，面板切换不会生效；删掉这两个 Secret 后再切换', 409)
  }
  const body = await readJson<{ appId?: string }>(request)
  const appId = body?.appId?.trim()
  if (!appId) return error('需要 appId', 400)
  const target = (await readSavedBots(scope.env)).find((b) => b.appId === appId)
  if (!target) return error(`已保存的机器人里没有 ${appId}`, 404)
  const problem = await saveBotCredentials(scope, deps, target.appId, target.secret)
  if (problem) return error(problem, 400)
  return json({ ok: true, appId })
}
