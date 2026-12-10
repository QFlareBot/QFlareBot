import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { api } from '../api/client.js'
import type { EventRecord, LogsResult, Status } from '../api/types.js'
import { resetStatus } from '../composables/useStatus.js'
import OverviewPage from './OverviewPage.vue'

const STATUS_FIXTURE: Status = {
  ok: true,
  runtime: '0.9.0',
  projection: null,
  bot: { appId: '102030405', source: 'kv', name: 'TestBot' },
  webhookPath: '/webhook',
  bindings: { kv: true, d1: true, r2: false },
  snapshot: { revision: 1, safeMode: false, logContent: false },
  stats: null,
  plugins: [],
}

const LOGS_FIXTURE = (queriedUntil = Date.now(), queriedSince?: number): LogsResult => ({
  ok: true,
  available: true,
  events: [],
  sampled: false,
  queriedUntil,
  ...(queriedSince !== undefined ? { queriedSince } : {}),
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

let visibilityState: DocumentVisibilityState = 'visible'
const originalVisibilityDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState')

function setVisibility(next: DocumentVisibilityState, dispatch = true) {
  visibilityState = next
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibilityState,
  })
  if (dispatch) document.dispatchEvent(new Event('visibilitychange'))
}

let wrapper: VueWrapper | null = null

async function mountOverview() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: OverviewPage },
      { path: '/settings', component: { template: '<div />' } },
      { path: '/plugins', component: { template: '<div />' } },
    ],
  })
  await router.push('/')
  await router.isReady()

  wrapper = mount(OverviewPage, {
    global: { plugins: [router] },
    attachTo: document.body,
  })
  await flushPromises()
  return wrapper
}

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  resetStatus()
  if (originalVisibilityDesc) Object.defineProperty(document, 'visibilityState', originalVisibilityDesc)
  else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
  visibilityState = 'visible'
  vi.useRealTimers()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('OverviewPage 实时调试与日志轮询竞态回归', () => {
  it('在 loadLive() 在途时停止实时调试，不会启动 livePoller 或 liveRenewPoller', async () => {
    vi.useFakeTimers()
    setVisibility('visible', false)

    const firstLiveLoad = deferred<{ ok: true; events: EventRecord[] }>()
    vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
    vi.spyOn(api, 'logs').mockImplementation(async () => LOGS_FIXTURE(Date.now()))
    const liveSpy = vi.spyOn(api, 'live').mockResolvedValue({ ok: true, until: Date.now() + 60_000 })
    const eventsSpy = vi.spyOn(api, 'events').mockImplementationOnce(() => firstLiveLoad.promise)

    const page = await mountOverview()

    const startBtn = () => page.findAll('button').find((b) => b.text().includes('开始实时调试'))
    const stopBtn = () => page.findAll('button').find((b) => b.text().includes('停止实时调试'))

    // 点击开始实时调试：api.live(true) 完成，live = true，随后停在 loadLive()（api.events 在途）
    await startBtn()!.trigger('click')
    await flushPromises()
    expect(liveSpy).toHaveBeenCalledWith(true)
    expect(eventsSpy).toHaveBeenCalledTimes(1)
    expect(stopBtn()).toBeDefined()

    // 在 loadLive() 返回之前立刻点击「停止实时调试」
    await stopBtn()!.trigger('click')
    await flushPromises()
    expect(liveSpy).toHaveBeenCalledWith(false)
    expect(startBtn()).toBeDefined()
    expect(startBtn()!.attributes('disabled')).toBeUndefined()

    // 迟到的 loadLive() 完成，不得启动后台实时轮询或续期
    firstLiveLoad.resolve({ ok: true, events: [] })
    await flushPromises()

    const liveCallsAfterStop = liveSpy.mock.calls.length
    const eventsCallsAfterStop = eventsSpy.mock.calls.length

    await vi.advanceTimersByTimeAsync(60_000)
    await flushPromises()

    expect(eventsSpy).toHaveBeenCalledTimes(eventsCallsAfterStop)
    expect(liveSpy).toHaveBeenCalledTimes(liveCallsAfterStop)
  })

  it('startLive() 等待 api.live(true) 期间切到后台标签页时，通知后端关闭且不启动后台轮询，回到前台后正常恢复', async () => {
    vi.useFakeTimers()
    setVisibility('visible', false)

    const liveOnReq = deferred<{ ok: true; until: number }>()
    vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
    vi.spyOn(api, 'logs').mockImplementation(async () => LOGS_FIXTURE(Date.now()))
    const liveSpy = vi
      .spyOn(api, 'live')
      .mockImplementationOnce(() => liveOnReq.promise)
      .mockResolvedValue({ ok: true, until: Date.now() + 60_000 })
    const eventsSpy = vi.spyOn(api, 'events').mockResolvedValue({ ok: true, events: [] })

    const page = await mountOverview()

    const startBtn = page.findAll('button').find((b) => b.text().includes('开始实时调试'))!
    await startBtn.trigger('click')
    expect(liveSpy).toHaveBeenCalledTimes(1)
    expect(liveSpy).toHaveBeenLastCalledWith(true)

    // 在 api.live(true) 尚未返回时切到后台标签页
    setVisibility('hidden')

    // 迟到的 api.live(true) 返回后应立即通知后端关闭（keepalive）且不启动任何轮询
    liveOnReq.resolve({ ok: true, until: Date.now() + 60_000 })
    await flushPromises()

    expect(liveSpy).toHaveBeenCalledWith(false, true)
    expect(eventsSpy).toHaveBeenCalledTimes(0)

    const liveCallsWhileHidden = liveSpy.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    await flushPromises()

    expect(eventsSpy).toHaveBeenCalledTimes(0)
    expect(liveSpy).toHaveBeenCalledTimes(liveCallsWhileHidden)

    // 切回前台标签页：自动通过 onVisibility 恢复实时调试与轮询
    setVisibility('visible')
    await flushPromises()

    expect(liveSpy).toHaveBeenLastCalledWith(true)
    expect(eventsSpy).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(3_000)
    await flushPromises()
    expect(eventsSpy).toHaveBeenCalledTimes(2)
  })

  it('startLive() 等待 loadLive() 期间切到后台标签页时，不启动后台轮询', async () => {
    vi.useFakeTimers()
    setVisibility('visible', false)

    const firstLiveLoad = deferred<{ ok: true; events: EventRecord[] }>()
    vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
    vi.spyOn(api, 'logs').mockImplementation(async () => LOGS_FIXTURE(Date.now()))
    const liveSpy = vi.spyOn(api, 'live').mockResolvedValue({ ok: true, until: Date.now() + 60_000 })
    const eventsSpy = vi.spyOn(api, 'events').mockImplementationOnce(() => firstLiveLoad.promise)

    const page = await mountOverview()

    const startBtn = page.findAll('button').find((b) => b.text().includes('开始实时调试'))!
    await startBtn.trigger('click')
    await flushPromises()
    expect(eventsSpy).toHaveBeenCalledTimes(1)

    // loadLive() 在途时切到后台：onVisibility 通知后端关闭
    setVisibility('hidden')
    expect(liveSpy).toHaveBeenLastCalledWith(false, true)

    // loadLive() 完成后不得在后台启动 livePoller / liveRenewPoller
    firstLiveLoad.resolve({ ok: true, events: [] })
    await flushPromises()

    const liveCallsAfterHidden = liveSpy.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    await flushPromises()

    expect(eventsSpy).toHaveBeenCalledTimes(1)
    expect(liveSpy).toHaveBeenCalledTimes(liveCallsAfterHidden)
  })

  it('自动轮询 loadLogs(true) 在途时开关一次实时调试，关闭后会重新启动 logPoller', async () => {
    vi.useFakeTimers()
    setVisibility('visible', false)

    const inflightAutoLogs = deferred<LogsResult>()
    vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
    const logsSpy = vi
      .spyOn(api, 'logs')
      .mockImplementationOnce(async () => LOGS_FIXTURE(Date.now()))
      .mockImplementationOnce(() => inflightAutoLogs.promise)
      .mockImplementation(async (_limit, _before, since) => LOGS_FIXTURE(Date.now(), since))
    vi.spyOn(api, 'live').mockResolvedValue({ ok: true, until: Date.now() + 60_000 })
    vi.spyOn(api, 'events').mockResolvedValue({ ok: true, events: [] })

    const page = await mountOverview()
    expect(logsSpy).toHaveBeenCalledTimes(1)

    // 推进 30 秒触发一次自动轮询 loadLogs(true)，此时请求保持在途（logsLoading = true）
    await vi.advanceTimersByTimeAsync(30_000)
    expect(logsSpy).toHaveBeenCalledTimes(2)

    // 在自动 loadLogs(true) 尚未返回时开启再立刻关闭实时调试
    const startBtn = () => page.findAll('button').find((b) => b.text().includes('开始实时调试'))!
    const stopBtn = () => page.findAll('button').find((b) => b.text().includes('停止实时调试'))!

    await startBtn().trigger('click')
    await flushPromises()
    await stopBtn().trigger('click')
    await flushPromises()

    // 在途的自动日志查询最终返回
    inflightAutoLogs.resolve(LOGS_FIXTURE(Date.now()))
    await flushPromises()
    expect(logsSpy).toHaveBeenCalledTimes(2)

    // 再推进 30 秒：logPoller 必须仍在运行并触发下一次自动查询
    await vi.advanceTimersByTimeAsync(30_000)
    await flushPromises()
    expect(logsSpy).toHaveBeenCalledTimes(3)
  })
})
