/**
 * msg_seq 由 Session 集中分配：同一条消息下重复的序号会被平台拒收。
 * typing（输入中）也要带被动凭据，以前没给序号、客户端默认填 1，正好撞上第一条回复。
 */
import type { WebhookPayload } from '@qqbot/api'
import type { SendOptions, SendResult, SendTarget } from '@qqbot/sdk'
import { describe, expect, it } from 'vitest'
import { buildSession, type Sender } from './session.js'

const OK: SendResult = { ok: true, status: 200, raw: null }

type Kind = 'reply' | 'typing' | 'stream'

function setup(payload: WebhookPayload) {
  const calls: Array<{ kind: Kind; options: SendOptions | undefined }> = []
  const record = (kind: Kind, options: SendOptions | undefined) => {
    calls.push({ kind, options })
    return { ...OK, messageId: 'sent' }
  }
  const sender: Sender = {
    sendMessage: async (_t, _m, options) => record('reply', options),
    typing: async (_u, _s, options) => record('typing', options),
    streamChunk: async (_u, _c, options) => record('stream', options),
  }
  return { session: buildSession(payload, { botId: 'b', sender, maxPassiveReplies: 5 }), calls }
}

const c2cMessage: WebhookPayload = {
  op: 0,
  id: 'C2C_MESSAGE_CREATE:e1',
  t: 'C2C_MESSAGE_CREATE',
  d: { id: 'm1', content: 'hi', author: { user_openid: 'U1' } },
}

describe('结构化卡片', () => {
  it('保留 QQ 事件名和原对象，未知字段、链接参数不经正文处理', () => {
    const fields = { tag: 'QQ音乐', jump_url: 'https://example.org/?id=001&src=qq', extra: [null, false] }
    const ark = { ark_type: 'tuwen', ark_name: '图文H5', prompt: '[分享]示例', fields, extension: 1 }
    const { session } = setup({ op: 0, t: 'GROUP_MESSAGE_CREATE', d: { message_type: 3, ark_data: ark } })
    expect(session.event).toBe('qq.group.message')
    expect(session.card).toMatchObject({ type: 'tuwen', name: '图文H5', prompt: '[分享]示例', tag: 'QQ音乐' })
    expect(session.card?.source).toBeUndefined()
    expect(session.card?.fields).toBe(fields)
    expect(session.card?.raw).toBe(ark)
  })

  it('保留新卡片类型，缺失或格式异常的字段不参与条件匹配', () => {
    const ark = { ark_type: 'future', fields: ['unknown'] }
    const { session } = setup({ ...c2cMessage, d: { message_type: 3, ark_data: ark } })
    expect(session.card).toMatchObject({ type: 'future', fields: {} })
    expect(session.card?.raw.fields).toBe(ark.fields)
  })

  it.each([
    ['纯文字', 'C2C_MESSAGE_CREATE', { message_type: 0, content: '[卡片消息] 图文H5' }],
    ['引用', 'GROUP_AT_MESSAGE_CREATE', { message_type: 103, msg_elements: [{ message_type: 3, ark_data: {} }] }],
    ['畸形卡片', 'GROUP_MESSAGE_CREATE', { message_type: 3, ark_data: [] }],
    ['非消息事件', 'GROUP_ADD_ROBOT', { message_type: 3, ark_data: {} }],
  ] as const)('%s 不会生成卡片', (_, t, d) => {
    expect(setup({ op: 0, t, d }).session.card).toBeUndefined()
  })
})

it('旧 JS 插件传入空串、false 或 0 时拒绝发送，只有省略目标或传 null 才使用当前会话', async () => {
  const sent: string[] = []
  const session = buildSession(c2cMessage, {
    botId: 'bot', maxPassiveReplies: 5,
    sender: {
      async sendMessage(to) {
        sent.push(to.id)
        return OK
      },
    },
  })
  for (const target of ['', false, 0]) {
    expect((await session.send('不应发送', target as unknown as SendTarget)).ok).toBe(false)
  }
  expect(sent).toEqual([])
  await session.send('省略目标')
  await session.send('空值', null as unknown as SendTarget)
  expect(sent).toEqual(['U1', 'U1'])
})

it('跨群发送后默认撤回最后成功发送的目标；指定 ID 仍撤回当前会话的消息', async () => {
  const recalled: string[] = []
  const sender: Sender = {
    sendMessage: async (to) => ({ ...OK, ok: to.id !== 'C', messageId: 'sent-' + to.id }),
    recallMessage: async (to, id) => {
      recalled.push(`${to.id}/${id}`)
      return true
    },
  }
  const session = buildSession(
    { op: 0, t: 'GROUP_AT_MESSAGE_CREATE', d: { id: 'm', group_openid: 'A' } },
    { botId: 'bot', sender, maxPassiveReplies: 5 },
  )
  await session.reply('本群')
  class Group {
    get scene() { return 'group' as const }
    id = 'B'
  }
  const target = new Group()
  await session.send('另一群', target)
  target.id = 'C'
  await session.send('发送失败', target)
  await session.recall()
  await session.recall('specified')
  expect(recalled).toEqual(['B/sent-B', 'A/specified'])
})

describe('session 用户资料', () => {
  it.each(['GROUP_AT_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE'])('%s 分别读取个人昵称和群昵称，优先使用推送的头像', (t) => {
    const avatar = 'https://thirdqq.qlogo.cn/avatar/qq?size=140&token=test%2Bvalue'
    const { session } = setup({
      op: 0,
      t,
      d: {
        id: 'm1',
        group_openid: 'G1',
        author: { member_openid: 'U1', username: '小林', member_nickname: ' 值班小林 ', avatar },
      },
    })
    expect(session).toMatchObject({ userName: '小林', groupNickname: '值班小林', avatarUrl: avatar, userId: 'U1' })
  })

  it.each([undefined, '  '])('旧载荷或空白群昵称回退到原有个人昵称和头像：%j', (member_nickname) => {
    const { session } = setup({
      op: 0,
      t: 'GROUP_AT_MESSAGE_CREATE',
      d: { id: 'm1', group_openid: 'G1', username: '小林', author: { member_openid: 'U1', member_nickname } },
    })
    expect(session.userName).toBe('小林')
    expect(session.groupNickname).toBeUndefined()
    expect(session.avatarUrl).toBe('https://thirdqq.qlogo.cn/qqapp/b/U1/640')
  })

  it('单聊读取个人昵称和头像，群昵称为空', () => {
    const avatar = 'https://thirdqq.qlogo.cn/avatar/qq'
    const { session } = setup({
      ...c2cMessage,
      d: { id: 'm1', author: { user_openid: 'U1', username: '小林', member_nickname: '值班小林', avatar } },
    })
    expect(session).toMatchObject({ userName: '小林', avatarUrl: avatar })
    expect(session.groupNickname).toBeUndefined()
  })

  it.each(['not a URL', 'data:image/png;base64,AA=='])('头像地址不可用时回退到 CDN：%s', (avatar) => {
    const { session } = setup({ ...c2cMessage, d: { id: 'm1', author: { user_openid: 'U1', avatar } } })
    expect(session.avatarUrl).toBe('https://thirdqq.qlogo.cn/qqapp/b/U1/640')
  })
})

describe('session.typing 的 msg_seq', () => {
  it('typing 从同一个计数器取号，第一条回复不再撞 1', async () => {
    const { session, calls } = setup(c2cMessage)
    await session.typing(5)
    await session.reply('好了')
    expect(calls).toEqual([
      { kind: 'typing', options: { messageId: 'm1', msgSeq: 1 } },
      { kind: 'reply', options: { messageId: 'm1', msgSeq: 2 } },
    ])
  })

  it('typing 不占被动回复上限：前面 typing 过，照样能回满 5 条', async () => {
    const { session, calls } = setup(c2cMessage)
    await session.typing()
    await session.typing()
    const results = []
    for (let i = 0; i < 6; i++) results.push(await session.reply(`第 ${i + 1} 条`))
    expect(results.map((r) => r.ok)).toEqual([true, true, true, true, true, false])
    expect(results[5]!.error).toContain('上限 5')
    expect(calls.filter((c) => c.kind === 'reply').map((c) => c.options?.msgSeq)).toEqual([3, 4, 5, 6, 7])
  })

  it('一个流占一个序号，与 typing、普通回复不撞号', async () => {
    const { session, calls } = setup(c2cMessage)
    await session.typing()
    const w = session.stream()
    await w.write('你')
    await w.end('好')
    await session.reply('补一句')
    expect(calls.map((c) => [c.kind, c.options?.msgSeq])).toEqual([
      ['typing', 1],
      ['stream', 2],
      ['stream', 2],
      ['reply', 3],
    ])
  })

  it('凭 event_id 也照样取号；没有被动凭据时照旧不带序号', async () => {
    const friend = setup({ op: 0, id: 'FRIEND_ADD:e2', t: 'FRIEND_ADD', d: { openid: 'U1', timestamp: 0 } })
    await friend.session.typing()
    expect(friend.calls.map((c) => c.options)).toEqual([{ eventId: 'FRIEND_ADD:e2', msgSeq: 1 }])

    // 没有消息 id，也不是可凭 event_id 回复的事件
    const bare = setup({ op: 0, id: 'C2C_MESSAGE_CREATE:e3', t: 'C2C_MESSAGE_CREATE', d: { author: { user_openid: 'U1' } } })
    await bare.session.typing()
    expect(bare.calls.map((c) => c.options)).toEqual([{}])
  })

  it('群聊里 typing 仍然直接失败，不消耗序号', async () => {
    const { session, calls } = setup({
      op: 0,
      id: 'GROUP_AT_MESSAGE_CREATE:e4',
      t: 'GROUP_AT_MESSAGE_CREATE',
      d: { id: 'm4', content: 'hi', author: { member_openid: 'U1' }, group_openid: 'G1' },
    })
    expect((await session.typing()).ok).toBe(false)
    await session.reply('hi')
    expect(calls).toEqual([{ kind: 'reply', options: { messageId: 'm4', msgSeq: 1 } }])
  })
})

describe('session 事件与消息 ID 归一化', () => {
  it('外层 ID 为空串时回退到数据 ID 或时间戳，空消息 ID 不作为被动凭据', () => {
    const withDataId = setup({ op: 0, id: '', t: 'GROUP_ADD_ROBOT', d: { id: 'data-1', group_openid: 'G1' } }).session
    expect(withDataId.id).toBe('GROUP_ADD_ROBOT:data-1')

    const withZeroId = setup({ op: 0, id: '', t: 'GROUP_ADD_ROBOT', d: { id: 0, group_openid: 'G1' } }).session
    expect(withZeroId.id).toBe('GROUP_ADD_ROBOT:0')

    const emptyAll = setup({ op: 0, id: '', t: 'C2C_MESSAGE_CREATE', d: { id: '', author: { user_openid: 'U1' } } }).session
    expect(emptyAll.id).toMatch(/^C2C_MESSAGE_CREATE:\d+$/)
    expect(emptyAll.messageId).toBeUndefined()
    expect(emptyAll.canReply).toBe(false)
  })
})
