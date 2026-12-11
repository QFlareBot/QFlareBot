/**
 * 从插件目录批量安装：直接把安装地址交给后端做 dryRun 预检（后端走 commits.atom 解析最新 commit），
 * 确认后按依赖顺序写进清单（build: false），可立即只触发一次构建，也可暂存待构建清单稍后一并构建。
 */
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { api } from '../api/client.js'
import type { InstallPreview } from '../api/types.js'
import { writeBatch } from '../lib/batchInstall.js'
import { installUrlOf, planInstallOrder, type CatalogPlugin } from '../lib/catalog.js'
import { eachLimit } from '../lib/gitSource.js'
import { useStatus } from './useStatus.js'
import { useToast } from './useToast.js'

export interface PreviewRow {
  plugin: CatalogPlugin
  source: string | null
  preview: InstallPreview | null
  /** 装不了的原因；有它就不装 */
  error: string | null
}

export interface UseCatalogInstallOptions {
  /** 写入清单后（暂存或安装成功）回调，传入成功写入的插件名与目录项名，用于刷新已装状态与待构建清单 */
  onMutated?: (done: string[]) => void
}

export function useCatalogInstall(options: UseCatalogInstallOptions = {}) {
  const { refresh } = useStatus()
  const { push } = useToast()
  const router = useRouter()

  const previews = ref<PreviewRow[] | null>(null)
  const previewing = ref(false)
  const submittingMode = ref<'build' | 'stage' | null>(null)
  const installing = computed(() => submittingMode.value !== null)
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
  const blocked = computed(() =>
    new Map(
      plan.value.blocked.map(({ row, depends }) => [row.plugin.name, depends.filter((d) => !plan.value.provided.has(d))]),
    ),
  )

  async function startPreview(picked: CatalogPlugin[]) {
    if (!picked.length || previewing.value || installing.value) return
    previewing.value = true
    const out: PreviewRow[] = picked.map((plugin) => ({
      plugin,
      source: null,
      preview: null,
      error: null,
    }))
    await eachLimit(out, 4, async (row) => {
      try {
        const preview = await api.previewInstall(installUrlOf(row.plugin), { batchPreview: true })
        row.preview = preview
        row.source = preview.plugin.source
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

  /** 只写可按顺序满足依赖的插件；build !== false 时合并为一次构建并跳插件页，build === false 仅暂存 */
  async function confirm(opts: { build?: boolean } = {}): Promise<void> {
    const list = installableRows.value
    if (!list.length || installing.value) return
    const deferBuild = opts.build === false
    submittingMode.value = deferBuild ? 'stage' : 'build'
    try {
      const { done, failed, warnings, build } = await writeBatch(
        list.map((row) => ({ name: row.preview!.plugin.name, source: row.source! })),
        api,
        { build: !deferBuild },
      )
      if (deferBuild) {
        if (done.length) push(`已暂存 ${done.join('、')} 到待构建清单，可继续添加、更新或卸载其他插件后一并构建`, 'success')
      } else if (build?.ok) {
        push(`已安装 ${done.join('、')}，只触发了一次构建，上线后出现在插件列表里`, 'success')
      } else if (build) {
        push(`${done.length} 个插件已写进清单，但触发构建失败：${build.error}——可在插件页「未上线的改动」里重新构建`, 'warning')
      }
      if (failed.length) push(`有 ${failed.length} 个没${deferBuild ? '暂存' : '装上'}：${failed.join('；')}`, 'error')
      if (warnings.length) push(`提醒：${warnings.join('；')}`, 'warning')
      if (done.length) {
        previews.value = null
        void refresh()
        const doneSet = new Set(done)
        const doneNames = [...new Set([...done, ...list.filter((r) => doneSet.has(r.preview!.plugin.name)).map((r) => r.plugin.name)])]
        options.onMutated?.(doneNames)
        if (!deferBuild) await router.push('/plugins')
      }
    } finally {
      submittingMode.value = null
    }
  }

  const stage = () => confirm({ build: false })

  return { rows, previewing, installing, submittingMode, installableRows, blocked, startPreview, cancel, confirm, stage }
}
