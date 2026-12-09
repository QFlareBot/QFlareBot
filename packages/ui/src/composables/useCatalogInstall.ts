/**
 * 从插件目录批量安装：逐个解析最新 commit 并 dryRun 预检（什么都不写），
 * 确认后按依赖顺序写进清单（build: false），全部写完只触发一次构建。
 */
import { computed, ref, type Ref } from 'vue'
import { useRouter } from 'vue-router'
import { ApiError, DEPENDENCIES_MISSING, api } from '../api/client.js'
import type { InstallPreview } from '../api/types.js'
import { writeBatch } from '../lib/batchInstall.js'
import { installUrlOf, planInstallOrder, type CatalogPlugin } from '../lib/catalog.js'
import { eachLimit, resolveSource } from '../lib/gitSource.js'
import { useStatus } from './useStatus.js'
import { useToast } from './useToast.js'

const CORE_SERVICES = new Set<string>(['core.tools', 'core.commands'])

export interface PreviewRow {
  plugin: CatalogPlugin
  source: string | null
  preview: InstallPreview | null
  /** 装不了的原因；有它就不装 */
  error: string | null
  /** 旧服务端缺依赖时不返回清单，待同批提供者写入后再做完整预检。 */
  deferred: boolean
  /** 旧服务端缺依赖时的原始报错；若延后后仍无法由本批补齐，则回退展示此真实原因。 */
  deferredError: string | null
  notice: string | null
  ackDo: boolean
}

export function useCatalogInstall(available: Ref<Set<string>>) {
  const { refresh } = useStatus()
  const { push } = useToast()
  const router = useRouter()

  const previews = ref<PreviewRow[] | null>(null)
  const previewing = ref(false)
  const installing = ref(false)
  const isAvailable = (dep: string) => CORE_SERVICES.has(dep) || available.value.has(dep)
  const plan = computed(() => {
    const items = (previews.value ?? []).flatMap((row) => {
      if (row.error || !row.source) return []
      if (row.preview) {
        const { plugin, manifest, missingDependencies, durableObjects } = row.preview
        if (durableObjects?.required && !row.ackDo) return []
        return [{ row, name: plugin.name, depends: missingDependencies ?? [], provides: [plugin.name, ...manifest.services] }]
      }
      if (!row.deferred) return []
      // 只有旧服务端才需要目录里的依赖作排序提示。真正写入前仍重新预检固定的提交。
      const { name, depends, services } = row.plugin
      return [{ row, name, depends: (depends ?? []).filter((d) => !isAvailable(d)), provides: [name, ...(services ?? [])] }]
    })
    return planInstallOrder(items, new Set())
  })
  const installableRows = computed(() => plan.value.ordered.map((entry) => entry.row))
  const rows = computed(() => {
    if (!previews.value) return null
    const ready = new Set(installableRows.value)
    return [...ready, ...previews.value.filter((row) => !ready.has(row))]
  })
  const blocked = computed(() => new Map(plan.value.blocked.map(({ row, depends }) => [
    row.plugin.name, depends.filter((d) => !plan.value.provided.has(d)),
  ])))

  async function startPreview(picked: CatalogPlugin[]) {
    if (!picked.length || previewing.value || installing.value) return
    previewing.value = true
    const out: PreviewRow[] = picked.map((plugin) => ({
      plugin,
      source: null,
      preview: null,
      error: null,
      deferred: false,
      deferredError: null,
      notice: null,
      ackDo: false,
    }))
    await eachLimit(out, 4, async (row) => {
      try {
        const { source, notice } = await resolveSource(installUrlOf(row.plugin))
        row.source = source
        row.notice = notice ?? null
        row.preview = await api.previewInstall(source, { batchPreview: true })
      } catch (e) {
        const legacyMissing = e instanceof ApiError && e.code === DEPENDENCIES_MISSING
        if (legacyMissing && !row.plugin.durableObjects?.length &&
          row.plugin.depends?.some((d) => !isAvailable(d))) {
          row.deferred = true
          row.deferredError = (e as Error).message
        } else {
          row.error = (e as Error).message
        }
      }
    })
    previews.value = out
    previewing.value = false
  }

  function cancel() {
    previews.value = null
  }

  /** 只写可按顺序满足依赖的插件，最后合并为一次构建。 */
  async function confirm(): Promise<void> {
    const list = installableRows.value
    if (!list.length || installing.value) return
    installing.value = true
    const deferred = new Map(list.filter((row) => row.deferred).map((row) => [row.source!, row]))
    const { done, failed, warnings, build } = await writeBatch(
      list.map((row) => ({ name: row.preview?.plugin.name ?? row.plugin.name, source: row.source!, acknowledgeDurableObjects: row.ackDo })),
      {
        async installPlugin(source, opts) {
          const row = deferred.get(source)
          if (row) {
            const actual = await api.previewInstall(source)
            // 旧服务端首次预检没返回清单，写入前核对固定提交的插件名、DO、覆盖关系及权限是否超出目录声明。
            const declaredPerms = new Set(row.plugin.permissions ?? [])
            const extraPerms = (actual.manifest.permissions ?? []).filter((p) => !declaredPerms.has(p))
            if (actual.durableObjects || actual.plugin.name !== row.plugin.name || actual.previous || extraPerms.length > 0) {
              throw new Error('完整预检中的插件名、权限、覆盖关系或 Durable Object 声明与目录不一致，请重新预检此插件')
            }
          }
          return api.installPlugin(source, opts)
        },
        triggerBuild: api.triggerBuild,
      },
    )
    if (build?.ok) push(`已安装 ${done.join('、')}，只触发了一次构建，上线后出现在插件列表里`, 'success')
    else if (build) push(`${done.length} 个插件已写进清单，但触发构建失败：${build.error}——可在插件页「未上线的改动」里重新构建`, 'warning')
    if (failed.length) push(`有 ${failed.length} 个没装上：${failed.join('；')}`, 'error')
    if (warnings.length) push(`提醒：${warnings.join('；')}`, 'warning')
    installing.value = false
    if (done.length) {
      previews.value = null
      void refresh()
      await router.push('/plugins')
    }
  }

  return { rows, previewing, installing, installableRows, blocked, startPreview, cancel, confirm }
}
