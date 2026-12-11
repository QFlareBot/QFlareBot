import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, nextTick, ref } from 'vue'
import { api } from '../../api/client.js'
import type { BuildState } from '../../composables/useBuildState.js'
import { useConfirmHost } from '../../composables/useConfirm.js'
import { useToast } from '../../composables/useToast.js'
import type { PendingChange } from '../../lib/pendingChanges.js'
import ConfirmHost from '../ConfirmHost.vue'
import PendingChangesCard from './PendingChangesCard.vue'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

let hostWrapper: VueWrapper | null = null
let cardWrapper: VueWrapper | null = null

function mockBuild(items: PendingChange[], opts: { building?: boolean; rebuilding?: boolean } = {}) {
  const changes = ref(items)
  const building = ref(opts.building ?? false)
  const rebuilding = ref(opts.rebuilding ?? false)
  const state = {
    changes: computed(() => changes.value),
    building: computed(() => building.value),
    rebuilding,
    rebuild: vi.fn(),
    refreshAll: vi.fn().mockResolvedValue(undefined),
  } as unknown as BuildState
  return { state, building, rebuilding }
}

function mountCard(items: PendingChange[], opts: { building?: boolean; rebuilding?: boolean } = {}) {
  const { state: build, building, rebuilding } = mockBuild(items, opts)
  hostWrapper = mount(ConfirmHost, { attachTo: document.body })
  cardWrapper = mount(PendingChangesCard, { props: { build }, attachTo: document.body })
  return { build, building, rebuilding, card: cardWrapper }
}

afterEach(() => {
  useConfirmHost().settle(null)
  cardWrapper?.unmount()
  hostWrapper?.unmount()
  cardWrapper = null
  hostWrapper = null
  const { toasts, dismiss } = useToast()
  for (const t of [...toasts.value]) dismiss(t.id)
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('PendingChangesCard', () => {
  it('存在待构建改动时展示「待构建的改动」与「开始构建（N 项）」，撤销其中一项传 build: false 不误触发构建', async () => {
    const installItem: PendingChange = {
      key: 'install:foo',
      kind: 'install',
      name: 'foo',
      title: '安装 foo 1.0.0',
      source: 'git:o/foo@aaaaaaa',
      record: { action: 'install', status: 'pending', error: null, ts: 1, buildUuid: null },
      error: null,
      undo: { type: 'remove' },
    }
    const uninstallItem: PendingChange = {
      key: 'uninstall:bar',
      kind: 'uninstall',
      name: 'bar',
      title: '卸载 bar 1.0.0',
      source: 'git:o/bar@bbbbbbb',
      record: { action: 'uninstall', status: 'pending', error: null, ts: 2, buildUuid: null },
      error: null,
      undo: { type: 'reinstall', source: 'git:o/bar@bbbbbbb' },
    }

    const uninstallSpy = vi.spyOn(api, 'uninstallPlugin').mockResolvedValue({
      ok: true,
      removed: { name: 'foo', version: '1.0.0', source: 'git:o/foo@aaaaaaa' },
      build: { skipped: true, reason: '未触发构建' },
      data: { purged: false, hook: 'none' },
    })
    const installSpy = vi.spyOn(api, 'installPlugin').mockResolvedValue({
      ok: true,
      plugin: { name: 'bar', version: '1.0.0', source: 'git:o/bar@bbbbbbb' },
      hash: 'h',
      install: {} as never,
      build: { skipped: true, reason: '未触发构建' },
    })

    const { build, card } = mountCard([installItem, uninstallItem])
    expect(card.text()).toContain('待构建的改动')
    expect(card.text()).toContain('开始构建（2 项）')

    // 撤销待构建的安装项：对话框不承诺触发构建，接口传 { build: false }
    await card.findAll('button').find((b) => b.text() === '卸载')!.trigger('click')
    await flushPromises()
    expect(document.body.textContent).toContain('不会触发构建')
    const confirmRemove = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === '移除')!
    confirmRemove.click()
    await flushPromises()
    expect(uninstallSpy).toHaveBeenCalledWith('foo', { build: false })
    expect(build.refreshAll).toHaveBeenCalledTimes(1)

    // 撤销待构建的卸载项：接口传 { build: false }
    await card.findAll('button').find((b) => b.text() === '撤销卸载')!.trigger('click')
    await flushPromises()
    expect(document.body.textContent).toContain('不会触发构建')
    const confirmUndoUninstall = [...document.body.querySelectorAll('button')].find(
      (b) => b.closest('[role="alertdialog"]') && b.textContent?.trim() === '撤销卸载',
    )!
    confirmUndoUninstall.click()
    await flushPromises()
    expect(installSpy).toHaveBeenCalledWith('git:o/bar@bbbbbbb', { build: false })
  })

  it('混合存在失败项与待构建项时，撤掉失败项也传 build: false，且文案不混淆为「待构建撤回」', async () => {
    const failedUpgrade: PendingChange = {
      key: 'upgrade:broken',
      kind: 'upgrade',
      name: 'broken',
      title: '升级 broken 1.0.0 → 2.0.0',
      source: 'git:o/broken@new',
      record: { action: 'upgrade', status: 'failed', error: 'build failed', ts: 1, buildUuid: 'b-1' },
      error: 'build failed',
      undo: { type: 'reinstall', source: 'git:o/broken@old' },
    }
    const pendingInstall: PendingChange = {
      key: 'install:staged',
      kind: 'install',
      name: 'staged',
      title: '安装 staged 1.0.0',
      source: 'git:o/staged@aaa',
      record: { action: 'install', status: 'pending', error: null, ts: 2, buildUuid: null },
      error: null,
      undo: { type: 'remove' },
    }
    const installSpy = vi.spyOn(api, 'installPlugin').mockResolvedValue({
      ok: true,
      plugin: { name: 'broken', version: '1.0.0', source: 'git:o/broken@old' },
      hash: 'h',
      install: {} as never,
      build: { skipped: true, reason: '未触发构建' },
    })

    const { card } = mountCard([failedUpgrade, pendingInstall])
    expect(card.text()).toContain('未上线的改动')
    expect(card.text()).toContain('重新构建')

    await card.findAll('button').find((b) => b.text() === '撤销升级')!.trigger('click')
    await flushPromises()
    expect(document.body.textContent).toContain('暂不触发构建')
    expect(document.body.textContent).not.toContain('只从待构建清单撤回')
    const confirmRevert = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === '改回去')!
    confirmRevert.click()
    await flushPromises()
    expect(installSpy).toHaveBeenCalledWith('git:o/broken@old', { build: false })
  })

  it('仅有失败项（无待构建项）时撤销不传 build: false，且撤销中与构建中互相禁用按钮', async () => {
    const failedUpgrade: PendingChange = {
      key: 'upgrade:broken',
      kind: 'upgrade',
      name: 'broken',
      title: '升级 broken 1.0.0 → 2.0.0',
      source: 'git:o/broken@new',
      record: { action: 'upgrade', status: 'failed', error: 'build failed', ts: 1, buildUuid: 'b-1' },
      error: 'build failed',
      undo: { type: 'reinstall', source: 'git:o/broken@old' },
    }
    const gate = deferred<Awaited<ReturnType<typeof api.installPlugin>>>()
    const installSpy = vi.spyOn(api, 'installPlugin').mockReturnValueOnce(gate.promise)

    const { rebuilding, card } = mountCard([failedUpgrade])
    const rebuildBtn = () => card.findAll('button').find((b) => b.text() === '重新构建')!
    const undoBtn = () => card.findAll('button').find((b) => b.text() === '撤销升级')!

    // 构建请求在途时禁用行内撤销按钮
    rebuilding.value = true
    await nextTick()
    expect((undoBtn().element as HTMLButtonElement).disabled).toBe(true)
    rebuilding.value = false
    await nextTick()

    // 撤销请求在途时禁用顶部「重新构建」按钮，且接口不传 build: false
    await undoBtn().trigger('click')
    await flushPromises()
    expect(document.body.textContent).toContain('触发一次构建')
    const confirmRevert = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === '改回去')!
    confirmRevert.click()
    await flushPromises()

    expect(installSpy).toHaveBeenCalledWith('git:o/broken@old', {})
    expect((rebuildBtn().element as HTMLButtonElement).disabled).toBe(true)

    gate.resolve({
      ok: true,
      plugin: { name: 'broken', version: '1.0.0', source: 'git:o/broken@old' },
      hash: 'h',
      install: {} as never,
      build: { buildUuid: 'b-2' },
    })
    await flushPromises()
    expect((rebuildBtn().element as HTMLButtonElement).disabled).toBe(false)
  })

  it('健康构建中不展示失败文案；构建中叠加新暂存项时主按钮计数仅统计待构建项', () => {
    const buildingItem: PendingChange = {
      key: 'install:a',
      kind: 'install',
      name: 'a',
      title: '安装 a 1.0.0',
      source: 'git:o/a@111',
      record: { action: 'install', status: 'building', error: null, ts: 1, buildUuid: 'b-1' },
      error: null,
      undo: { type: 'remove' },
    }
    const { card } = mountCard([buildingItem], { building: true })
    expect(card.text()).toContain('构建正在进行中，完成后以上改动会自动上线')
    expect(card.text()).not.toContain('构建失败时线上保持')

    cardWrapper?.unmount()
    hostWrapper?.unmount()

    const pendingItem: PendingChange = {
      key: 'install:b',
      kind: 'install',
      name: 'b',
      title: '安装 b 1.0.0',
      source: 'git:o/b@222',
      record: { action: 'install', status: 'pending', error: null, ts: 2, buildUuid: null },
      error: null,
      undo: { type: 'remove' },
    }
    const mixed = mountCard([buildingItem, pendingItem], { building: true })
    expect(mixed.card.text()).toContain('开始构建（1 项）')
  })
})
