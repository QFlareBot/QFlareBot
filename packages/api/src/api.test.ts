import { describe, expect, it, vi } from 'vitest'
import { signCallback, verifyEvent, getKeyPair, hexToBytes, bytesToHex } from './crypto.js'
import { createTokenProvider, memoryTokenCache } from './token.js'
import { QQBotClient } from './client.js'
import { QQApiError } from './errors.js'

const SECRET = 'DG5g3B4j9X2KOErG'

type FetchMock = ReturnType<typeof vi.fn<typeof fetch>>

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

describe('crypto', () => {
  it('回调签名可用派生公钥验证', async () => {
    const ts = '1789651239'
    const token = 'abc123'
    const sigHex = await signCallback(SECRET, ts, token)
    expect(sigHex).toHaveLength(128)

    const { publicKey } = await getKeyPair(SECRET)
    const ok = await crypto.subtle.verify(
      { name: 'Ed25519' },
      publicKey,
      Uint8Array.from(sigHex.match(/../g)!.map((h) => parseInt(h, 16))),
      new TextEncoder().encode(ts + token),
    )
    expect(ok).toBe(true)
  })

  it('事件验签：正确签名通过，篡改 body 失败', async () => {
    const ts = '1789651239'
    const body = '{"op":0,"t":"C2C_MESSAGE_CREATE"}'
    const { privateKey } = await getKeyPair(SECRET)
    const sig = bytesToHex(
      await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, new TextEncoder().encode(ts + body)),
    )
    expect(await verifyEvent(SECRET, ts, body, sig)).toBe(true)
    expect(await verifyEvent(SECRET, ts, body + ' ', sig)).toBe(false)
    expect(await verifyEvent(SECRET, ts, body, 'zz')).toBe(false)
  })

  it('空 secret 当场抛错而不是死循环，且验签优雅返回 false', async () => {
    // 拼不满 32 字节的 while 会一直转下去，把 isolate 挂到 CPU 超时——这里必须快速失败
    await expect(getKeyPair('')).rejects.toThrow(/AppSecret 为空/)
    // 失败的派生不留在缓存里：再来一次还是同一个明确错误，而不是被记住的拒绝
    await expect(getKeyPair('')).rejects.toThrow(/AppSecret 为空/)
    // webhook 入口是 catch 住返回 false 的，不会把异常抛给平台
    expect(await verifyEvent('', '1789651239', '{}', 'aabb')).toBe(false)
  })

  it('hexToBytes 校验合法十六进制字符，拒绝非 hex 输入', () => {
    expect(hexToBytes('')).toEqual(new Uint8Array([]))
    expect(hexToBytes('0aFF10')).toEqual(new Uint8Array([0x0a, 0xff, 0x10]))
    expect(() => hexToBytes('abc')).toThrow(/偶数/)
    for (const bad of ['zz', '1g', ' 1', '+1', '-1', '0x']) {
      expect(() => hexToBytes(bad), bad).toThrow(/非法字符/)
    }
  })

  it('getKeyPair 命中复用缓存，超过 64 条上限时按 LRU 淘汰最久未用项', async () => {
    const first = getKeyPair('lru-secret-0')
    expect(getKeyPair('lru-secret-0')).toBe(first)
    await first

    let last!: Promise<CryptoKeyPair>
    for (let i = 1; i <= 64; i++) {
      last = getKeyPair(`lru-secret-${i}`)
    }
    await last

    // 最新一项仍在缓存中，最早一项已被淘汰并重新派生
    expect(getKeyPair('lru-secret-64')).toBe(last)
    const rederived = getKeyPair('lru-secret-0')
    expect(rederived).not.toBe(first)
    await rederived
  })
})

describe('token', () => {
  it('缓存有效期内不重复请求，并发请求合并', async () => {
    const fetchMock: FetchMock = vi.fn(async () => jsonResponse({ access_token: 'tok', expires_in: 7200 }))
    const provider = createTokenProvider({ appId: 'a', secret: 's', fetchImpl: fetchMock, cache: memoryTokenCache() })
    const [t1, t2] = await Promise.all([provider.get(), provider.get()])
    expect(t1).toBe('tok')
    expect(t2).toBe('tok')
    await provider.get()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('凭证错误抛 QQApiError', async () => {
    const fetchMock: FetchMock = vi.fn(async () => jsonResponse({ code: 10001, message: 'invalid appid' }, 400))
    const provider = createTokenProvider({ appId: 'a', secret: 's', fetchImpl: fetchMock })
    await expect(provider.get()).rejects.toMatchObject({ name: 'QQApiError', status: 400, code: 10001 })
  })
})

describe('QQBotClient.sendMessage', () => {
  function makeClient(fetchMock: FetchMock) {
    return new QQBotClient({
      appId: 'app',
      secret: 's',
      fetchImpl: fetchMock,
      tokenProvider: { get: async () => 'tok', invalidate: async () => {} },
    })
  }

  it('群聊被动文本回复：带 msg_id 与 msg_seq', async () => {
    const fetchMock: FetchMock = vi.fn(async () => jsonResponse({ id: 'reply-1' }))
    const client = makeClient(fetchMock)
    const result = await client.sendMessage({ scene: 'group', id: 'G1' }, '你好', { messageId: 'M1', msgSeq: 2 })

    expect(result).toMatchObject({ ok: true, status: 200, messageId: 'reply-1' })
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('https://api.bot.qq.com/v2/groups/G1/messages')
    expect((init!.headers as Record<string, string>).authorization).toBe('QQBot tok')
    expect(JSON.parse(init!.body as string)).toEqual({ msg_type: 0, content: '你好', msg_id: 'M1', msg_seq: 2 })
  })

  it('单聊图片：先上传 /files 再以 msg_type 7 发送', async () => {
    const fetchMock: FetchMock = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/files')) return jsonResponse({ file_info: 'FI', file_uuid: 'U', ttl: 86400 })
      return jsonResponse({ id: 'reply-2' })
    })
    const client = makeClient(fetchMock)
    const result = await client.sendMessage({ scene: 'c2c', id: 'U1' }, { image: { base64: 'AAAA' } })

    expect(result.ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toEqual({
      file_type: 1,
      file_data: 'AAAA',
      srv_send_msg: false,
    })
    expect(JSON.parse(fetchMock.mock.calls[1]![1]!.body as string)).toMatchObject({ msg_type: 7, media: { file_info: 'FI' } })
  })

  it('接口报错时返回 ok=false 与错误信息（附错误码）', async () => {
    const fetchMock: FetchMock = vi.fn(async () => jsonResponse({ message: '主动消息失败, 无权限', code: 40034 }, 400))
    const result = await makeClient(fetchMock).sendMessage({ scene: 'group', id: 'G1' }, 'x')
    expect(result).toMatchObject({ ok: false, status: 400, error: '主动消息失败, 无权限（错误码 40034）' })
  })
})

describe('QQBotClient 扩展能力', () => {
  function makeClient(fetchMock: FetchMock) {
    return new QQBotClient({
      appId: 'app',
      secret: 's',
      fetchImpl: fetchMock,
      tokenProvider: { get: async () => 'tok', invalidate: async () => {} },
    })
  }
  const body = (m: FetchMock, i = 0) => JSON.parse(m.mock.calls[i]![1]!.body as string)
  const url = (m: FetchMock, i = 0) => String(m.mock.calls[i]![0])

  it('带键盘的文本自动升级为 markdown 消息', async () => {
    const f: FetchMock = vi.fn(async () => jsonResponse({ id: 'x' }))
    await makeClient(f).sendMessage({ scene: 'c2c', id: 'U' }, { text: '选一个', keyboard: { content: { rows: [] } } }, { messageId: 'M' })
    expect(body(f)).toEqual({ msg_type: 2, markdown: { content: '选一个' }, keyboard: { content: { rows: [] } }, msg_id: 'M', msg_seq: 1 })
  })

  it('event_id 被动回复、引用与 wakeup', async () => {
    const f: FetchMock = vi.fn(async () => jsonResponse({ id: 'x', ext_info: { ref_idx: 'REFIDX_1' } }))
    const c = makeClient(f)
    const r = await c.sendMessage({ scene: 'group', id: 'G' }, { text: 'hi', quote: 'REFIDX_0' }, { eventId: 'GROUP_ADD_ROBOT:1' })
    expect(body(f)).toEqual({ msg_type: 0, content: 'hi', message_reference: { message_id: 'REFIDX_0' }, event_id: 'GROUP_ADD_ROBOT:1', msg_seq: 1 })
    expect(r.refIndex).toBe('REFIDX_1')
    await c.sendMessage({ scene: 'c2c', id: 'U' }, 'wake', { wakeup: true, messageId: 'ignored' })
    expect(body(f, 1)).toEqual({ msg_type: 0, content: 'wake', is_wakeup: true })
  })

  it('视频等媒体按 file_type 上传并携带 file_name', async () => {
    const f: FetchMock = vi.fn(async (input) =>
      String(input).endsWith('/files') ? jsonResponse({ file_info: 'FI', ttl: 0 }) : jsonResponse({ id: 'x' }),
    )
    await makeClient(f).sendMessage({ scene: 'group', id: 'G' }, { media: { type: 'video', url: 'https://a/b.mp4', filename: 'b.mp4' } })
    expect(body(f)).toEqual({ file_type: 2, srv_send_msg: false, url: 'https://a/b.mp4', file_name: 'b.mp4' })
    expect(body(f, 1)).toMatchObject({ msg_type: 7, media: { file_info: 'FI' } })
  })

  it('typing / stream / recall / ack 走正确端点', async () => {
    const f: FetchMock = vi.fn(async () => jsonResponse({ id: 'S1' }))
    const c = makeClient(f)
    await c.typing('U', 99, { messageId: 'M' })
    expect(body(f)).toEqual({ msg_type: 6, input_notify: { input_type: 1, input_second: 60 }, msg_id: 'M', msg_seq: 1 })

    const first = await c.streamChunk('U', '你', { index: 0, final: false, messageId: 'M' })
    expect(url(f, 1)).toContain('/v2/users/U/stream_messages')
    expect(body(f, 1)).toEqual({ input_mode: 'append', input_state: 1, index: 0, content_type: 'text', content_raw: '你', msg_id: 'M', msg_seq: 1 })
    await c.streamChunk('U', '好', { index: 1, final: true, messageId: 'M', streamId: first.messageId!, msgSeq: 2 })
    expect(body(f, 2)).toMatchObject({ input_state: 10, index: 1, stream_msg_id: 'S1', msg_seq: 2 })

    expect(await c.recallMessage({ scene: 'group', id: 'G' }, 'MID')).toBe(true)
    expect(f.mock.calls[3]![1]!.method).toBe('DELETE')
    expect(url(f, 3)).toBe('https://api.bot.qq.com/v2/groups/G/messages/MID')

    expect(await c.ackInteraction('I1', 4)).toBe(true)
    expect(f.mock.calls[4]![1]!.method).toBe('PUT')
    expect(url(f, 4)).toBe('https://api.bot.qq.com/interactions/I1')
    expect(body(f, 4)).toEqual({ code: 4 })
  })

  it('群管理：禁言、审批、移除按文档字段发送', async () => {
    const f: FetchMock = vi.fn(async () => jsonResponse({ remove_members_result: 'success', add_to_member_blacklist_fail_openids: ['x'] }))
    const g = makeClient(f).group
    await g.mute('G', [{ op: 'add', memberOpenid: 'M1', expireAt: '2026-09-19T00:00:00+08:00' }, { op: 'del', memberOpenid: 'M2' }])
    expect(body(f)).toEqual({ members: [{ op: 'add', member_openid: 'M1', mute_expire_at: '2026-09-19T00:00:00+08:00' }, { op: 'del', member_openid: 'M2', mute_expire_at: '' }] })

    await g.reviewJoinRequest('G', 'M1', { approve: false, reason: '不符合', addToBlacklist: true }, 'JR1')
    expect(url(f, 1)).toContain('/v2/groups/G/approval_join_request/M1')
    expect(body(f, 1)).toEqual({ op: 'decline', join_request_id: 'JR1', reject_reason: '不符合', add_to_member_blacklist: true })

    const r = await g.removeMembers('G', ['M1'], { addToBlacklist: true })
    expect(body(f, 2)).toEqual({ member_openids: ['M1'], add_to_member_blacklist: true })
    expect(r.failedBlacklist).toEqual(['x'])
    await expect(g.removeMembers('G', new Array(21).fill('x'))).rejects.toThrow('20')
  })

  it('群管理接口报错抛 QQApiError', async () => {
    const f: FetchMock = vi.fn(async () => jsonResponse({ code: 11253, message: '应用无接口访问权限' }, 403))
    await expect(makeClient(f).group.members('G')).rejects.toMatchObject({ name: 'QQApiError', status: 403, code: 11253 })
  })
})

describe('结果型方法不抛异常', () => {
  it('token 获取失败时 sendMessage 返回 ok=false 而不是抛错', async () => {
    const f: FetchMock = vi.fn(async () => jsonResponse({ code: 10001, message: 'invalid appid or secret' }, 400))
    const c = new QQBotClient({ appId: 'a', secret: 's', fetchImpl: f })
    const r = await c.sendMessage({ scene: 'group', id: 'G' }, 'x')
    expect(r).toMatchObject({ ok: false, status: 400, code: 10001, raw: { code: 10001 }, error: 'invalid appid or secret（错误码 10001）' })
    expect(await c.ackInteraction('I')).toBe(false)
    expect(await c.recallMessage({ scene: 'group', id: 'G' }, 'M')).toBe(false)
  })
})

describe('fetch 的 this 绑定', () => {
  it('把带 this 检查的 fetch 存进客户端后调用不会触发 Illegal invocation', async () => {
    // 模拟 workerd 对原生 fetch 的 this 检查
    function strictFetch(this: unknown, ..._args: Parameters<typeof fetch>): Promise<Response> {
      if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation')
      return Promise.resolve(jsonResponse({ id: 'ok' }))
    }
    const c = new QQBotClient({ appId: 'a', secret: 's', fetchImpl: strictFetch as typeof fetch, tokenProvider: { get: async () => 't', invalidate: async () => {} } })
    const r = await c.sendMessage({ scene: 'c2c', id: 'U' }, 'hi')
    expect(r.ok).toBe(true)
  })
})

describe('资料与群策略', () => {
  function makeClient(fetchMock: FetchMock) {
    return new QQBotClient({
      appId: 'app',
      secret: 's',
      fetchImpl: fetchMock,
      tokenProvider: { get: async () => 'tok', invalidate: async () => {} },
    })
  }

  it('me() 返回 /users/@me 资料', async () => {
    const fetchMock: FetchMock = vi.fn(async () => jsonResponse({ id: 'bot-1', username: '小助手', avatar: 'https://x/640' }))
    const client = makeClient(fetchMock)
    const profile = await client.me()
    expect(profile).toMatchObject({ id: 'bot-1', username: '小助手', avatar: 'https://x/640' })
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/users/@me')
  })

  it('group.info 返回 GroupInfo', async () => {
    const fetchMock: FetchMock = vi.fn(async () => jsonResponse({ group_openid: 'G1', group_name: '测试群' }))
    const client = makeClient(fetchMock)
    expect(await client.group.info('G1')).toMatchObject({ group_name: '测试群' })
  })

  it('审批策略：GET 游标分页归一化', async () => {
    const fetchMock: FetchMock = vi.fn(async () =>
      jsonResponse({ strategies: [{ group_openid: 'G1', enabled: true }], next_cursor: 'c2' }),
    )
    const client = makeClient(fetchMock)
    expect(await client.group.joinStrategies()).toEqual({ strategies: [{ group_openid: 'G1', enabled: true }], nextCursor: 'c2' })
  })

  it('审批策略游标拼进查询串', async () => {
    const fetchMock: FetchMock = vi.fn(async () => jsonResponse({ strategies: [], next_cursor: '' }))
    const client = makeClient(fetchMock)
    await client.group.joinStrategies('abc')
    expect(String(fetchMock.mock.calls[0]![0])).toContain('cursor=abc')
  })

  it('group.info 返回实测的真实字段', async () => {
    const fetchMock: FetchMock = vi.fn(async () =>
      jsonResponse({
        group_openid: 'G1',
        group_name: '测试群',
        group_finger_memo: '',
        group_class_text: '',
        group_tags: [],
        group_member_num: 79,
      }),
    )
    const client = makeClient(fetchMock)
    const info = await client.group.info('G1')
    expect(info.group_name).toBe('测试群')
    expect(info.group_member_num).toBe(79)
    expect(info.group_tags).toEqual([])
  })
})

describe('错误语义化', () => {
  function makeClient(fetchMock: FetchMock) {
    return new QQBotClient({
      appId: 'app',
      secret: 's',
      fetchImpl: fetchMock,
      tokenProvider: { get: async () => 'tok', invalidate: async () => {} },
    })
  }

  it('QQApiError message 附加已知错误码说明与原值', async () => {
    const fetchMock: FetchMock = vi.fn(async () => jsonResponse({ code: 11253, message: 'forbidden' }, 404))
    const err = await makeClient(fetchMock).group.members('G1').catch((e: unknown) => e as Error)
    expect(err).toBeInstanceOf(QQApiError)
    expect(err.message).toContain('11253')
    expect(err.message).toContain('白名单')
    expect((err as QQApiError).code).toBe(11253)
  })

  it('SendResult.error 同样带语义提示', async () => {
    const fetchMock: FetchMock = vi.fn(async () => jsonResponse({ code: 11253, message: 'forbidden' }, 404))
    const result = await makeClient(fetchMock).sendMessage({ scene: 'group', id: 'G1' }, 'hi')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('11253')
    expect(result.error).toContain('白名单')
  })

  it('未收录的错误码只透传平台 message 与原值', async () => {
    const fetchMock: FetchMock = vi.fn(async () => jsonResponse({ code: 999999, message: 'boom' }, 500))
    const result = await makeClient(fetchMock).sendMessage({ scene: 'c2c', id: 'U1' }, 'hi')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('boom')
    expect(result.error).toContain('999999')
    expect(result.error).not.toContain('白名单')
  })
})

describe('入群自动审批策略', () => {
  function makeClient(fetchMock: FetchMock) {
    return new QQBotClient({
      appId: 'app',
      secret: 's',
      fetchImpl: fetchMock,
      tokenProvider: { get: async () => 'tok', invalidate: async () => {} },
    })
  }

  it('创建：openid 与群号二选一，缺省校验与字段转换', async () => {
    const client = makeClient(vi.fn(async () => jsonResponse({})))
    await expect(client.group.createJoinStrategy({})).rejects.toThrow('二选一')
    await expect(client.group.createJoinStrategy({ groupOpenids: ['G1'], groupIds: ['123'] })).rejects.toThrow('二选一')

    const fetchMock: FetchMock = vi.fn(async () =>
      jsonResponse({ strategy_id: 'st_1', is_enable: 'off', expire_at: '2027-01-01T00:00:00Z' }),
    )
    const out = await makeClient(fetchMock).group.createJoinStrategy({
      groupOpenids: ['G1'],
      isEnable: 'off',
      expireAt: '2027-01-01T00:00:00Z',
      remark: '测试',
    })
    expect(out).toMatchObject({ strategyId: 'st_1', isEnable: 'off' })
    const [, init] = fetchMock.mock.calls[0]!
    expect(JSON.parse(String(init!.body))).toEqual({
      group_openids: ['G1'],
      is_enable: 'off',
      expire_at: '2027-01-01T00:00:00Z',
      remark: '测试',
    })
  })

  it('修改：group_action 与启停字段，支持传空字符串清空 remark', async () => {
    const fetchMock: FetchMock = vi.fn(async () => jsonResponse({ is_enable: 'off' }))
    const api = makeClient(fetchMock).group
    const out = await api.updateJoinStrategy('st_1', {
      isEnable: 'off',
      groupAction: { op: 'add', groupOpenids: ['G2'] },
    })
    expect(out.isEnable).toBe('off')
    const [, init] = fetchMock.mock.calls[0]!
    expect(JSON.parse(String(init!.body))).toEqual({
      is_enable: 'off',
      group_action: { op: 'add', group_openids: ['G2'] },
    })

    await api.updateJoinStrategy('st_1', { remark: '' })
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]!.body))).toEqual({ remark: '' })

    await expect(
      makeClient(vi.fn(async () => jsonResponse({}))).group.updateJoinStrategy('st_1', {
        groupAction: { op: 'add' },
      }),
    ).rejects.toThrow('二选一')
  })

  it('删除、执行与白名单走正确端点', async () => {
    const fetchMock: FetchMock = vi.fn(async () => jsonResponse({ whitelist_user_count: 2, updated_at: '2026-09-20T00:00:00Z' }))
    const client = makeClient(fetchMock)
    await client.group.deleteJoinStrategy('st_1')
    await client.group.executeJoinStrategy('st_1')
    const out = await client.group.updateJoinStrategyWhitelist('st_1', 'add', ['10000', '10001'])
    const urls = fetchMock.mock.calls.map((c) => String(c[0]))
    expect(urls[0]).toContain('/join_approval_strategy/st_1')
    expect(urls[1]).toContain('/join_approval_strategy/st_1/execute')
    expect(urls[2]).toContain('/join_approval_strategy/st_1/whitelist_users')
    expect(out.whitelistUserCount).toBe(2)
    await expect(client.group.updateJoinStrategyWhitelist('st_1', 'add', [])).rejects.toThrow('10000')
  })
})

describe('路径段编码与频道 Markdown 转换', () => {
  function makeClient(fetchMock: FetchMock) {
    return new QQBotClient({
      appId: 'app',
      secret: 's',
      fetchImpl: fetchMock,
      tokenProvider: { get: async () => 'tok', invalidate: async () => {} },
    })
  }

  it('client 与 group 所有动态路径段都对 /、..、?、# 做百分号编码', async () => {
    const nasty = '../a/b?x=1#frag'
    const enc = encodeURIComponent(nasty)
    const f: FetchMock = vi.fn(async (input) =>
      String(input).endsWith('/files') ? jsonResponse({ file_info: 'FI', ttl: 0 }) : jsonResponse({ id: 'ok' }),
    )
    const c = makeClient(f)

    await c.sendMessage({ scene: 'group', id: nasty }, 'hi')
    await c.sendMessage({ scene: 'c2c', id: nasty }, 'hi')
    await c.sendMessage({ scene: 'guild', id: nasty }, 'hi')
    await c.sendMessage({ scene: 'guild_dm', id: nasty }, 'hi')
    await c.uploadMedia({ scene: 'group', id: nasty }, { base64: 'AA' })
    await c.uploadMedia({ scene: 'c2c', id: nasty }, { base64: 'AA' })
    await c.typing(nasty)
    await c.streamChunk(nasty, 'chunk', { index: 0, final: true, messageId: 'M' })
    await c.recallMessage({ scene: 'group', id: nasty }, nasty)
    await c.recallMessage({ scene: 'c2c', id: nasty }, nasty)
    await c.recallMessage({ scene: 'guild', id: nasty }, nasty)
    await c.ackInteraction(nasty, 0)

    await c.group.info(nasty)
    await c.group.botState(nasty)
    await c.group.members(nasty)
    await c.group.member(nasty, nasty)
    await c.group.removeMembers(nasty, ['U1'])
    await c.group.blacklist(nasty)
    await c.group.updateBlacklist(nasty, 'add', ['U1'])
    await c.group.mute(nasty, [{ op: 'del', memberOpenid: 'U1' }])
    await c.group.muteState(nasty)
    await c.group.joinRequests(nasty)
    await c.group.reviewJoinRequest(nasty, nasty, { approve: true })
    await c.group.updateJoinStrategy(nasty, { remark: 'r' })
    await c.group.deleteJoinStrategy(nasty)
    await c.group.executeJoinStrategy(nasty)
    await c.group.updateJoinStrategyWhitelist(nasty, 'add', ['10000'])

    const urls = f.mock.calls.map(([input]) => String(input))
    expect(urls).toEqual([
      `https://api.bot.qq.com/v2/groups/${enc}/messages`,
      `https://api.bot.qq.com/v2/users/${enc}/messages`,
      `https://api.bot.qq.com/channels/${enc}/messages`,
      `https://api.bot.qq.com/dms/${enc}/messages`,
      `https://api.bot.qq.com/v2/groups/${enc}/files`,
      `https://api.bot.qq.com/v2/users/${enc}/files`,
      `https://api.bot.qq.com/v2/users/${enc}/messages`,
      `https://api.bot.qq.com/v2/users/${enc}/stream_messages`,
      `https://api.bot.qq.com/v2/groups/${enc}/messages/${enc}`,
      `https://api.bot.qq.com/v2/users/${enc}/messages/${enc}`,
      `https://api.bot.qq.com/channels/${enc}/messages/${enc}?hidetip=true`,
      `https://api.bot.qq.com/interactions/${enc}`,
      `https://api.bot.qq.com/v2/groups/${enc}/info`,
      `https://api.bot.qq.com/v2/groups/${enc}/bot_state`,
      `https://api.bot.qq.com/v2/groups/${enc}/members?cursor=`,
      `https://api.bot.qq.com/v2/groups/${enc}/members/${enc}`,
      `https://api.bot.qq.com/v2/groups/${enc}/batch_remove_members`,
      `https://api.bot.qq.com/v2/groups/${enc}/member_blacklist`,
      `https://api.bot.qq.com/v2/groups/${enc}/member_blacklist`,
      `https://api.bot.qq.com/v2/groups/${enc}/restrict_chat_setting`,
      `https://api.bot.qq.com/v2/groups/${enc}/restrict_chat_setting`,
      `https://api.bot.qq.com/v2/groups/${enc}/join_request_list`,
      `https://api.bot.qq.com/v2/groups/${enc}/approval_join_request/${enc}`,
      `https://api.bot.qq.com/v2/groups/join_approval_strategy/${enc}`,
      `https://api.bot.qq.com/v2/groups/join_approval_strategy/${enc}`,
      `https://api.bot.qq.com/v2/groups/join_approval_strategy/${enc}/execute`,
      `https://api.bot.qq.com/v2/groups/join_approval_strategy/${enc}/whitelist_users`,
    ])
    for (const rawUrl of urls) {
      const parsed = new URL(rawUrl)
      expect(parsed.hash).toBe('')
      expect(parsed.pathname).toContain(enc)
    }
  })

  it('频道与频道私信的 Markdown 同样将 customTemplateId 与 forceVerifyImage 转为下划线字段', async () => {
    const f: FetchMock = vi.fn(async () => jsonResponse({ id: 'm1' }))
    const c = makeClient(f)
    const md = {
      content: '**标题**',
      customTemplateId: 'tpl_123',
      params: [{ key: 'title', values: ['你好'] }],
      forceVerifyImage: true,
    }
    await c.sendMessage({ scene: 'guild', id: 'C1' }, { markdown: md }, { messageId: 'M1' })
    await c.sendMessage({ scene: 'guild_dm', id: 'D1' }, { markdown: md, text: '纯文本兜底' }, { eventId: 'E1' })

    const guildBody = JSON.parse(String(f.mock.calls[0]![1]!.body)) as Record<string, unknown>
    const dmBody = JSON.parse(String(f.mock.calls[1]![1]!.body)) as Record<string, unknown>
    expect(guildBody).toEqual({
      markdown: {
        content: '**标题**',
        custom_template_id: 'tpl_123',
        params: [{ key: 'title', values: ['你好'] }],
        force_verify_image_resource: true,
      },
      msg_id: 'M1',
    })
    expect(dmBody).toEqual({
      content: '纯文本兜底',
      markdown: {
        content: '**标题**',
        custom_template_id: 'tpl_123',
        params: [{ key: 'title', values: ['你好'] }],
        force_verify_image_resource: true,
      },
      event_id: 'E1',
    })
  })
})
