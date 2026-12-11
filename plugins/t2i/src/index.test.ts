import { createMockContext } from '@qqbot/sdk/testing'
import type { PluginContext, PluginServiceTool } from '@qqbot/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import plugin, { type PluginConfig } from './index.js'
import { DEFAULT_TIMEOUT_MS, MAX_IMAGE_BYTES, T2I, type T2IRenderOptions } from './t2i.js'

const CONFIG = plugin.defaultConfig! as PluginConfig

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('T2I Class', () => {
  const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])
  const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  const mockFetchOnce = (bytes: Uint8Array = JPEG_BYTES, contentType = 'image/jpeg') =>
    vi.fn().mockImplementation(async () => new Response(bytes.slice(), { status: 200, headers: { 'content-type': contentType } }))

  it('renderBase64 返回 base64 与归一化后的 contentType，并透传 viewport 参数', async () => {
    const fetchMock = mockFetchOnce(JPEG_BYTES, 'image/jpeg')
    vi.stubGlobal('fetch', fetchMock)

    const { base64, contentType, byteSize } = await new T2I({ url: 'https://t2i.example.com', timeoutMs: 5000 }).renderBase64(
      '<p>hi</p>',
      { width: 100, height: 100 },
    )
    expect(byteSize).toBe(JPEG_BYTES.byteLength)
    expect(contentType).toBe('image/jpeg')
    expect(base64).toBe(btoa(String.fromCharCode(...JPEG_BYTES)))
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(init.body as string).options.viewport).toEqual({ width: 100, height: 100 })

    vi.stubGlobal('fetch', mockFetchOnce(PNG_BYTES, 'IMAGE/PNG; charset=binary'))
    const normalized = await new T2I({ url: 'https://t2i.example.com' }).render('<p>hi</p>', { type: 'png' })
    expect(normalized).toMatchObject({ contentType: 'image/png', byteSize: PNG_BYTES.byteLength })
  })

  it.each([
    ['text/html; charset=utf-8', `<!doctype html><html><body>Space is sleeping ${'x'.repeat(500)}</body></html>`, 'text/html', 'Space is sleeping'],
    ['application/json', JSON.stringify({ code: 500, message: 'browser crashed' }), 'application/json', 'browser crashed'],
    [null, 'unexpected plain body', 'unknown', 'unexpected plain body'],
  ])('render 和 ping 拒绝 HTTP 200 的非图片响应 (%s) 并截断诊断片段', async (headerType, body, expectedType, snippet) => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => {
        const res = new Response(body, { status: 200, headers: headerType ? { 'content-type': headerType } : {} })
        if (!headerType) res.headers.delete('content-type')
        return res
      }),
    )

    const t2i = new T2I({ url: 'https://t2i.example.com' })
    const err = await t2i.render('<p>hi</p>').catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain(expectedType)
    expect((err as Error).message).toContain(snippet)
    expect((err as Error).message.length).toBeLessThan(400)

    const pingRes = await t2i.ping()
    expect(pingRes).toMatchObject({ ok: false, latencyMs: 0 })
    expect(pingRes.error).toContain(expectedType)
  })

  it('响应头 content-length 超过上限时立即拒绝并取消流', async () => {
    const cancelSpy = vi.fn()
    const stream = new ReadableStream<Uint8Array>({ pull() {}, cancel: cancelSpy })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(stream, { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(MAX_IMAGE_BYTES + 1) } }),
      ),
    )

    await expect(new T2I({ url: 'https://t2i.example.com' }).render('<p>big</p>')).rejects.toThrow(String(MAX_IMAGE_BYTES))
    expect(cancelSpy).toHaveBeenCalledTimes(1)
  })

  it('流式响应体累计字节超过上限时中止读取并取消流', async () => {
    const cancelSpy = vi.fn()
    let emitted = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        emitted += 1
        controller.enqueue(new Uint8Array(2 * 1024 * 1024))
      },
      cancel: cancelSpy,
    })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(stream, { status: 200, headers: { 'content-type': 'image/png' } })))

    await expect(new T2I({ url: 'https://t2i.example.com' }).renderBase64('<p>huge</p>')).rejects.toThrow(String(MAX_IMAGE_BYTES))
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(emitted).toBeLessThanOrEqual(7)
  })

  it('超时触发后即便流读取抛出 TypeError（workerd 行为），也归类为渲染超时', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: unknown, init?: RequestInit) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener('abort', () => controller.error(new TypeError('Network connection lost')), { once: true })
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'image/png' } })
      }),
    )

    await expect(new T2I({ url: 'https://t2i.example.com' }).render('<p>slow</p>', { timeoutMs: 20 })).rejects.toThrow('20ms')
  })

  it('传入已取消的 AbortSignal 时直接拒绝且不触发 fetch', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()
    controller.abort()

    await expect(new T2I({ url: 'https://t2i.example.com' }).renderBase64('<p>hi</p>', { signal: controller.signal })).rejects.toThrow()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('renderBase64 将进行中的 AbortSignal 传递到 fetch 并在取消时中止', async () => {
    let started: () => void = () => {}
    const ready = new Promise<void>((resolve) => { started = resolve })
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      started()
      return new Promise<Response>((_res, reject) =>
        init!.signal!.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true }),
      )
    })
    vi.stubGlobal('fetch', fetchMock)

    const controller = new AbortController()
    const render = new T2I({ url: 'https://t2i.example.com' }).renderBase64('<p>hi</p>', { signal: controller.signal })
    await ready
    const assertion = expect(render).rejects.toThrow()
    controller.abort()
    await assertion
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  })

  it('renderUrl 让服务端存图并拼出图片地址，缺少 id 时抛出服务错误', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ code: 0, message: 'success', data: { id: 'data/rendered_1_abc.jpeg' } }))
    vi.stubGlobal('fetch', fetchMock)

    const { url } = await new T2I({ url: 'https://t2i.example.com/' }).renderUrl('<p>hi</p>')
    expect(url).toBe('https://t2i.example.com/text2img/data/rendered_1_abc.jpeg')
    expect(JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string).json).toBe(true)

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ code: 1, message: 'template error' })))
    await expect(new T2I({ url: 'https://t2i.example.com' }).renderUrl('<p>hi</p>')).rejects.toThrow('template error')
  })
})

describe('t2i Tools', () => {
  it('tools.render mapInput 强制 type: png、受 deadline 约束并回退非法超时配置', async () => {
    const renderTool = plugin.tools!.render as PluginServiceTool<PluginConfig>
    const controller = new AbortController()
    const baseCall = {
      input: { html: '<p>card</p>', width: 600, height: 800 },
      actor: { userId: 'u1', scene: 'group' as const, targetId: 'g1', memberRole: 'member' as const, isBotAdmin: false },
      caller: { plugin: 'ai', botId: 'bot1' },
      callId: 'c1',
      idempotencyKey: 'k1',
      signal: controller.signal,
    }

    const normalCtx = createMockContext(plugin, { config: { ...CONFIG, t2i_timeout: 20_000 } })
    const [html, opts] = (await renderTool.mapInput!({ ...baseCall, ctx: normalCtx, deadline: Date.now() + 12_000 })) as [string, T2IRenderOptions]
    expect(html).toBe('<p>card</p>')
    expect(opts).toMatchObject({ type: 'png', width: 600, height: 800, signal: controller.signal })
    expect(opts.timeoutMs).toBeGreaterThan(0)
    expect(opts.timeoutMs).toBeLessThanOrEqual(12_000)

    const brokenCtx = createMockContext(plugin, { config: { ...CONFIG, t2i_timeout: Number.NaN } })
    const [, fallback] = (await renderTool.mapInput!({ ...baseCall, ctx: brokenCtx, deadline: Date.now() + 60_000 })) as [string, T2IRenderOptions]
    expect(fallback).toMatchObject({ type: 'png', timeoutMs: DEFAULT_TIMEOUT_MS })
  })
})

describe('Plugin Page API', () => {
  const postRender = (body: string, ctx: PluginContext<PluginConfig> = createMockContext(plugin)) => {
    const route = plugin.routes!.find((r) => r.path === '/api/render' && r.method === 'POST')!
    return route.handler({
      ctx,
      request: new Request('https://bot.test/api/render', { method: 'POST', headers: { 'content-type': 'application/json' }, body }),
      params: {},
      authenticated: true,
    }) as Promise<Response>
  }

  it('/api/render 成功返回 base64、contentType 与耗时', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(new Uint8Array([0x01, 0x02, 0x03]), { status: 200, headers: { 'content-type': 'image/png; charset=binary' } }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = await postRender(JSON.stringify({ html: '<p>hi</p>', width: 800, height: 1200 }))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; contentType: string; byteSize: number; latencyMs: number }
    expect(body).toMatchObject({ ok: true, contentType: 'image/png', byteSize: 3 })
    expect(typeof body.latencyMs).toBe('number')
    expect(JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string).options.viewport).toEqual({ width: 800, height: 1200 })
  })

  it('/api/render 拒绝非法请求体与越界参数并返回 400', async () => {
    const badPayloads = [
      '{invalid json',
      '[]',
      JSON.stringify({ html: '   ' }),
      JSON.stringify({ html: 'a'.repeat(50_001) }),
      JSON.stringify({ html: '<p>ok</p>', width: 99 }),
      JSON.stringify({ html: '<p>ok</p>', width: 480.5 }),
      JSON.stringify({ html: '<p>ok</p>', height: '640' }),
    ]
    for (const payload of badPayloads) {
      const res = await postRender(payload)
      expect(res.status, `payload should fail with 400: ${payload.slice(0, 60)}`).toBe(400)
      expect((await res.json()) as { ok: boolean }).toMatchObject({ ok: false })
    }
  })

  it('/api/render 渲染失败返回 502', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('node down')))
    const failed = await postRender(JSON.stringify({ html: '<p>hi</p>' }))
    expect(failed.status).toBe(502)
    expect(((await failed.json()) as { error: string }).error).toContain('node down')
  })
})
