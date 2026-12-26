<script setup lang="ts">
import { Activity, Blocks, Bot, Check, Copy, Inbox, KeyRound, Radio, RefreshCw, Trash2, TriangleAlert } from 'lucide-vue-next'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { api } from '../api/client.js'
import type { EventRecord, LogsResult } from '../api/types.js'
import EventList from '../components/EventList.vue'
import PageHeader from '../components/PageHeader.vue'
import StatTile from '../components/StatTile.vue'
import QButton from '../components/ui/QButton.vue'
import QCard from '../components/ui/QCard.vue'
import QEmpty from '../components/ui/QEmpty.vue'
import QSkeleton from '../components/ui/QSkeleton.vue'
import { useConfirm } from '../composables/useConfirm.js'
import { useCopy } from '../composables/useCopy.js'
import { usePoller } from '../composables/usePoller.js'
import { useStatus } from '../composables/useStatus.js'
import { useToast } from '../composables/useToast.js'
import { createOverviewLogReader } from '../lib/overviewLogs.js'

/**
 * 每拉一次都是一次 Worker 请求加一次 D1 查询，开着不关的话 5 秒一次一天就是上万次（免费版每天 10 万次请求）；
 * 30 秒一次，切回页面时另外马上刷新
 */
const STATUS_POLL_MS = 30_000
const { status, plugins, refresh, updatedAt, loading } = useStatus({ pollMs: STATUS_POLL_MS })
const { push } = useToast()
const confirm = useConfirm()

/**
 * 最近事件有两个来源：
 * - 平时：Workers Logs 里的分发摘要（约 15 秒延迟；设置里开了「日志里记录消息正文」才带正文），D1 一行不写；
 * - 实时调试：开着时事件连同正文写进 D1（最多 50 条），页面每 30 秒续一次期。
 *   关掉开关、离开页面、切到后台都会停；没来得及说停的（断网、崩溃），60 秒后服务端自己停。
 */
const logs = ref<LogsResult | null>(null)
const liveEvents = ref<EventRecord[]>([])
const live = ref(false)
const liveBusy = ref(false)
/** 切到后台时临时停掉，回到前台自动接着开 */
let livePaused = false
const events = computed(() => (live.value ? liveEvents.value : (logs.value?.events ?? [])))

/** 日志本身有约 15 秒延迟，一次查询又要好几秒，拉得再勤也不会更新 */
const LOG_POLL_MS = 30_000
const LIVE_POLL_MS = 3_000
const LIVE_RENEW_MS = 30_000

const logsLoading = ref(false)
const readLogs = createOverviewLogReader(api.logs)
let disposed = false
let liveFetching = false
let liveGen = 0
let lastLogsError = ''
let lastLiveError = ''

/** 缺 Token / 缺日志权限时自动轮询不会自己好，跳过自动 ticks；手动「刷新」仍可重试 */
function logsUnavailablePermanently(): boolean {
  return logs.value?.available === false && logs.value.reason !== 'error'
}

const logPoller = usePoller(
  async () => {
    if (live.value || logsUnavailablePermanently()) return false
    await loadLogs(true)
    return !live.value && !logsUnavailablePermanently()
  },
  { intervalMs: LOG_POLL_MS, pauseWhenHidden: true, onVisible: 'schedule' },
)
const livePoller = usePoller(() => loadLive(true), { intervalMs: LIVE_POLL_MS })
const liveRenewPoller = usePoller(
  async () => {
    await api.live(true).catch(() => {})
  },
  { intervalMs: LIVE_RENEW_MS },
)

async function loadLogs(automatic = false) {
  if (disposed || logsLoading.value) return
  if (automatic && logsUnavailablePermanently()) return
  logsLoading.value = true
  try {
    const res = await readLogs(automatic)
    if (disposed) return
    logs.value = res
    lastLogsError = ''
  } catch (e) {
    if (disposed) return
    const msg = (e as Error).message
    if (!automatic || msg !== lastLogsError) {
      lastLogsError = msg
      push(`读取事件失败：${msg}`, 'error')
    }
  } finally {
    if (!disposed) {
      logsLoading.value = false
      if (!automatic && !live.value) {
        if (logsUnavailablePermanently()) logPoller.stop()
        else if (logPoller.running) logPoller.reset()
        else logPoller.start()
      }
    }
  }
}
async function loadLive(automatic = false) {
  if (disposed || liveFetching) return
  liveFetching = true
  try {
    const res = await api.events(50)
    if (disposed) return
    liveEvents.value = res.events
    lastLiveError = ''
  } catch (e) {
    if (disposed) return
    const msg = (e as Error).message
    if (!automatic || msg !== lastLiveError) {
      lastLiveError = msg
      push(`读取实时调试记录失败：${msg}`, 'error')
    }
  } finally {
    liveFetching = false
  }
}
function loadEvents() {
  return live.value ? loadLive() : loadLogs()
}

async function startLive() {
  const myGen = ++liveGen
  liveBusy.value = true
  try {
    await api.live(true)
    if (disposed || myGen !== liveGen) {
      if (disposed || (!live.value && !liveBusy.value)) void api.live(false, true).catch(() => {})
      return
    }
    if (document.visibilityState !== 'visible') {
      live.value = true
      livePaused = true
      logPoller.stop()
      lastLiveError = ''
      void api.live(false, true).catch(() => {})
      return
    }
    live.value = true
    livePaused = false
    logPoller.stop()
    lastLiveError = ''
    await loadLive()
    if (disposed || myGen !== liveGen || !live.value || document.visibilityState !== 'visible') return
    livePoller.start()
    liveRenewPoller.start()
  } catch (e) {
    if (!disposed && myGen === liveGen) {
      push(`开启实时调试失败：${(e as Error).message}`, 'error')
      if (!live.value && !logsUnavailablePermanently() && !logPoller.running) logPoller.start()
    }
  } finally {
    if (!disposed && myGen === liveGen) liveBusy.value = false
  }
}
async function stopLive() {
  const myGen = ++liveGen
  liveBusy.value = false
  live.value = false
  livePaused = false
  livePoller.stop()
  liveRenewPoller.stop()
  await api.live(false).catch(() => {})
  if (disposed || myGen !== liveGen) return
  await loadLogs()
  if (!disposed && myGen === liveGen && !live.value && !logsUnavailablePermanently() && !logPoller.running) {
    logPoller.start()
  }
}

const now = ref(Date.now())
const clockPoller = usePoller(
  () => {
    now.value = Date.now()
  },
  { intervalMs: 1000, pauseWhenHidden: true, onVisible: 'immediate' },
)

function onVisibility() {
  if (disposed || !live.value) return
  if (document.visibilityState !== 'visible') {
    liveGen += 1
    liveBusy.value = false
    livePoller.stop()
    liveRenewPoller.stop()
    livePaused = true
    void api.live(false, true).catch(() => {})
  } else if (livePaused) {
    const myGen = ++liveGen
    livePaused = false
    void api.live(true).then(
      async () => {
        if (disposed || myGen !== liveGen || !live.value || document.visibilityState !== 'visible') {
          if (disposed || livePaused || document.visibilityState !== 'visible' || (!live.value && !liveBusy.value)) {
            void api.live(false, true).catch(() => {})
          }
          return
        }
        await loadLive(true)
        if (disposed || myGen !== liveGen || !live.value || document.visibilityState !== 'visible') return
        livePoller.start()
        liveRenewPoller.start()
      },
      () => {
        if (!disposed && myGen === liveGen && live.value && document.visibilityState === 'visible') {
          livePoller.start()
          liveRenewPoller.start()
        }
      },
    )
  }
}
function onPageHide() {
  if (live.value) void api.live(false, true).catch(() => {})
}

onMounted(() => {
  clockPoller.start()
  void loadLogs()
  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('pagehide', onPageHide)
})
onUnmounted(() => {
  disposed = true
  liveGen += 1
  document.removeEventListener('visibilitychange', onVisibility)
  window.removeEventListener('pagehide', onPageHide)
  if (live.value) void api.live(false).catch(() => {})
})

const clearing = ref(false)
async function clear() {
  const ok = await confirm({
    title: '清空实时调试记下的事件？',
    message: '只删 D1 里的这几十条，Workers Logs 里的日志不受影响。',
    confirmText: '清空',
    danger: true,
  })
  if (!ok || disposed) return
  clearing.value = true
  try {
    await api.clearEvents()
    if (disposed) return
    await loadLive()
    if (disposed) return
    push('实时调试记录已清空', 'success')
  } catch (e) {
    if (!disposed) push(`清空失败：${(e as Error).message}`, 'error')
  } finally {
    if (!disposed) clearing.value = false
  }
}

const eventsDescription = computed(() =>
  live.value
    ? '实时调试中：新事件连同正文写进 D1，最多 50 条，离开页面就停'
    : status.value?.snapshot.logContent
      ? '来自 Workers Logs，约 15 秒延迟'
      : '来自 Workers Logs，约 15 秒延迟，不含正文；要看正文就开实时调试',
)
/** 实时调试总带正文；日志里有正文（设置开过）时也显示这一列 */
const showContent = computed(() => live.value || events.value.some((e) => e.content))
/** 查不了日志时给的说明 */
const logsHint = computed(() => {
  const l = logs.value
  if (!l || l.available) return null
  if (l.reason === 'no-token')
    return {
      title: '还没配置构建 Token',
      description: '最近事件和 24 小时统计从 Workers Logs 读，要用 Worker 的 CF_BUILDS_TOKEN（带「Workers Observability 编辑」权限）。配置前可以开实时调试，或到 Cloudflare 后台的 Worker 日志页查看。',
    }
  if (l.reason === 'no-permission')
    return {
      title: '构建 Token 缺少日志权限',
      description: '到 Cloudflare 后台 → My Profile → API Tokens 编辑构建 Token，加上「Account → Workers Observability → Edit」。Token 的值不变，不用重新部署，保存后刷新这里即可。',
    }
  return { title: '读取 Workers Logs 失败', description: l.message }
})
const sampledNote = computed(() => (!live.value && logs.value?.available && logs.value.sampled ? '账户里日志量大，较早的时段是平台抽样后的结果，可能缺几条' : null))
const statPrefix = computed(() => (status.value?.stats?.sampled ? '≈' : ''))

const enabledCount = computed(() => plugins.value.filter((p) => p.enabled).length)
const brokenCount = computed(() => plugins.value.filter((p) => p.error).length)
const webhookUrl = computed(() => `${location.origin}${status.value?.webhookPath ?? '/webhook'}`)
/** QQ 开放平台访问不到 *.workers.dev：从默认域名打开面板时，这里显示的地址填了也不通 */
const onWorkersDev = location.hostname.endsWith('.workers.dev')
const ago = computed(() => {
  if (!updatedAt.value) return ''
  const sec = Math.max(0, Math.round((now.value - updatedAt.value) / 1000))
  return sec < 60 ? `${sec} 秒前` : `${Math.floor(sec / 60)} 分钟前`
})

/** 复制后按钮就地变成「已复制」，1.6 秒后复原 */
const { copied, copy } = useCopy()
const build = computed(() => status.value?.frameworkBuild)
const { copied: versionCopied, copy: copyVersion } = useCopy()
const versionInfo = computed(() => [
  `QFlareBot v${status.value?.runtime}`,
  build.value?.repository,
  build.value?.commit,
  build.value && new Date(build.value.builtAt).toISOString(),
  status.value?.projection,
].filter(Boolean).join('\n'))
</script>

<template>
  <div>
    <PageHeader title="概览" :description="ago ? `更新于 ${ago}` : undefined">
      <QButton size="sm" :loading="loading" @click="refresh(); loadEvents()"><RefreshCw class="size-3.5" aria-hidden="true" />刷新</QButton>
    </PageHeader>

    <QCard v-if="status && !status.bot" title="尚未配置机器人" description="填写 AppID 与 AppSecret 后，机器人才能验签和发消息。" class="mb-4">
      <QButton to="/settings" variant="primary" size="sm">前往设置</QButton>
    </QCard>

    <div class="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4">
      <StatTile label="机器人" :icon="Bot" to="/settings">
        <span v-if="!status" class="qb-skeleton mt-1 h-6 w-20" />
        <p v-else class="flex items-center gap-2 text-lg font-semibold text-fg">
          <span class="size-2 rounded-full" :class="status.bot ? 'bg-success' : 'bg-warning'" aria-hidden="true" />{{ status.bot ? '已配置' : '未配置' }}
        </p>
        <template v-if="status?.bot" #foot><span class="font-mono">AppID {{ status.bot.appId }}</span></template>
      </StatTile>
      <StatTile label="插件" :icon="Blocks" to="/plugins">
        <span v-if="!status" class="qb-skeleton mt-1 h-6 w-16" />
        <p v-else class="text-2xl font-semibold tracking-tight tabular-nums text-fg">
          {{ enabledCount }}<span class="text-sm font-normal tracking-normal text-fg-muted"> / {{ plugins.length }} 启用</span>
        </p>
        <template v-if="brokenCount" #foot><span class="text-danger">{{ brokenCount }} 个加载失败</span></template>
      </StatTile>
      <StatTile label="24 小时事件" :icon="Activity" :hint="status?.stats?.sampled ? '平台抽样后的估算值' : undefined">
        <span v-if="!status" class="qb-skeleton mt-1 h-6 w-16" />
        <p v-else class="text-2xl font-semibold tracking-tight tabular-nums text-fg">{{ status.stats ? statPrefix + status.stats.last24h : '—' }}</p>
        <template v-if="status?.stats?.sampled" #foot>平台抽样后的估算值</template>
      </StatTile>
      <StatTile label="24 小时错误" :icon="TriangleAlert" :hint="status?.stats?.sampled ? '平台抽样后的估算值' : undefined">
        <span v-if="!status" class="qb-skeleton mt-1 h-6 w-10" />
        <p v-else class="text-2xl font-semibold tracking-tight tabular-nums" :class="status.stats?.errors24h ? 'text-danger' : 'text-fg'">
          {{ status.stats ? statPrefix + status.stats.errors24h : '—' }}
        </p>
      </StatTile>
    </div>

    <QCard title="回调地址" description="填到 QQ 开放平台 → 开发设置 → 事件订阅与回调（接入方式选 Webhook）" class="mb-4">
      <p v-if="onWorkersDev" class="text-sm text-fg">
        QQ 开放平台访问不到 <code class="font-mono text-xs">*.workers.dev</code>，回调必须走自定义域名：先到 Cloudflare 后台给这个 Worker 的
        Settings → Domains &amp; Routes 添加一个 Custom Domain，再用新域名打开面板，这里就会显示可以填的回调地址。
      </p>
      <div v-else class="flex flex-wrap items-center gap-2">
        <code class="min-w-0 flex-1 truncate rounded-md bg-surface-muted px-3 py-1.5 font-mono text-xs text-fg">{{ webhookUrl }}</code>
        <QButton size="sm" :class="copied && 'text-success'" @click="copy(webhookUrl)">
          <Check v-if="copied" class="qb-pop size-3.5" aria-hidden="true" /><Copy v-else class="size-3.5" aria-hidden="true" />
          <span aria-live="polite">{{ copied ? '已复制' : '复制' }}</span>
        </QButton>
      </div>
      <dl class="mt-3 grid grid-cols-2 gap-x-6 gap-y-1 text-xs" :class="build ? 'md:grid-cols-3 lg:grid-cols-5' : 'md:grid-cols-4'">
        <div>
          <dt class="text-fg-muted">运行时</dt>
          <dd class="flex flex-wrap items-center gap-x-1.5 font-mono text-fg">
            {{ status?.runtime ?? '—' }}
            <a v-if="build?.commit && build.repository" :href="`https://github.com/${build.repository}/commit/${build.commit}`"
              :title="build.commit" target="_blank" rel="noopener noreferrer" class="text-accent hover:underline">{{ build.commit.slice(0, 7) }}</a>
            <span v-else-if="build?.commit" :title="build.commit">{{ build.commit.slice(0, 7) }}</span>
            <button v-if="build" type="button" class="text-fg-muted hover:text-fg" title="复制版本信息"
              :aria-label="versionCopied ? '已复制版本信息' : '复制版本信息'" @click="copyVersion(versionInfo)">
              <Check v-if="versionCopied" class="qb-pop size-3.5 text-success" /><Copy v-else class="size-3.5" />
            </button>
          </dd>
        </div>
        <div><dt class="text-fg-muted">投影</dt><dd class="truncate font-mono text-fg" :title="status?.projection ?? ''">{{ status?.projection?.slice(7, 19) ?? '静态入口' }}</dd></div>
        <div><dt class="text-fg-muted">快照版本</dt><dd class="font-mono text-fg">{{ status?.snapshot.revision ?? '—' }}</dd></div>
        <div><dt class="text-fg-muted">安全模式</dt><dd class="text-fg">{{ status?.snapshot.safeMode ? '开（插件全部跳过）' : '关' }}</dd></div>
        <div v-if="build" class="col-span-2 md:col-span-1">
          <dt class="text-fg-muted">构建时间</dt>
          <dd class="tabular-nums text-fg">{{ new Date(build.builtAt).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short', hour12: false }) }}</dd>
        </div>
      </dl>
    </QCard>

    <QCard title="最近事件" :description="eventsDescription" flush>
      <template #actions>
        <QButton v-if="live && events.length" size="sm" variant="ghost" :loading="clearing" @click="clear">
          <Trash2 class="size-3.5" aria-hidden="true" />清空
        </QButton>
        <QButton v-if="live" size="sm" @click="stopLive"><span class="qb-pulse size-2 rounded-full bg-success" aria-hidden="true" />停止实时调试</QButton>
        <QButton
          v-else
          size="sm"
          :loading="liveBusy"
          :disabled="status ? !status.bindings.d1 : false"
          :title="status && !status.bindings.d1 ? '实时调试要写 D1，当前没有绑定 D1' : undefined"
          @click="startLive"
        >
          <Radio class="size-3.5" aria-hidden="true" />开始实时调试
        </QButton>
      </template>
      <p v-if="sampledNote" class="border-b border-border px-4 py-2 text-xs text-fg-muted">{{ sampledNote }}</p>
      <template v-if="!live && !logs && logsLoading">
        <QSkeleton :rows="4" label="正在读取 Workers Logs" />
        <p class="border-t border-border px-4 py-2.5 text-xs text-fg-muted">正在读取 Workers Logs：日志查询要扫整个账户的日志，可能要十几秒。</p>
      </template>
      <QEmpty v-else-if="!live && logsHint" :icon="KeyRound" :title="logsHint.title" :description="logsHint.description" />
      <!-- 只有真实 webhook 会写记录，「调试」页的模拟是干跑，不计入这里 -->
      <QEmpty
        v-else-if="!events.length"
        :icon="Inbox"
        title="还没有事件"
        :description="live ? '机器人收到真实消息后会马上出现在这里。' : '机器人收到真实消息后，约 15 秒会出现在这里。调试页的模拟事件不计入。'"
      />
      <EventList v-else :events="events" :show-content="showContent" />
    </QCard>
  </div>
</template>
