import { computed, ref } from 'vue'
import { api } from '../api/client.js'
import type { PluginInfo, Status } from '../api/types.js'
import { usePoller } from './usePoller.js'

const VISIBILITY_COOLDOWN_MS = 5000

const status = ref<Status | null>(null)
const error = ref<string | null>(null)
const loading = ref(false)
const updatedAt = ref(0)
let inflight: Promise<void> | null = null
let queued: { gen: number; promise: Promise<void>; resolve: () => void } | null = null
let generation = 0

/** 登出或 401 时清掉全局快照，防止重新登录前短时间内闪现旧会话数据或在途请求回写 */
export function resetStatus(): void {
  generation += 1
  status.value = null
  error.value = null
  loading.value = false
  updatedAt.value = 0
  inflight = null
  if (queued) {
    const q = queued
    queued = null
    q.resolve()
  }
}

function runFetch(): Promise<void> {
  const myGen = generation
  loading.value = true
  let req!: Promise<void>
  req = api
    .status()
    .then((s) => {
      if (myGen !== generation) return
      status.value = s
      error.value = null
      updatedAt.value = Date.now()
    })
    .catch((e: Error) => {
      if (myGen !== generation) return
      error.value = e.message
    })
    .finally(() => {
      if (inflight !== req) return
      if (queued && queued.gen === generation) {
        const q = queued
        queued = null
        // 同步交接 inflight，既确保写操作后的刷新不被在途旧请求吞掉，也不留并发空窗
        void runFetch().then(q.resolve)
      } else {
        inflight = null
        loading.value = false
      }
    })
  inflight = req
  return req
}

function refresh(): Promise<void> {
  if (!inflight) return runFetch()
  if (queued) return queued.promise
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  queued = { gen: generation, promise, resolve }
  return promise
}

/**
 * 全局共享的状态快照；页面按需开启轮询。轮询时切回页面（换回标签页、窗口从最小化恢复）立刻刷新一次，
 * 所以间隔可以放长：状态只在有人操作时才变，面板自己的操作本来就会刷新
 */
export function useStatus(options: { pollMs?: number } = {}) {
  if (options.pollMs) {
    usePoller(refresh, {
      intervalMs: options.pollMs,
      pauseWhenHidden: true,
      onVisible: () => Date.now() - updatedAt.value > VISIBILITY_COOLDOWN_MS,
    }).start()
  }
  if (!status.value && !inflight) void refresh()

  return {
    status,
    error,
    loading,
    updatedAt,
    refresh,
    plugins: computed<PluginInfo[]>(() => status.value?.plugins ?? []),
    pluginByName: (name: string) => status.value?.plugins.find((p) => p.name === name),
    patchLocal(name: string, patch: Partial<PluginInfo>) {
      const p = status.value?.plugins.find((x) => x.name === name)
      if (p) Object.assign(p, patch)
    },
  }
}
