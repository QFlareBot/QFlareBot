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
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

let visibilityState: DocumentVisibilityState = 'visible'
const originalVisibilityDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState')

function setVisibility(next: DocumentVisibilityState, dispatch = true) {
  visibilityState = next
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibilityState })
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
  wrapper = mount(OverviewPage, { global: { plugins: [router] }, attachTo: document.body })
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

describe('OverviewPage 框架版本', () => {
  it('链接到实际构建仓库，复制完整提交和投影，不带机器人信息', async () => {
    const frameworkBuild = { commit: 'abc1234'.padEnd(40, '0'), repository: 'user/bot-test', builtAt: 123 }
    vi.spyOn(api, 'status').mockResolvedValue({ ...STATUS_FIXTURE, frameworkBuild, projection: 'sha256-abc' })
    vi.spyOn(api, 'logs').mockResolvedValue(LOGS_FIXTURE())
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    try {
      const page = await mountOverview()
      const link = page.get('a[href*="/commit/"]')
      expect(link.attributes('href')).toBe(`https://github.com/user/bot-test/commit/${frameworkBuild.commit}`)
      expect(link.text()).toBe('abc1234')
      await page.get('button[title="复制版本信息"]').trigger('click')
      expect(writeText).toHaveBeenCalledWith(`QFlareBot v0.9.0\nuser/bot-test\n${frameworkBuild.commit}\n1970-01-01T00:00:00.123Z\nsha256-abc`)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('兼容没有构建信息的旧版状态接口', async () => {
    vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
    vi.spyOn(api, 'logs').mockResolvedValue(LOGS_FIXTURE())
    const page = await mountOverview()
    expect(page.text()).toContain(STATUS_FIXTURE.runtime)
    expect(page.text()).not.toContain('构建时间')
    expect(page.find('a[href*="/commit/"]').exists()).toBe(false)
  })
})

describe('OverviewPage 实时调试与日志轮询竞态', () => {
  it('loadLive() 在途时停止或切到后台，迟到响应不会启动后台轮询', async () => {
    vi.useFakeTimers()
    setVisibility('visible', false)

    const firstLive = deferred<{ ok: true; events: EventRecord[] }>()
    const secondLive = deferred<{ ok: true; events: EventRecord[] }>()
    vi.spyOn(api, 'status').mockResolvedValue(STATUS_FIXTURE)
    vi.spyOn(api, 'logs').mockImplementation(async () => LOGS_FIXTURE(Date.now()))
    const liveSpy = vi.spyOn(api, 'live').mockResolvedValue({ ok: true, until: Date.now() + 60_000 })
    const eventsSpy = vi
      .spyOn(api, 'events')
      .mockImplementationOnce(() => firstLive.promise)
      .mockImplementationOnce(() => secondLive.promise)

    const page = await mountOverview()
    const startBtn = () => page.findAll('button').find((b) => b.text().includes('开始实时调试'))!
    const stopBtn = () => page.findAll('button').find((b) => b.text().includes('停止实时调试'))!

    // 场景 1：loadLive 在途时手动停止
    await startBtn().trigger('click')
    await flushPromises()
    await stopBtn().trigger('click')
    await flushPromises()
    firstLive.resolve({ ok: true, events: [] })
    await flushPromises()

    const liveAfterStop = liveSpy.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(eventsSpy).toHaveBeenCalledTimes(1)
    expect(liveSpy).toHaveBeenCalledTimes(liveAfterStop)

    // 场景 2：loadLive 在途时切到后台标签页
    await startBtn().trigger('click')
    await flushPromises()
    setVisibility('hidden')
    expect(liveSpy).toHaveBeenLastCalledWith(false, true)
    secondLive.resolve({ ok: true, events: [] })
    await flushPromises()

    const liveAfterHide = liveSpy.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(eventsSpy).toHaveBeenCalledTimes(2)
    expect(liveSpy).toHaveBeenCalledTimes(liveAfterHide)
  })

  it('api.live(true) 在途时切到后台会通知关闭并禁止轮询，回到前台后自动恢复', async () => {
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
    await page.findAll('button').find((b) => b.text().includes('开始实时调试'))!.trigger('click')
    setVisibility('hidden')

    liveOnReq.resolve({ ok: true, until: Date.now() + 60_000 })
    await flushPromises()
    expect(liveSpy).toHaveBeenCalledWith(false, true)
    expect(eventsSpy).toHaveBeenCalledTimes(0)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(eventsSpy).toHaveBeenCalledTimes(0)

    setVisibility('visible')
    await flushPromises()
    expect(liveSpy).toHaveBeenLastCalledWith(true)
    expect(eventsSpy).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(3_000)
    await flushPromises()
    expect(eventsSpy).toHaveBeenCalledTimes(2)
  })

  it('自动轮询 loadLogs 在途时开关一次实时调试，关闭后会重新启动 logPoller', async () => {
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
    await vi.advanceTimersByTimeAsync(30_000)
    expect(logsSpy).toHaveBeenCalledTimes(2)

    await page.findAll('button').find((b) => b.text().includes('开始实时调试'))!.trigger('click')
    await flushPromises()
    await page.findAll('button').find((b) => b.text().includes('停止实时调试'))!.trigger('click')
    await flushPromises()

    inflightAutoLogs.resolve(LOGS_FIXTURE(Date.now()))
    await flushPromises()
    await vi.advanceTimersByTimeAsync(30_000)
    await flushPromises()
    expect(logsSpy).toHaveBeenCalledTimes(3)
  })
})
