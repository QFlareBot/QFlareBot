<script setup lang="ts">
/** 插件市场：读插件目录的 index.json，搜索、按标签筛；勾选几个一起装，只构建一次或暂存待构建 */
import { PackageSearch, X } from 'lucide-vue-next'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { api } from '../../api/client.js'
import type { ManagedPluginsResult } from '../../api/types.js'
import type { BuildState } from '../../composables/useBuildState.js'
import { useCatalogInstall } from '../../composables/useCatalogInstall.js'
import { useStatus } from '../../composables/useStatus.js'
import { useToast } from '../../composables/useToast.js'
import { CATALOG_INDEX_URL, fetchCatalog, type CatalogPlugin } from '../../lib/catalog.js'
import { pendingChanges } from '../../lib/pendingChanges.js'
import QButton from '../ui/QButton.vue'
import QCard from '../ui/QCard.vue'
import QEmpty from '../ui/QEmpty.vue'
import QInput from '../ui/QInput.vue'
import QSkeleton from '../ui/QSkeleton.vue'
import CatalogItem from './CatalogItem.vue'
import CatalogPreviewDialog from './CatalogPreviewDialog.vue'

const props = defineProps<{ build?: BuildState }>()
const { plugins, status, refresh } = useStatus()
const { push } = useToast()
const route = useRoute()
const router = useRouter()

const catalog = ref<CatalogPlugin[]>([])
const loadState = ref<'loading' | 'ready' | 'error'>('loading')
const loadError = ref('')
const localManaged = ref<ManagedPluginsResult | null>(null)
const managed = computed(() => (props.build ? props.build.managed.value : localManaged.value))
const pendingCount = computed(() => (props.build ? props.build.changes.value.length : pendingChanges(localManaged.value).length))

let loadSeq = 0
let disposed = false

async function refreshManaged() {
  const previous = managed.value
  if (props.build) {
    await props.build.refreshManaged()
  } else {
    const m = await api.managedPlugins().catch(() => null)
    if (!disposed) localManaged.value = m
  }
  // 构建轮询也会拉清单。请求被更新的请求取代时，不能拿刷新前的缓存当作确认依据。
  return !disposed && managed.value !== null && managed.value !== previous
}

/** 已装的（线上在跑的，加上写进清单、还没上线的）：name → 来源 */
const installed = computed(() => {
  const map = new Map<string, { source: string | null; pending: boolean }>()
  for (const p of plugins.value) map.set(p.name, { source: p.origin?.source ?? null, pending: false })
  for (const m of managed.value?.plugins ?? []) if (!map.has(m.name)) map.set(m.name, { source: m.source, pending: true })
  return map
})

// —— 筛选与勾选 ——
const query = ref('')
const activeTag = ref<string | null>(null)
const selected = ref(new Set<string>())

// 在其他标签页暂存/安装或构建上线后，清掉已装项的残留勾选，避免 <KeepAlive> 切回来时出现勾选且禁用的僵死状态
watch(installed, (map) => {
  for (const name of [...selected.value]) {
    if (map.has(name)) selected.value.delete(name)
  }
})

const install = useCatalogInstall({
  catalog: () => catalog.value,
  isInstalled: (name) => installed.value.has(name),
  refreshManaged,
  onMutated(done) {
    for (const name of done) selected.value.delete(name)
    void refreshManaged()
  },
})

/** 装着同名插件、但来源不是目录里这个仓库（也可能只是仓库改过名） */
function installedFrom(p: CatalogPlugin): string | null {
  const source = installed.value.get(p.name)?.source ?? null
  const repo = source ? (/^git:([^@]+)@/.exec(source)?.[1] ?? null) : null
  return repo && repo.toLowerCase() !== p.repo.toLowerCase() ? repo : null
}

const tags = computed(() => {
  const counts = new Map<string, number>()
  for (const p of catalog.value) for (const t of p.tags ?? []) counts.set(t, (counts.get(t) ?? 0) + 1)
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh')).map(([t]) => t)
})

const shown = computed(() => {
  const q = query.value.trim().toLowerCase()
  return catalog.value
    .filter((p) => {
      if (activeTag.value && !(p.tags ?? []).includes(activeTag.value)) return false
      if (!q) return true
      return [p.name, p.displayName, p.description, p.author, ...(p.tags ?? []), ...(p.commands ?? []).map((c) => c.name)].some((s) => s?.toLowerCase().includes(q))
    })
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.name.localeCompare(b.name))
})

const busy = computed(() => install.previewing.value || install.installing.value || !!install.rows.value)

function toggleSelected(name: string, on: boolean) {
  if (on) selected.value.add(name)
  else selected.value.delete(name)
}
function previewSelected() {
  void install.startPreview(catalog.value.filter((p) => selected.value.has(p.name)))
}
/** 单个安装走同一套：只选它，预检后确认 */
function installOne(p: CatalogPlugin) {
  selected.value = new Set([p.name])
  void install.startPreview([p])
}

onBeforeUnmount(() => {
  disposed = true
  // 卸载时推进序号，确保在途的目录请求或深链接预检回包全部丢弃
  loadSeq += 1
})

// —— 加载；文档站「在我的机器人上安装」跳过来时带 ?install=a,b ——
async function loadCatalog() {
  const seq = ++loadSeq
  loadState.value = 'loading'
  loadError.value = ''
  // 父页面传入 build 时由父页面的 useBuildState 负责首次拉取；未传时自行拉一次
  const managedReady = props.build || managed.value ? Promise.resolve() : refreshManaged()
  const statusReady = status.value ? Promise.resolve() : refresh()
  try {
    const list = await fetchCatalog()
    if (seq !== loadSeq) return
    catalog.value = list
    loadState.value = 'ready'
  } catch (e) {
    if (seq !== loadSeq) return
    loadError.value = (e as Error).message
    loadState.value = 'error'
    return
  }
  const wanted = String(route.query.install ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (!wanted.length) return
  // 等线上 status 与 D1 清单都落稳再过滤，避免深链接冷启动把已装插件再次拉去预检；
  // 传 reuseInflight: true 复用父页面 onMounted 已发出的在途请求，避免冷启动重复拉取
  const deepLinkManagedReady = props.build
    ? props.build.managed.value
      ? Promise.resolve()
      : props.build.refreshManaged({ reuseInflight: true })
    : managedReady
  await Promise.all([deepLinkManagedReady, statusReady])
  if (seq !== loadSeq) return
  // 清掉参数：刷新页面不再自动预检一遍
  void router.replace({ query: { ...route.query, install: undefined } })
  const known = wanted.filter((n) => catalog.value.some((p) => p.name === n) && !installed.value.has(n))
  const skipped = wanted.filter((n) => !known.includes(n))
  if (skipped.length) push(`${skipped.join('、')} 不在目录里或已经装了，跳过`, 'warning')
  for (const n of known) selected.value.add(n)
  if (known.length) previewSelected()
}

onMounted(() => void loadCatalog())
</script>

<template>
  <div>
    <!-- 单个根节点：它放在页内标签的 <Transition> 里，多根节点做不了过渡（弹窗本身 Teleport 到 body）。
         注释也别放到外面：开发模式会保留模板注释，放在根上就又变成多根节点 -->
    <QCard flush title="插件目录" description="来自 QFlareBot/plugins。只检查能构建、名字不冲突，不是安全审核">
      <template #actions>
        <QButton size="sm" variant="primary" :loading="install.previewing.value" :disabled="!selected.size || busy" @click="previewSelected">
          预检选中（{{ selected.size }}）
        </QButton>
      </template>

      <div class="flex flex-col gap-2.5 border-b border-border px-4 py-3">
        <!-- 浏览器自带的清除叉号藏掉了（styles.css），这里画一个；Esc 也能清空 -->
        <div class="relative">
          <QInput v-model="query" type="search" class="pr-9 pointer-coarse:h-11 pointer-coarse:pr-11" placeholder="搜索名称、描述、作者、命令" aria-label="搜索插件" @keydown.esc="query = ''" />
          <button
            v-if="query"
            type="button"
            class="absolute top-1/2 right-0 flex size-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full text-fg-muted transition-colors duration-(--qb-duration) hover:text-fg pointer-coarse:size-11"
            aria-label="清空搜索"
            @click="query = ''"
          >
            <X class="size-3.5" aria-hidden="true" />
          </button>
        </div>
        <div v-if="tags.length" class="flex flex-wrap gap-1.5 pointer-coarse:gap-2" role="group" aria-label="按标签筛选">
          <button
            v-for="t in [null, ...tags]"
            :key="t ?? '全部'"
            type="button"
            class="inline-flex min-h-7 cursor-pointer items-center justify-center rounded-full border px-3 text-xs transition-[background-color,border-color,color,transform] duration-(--qb-duration) active:scale-95 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-3.5"
            :class="activeTag === t ? 'border-transparent bg-primary font-medium text-on-primary' : 'border-border-strong text-fg-muted hover:bg-surface-muted hover:text-fg'"
            :aria-pressed="activeTag === t"
            @click="activeTag = activeTag === t ? null : t"
          >
            {{ t ?? '全部' }}
          </button>
        </div>
      </div>

      <QSkeleton v-if="loadState === 'loading'" :rows="4" label="正在读取插件目录" />
      <QEmpty v-else-if="loadState === 'error'" :icon="PackageSearch" title="读不到插件目录" :description="`${loadError}。目录地址：${CATALOG_INDEX_URL}`">
        <QButton size="sm" @click="loadCatalog">重试</QButton>
      </QEmpty>
      <QEmpty v-else-if="!shown.length" :icon="PackageSearch" title="没有符合条件的插件" description="换个关键词或标签试试。" />
      <ul v-else class="divide-y divide-border">
        <CatalogItem
          v-for="p in shown"
          :key="p.name"
          :plugin="p"
          :installed="installed.get(p.name)"
          :installed-from="installedFrom(p)"
          :selected="selected.has(p.name)"
          :disabled="busy"
          :loading="install.previewing.value && selected.size === 1 && selected.has(p.name)"
          @select="toggleSelected(p.name, $event)"
          @install="installOne(p)"
        />
      </ul>
    </QCard>

    <CatalogPreviewDialog
      :rows="install.rows.value"
      :installing="install.installing.value"
      :suggestions="install.suggestions.value"
      :adding="install.adding.value"
      :submitting-mode="install.submittingMode.value"
      :installable-count="install.installableRows.value.length"
      :blocked="install.blocked.value"
      :pending-count="pendingCount"
      @add="install.addProvider"
      @remove="install.removeProvider"
      @cancel="install.cancel"
      @stage="install.stage()"
      @confirm="install.confirm()"
    />
  </div>
</template>
