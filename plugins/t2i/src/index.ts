import { definePlugin } from '@qqbot/sdk'
import { DEFAULT_TIMEOUT_MS, DEFAULT_T2I_URL, T2I } from './t2i.js'
import type { T2IRenderBase64Result } from './t2i.js'
import { PAGE_HTML } from './page.js'

// 供其他插件 `import type { T2I, ... } from 'qflarebot-plugin-t2i'` 使用
export { DEFAULT_T2I_URL, MAX_IMAGE_BYTES, T2I } from './t2i.js'
export type {
  T2IConfig,
  T2IOptions,
  T2IPingResult,
  T2IRenderBase64Result,
  T2IRenderOptions,
  T2IRenderResult,
  T2IRenderUrlResult,
} from './t2i.js'

/** 面板配置（configSchema / defaultConfig 的形状） */
export interface PluginConfig {
  /** AstrBot T2I 服务基地址 */
  t2i_url: string
  /** 渲染超时毫秒数 */
  t2i_timeout: number
}

const MAX_HTML_LENGTH = 50_000
const MIN_DIMENSION = 100
const MAX_WIDTH = 2560
const MAX_HEIGHT = 4096

function sanitizeTimeoutMs(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS
}

/** 从面板配置构造 T2I 客户端（服务与页面路由共用） */
function t2iFromConfig(config: PluginConfig): T2I {
  return new T2I({ url: config.t2i_url, timeoutMs: sanitizeTimeoutMs(config.t2i_timeout) })
}

export default definePlugin<PluginConfig>({
  name: 't2i',
  displayName: 'T2I 渲染',
  description:
    'AstrBot T2I 渲染服务：把 HTML 渲染成图片；向其他插件导出 t2i 服务，页面可测连通性与试渲染',
  permissions: ['net'],
  ui: { path: '/ui/', title: 'T2I 渲染服务' },

  configSchema: {
    type: 'object',
    properties: {
      t2i_url: {
        type: 'string',
        title: 'AstrBot T2I 服务端点',
        description: 'T2I 服务基地址，需支持 POST /text2img/generate',
        default: DEFAULT_T2I_URL,
      },
      t2i_timeout: {
        type: 'integer',
        title: '渲染超时时间 (毫秒)',
        description:
          '调用 T2I 服务的最大等待时间，默认 25000ms。上限 30000ms：事件处理总共只有 30 秒，设得再长也会被 Cloudflare 中途掐断（插件页的试渲染不受此限，但服务是给事件处理用的）',
        default: 25000,
        minimum: 5000,
        maximum: 30000,
      },
    },
  },

  defaultConfig: {
    t2i_url: DEFAULT_T2I_URL,
    t2i_timeout: 25000,
  },

  // 向其他插件提供服务：depends 声明 `{ t2i: '*' }` 后 ctx.service<T2I>('t2i')
  services: {
    t2i: ctx => t2iFromConfig(ctx.config),
  },

  // 同一份公开能力供所有 Agent 使用；普通插件仍可继续依赖 services.t2i。
  tools: {
    render: {
      description:
        '将完整 HTML 渲染成一张 PNG 图片。当用户需要图片形式的表格、卡片或报告时使用；普通文字回复无需调用。html 需包含要展示的内容与样式，宽高单位为像素。成功返回图片附件以及图片字节数，不会自动向会话发送消息。',
      service: 't2i',
      method: 'renderBase64',
      permission: 'member',
      sideEffect: 'none',
      version: 1,
      timeoutMs: 25_000,
      inputSchema: {
        type: 'object',
        required: ['html'],
        additionalProperties: false,
        properties: {
          html: {
            type: 'string',
            description: '要渲染的完整 HTML，可包含内联 CSS。',
            minLength: 1,
            maxLength: MAX_HTML_LENGTH,
          },
          width: {
            type: 'integer',
            description: '图片宽度，单位像素，默认 480。',
            minimum: MIN_DIMENSION,
            maximum: MAX_WIDTH,
          },
          height: {
            type: 'integer',
            description: '图片高度，单位像素，默认 640。',
            minimum: MIN_DIMENSION,
            maximum: MAX_HEIGHT,
          },
        },
      },
      outputSchema: {
        type: 'object',
        required: ['byteSize'],
        additionalProperties: false,
        properties: {
          byteSize: {
            type: 'integer',
            minimum: 0,
            description: '返回的 PNG 图片字节数；图片内容见 artifacts。',
          },
        },
      },
      mapInput({ ctx, input, signal, deadline }) {
        const {
          html,
          width = 480,
          height = 640,
        } = input as { html: string; width?: number; height?: number }
        const configTimeout = sanitizeTimeoutMs(ctx.config?.t2i_timeout)
        const remaining = Number.isFinite(deadline) ? deadline - Date.now() : configTimeout
        return [
          html,
          {
            type: 'png' as const,
            width,
            height,
            signal,
            timeoutMs: Math.max(1, Math.min(configTimeout, remaining)),
          },
        ]
      },
      mapOutput(result) {
        const { base64, byteSize } = result as T2IRenderBase64Result
        return { status: 'success', output: { byteSize }, artifacts: [{ type: 'image', base64 }] }
      },
    },
  },

  // 插件页面：服务状态、连通性测试与试渲染
  routes: [
    {
      method: 'GET',
      path: '/ui/*',
      auth: 'admin',
      handler: async () =>
        new Response(PAGE_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    },
    {
      method: 'GET',
      path: '/api/config',
      auth: 'admin',
      handler: async ({ ctx }) =>
        Response.json({
          endpoint: t2iFromConfig(ctx.config).endpoint,
          timeoutMs: sanitizeTimeoutMs(ctx.config.t2i_timeout),
        }),
    },
    {
      method: 'POST',
      path: '/api/test',
      auth: 'admin',
      handler: async ({ ctx }) => Response.json(await t2iFromConfig(ctx.config).ping()),
    },
    {
      method: 'POST',
      path: '/api/render',
      auth: 'admin',
      handler: async ({ ctx, request }) => {
        let rawBody: unknown
        try {
          rawBody = await request.json()
        } catch {
          return Response.json({ ok: false, error: '请求体必须是合法 JSON' }, { status: 400 })
        }
        if (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody)) {
          return Response.json({ ok: false, error: '请求体必须是 JSON 对象' }, { status: 400 })
        }
        const { html, width, height } = rawBody as Record<string, unknown>
        if (typeof html !== 'string') {
          return Response.json({ ok: false, error: 'html 必须是字符串' }, { status: 400 })
        }
        if (!html.trim()) {
          return Response.json({ ok: false, error: 'html 不能为空' }, { status: 400 })
        }
        if (html.length > MAX_HTML_LENGTH) {
          return Response.json(
            { ok: false, error: `html 长度不能超过 ${MAX_HTML_LENGTH} 字符` },
            { status: 400 },
          )
        }
        if (
          width !== undefined &&
          (typeof width !== 'number' || !Number.isInteger(width) || width < MIN_DIMENSION || width > MAX_WIDTH)
        ) {
          return Response.json(
            { ok: false, error: `width 必须为 ${MIN_DIMENSION}-${MAX_WIDTH} 的整数` },
            { status: 400 },
          )
        }
        if (
          height !== undefined &&
          (typeof height !== 'number' || !Number.isInteger(height) || height < MIN_DIMENSION || height > MAX_HEIGHT)
        ) {
          return Response.json(
            { ok: false, error: `height 必须为 ${MIN_DIMENSION}-${MAX_HEIGHT} 的整数` },
            { status: 400 },
          )
        }

        const startedAt = Date.now()
        try {
          const { base64, contentType, byteSize } = await t2iFromConfig(ctx.config).renderBase64(html, {
            width: width ?? 480,
            height: height ?? 640,
          })
          return Response.json({ ok: true, base64, contentType, byteSize, latencyMs: Date.now() - startedAt })
        } catch (err: unknown) {
          return Response.json(
            { ok: false, error: err instanceof Error ? err.message : String(err) },
            { status: 502 },
          )
        }
      },
    },
  ],
})
