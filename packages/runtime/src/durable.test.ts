import {
  definePlugin,
  PLUGIN_DURABLE_BASE,
  PLUGIN_SCOPE,
  PluginDurableObject,
  type DurableContext,
  type ScopedDurableObjectClass,
} from '@qqbot/sdk'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createDurableContext, createScopedDurable, durableScope } from './durable.js'
import { Keys, resetSnapshotCache, writeBotConfig } from './store.js'
import { createEnv, createQQFetch } from './testing/mocks.js'

/** 假命名空间：只记下拿到的 id，够验证 idFromName 与绑定选取 */
function fakeNamespace(label: string) {
  const asked: string[] = []
  return {
    asked,
    ns: {
      idFromName(name: string) {
        asked.push(name)
        return { toString: () => `${label}:${name}` }
      },
      get(id: { toString(): string }) {
        return { stub: id.toString() }
      },
    },
  }
}

describe('createScopedDurable', () => {
  it('按名字取实例：命名空间按 P_<插件>_<类> 选取，实例名原样喂给 idFromName', () => {
    const { ns, asked } = fakeNamespace('room')
    const env = createEnv({ P_game_Room: ns } as never)
    const durable = createScopedDurable(env, 'game', ['Room'])

    expect(durable.get('Room', 'group-1')).toEqual({ stub: 'room:group-1' })
    // 命名空间本身已经是「插件 + 类」粒度，实例名不该再被加前缀
    expect(asked).toEqual(['group-1'])
  })

  it('取没声明过的类抛错，不让插件够到别人的 DO', () => {
    const env = createEnv({ P_other_Secret: fakeNamespace('x').ns } as never)
    const durable = createScopedDurable(env, 'game', ['Room'])
    expect(() => durable.get('Secret', 'a')).toThrow('没有声明 Durable Object 类 Secret')
  })

  it('声明了但绑定不存在时抛可读错误，而不是回一个 undefined 让人去猜', () => {
    const durable = createScopedDurable(createEnv(), 'game', ['Room'])
    expect(() => durable.get('Room', 'a')).toThrow('P_game_Room 不存在')
  })

  it('namespace() 同样只放行已声明的类', () => {
    const { ns } = fakeNamespace('room')
    const env = createEnv({ P_game_Room: ns } as never)
    const durable = createScopedDurable(env, 'game', ['Room'])
    expect(durable.namespace('Room')).toBe(ns)
    expect(() => durable.namespace('Nope')).toThrow('没有声明')
  })
})

describe('createDurableContext', () => {
  it('存储三件套带的前缀与 ctx 侧一致——卸载按前缀清理才清得干净', async () => {
    const env = createEnv()
    const dctx = createDurableContext(env, 'game')

    await dctx.kv.put('seat', '1')
    expect(await env.KV.get('p:game:seat')).toBe('1')
    expect(dctx.db.table('members')).toBe('p_game_members')
    expect(dctx.plugin.name).toBe('game')
    expect(dctx.ai).toBeUndefined()
  })

  it('绑定了 AI 时透传给 DurableContext', () => {
    const ai = { run: vi.fn() } as unknown as Ai
    const dctx = createDurableContext(createEnv({ AI: ai }), 'game')
    expect(dctx.ai).toBe(ai)
  })
})

describe('durableScope + PluginDurableObject', () => {
  class Room extends PluginDurableObject {
    seat(): string {
      return this.env.plugin.name
    }
  }

  it('挂上工厂之后，基类构造时把裸 env 换成作用域上下文', () => {
    const Scoped = durableScope(Room, 'game')
    expect((Scoped as unknown as ScopedDurableObjectClass)[PLUGIN_SCOPE]).toBeTypeOf('function')
    expect(Scoped[PLUGIN_DURABLE_BASE]).toBe(true)

    const env = createEnv()
    const room = new Scoped({} as DurableObjectState, env)
    expect(room).toBeInstanceOf(Room)
    expect(room).toBeInstanceOf(PluginDurableObject)
    // this.env 已经不是裸 env：拿不到 secret，存储也都是带前缀的
    expect(room.seat()).toBe('game')
    expect((room as unknown as { env: Record<string, unknown> }).env['BOT_SECRET']).toBeUndefined()
    expect(room.seat()).not.toBe(undefined)
  })

  it('子类构造器在 super() 之前也只能拿到已隔离的 DurableContext，裸 env 不泄漏且引用一致', async () => {
    let seenBeforeSuper: unknown
    class RoomWithCtor extends PluginDurableObject {
      readonly ctorEnv: DurableContext
      constructor(state: DurableObjectState, env: DurableContext) {
        seenBeforeSuper = env
        super(state, env)
        this.ctorEnv = env
      }
      sameReference(): boolean {
        return this.ctorEnv === this.env && this.ctorEnv === this.plugin
      }
    }

    const def = definePlugin({ name: 'game', durableObjects: { RoomWithCtor } })
    expect(Object.keys(def.durableObjects ?? {})).toEqual(['RoomWithCtor'])

    const Scoped = durableScope(RoomWithCtor, 'game')
    const rawEnv = createEnv()
    const room = new Scoped({} as DurableObjectState, rawEnv)

    expect(seenBeforeSuper).not.toBe(rawEnv)
    expect((seenBeforeSuper as Record<string, unknown>)['BOT_SECRET']).toBeUndefined()
    expect((seenBeforeSuper as DurableContext).plugin.name).toBe('game')
    expect(room.sameReference()).toBe(true)
    await room.ctorEnv.kv.put('k', 'v')
    expect(await rawEnv.KV.get('p:game:k')).toBe('v')
  })

  it('durableScope 不修改原类，同一 DO 类包装成不同插件时互不干扰', () => {
    class Shared extends PluginDurableObject {
      owner(): string {
        return this.plugin.plugin.name
      }
    }

    const ScopedA = durableScope(Shared, 'alpha')
    const ScopedB = durableScope(Shared, 'beta')
    expect((Shared as unknown as ScopedDurableObjectClass)[PLUGIN_SCOPE]).toBeUndefined()
    expect(() => new Shared({} as DurableObjectState, createEnv())).toThrow('没有作用域工厂')
    expect(new ScopedA({} as DurableObjectState, createEnv()).owner()).toBe('alpha')
    expect(new ScopedB({} as DurableObjectState, createEnv()).owner()).toBe('beta')
  })

  it('兼容旧方式：直接给类挂 PLUGIN_SCOPE 仍可正常构造', () => {
    class LegacyRoom extends PluginDurableObject {
      owner(): string {
        return this.plugin.plugin.name
      }
    }
    ;(LegacyRoom as unknown as ScopedDurableObjectClass)[PLUGIN_SCOPE] = (env) =>
      createDurableContext(env as ReturnType<typeof createEnv>, 'legacy')
    const room = new LegacyRoom({} as DurableObjectState, createEnv())
    expect(room.owner()).toBe('legacy')
  })

  it('没经过投影入口（工厂缺失）直接构造会抛错点名原因', () => {
    class Loose extends PluginDurableObject {}
    expect(() => new Loose({} as DurableObjectState, createEnv())).toThrow('没有作用域工厂')
  })
})

describe('DurableContext.api（惰性初始化）', () => {
  beforeEach(resetSnapshotCache)
  /** 数 KV 读次数：验证"构造时不读凭证" */
  function countingKV() {
    const env = createEnv({ BOT_APPID: undefined, BOT_SECRET: undefined })
    const counter = { reads: 0, credentials: 0 }
    const original = env.KV.get.bind(env.KV)
    ;(env.KV as unknown as { get: typeof original }).get = (...args: Parameters<typeof original>) => {
      counter.reads += 1
      if (args[0] === Keys.botConfig) counter.credentials += 1
      return original(...args)
    }
    return { env, counter }
  }

  it('构造时不读凭证——KV 一次都没被读', () => {
    const { env, counter } = countingKV()
    createDurableContext(env, 'agent')
    // 凭证是首次调用方法时才读的，构造阶段不该有任何 KV 读
    expect(counter.reads).toBe(0)
  })

  it('未配置机器人时 sendMessage 返回 ok:false，而不是抛异常', async () => {
    const env = createEnv({ BOT_APPID: undefined, BOT_SECRET: undefined })
    const dctx = createDurableContext(env, 'agent')
    const result = await dctx.api.sendMessage({ scene: 'c2c', id: 'u1' }, { text: 'hi' })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('尚未配置')
  })

  it('未配置机器人时 raw() 抛可读错误', async () => {
    const env = createEnv({ BOT_APPID: undefined, BOT_SECRET: undefined })
    const dctx = createDurableContext(env, 'agent')
    await expect(dctx.api.raw('GET', '/users/@me')).rejects.toThrow('尚未配置')
  })

  it('配置了凭证时能真的发出请求，且带上了正文', async () => {
    const qq = createQQFetch()
    const dctx = createDurableContext(createEnv(), 'agent', { fetchImpl: qq.fetchImpl })

    const result = await dctx.api.sendMessage({ scene: 'c2c', id: 'u1' }, { text: '你好' })

    expect(result.ok).toBe(true)
    expect(qq.sent).toHaveLength(1)
    expect(qq.sent[0]?.url).toContain('/v2/users/u1/messages')
    expect(qq.sent[0]?.body['content']).toBe('你好')
  })

  it('并发首次调用只初始化一次，凭证不随调用数线性读', async () => {
    const { env, counter } = countingKV()
    await env.KV.put(Keys.botConfig, JSON.stringify({ appId: 'one', secret: 'secret' }))
    const qq = createQQFetch()
    const dctx = createDurableContext(env, 'agent', { fetchImpl: qq.fetchImpl })

    await Promise.all([
      dctx.api.sendMessage({ scene: 'c2c', id: 'u1' }, { text: 'a' }),
      dctx.api.sendMessage({ scene: 'c2c', id: 'u1' }, { text: 'b' }),
      dctx.api.sendMessage({ scene: 'c2c', id: 'u1' }, { text: 'c' }),
    ])

    expect(counter.credentials).toBe(1)
    expect(qq.sent).toHaveLength(3)
  })

  it('同一个 DO 能补配凭证、切换账号和更新同一账号的 Secret', async () => {
    const env = createEnv({ BOT_APPID: undefined, BOT_SECRET: undefined })
    const qq = createQQFetch()
    const fetchImpl = vi.fn(qq.fetchImpl)
    const api = createDurableContext(env, 'agent', { fetchImpl }).api
    const send = () => api.sendMessage({ scene: 'c2c', id: 'u1' }, { text: 'hi' })

    expect((await send()).ok).toBe(false)
    const credentials = [
      { appId: 'A', secret: 'first' },
      { appId: 'B', secret: 'second' },
      { appId: 'B', secret: 'rotated' },
    ]
    for (const bot of credentials) {
      await writeBotConfig(env, bot)
      expect((await send()).ok).toBe(true)
      expect(api.appId).toBe(bot.appId)
    }
    const auth = fetchImpl.mock.calls.filter(([url]) => String(url).includes('getAppAccessToken'))
    expect(auth.map(([, init]) => JSON.parse(String(init?.body)))).toEqual(
      credentials.map(({ appId, secret }) => ({ appId, clientSecret: secret })),
    )
    const sends = fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/messages'))
    expect(sends.map(([, init]) => new Headers(init?.headers).get('x-union-appid'))).toEqual(['A', 'B', 'B'])
  })

  it('appId 同步可读（插件可能拿它拼头像地址）', () => {
    const dctx = createDurableContext(createEnv(), 'agent')
    expect(typeof dctx.api.appId).toBe('string')
  })

  it('group 子对象上的方法也能转发', async () => {
    const env = createEnv({ BOT_APPID: undefined, BOT_SECRET: undefined })
    const dctx = createDurableContext(env, 'agent')
    // 未配置凭证时报同一个可读错误，说明转发确实走到了客户端
    await expect(dctx.api.group.mute('g1', [])).rejects.toThrow('尚未配置')
  })
})
