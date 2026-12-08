import { createMockContext } from '@qqbot/sdk/testing'
import type { PluginContext, PluginServiceTool } from '@qqbot/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import plugin, { type PluginConfig } from './index.js'
import { PAGE_HTML } from './page.js'
import { DEFAULT_TIMEOUT_MS, MAX_IMAGE_BYTES, T2I, type T2IRenderOptions } from './t2i.js'

const CONFIG = plugin.defaultConfig! as PluginConfig

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('T2I Class', () => {
  const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46])
  const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  function mockFetchOnce(
    bytes: Uint8Array = JPEG_BYTES,
    contentType = 'image/jpeg',
    extraHeaders?: Record<string, string>,
  ): ReturnType<typeof vi.fn> {
    const headers = new Headers({ 'content-type': contentType, ...extraHeaders })
    return vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers,
      arrayBuffer: async () => bytes.slice().buffer,
    })
  }

  it('endpoint 由配置的 URL 拼接并去掉尾部斜杠', () => {
    expect(new T2I({ url: 'https://t2i.example.com/' }).endpoint).toBe('https://t2i.example.com/text2img/generate')
    expect(new T2I({ url: '' }).endpoint).toContain('clown145-astrbot-t2i-service.hf.space')
  })

  it('renderBase64 返回可直接回复的 base64 与 contentType', async () => {
    const fetchMock = mockFetchOnce(JPEG_BYTES, 'image/jpeg')
    vi.stubGlobal('fetch', fetchMock)

    const t2i = new T2I({ url: 'https://t2i.example.com', timeoutMs: 5000 })
    const { base64, contentType, byteSize } = await t2i.renderBase64('<p>hi</p>', { width: 100, height: 100 })

    expect(byteSize).toBe(JPEG_BYTES.byteLength)
    expect(contentType).toBe('image/jpeg')
    expect(base64).toBe(btoa(String.fromCharCode(...JPEG_BYTES)))
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    const body = JSON.parse(init.body as string)
    expect(body.options.viewport).toEqual({ width: 100, height: 100 })
  })

  it('render 归一化带参数的 image/* content-type', async () => {
    vi.stubGlobal('fetch', mockFetchOnce(PNG_BYTES, 'IMAGE/PNG; charset=binary'))

    const result = await new T2I({ url: 'https://t2i.example.com' }).render('<p>hi</p>', { type: 'png' })
    expect(result.contentType).toBe('image/png')
    expect(result.byteSize).toBe(PNG_BYTES.byteLength)
  })

  it('render 和 ping 拒绝 HTTP 200 的 text/html 非图片响应（如休眠页）', async () => {
    const longHtml = `<!doctype html><html><body>Space is sleeping ${'x'.repeat(500)}</body></html>`
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(
        async () => new Response(longHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }),
      ),
    )

    const t2i = new T2I({ url: 'https://t2i.example.com' })
    await expect(t2i.render('<p>hi</p>')).rejects.toThrow(/T2I 服务返回了非图片响应 \(text\/html\): .*Space is sleeping/)

    const pingRes = await t2i.ping()
    expect(pingRes.ok).toBe(false)
    expect(pingRes.latencyMs).toBe(0)
    expect(pingRes.error).toContain('非图片响应 (text/html)')
    // 诊断片段应被截断在 300 字符左右，不会整页塞进报错
    expect(pingRes.error!.length).toBeLessThan(400)
  })

  it('render 和 ping 拒绝 HTTP 200 的 application/json 错误响应', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(
        async () =>
          new Response(JSON.stringify({ code: 500, message: 'browser crashed' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    )

    const t2i = new T2I({ url: 'https://t2i.example.com' })
    await expect(t2i.render('<p>hi</p>')).rejects.toThrow(/T2I 服务返回了非图片响应 \(application\/json\): .*browser crashed/)

    const pingRes = await t2i.ping()
    expect(pingRes.ok).toBe(false)
    expect(pingRes.error).toContain('application/json')
  })

  it('render 拒绝缺失 content-type 的 HTTP 200 响应', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => 'unexpected plain body',
      }),
    )

    await expect(new T2I({ url: 'https://t2i.example.com' }).render('<p>hi</p>')).rejects.toThrow(
      'T2I 服务返回了非图片响应 (unknown)',
    )
  })

  it('响应头 content-length 超过上限时立即拒绝并取消流', async () => {
    const cancelSpy = vi.fn()
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        // 不应被继续拉取
      },
      cancel: cancelSpy,
    })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(stream, {
          status: 200,
          headers: {
            'content-type': 'image/png',
            'content-length': String(MAX_IMAGE_BYTES + 1),
          },
        }),
      ),
    )

    await expect(new T2I({ url: 'https://t2i.example.com' }).render('<p>big</p>')).rejects.toThrow('图片过大')
    expect(cancelSpy).toHaveBeenCalledTimes(1)
  })

  it('流式响应体累计字节超过上限时中止读取并取消流', async () => {
    const cancelSpy = vi.fn()
    const chunkSize = 2 * 1024 * 1024 // 2 MiB
    let emitted = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        emitted += 1
        controller.enqueue(new Uint8Array(chunkSize))
      },
      cancel: cancelSpy,
    })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
      ),
    )

    await expect(new T2I({ url: 'https://t2i.example.com' }).renderBase64('<p>huge</p>')).rejects.toThrow('图片过大')
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    // 10 MiB 上限，每块 2 MiB：第 6 块（12 MiB）即触发中止并取消流（允许 ReadableStream 默认 highWaterMark=1 预拉 1 块）
    expect(emitted).toBeLessThanOrEqual(7)
  })

  it('NaN / 0 / 负数 / Infinity 超时会回退到默认超时，不会立即 0ms 中止', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    vi.stubGlobal('fetch', mockFetchOnce(JPEG_BYTES, 'image/jpeg'))

    const t2i = new T2I({ url: 'https://t2i.example.com', timeoutMs: 7500 })
    for (const badTimeout of [Number.NaN, 0, -100, Number.POSITIVE_INFINITY]) {
      setTimeoutSpy.mockClear()
      vi.stubGlobal('fetch', mockFetchOnce(JPEG_BYTES, 'image/jpeg'))
      const res = await t2i.renderBase64('<p>hi</p>', { timeoutMs: badTimeout })
      expect(res.byteSize).toBe(JPEG_BYTES.byteLength)
      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 7500)
    }

    // 构造函数传入非法 timeoutMs 时回退到 DEFAULT_TIMEOUT_MS
    setTimeoutSpy.mockClear()
    vi.stubGlobal('fetch', mockFetchOnce(JPEG_BYTES, 'image/jpeg'))
    const defaultT2i = new T2I({ url: 'https://t2i.example.com', timeoutMs: Number.NaN })
    await defaultT2i.renderBase64('<p>hi</p>')
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), DEFAULT_TIMEOUT_MS)
  })

  it('超时触发后即便流读取抛出 TypeError（workerd 行为），也归类为渲染超时', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: unknown, init?: RequestInit) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener(
              'abort',
              () => controller.error(new TypeError('Network connection lost')),
              { once: true },
            )
          },
        })
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        })
      }),
    )

    const t2i = new T2I({ url: 'https://t2i.example.com' })
    await expect(t2i.render('<p>slow</p>', { timeoutMs: 20 })).rejects.toThrow('T2I 渲染超时 (20ms)')
  })

  it('传入已取消的 AbortSignal 时直接抛出已取消且不触发 fetch', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const controller = new AbortController()
    controller.abort()

    await expect(
      new T2I({ url: 'https://t2i.example.com' }).renderBase64('<p>hi</p>', { signal: controller.signal }),
    ).rejects.toThrow('T2I 渲染已取消')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('renderUrl 让服务端存图，只拼出图片地址', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ code: 0, message: 'success', data: { id: 'data/rendered_1_abc.jpeg' } }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const { url } = await new T2I({ url: 'https://t2i.example.com/' }).renderUrl('<p>hi</p>')

    expect(url).toBe('https://t2i.example.com/text2img/data/rendered_1_abc.jpeg')
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(init.body as string).json).toBe(true)
  })

  it('renderUrl 没拿到 id 时报错并带上服务的说明', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ code: 1, message: 'template error' }) }),
    )
    await expect(new T2I({ url: 'https://t2i.example.com' }).renderUrl('<p>hi</p>')).rejects.toThrow('template error')
  })

  it('ping 成功返回耗时，失败返回错误信息', async () => {
    vi.stubGlobal('fetch', mockFetchOnce(PNG_BYTES, 'image/png'))
    const ok = await new T2I({ url: 'https://t2i.example.com' }).ping()
    expect(ok.ok).toBe(true)
    expect(ok.latencyMs).toBeGreaterThanOrEqual(0)

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('boom')))
    const bad = await new T2I({ url: 'https://t2i.example.com' }).ping()
    expect(bad.ok).toBe(false)
    expect(bad.error).toContain('boom')
  })
})

describe('配置', () => {
  it('超时上限 30000ms：事件处理总共只有 30 秒，再长也会被平台掐断', () => {
    const timeout = (plugin.configSchema as { properties: Record<string, { default: number; minimum: number; maximum: number }> })
      .properties.t2i_timeout!
    expect(timeout.maximum).toBe(30000)
    expect(timeout.default).toBeLessThanOrEqual(timeout.maximum)
    expect(CONFIG.t2i_timeout).toBeLessThanOrEqual(timeout.maximum)
  })
})

describe('t2i Service & Tools', () => {
  it('向其他插件导出 t2i 服务，实例绑定面板配置', () => {
    expect(Object.keys(plugin.services ?? {})).toContain('t2i')
    const ctx = createMockContext(plugin, {
      config: { ...CONFIG, t2i_url: 'https://my-t2i.example.com' },
    })
    const svc = plugin.services!.t2i!(ctx)
    expect(svc).toBeInstanceOf(T2I)
    expect((svc as T2I).endpoint).toBe('https://my-t2i.example.com/text2img/generate')
  })

  it('tools.render 传入 type: png 并清洗非法 t2i_timeout 配置', async () => {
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

    // 正常配置：type 为 png 且 timeoutMs 受 deadline 约束
    const normalCtx = createMockContext(plugin, { config: { ...CONFIG, t2i_timeout: 20_000 } })
    const [html, opts] = (await renderTool.mapInput!({
      ...baseCall,
      ctx: normalCtx,
      deadline: Date.now() + 12_000,
    })) as [string, T2IRenderOptions]

    expect(html).toBe('<p>card</p>')
    expect(opts.type).toBe('png')
    expect(opts.width).toBe(600)
    expect(opts.height).toBe(800)
    expect(opts.signal).toBe(controller.signal)
    expect(Number.isFinite(opts.timeoutMs)).toBe(true)
    expect(opts.timeoutMs!).toBeGreaterThan(0)
    expect(opts.timeoutMs!).toBeLessThanOrEqual(12_000)

    // 异常配置（undefined / NaN / 0）：回退到 25000，不产生 NaN
    for (const badConfigTimeout of [undefined, Number.NaN, 0, -5] as unknown as number[]) {
      const brokenCtx = createMockContext(plugin, {
        config: { ...CONFIG, t2i_timeout: badConfigTimeout },
      })
      const [, sanitizedOpts] = (await renderTool.mapInput!({
        ...baseCall,
        ctx: brokenCtx,
        deadline: Date.now() + 60_000,
      })) as [string, { type?: string; timeoutMs?: number }]

      expect(sanitizedOpts.type).toBe('png')
      expect(sanitizedOpts.timeoutMs).toBe(DEFAULT_TIMEOUT_MS)
    }

    // 实际调用 renderBase64 时发送 options.type = 'png'
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const svc = plugin.services!.t2i!(normalCtx) as T2I
    await svc.renderBase64(html, opts)
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(init.body as string).options.type).toBe('png')
  })
})

describe('Plugin Page API', () => {
  function callRoute(path: string, method = 'GET', init?: RequestInit) {
    const route = plugin.routes!.find((r) => r.path === path && r.method === method)!
    return (ctx: PluginContext<PluginConfig>) =>
      route.handler({
        ctx,
        request: new Request(`https://bot.test${path}`, { method, ...init }),
        params: {},
        authenticated: true,
      })
  }

  it('/api/config 返回端点与超时', async () => {
    const res = (await callRoute('/api/config')(createMockContext(plugin))) as Response
    const body = (await res.json()) as Record<string, unknown>
    expect(body.endpoint).toBe('https://clown145-astrbot-t2i-service.hf.space/text2img/generate')
    expect(body.timeoutMs).toBe(25000)
  })

  it('/api/render 成功返回 base64、contentType 与耗时', async () => {
    const PNG_BYTES = new Uint8Array([0x01, 0x02, 0x03])
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(PNG_BYTES, {
        status: 200,
        headers: { 'content-type': 'image/png; charset=binary' },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = (await callRoute('/api/render', 'POST', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ html: '<p>hi</p>', width: 800, height: 1200 }),
    })(createMockContext(plugin))) as Response

    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      ok: boolean
      base64: string
      contentType: string
      byteSize: number
      latencyMs: number
    }
    expect(body.ok).toBe(true)
    expect(body.contentType).toBe('image/png')
    expect(body.byteSize).toBe(3)
    expect(typeof body.latencyMs).toBe('number')
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(init.body as string).options.viewport).toEqual({ width: 800, height: 1200 })
  })

  it('/api/render 拒绝非法请求体、非字符串/超长 html 与非法宽高并返回 400', async () => {
    const badPayloads: string[] = [
      '{invalid json',
      'null',
      '[]',
      '"hello"',
      '123',
      JSON.stringify({}),
      JSON.stringify({ html: '   ' }),
      JSON.stringify({ html: 123 }),
      JSON.stringify({ html: { a: 1 } }),
      JSON.stringify({ html: 'a'.repeat(50_001) }),
      JSON.stringify({ html: '<p>ok</p>', width: 0 }),
      JSON.stringify({ html: '<p>ok</p>', width: -100 }),
      JSON.stringify({ html: '<p>ok</p>', width: 99 }),
      JSON.stringify({ html: '<p>ok</p>', width: 2561 }),
      JSON.stringify({ html: '<p>ok</p>', width: 480.5 }),
      JSON.stringify({ html: '<p>ok</p>', width: '480' }),
      JSON.stringify({ html: '<p>ok</p>', width: null }),
      JSON.stringify({ html: '<p>ok</p>', height: 0 }),
      JSON.stringify({ html: '<p>ok</p>', height: 99 }),
      JSON.stringify({ html: '<p>ok</p>', height: 4097 }),
      JSON.stringify({ html: '<p>ok</p>', height: 640.2 }),
      JSON.stringify({ html: '<p>ok</p>', height: '640' }),
    ]

    for (const payload of badPayloads) {
      const res = (await callRoute('/api/render', 'POST', {
        headers: { 'content-type': 'application/json' },
        body: payload,
      })(createMockContext(plugin))) as Response
      expect(res.status, `payload should fail with 400: ${payload.slice(0, 60)}`).toBe(400)
      const body = (await res.json()) as { ok: boolean; error: string }
      expect(body.ok).toBe(false)
      expect(typeof body.error).toBe('string')
    }
  })

  it('/api/render 渲染失败返回 502', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('node down')))
    const failed = (await callRoute('/api/render', 'POST', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ html: '<p>hi</p>' }),
    })(createMockContext(plugin))) as Response
    expect(failed.status).toBe(502)
    expect(((await failed.json()) as { error: string }).error).toContain('node down')
  })

  it('页面脚本包含按钮恢复保护、res.ok 检查与动态 contentType', () => {
    expect(PAGE_HTML).toContain("$('test').disabled = true")
    expect(PAGE_HTML).toContain("$('test').disabled = false")
    expect(PAGE_HTML).toContain("$('render').disabled = true")
    expect(PAGE_HTML).toContain("$('render').disabled = false")
    expect(PAGE_HTML).toContain('finally')
    expect(PAGE_HTML).toContain('if (!res.ok)')
    expect(PAGE_HTML).toContain('r.contentType')
    expect(PAGE_HTML).not.toContain("'data:image/jpeg;base64,' + r.base64")
  })
})

it('工具调用取消时把 AbortSignal 传递给实际 HTTP 请求', async () => {
  let started: () => void = () => {}
  const ready = new Promise<void>(resolve => { started = resolve })
  const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
    started()
    return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true }))
  })
  vi.stubGlobal('fetch', fetchMock)
  const controller = new AbortController()
  const render = new T2I({ url: 'https://t2i.example.com' }).renderBase64('<p>hi</p>', { signal: controller.signal })
  await ready
  const assertion = expect(render).rejects.toThrow('已取消')
  controller.abort()
  await assertion
  expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
})
