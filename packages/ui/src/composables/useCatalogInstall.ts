/**
 * 从插件目录批量安装：逐个解析最新 commit 并 dryRun 预检（什么都不写），
 * 确认后按依赖顺序写进清单（build: false），全部写完只触发一次构建。
 */
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { api } from '../api/client.js'
import type { InstallPreview } from '../api/types.js'
import { writeBatch } from '../lib/batchInstall.js'
import { installUrlOf, planInstallOrder, type CatalogPlugin } from '../lib/catalog.js'
import { eachLimit, resolveSource } from '../lib/gitSource.js'
import { useStatus } from './useStatus.js'
import { useToast } from './useToast.js'

export interface PreviewRow {
  plugin: CatalogPlugin
  source: string | null
  preview: InstallPreview | null
  /** 装不了的原因；有它就不装 */
  error: string | null
  notice: string | null
}

export function useCatalogInstall() {
  const { refresh } = useStatus()
  const { push } = useToast()
  const router = useRouter()

  const previews = ref<PreviewRow[] | null>(null)
  const previewing = ref(false)
  const installing = ref(false)
  const plan = computed(() => {
    const items = (previews.value ?? []).flatMap((row) => {
      if (row.error || !row.source || !row.preview) return []
      const { plugin, manifest, missingDependencies } = row.preview
      return [{ row, name: plugin.name, depends: missingDependencies ?? [], provides: [plugin.name, ...manifest.services] }]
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
      notice: null,
    }))
    await eachLimit(out, 4, async (row) => {
      try {
        const { source, notice } = await resolveSource(installUrlOf(row.plugin))
        row.source = source
        row.notice = notice ?? null
        row.preview = await api.previewInstall(source, { batchPreview: true })
      } catch (e) {
        row.error = (e as Error).message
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
    const { done, failed, warnings, build } = await writeBatch(
      list.map((row) => ({ name: row.preview!.plugin.name, source: row.source! })),
      api,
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
