/**
 * 插件页的检查更新：可以一键查全部，勾选之后只构建一次。
 * 新版本新增了 Durable Object 类的不再拦截，但默认不自动勾选，让用户先看到风险提示再勾选或单独点更新。
 */
import { computed, ref, watch } from 'vue'
import { api, ApiError, describeBuild } from '../api/client.js'
import type { CheckUpdateResult, PluginInfo } from '../api/types.js'
import { writeBatch } from '../lib/batchInstall.js'
import { installOrder } from '../lib/catalog.js'
import { eachLimit } from '../lib/gitSource.js'
import { sameList } from '../lib/listInput.js'
import type { BuildState } from './useBuildState.js'
import { useStatus } from './useStatus.js'
import { useToast } from './useToast.js'

export interface AvailableUpdate {
  current: string
  version: string | null
  sha: string
  source: string
  newPermissions: string[]
  /** 新版本新增的 DO 类：提醒会随主模块求值且无版本预览地址，默认不自动勾选 */
  newDurableObjects: string[]
  diff?: CheckUpdateResult['diff']
}

export function usePluginUpdates(build: BuildState) {
  const { plugins } = useStatus()
  const { push } = useToast()

  const available = ref<Record<string, AvailableUpdate>>({})
  const checkedLatest = ref<Record<string, boolean>>({})
  const selected = ref(new Set<string>())
  const checking = ref('')
  const checkingAll = ref(false)
  const checkingBusy = computed(() => checkingAll.value || !!checking.value)
  const updating = ref('')
  const batchMode = ref<'build' | 'stage' | null>(null)
  const updatingBatch = computed(() => batchMode.value !== null)
  let checkSeq = 0

  /** 能检查更新的：面板装的、没在卸载中，而且线上就是 D1 里那一份——升级还没生效的先别叠加新的 */
  function canCheck(p: PluginInfo): boolean {
    if (!p.installed || p.removing) return false
    const m = build.managedOf(p)
    return !m || (m.state === 'deployed' && (!p.origin || p.origin.source === m.source))
  }

  const checkable = computed(() => plugins.value.filter(canCheck))
  const selectedCount = computed(() => [...selected.value].filter((n) => available.value[n]).length)

  function updateLabel(p: PluginInfo, u: AvailableUpdate): string {
    const sha = u.sha.slice(0, 7)
    return u.version && u.version !== p.version ? `${u.version} · ${sha}` : `新提交 ${sha}（版本号未变）`
  }

  function clearCheck(name: string) {
    delete checkedLatest.value[name]
    delete available.value[name]
    selected.value.delete(name)
  }

  // 状态刷新后丢弃已卸载、已暂存或来源变化的候选，写入时再由 D1 核对一次。
  const sources = computed(() => new Map(checkable.value.map((p) => [p.name, build.managedOf(p)?.source ?? p.origin?.source])))
  function isCurrent(name: string, current: string | undefined) {
    return sources.value.has(name) && (sources.value.get(name) ?? current) === current
  }
  watch(sources, (_, previous) => {
    for (const [name, source] of previous) {
      // 老部署可能没有 origin，以检查时返回的来源为准。
      if (!isCurrent(name, available.value[name]?.current ?? source)) clearCheck(name)
    }
  }, { flush: 'sync' })

  const installUpdate: typeof api.installPlugin = async (source, opts) => {
    const name = opts?.expectedName
    const u = name && available.value[name]
    if (!u || u.source !== source) throw new Error('更新已失效，请重新检查')
    try {
      return await api.installPlugin(source, { ...opts, expectedSource: u.current })
    } catch (e) {
      if (e instanceof ApiError && (e.code === 'plugin_name_mismatch' || e.code === 'plugin_source_changed')) clearCheck(name)
      throw e
    }
  }

  /** 查一个插件；有更新返回 true。新增了 DO 类的不默认勾上；回包过期或状态已变时丢弃结果 */
  async function applyCheck(p: PluginInfo, seq: number): Promise<boolean> {
    const res = await api.checkPluginUpdate(p.name)
    if (seq !== checkSeq || !canCheck(p)) return false
    if (!isCurrent(p.name, res.current)) throw new Error('插件状态已变化，请刷新后重新检查')
    if (res.upToDate || !res.latestSource) {
      checkedLatest.value[p.name] = true
      delete available.value[p.name]
      selected.value.delete(p.name)
      return false
    }
    delete checkedLatest.value[p.name]
    const u: AvailableUpdate = {
      current: res.current,
      version: res.latestVersion,
      sha: res.latestSha,
      source: res.latestSource,
      newPermissions: res.newPermissions ?? [],
      newDurableObjects: res.newDurableObjects ?? [],
      diff: res.diff,
    }
    const previous = available.value[p.name]
    available.value[p.name] = u
    if (u.newDurableObjects.length === 0) {
      selected.value.add(p.name)
    } else if (
      previous?.source !== u.source || previous.sha !== u.sha || !sameList(previous.newDurableObjects, u.newDurableObjects)
    ) {
      // 新增 DO 的手动勾选只对当时确认的提交和类生效。
      selected.value.delete(p.name)
    }
    return true
  }

  async function checkOne(p: PluginInfo) {
    if (checkingBusy.value || updatingBatch.value || !!updating.value) return
    const seq = ++checkSeq
    checking.value = p.name
    try {
      const found = await applyCheck(p, seq)
      if (seq !== checkSeq || !canCheck(p)) return
      const u = available.value[p.name]
      push(found && u ? `${p.displayName} 有更新：${updateLabel(p, u)}` : `${p.displayName} 已是最新`, 'success')
    } catch (e) {
      if (seq !== checkSeq) return
      clearCheck(p.name)
      push((e as Error).message, 'error')
    } finally {
      checking.value = ''
    }
  }

  async function checkAll() {
    const targets = checkable.value
    if (!targets.length || checkingBusy.value || updatingBatch.value || !!updating.value) return
    const seq = ++checkSeq
    checkingAll.value = true
    let found = 0
    const errors: string[] = []
    try {
      await eachLimit(targets, 4, async (p) => {
        if (seq !== checkSeq) return
        try {
          if (await applyCheck(p, seq)) found += 1
        } catch (e) {
          if (seq !== checkSeq) return
          clearCheck(p.name)
          errors.push(`${p.name}：${(e as Error).message}`)
        }
      })
    } finally {
      checkingAll.value = false
    }
    if (seq !== checkSeq) return
    if (errors.length) push(`有 ${errors.length} 个检查失败：${errors.join('；')}`, 'warning')
    if (found) push(`${found} 个插件有更新，勾选后可「暂存选中」或直接更新构建`, 'success')
    else if (!errors.length && targets.every(canCheck)) push('全部已是最新', 'success')
  }

  function toggleSelected(name: string, on: boolean) {
    if (on) selected.value.add(name)
    else selected.value.delete(name)
  }

  /**
   * 勾选的按依赖顺序逐个写进清单（build: false，不构建）；默认全部写完只触发一次构建，传 `{ build: false }` 仅暂存。
   *
   * 顺序与市场批量安装同一个 installOrder：新版本可能依赖同一批里别的插件（新）提供的服务，排在提供者前面会被拒。
   * 检查更新拿不到新版本的 depends / services，只能按线上这一份排（依赖关系一般不变）；
   * 新版本新加的依赖关系由 writeBatch 在「依赖未满足」时排到后面重试兜住。
   * 同一批的插件不算已经提供了服务，否则它们全都「就绪」、排序等于没排。
   */
  async function updateSelected(opts: { build?: boolean } = {}) {
    const names = [...selected.value].filter((n) => available.value[n])
    if (!names.length || checkingBusy.value || updatingBatch.value || !!updating.value) return
    checkSeq += 1
    const deferBuild = opts.build === false
    batchMode.value = deferBuild ? 'stage' : 'build'
    try {
      const batch = new Set(names)
      const live = new Map(plugins.value.map((p) => [p.name, p]))
      const provided = new Set(plugins.value.filter((p) => !batch.has(p.name)).flatMap((p) => [p.name, ...p.services]))
      const ordered = installOrder(
        names.map((name) => ({
          name,
          expectedName: name,
          depends: live.get(name)?.depends ?? [],
          provides: [name, ...(live.get(name)?.services ?? [])],
          source: available.value[name]!.source,
        })),
        provided,
      )
      const { done, failed, warnings, build: triggered } = await writeBatch(
        ordered,
        { installPlugin: installUpdate, triggerBuild: api.triggerBuild },
        { build: !deferBuild },
      )
      for (const n of done) clearCheck(n)
      if (deferBuild) {
        if (done.length) push(`已暂存 ${done.length} 个插件更新到待构建清单，可继续安装、更新或卸载其他插件后一并构建`, 'success')
      } else if (triggered?.ok) {
        push(`已提交 ${done.length} 个插件的更新，只触发了一次构建，上线后版本号会变化`, 'success')
      } else if (triggered) {
        push(`${done.length} 个更新已写进清单，但触发构建失败：${triggered.error}——可在「未上线的改动」里重新构建`, 'warning')
      }
      if (failed.length) push(`有 ${failed.length} 个没更新：${failed.join('；')}`, 'error')
      if (warnings.length) push(`提醒：${warnings.join('；')}`, 'warning')
    } catch (e) {
      push((e as Error).message, 'error')
    } finally {
      batchMode.value = null
      void build.refreshAll()
    }
  }

  const stageSelected = () => updateSelected({ build: false })

  /** 单个更新：钉在检查时看到的那个 commit，就地构建 */
  async function updateOne(p: PluginInfo) {
    const u = available.value[p.name]
    if (!u || checkingBusy.value || updatingBatch.value || !!updating.value) return
    checkSeq += 1
    updating.value = p.name
    try {
      const res = await installUpdate(u.source, { expectedName: p.name })
      const { text, level } = describeBuild(`${p.displayName} 已更新到 ${res.plugin.version}`, res.build)
      push('buildUuid' in res.build ? `${text}，上线后版本号会变化` : text, level)
      if (res.warnings?.length) push(`提醒：${res.warnings.join('；')}`, 'warning')
      clearCheck(p.name)
    } catch (e) {
      push((e as Error).message, 'error')
    } finally {
      updating.value = ''
      void build.refreshAll()
    }
  }

  return {
    available,
    checkedLatest,
    selected,
    checking,
    checkingAll,
    checkingBusy,
    updating,
    batchMode,
    updatingBatch,
    canCheck,
    checkable,
    selectedCount,
    updateLabel,
    checkOne,
    checkAll,
    toggleSelected,
    updateSelected,
    stageSelected,
    updateOne,
  }
}

export type PluginUpdates = ReturnType<typeof usePluginUpdates>
