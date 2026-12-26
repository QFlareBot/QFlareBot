/**
 * 安装/构建账本与 Cloudflare 构建状态的同步：进行中的记录按 build_uuid 对上 Builds API 的结果，
 * 找不到的、卡了 24 小时的收敛成失败。面板打开时（GET /admin/builds）和 Cron 里各同步一次。
 */
import type { BuildRecord } from '@qqbot/projector/runtime'
import { buildsApi, resolveBuildTargets } from './buildTrigger.js'
import { error, json } from './http.js'
import {
  clearPluginBuildErrors,
  getTriggeredBuild,
  listInFlightInstalls,
  listInstalls,
  updateInstallById,
  updateInstallByBuildUuid,
  type InstallRecord,
} from './manifestStore.js'
import type { RequestScope } from './scope.js'
import type { AdminDeps } from './admin.js'

/** Builds API 的"完成与否"在 build_outcome（success/fail/skipped/cancelled/terminated），
 * status 只有 queued/initializing/running/stopped——只看 status 会把完成的构建永远当"构建中"。
 */
function buildToInstallState(build: BuildRecord): { status: InstallRecord['status']; cfStatus: string | null } {
  const outcome = build.build_outcome
  if (outcome === 'success') return { status: 'ok', cfStatus: 'success' }
  if (outcome) return { status: 'failed', cfStatus: outcome }
  return { status: 'building', cfStatus: build.status ?? null }
}

/** 合并构建从触发时算超时，不能从每项暂存时起算。旧账本缺 build 行时取同 UUID 最新的一行（查询按 ts 倒序）。 */
function oneRowPerBuild(rows: readonly InstallRecord[]): InstallRecord[] {
  const builds = new Map<string, InstallRecord>()
  for (const row of rows) {
    if (!row.buildUuid) continue
    const current = builds.get(row.buildUuid)
    if (!current || (current.action !== 'build' && row.action === 'build')) builds.set(row.buildUuid, row)
  }
  return rows.filter((row) => !row.buildUuid || builds.get(row.buildUuid) === row)
}

/** 旧部署分两次写入 UUID 和 build 行。仅在缺行且即将判超时时复核，老账本确实缺行则沿用回退时间。 */
async function expired(db: D1Database, row: InstallRecord, maxAge: number): Promise<boolean> {
  if (Date.now() - row.ts <= maxAge) return false
  if (!row.buildUuid || row.action === 'build') return true
  const trigger = await getTriggeredBuild(db, row.buildUuid)
  return !trigger || Date.now() - trigger.ts > maxAge
}

/**
 * 把账本里还在进行中的记录与 Cloudflare 的构建状态对齐，并收敛卡死的记录。
 *
 * 面板打开时调一次，Cron 也调（见 syncBuildLedgerOnSchedule）——只靠面板的话，
 * 装完插件关掉页面账本就永远停在「构建中」，24h 后还会被卡死收敛误标成失败。
 *
 * 返回同步失败的原因（成功为 null）；rows 会被就地更新成最新状态。
 */
async function syncBuildLedger(
  db: D1Database,
  rows: InstallRecord[],
  scope: Pick<RequestScope, 'env'>,
  deps: AdminDeps,
): Promise<string | null> {
  const api = buildsApi(scope, deps)
  let syncError: string | null = null
  let byUuid: Map<string, BuildRecord> | null = null
  const hasInFlight = rows.some((r) => r.buildUuid && inFlight(r))
  if (!api) {
    // 装过插件但没有 Builds 凭据：状态永远同步不了，如实告知
    if (rows.some(inFlight)) {
      syncError = '未配置 CF_ACCOUNT_ID / CF_BUILDS_TOKEN，无法同步构建状态'
    }
  } else if (hasInFlight) {
    let workerTag: string | null = null
    try {
      workerTag = (await resolveBuildTargets(scope, deps))?.workerTag ?? null
    } catch (err) {
      syncError = err instanceof Error ? err.message : String(err)
    }
    if (workerTag && !syncError) {
      try {
        const builds = await api.listBuilds(workerTag)
        byUuid = new Map(builds.filter((b) => b.build_uuid).map((b) => [b.build_uuid!, b]))
      } catch (err) {
        // 同步失败必须可见，否则账本会永远停在"构建中"（例如 CF_WORKER_TAG 填成了 worker 名字）
        syncError = err instanceof Error ? err.message : String(err)
        deps.logger.warn('构建状态同步失败', { error: syncError })
      }
    } else if (!syncError) {
      syncError = '无法确定构建目标，构建状态未同步'
    }
  }

  const groups = oneRowPerBuild(rows)
  if (byUuid) {
    const succeededUuids = new Set<string>()
    // 按 build_uuid 去重：这次构建并进来的安装、升级、卸载与构建本身共用一个 uuid，一条 UPDATE 就全改了。
    for (const row of groups) {
      if (!row.buildUuid || !inFlight(row)) continue
      const build = byUuid.get(row.buildUuid)
      if (!build) continue
      const { status: next, cfStatus } = buildToInstallState(build)
      const commitHash = build.build_trigger_metadata?.commit_hash ?? null
      const changed = rows.some(
        (r) =>
          r.buildUuid === row.buildUuid &&
          inFlight(r) &&
          (next !== r.status || (cfStatus && cfStatus !== r.cfStatus) || (commitHash && commitHash !== r.commitHash)),
      )
      if (changed) {
        const applied = await patchBuildRows(db, rows, row.buildUuid, {
          status: next,
          cfStatus,
          commitHash,
          ...(next === 'failed' ? { error: `构建未成功：${cfStatus}` } : {}),
        })
        if (applied && next === 'ok') succeededUuids.add(row.buildUuid)
      }
    }
    // 构建列表里找不到的 in-flight 记录：超过 30 分钟仍不出现即收敛（同一个 uuid 只改一次，patchBuildRows 把同伴一起改成终态）
    const NOT_FOUND_MS = 30 * 60 * 1000
    for (const row of groups) {
      if (!row.buildUuid || !inFlight(row)) continue
      if (!byUuid.has(row.buildUuid) && (await expired(db, row, NOT_FOUND_MS))) {
        const message =
          'Cloudflare 构建列表中找不到该构建：可能已超出 Builds API 的返回范围（构建太多），' +
          '也可能是配置了 CF_WORKER_TAG 但填成了 worker 名字（应填 workers/scripts 返回的 tag）'
        await patchBuildRows(db, rows, row.buildUuid, { status: 'failed', cfStatus: 'not_found', error: message })
      }
    }
    // 只在成功的构建是最新的（没有更新或同期的失败/进行中构建，也没有后续尚未构建的 pending 改动）时清空构建错误：
    // 否则较早的一次构建延迟完成会把后来失败构建刚回报的 build_error 误擦掉。
    if (succeededUuids.size > 0) {
      await clearStaleBuildErrors(db, rows, succeededUuids).catch(() => {})
    }
  }

  await settleStaleRecords(db, rows, groups)
  return syncError
}

/**
 * 只有当本次同步完成的 ok 构建确实是最新的（之后没有失败、进行中构建或未构建的 pending 改动）时才清 build_error，
 * 避免较早的构建晚于较新的失败构建结束时把新错误抹掉。
 */
async function clearStaleBuildErrors(
  db: D1Database,
  syncedRows: readonly InstallRecord[],
  succeededUuids: ReadonlySet<string>,
): Promise<void> {
  const recent = await listInstalls(db, 100)
  let maxSucceededTs = -Infinity
  for (const r of [...syncedRows, ...recent]) {
    if (r.buildUuid && succeededUuids.has(r.buildUuid) && r.ts > maxSucceededTs) {
      maxSucceededTs = r.ts
    }
  }
  if (!Number.isFinite(maxSucceededTs)) return
  const superseded = recent.some(
    (r) =>
      !(r.buildUuid && succeededUuids.has(r.buildUuid)) &&
      ((r.ts >= maxSucceededTs && (r.status === 'failed' || r.status === 'building')) ||
        (r.ts > maxSucceededTs && r.status === 'pending')),
  )
  if (!superseded) await clearPluginBuildErrors(db)
}

export function inFlight(row: InstallRecord): boolean {
  return row.status === 'building' || row.status === 'pending'
}

/**
 * 按 build_uuid 改一次账本，并把内存里同 uuid 的行一起改掉——D1 那条 UPDATE 本来就是一起改的，
 * 内存不跟上的话，后面的同伴行会被当成「还没改」再发一次。cfStatus / commitHash 没给就保留原值，与 SQL 的 COALESCE 一致
 */
async function patchBuildRows(
  db: D1Database,
  rows: InstallRecord[],
  buildUuid: string,
  patch: { status: InstallRecord['status']; cfStatus?: string | null; commitHash?: string | null; error?: string },
): Promise<boolean> {
  if (!(await updateInstallByBuildUuid(db, buildUuid, patch))) return false
  for (const r of rows) {
    if (r.buildUuid !== buildUuid) continue
    r.status = patch.status
    if (patch.cfStatus) r.cfStatus = patch.cfStatus
    if (patch.commitHash) r.commitHash = patch.commitHash
    if (patch.error) r.error = r.error ?? patch.error
  }
  return true
}

/** 卡死收敛：超过 24h 仍是非终态的记录按失败处理，避免账本永远"构建中"或"待构建"。纯 D1，不联网 */
async function settleStaleRecords(db: D1Database, rows: InstallRecord[], groups = oneRowPerBuild(rows)): Promise<void> {
  const STALE_MS = 24 * 60 * 60 * 1000
  const buildingStaleMessage = '构建状态超过 24h 未同步，已按失败处理（实际结果未知）'
  const stagedStaleMessage = '暂存超过 24h 未触发构建，可点重新构建或撤销'
  for (const row of groups) {
    if (!inFlight(row) || !(await expired(db, row, STALE_MS))) continue
    if (row.buildUuid) {
      await patchBuildRows(db, rows, row.buildUuid, { status: 'failed', error: buildingStaleMessage })
    } else {
      await updateInstallById(db, row.id, { status: 'failed', error: stagedStaleMessage })
      row.status = 'failed'
      row.error = stagedStaleMessage
    }
  }
}

/** 每隔几分钟由 Cron 查一次构建账本：cron 每分钟都会来，按计划时刻取模节流，零 KV 读写并省掉 2/3 空闲 D1 查询 */
const LEDGER_SYNC_EVERY_MINUTES = 3

/**
 * Cron 里的账本同步。按 scheduledTime 每 3 分钟执行一次（Math.floor(scheduledTime / 60_000) % 3 === 0），
 * 不再往 KV 写节流时间戳（0 KV 读/写），空闲时也跳过 2/3 的 listInFlightInstalls D1 查询；
 * 只有账本里真有带 build_uuid 的进行中记录且配了 Builds 凭证才会走到网络。
 */
export async function syncBuildLedgerOnSchedule(
  scope: Pick<RequestScope, 'env'>,
  deps: AdminDeps,
  scheduledTime = Date.now(),
): Promise<void> {
  const db = scope.env.DB
  if (!db) return
  const now = typeof scheduledTime === 'number' && Number.isFinite(scheduledTime) ? scheduledTime : Date.now()
  if (Math.floor(now / 60_000) % LEDGER_SYNC_EVERY_MINUTES !== 0) return
  try {
    const rows = await listInFlightInstalls(db)
    if (!rows.length) return

    // 要问 Cloudflare 的只有带 build_uuid 的进行中记录，而且得配了 Builds 凭证（syncBuildLedger 同样据此决定联不联网）。
    // 只剩没有 build_uuid 的 pending 时——构建 token 没配、构建触发失败、`build: false` 之后没再构建——
    // 联网也没东西可问，只做 24 小时收敛：纯 D1，不联网。
    const canAsk = !!(scope.env.CF_ACCOUNT_ID && scope.env.CF_BUILDS_TOKEN)
    if (!canAsk || !rows.some((r) => r.buildUuid)) {
      await settleStaleRecords(db, rows)
      return
    }

    const syncError = await syncBuildLedger(db, rows, scope, deps)
    if (syncError) deps.logger.warn('定时同步构建状态未完成', { error: syncError })
  } catch (err) {
    deps.logger.warn('定时同步构建状态失败', { error: err instanceof Error ? err.message : String(err) })
  }
}

/** GET /admin/builds —— 安装/构建账本；配置了 CF_* 时顺带同步进行中构建的状态与 commit */
export async function listBuildsStatus(scope: RequestScope, deps: AdminDeps): Promise<Response> {
  const db = scope.env.DB ?? null
  if (!db) return error('未绑定 D1，无安装记录', 503)
  const active = await listInFlightInstalls(db)
  const syncError = active.length ? await syncBuildLedger(db, active, scope, deps) : null
  const rows = await listInstalls(db, 50)
  return json({ ok: true, builds: rows, ...(syncError ? { syncError } : {}) })
}
