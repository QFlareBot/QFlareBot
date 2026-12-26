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
  /** 从缺失服务推荐中追加的插件，允许从本批移除。 */
  providerFor?: string[]
  source: string | null
  preview: InstallPreview | null
  /** 装不了的原因；有它就不装 */
  error: string | null
}

export interface UseCatalogInstallOptions {
  catalog?: () => CatalogPlugin[]
  isInstalled?: (name: string) => boolean
  refreshManaged?: () => Promise<boolean>
  /** 写入清单后（暂存或安装成功）回调，传入成功写入的插件名与目录项名，用于刷新已装状态与待构建清单 */
  onMutated?: (done: string[]) => void
}

export function useCatalogInstall(options: UseCatalogInstallOptions = {}) {
  const { refresh } = useStatus()
  const { push } = useToast()
  const router = useRouter()

  const previews = ref<PreviewRow[] | null>(null)
  const previewing = ref(false)
  const adding = ref('')
  const submittingMode = ref<'build' | 'stage' | null>(null)
  const installing = computed(() => submittingMode.value !== null)
  const plan = computed(() => {
    const items = (previews.value ?? []).flatMap((row) => {
      if (row.error || !row.source || !row.preview) return []
      const { plugin, manifest, missingDependencies } = row.preview
      // 手选保留旧版同名兼容。推荐只按最新清单实际提供的服务计算。
      const provides = row.providerFor ? manifest.services : [plugin.name, ...manifest.services]
      return [{ row, name: plugin.name, depends: missingDependencies ?? [], provides }]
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

  // 缺什么只看服务端预检。旧索引没有 services 时，同名项也只作为候选。
  const suggestions = computed(() => {
    const missing = new Set([...blocked.value.values()].flat())
    if (!missing.size) return []
    const seen = new Set<string>()
    for (const row of previews.value ?? []) {
      seen.add(row.plugin.name)
      if (!row.preview || row.error) continue
      seen.add(row.preview.plugin.name)
      // 已选推荐可移除重选。手选且尚未就绪的提供者不应挡住备选。
      if (!row.providerFor) continue
      for (const service of row.preview.manifest.services) missing.delete(service)
    }
    return (options.catalog?.() ?? []).flatMap((plugin) => {
      if (plugin.status === 'error' || seen.has(plugin.name) || options.isInstalled?.(plugin.name)) return []
      const services = plugin.services ?? [plugin.name]
      const matches = Array.isArray(services) ? services.filter((s) => missing.has(s)) : []
      if (!matches.length) return []
      seen.add(plugin.name)
      return [{ plugin, services: matches }]
    })
  })

  async function inspect(row: PreviewRow) {
    try {
      const preview = await api.previewInstall(installUrlOf(row.plugin), { batchPreview: true })
      if (row.providerFor) {
        if (preview.plugin.name !== row.plugin.name) throw new Error(`目录与清单名称不一致，实际为 ${preview.plugin.name}`)
        if (preview.previous || options.isInstalled?.(row.plugin.name)) throw new Error('已安装或已暂存，请重新预检')
        if (!row.providerFor.some((s) => preview.manifest.services.includes(s))) {
          throw new Error(`当前版本未提供所需服务 ${row.providerFor.join('、')}`)
        }
      }
      row.preview = preview
      row.source = preview.plugin.source
    } catch (e) {
      row.error = (e as Error).message
    }
  }

  async function startPreview(picked: CatalogPlugin[]) {
    if (!picked.length || previewing.value || installing.value || adding.value) return
    previewing.value = true
    const out: PreviewRow[] = picked.map((plugin) => ({ plugin, source: null, preview: null, error: null }))
    await eachLimit(out, 4, inspect)
    previews.value = out
    previewing.value = false
  }

  async function addProvider(name: string) {
    const list = previews.value
    const item = suggestions.value.find((p) => p.plugin.name === name)
    if (!list || !item || adding.value || installing.value) return
    adding.value = name
    const row: PreviewRow = { plugin: item.plugin, providerFor: item.services, preview: null, source: null, error: null }
    await inspect(row)
    // 只追加到发起请求时的预检，取消后迟到的回包不会重开弹窗。
    if (previews.value !== list) return
    list.push(row)
    adding.value = ''
  }

  function removeProvider(row: PreviewRow) {
    if (!previews.value || !row.providerFor || installing.value || adding.value) return
    const remaining = previews.value.filter((r) => r !== row)
    // 从手动勾选的插件出发，Set 遍历也会检查新加入的提供者，保留其他插件仍需要的间接依赖。
    const keep = new Set(remaining.filter((r) => !r.providerFor))
    for (const consumer of keep) {
      const missing = consumer.preview?.missingDependencies
      if (!missing?.length) continue
      for (const r of remaining) {
        const services = r.preview?.manifest.services ?? r.providerFor
        if (services?.some((s) => missing.includes(s))) keep.add(r)
      }
    }
    previews.value = remaining.filter((r) => keep.has(r))
  }

  function cancel() {
    previews.value = null
    adding.value = ''
  }

  /** 只写可按顺序满足依赖的插件；build !== false 时合并为一次构建并跳插件页，build === false 仅暂存 */
  async function confirm(opts: { build?: boolean } = {}): Promise<void> {
    const list = installableRows.value
    if (!list.length || installing.value || adding.value) return
    const deferBuild = opts.build === false
    submittingMode.value = deferBuild ? 'stage' : 'build'
    try {
      // 预检已经提示的升级允许覆盖。新装项按清单名复查，纯手选仍兼容读不到清单的旧接口。
      const additions = list.filter((r) => !r.preview!.previous)
      if (additions.length && options.refreshManaged) {
        const fresh = await options.refreshManaged()
        if (!fresh && additions.some((r) => r.providerFor)) {
          push('无法确认待构建清单，请重试或手动勾选依赖插件', 'warning')
          return
        }
      }
      if (additions.some((r) => options.isInstalled?.(r.preview!.plugin.name))) {
        cancel()
        push('插件已在别处安装或暂存，请重新预检', 'warning')
        return
      }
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

  return {
    rows, previewing, installing, submittingMode, installableRows, blocked, startPreview, cancel, confirm, stage,
    suggestions, adding, addProvider, removeProvider,
  }
}
