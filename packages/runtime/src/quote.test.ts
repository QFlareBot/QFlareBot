import { describe, expect, it } from 'vitest'
import type { RawMessageEvent } from '@qqbot/api'
import { buildQuote } from './quote.js'
import { buildSession } from './session.js'

const msg = (d: Partial<RawMessageEvent>): RawMessageEvent => ({ id: 'm', content: 'answer', ...d })

describe('buildQuote（session.quote）', () => {
  it('引用消息：id、原文、附件、被引用消息的 ref index 都读出来', () => {
    const quote = buildQuote(
      msg({
        message_type: 103,
        message_reference: { message_id: 'quoted-1' },
        msg_elements: [
          { content: '<@BOT> 原文 ', attachments: [{ url: 'img.example.com/q.png', content_type: 'image/png', filename: 'q.png' }] },
        ],
        message_scene: { ext: ['msg_idx=REFIDX_self', 'ref_msg_idx=REFIDX_quoted'] },
      }),
    )
    expect(quote).toEqual({
      messageId: 'quoted-1',
      content: '<@BOT> 原文 ',
      attachments: [{ url: 'https://img.example.com/q.png', contentType: 'image/png', filename: 'q.png' }],
      refIndex: 'REFIDX_quoted',
    })
  })

  it('没有 message_reference 时 id 取 msg_elements[0] 的 id / message_id', () => {
    expect(buildQuote(msg({ message_type: 103, msg_elements: [{ id: 'e1' }] }))?.messageId).toBe('e1')
    expect(buildQuote(msg({ message_type: '103' as unknown as number, msg_elements: [{ message_id: 'e2' }] }))?.messageId).toBe('e2')
  })

  it('不是 103 就不读 msg_elements；只有 message_reference 或 ref_msg_idx 也算引用', () => {
    expect(buildQuote(msg({ message_type: 0, msg_elements: [{ id: 'e1', content: 'x' }] }))).toBeUndefined()
    expect(buildQuote(msg({ message_reference: { message_id: 'r1' } }))).toEqual({
      messageId: 'r1',
      content: '',
      attachments: [],
      refIndex: undefined,
    })
    expect(buildQuote(msg({ message_scene: { ext: ['ref_msg_idx=REFIDX_q'] } }))).toMatchObject({ messageId: '', refIndex: 'REFIDX_q' })
  })

  it('推送不带 id 时拿 ref index 问 lookup；ref index 没在 ext 里就取 msg_elements[0].msg_idx', () => {
    const lookup = (ref: string) => (ref === 'REFIDX_q' ? 'found' : undefined)
    // 腾讯官方适配器类型里的群引用消息：没有 message_reference，被引用那条只有 msg_idx 和原文
    const group = msg({ message_type: 103, msg_elements: [{ msg_idx: 'REFIDX_q', content: '原文' }] })
    expect(buildQuote(group, lookup)).toEqual({ messageId: 'found', content: '原文', attachments: [], refIndex: 'REFIDX_q' })
    expect(buildQuote(group)?.messageId).toBe('')
    expect(buildQuote(msg({ message_scene: { ext: ['ref_msg_idx=REFIDX_other'] } }), lookup)?.messageId).toBe('')
    // 推送自带 id 时不查
    expect(buildQuote(msg({ message_reference: { message_id: 'r1' }, message_scene: { ext: ['ref_msg_idx=REFIDX_q'] } }), lookup)?.messageId).toBe('r1')
  })

  it('message_reference 里是 ref index 时不当消息 id', () => {
    const quote = buildQuote(msg({ message_reference: { message_id: 'REFIDX_q' } }), () => 'found')
    expect(quote).toMatchObject({ messageId: 'found', refIndex: 'REFIDX_q' })
  })

  it('没引用或仅带无标识的 103 被动回显时返回 undefined', () => {
    expect(buildQuote(msg({}))).toBeUndefined()
    expect(buildQuote(msg({ message_scene: { ext: ['msg_idx=REFIDX_self'] } }))).toBeUndefined()
    // 被动回复场景 QQ 可能下发 message_type=103 且把上一条消息塞进 msg_elements，但不带任何引用标识
    expect(
      buildQuote(
        msg({
          message_type: 103,
          msg_elements: [{ content: '上一条机器人回复', attachments: [] }],
        }),
      ),
    ).toBeUndefined()
    expect(
      buildQuote(
        msg({
          message_type: 103,
          message_reference: { message_id: '  ' },
          message_scene: { ext: ['ref_msg_idx=  '] },
          msg_elements: [{ id: ' ', message_id: '', msg_idx: ' ', content: '空白标识不算引用' }],
        }),
      ),
    ).toBeUndefined()
  })

  it.each([undefined, [], 'x', [null]])('103 缺少有效原文时无引用标识返回 undefined，有标识保留空原文，均不抛：%j', (elements) => {
    expect(buildQuote(msg({ message_type: 103, msg_elements: elements as RawMessageEvent['msg_elements'] }))).toBeUndefined()
    expect(
      buildQuote(
        msg({
          message_type: 103,
          message_scene: { ext: ['ref_msg_idx=REFIDX_q'] },
          msg_elements: elements as RawMessageEvent['msg_elements'],
        }),
      ),
    ).toEqual({ messageId: '', content: '', attachments: [], refIndex: 'REFIDX_q' })
  })

  it.each([
    '[附件1] 类型:图片 URL:https://multimedia.example.com/chart.png',
    '=== 消息 1 ===\n[消息类型] 引用消息\n[附件1] 类型:图片 文件名:chart.png 尺寸:2117x287 大小:57.3KB URL:https://multimedia.example.com/chart.png\n\n=== 消息 2 ===\n[消息内容] old text',
  ])('引用正文里形似附件描述的文本原样保留，不从纯文本推断附件', (quotedContent) => {
    expect(
      buildQuote(
        msg({
          message_type: 103,
          message_reference: { message_id: 'quoted-1' },
          msg_elements: [{ content: quotedContent, attachments: [] }],
        }),
      ),
    ).toEqual({
      messageId: 'quoted-1',
      content: quotedContent,
      attachments: [],
      refIndex: undefined,
    })
  })

  it('挂在 session 上', () => {
    const sender = { sendMessage: async () => ({ ok: true, status: 200, raw: null }) }
    const session = buildSession(
      {
        op: 0,
        id: 'x',
        t: 'GROUP_AT_MESSAGE_CREATE',
        d: { id: 'm', content: '撤回', group_openid: 'G1', author: { member_openid: 'U1' }, message_reference: { message_id: 'q1' } },
      },
      { botId: 'b', sender, maxPassiveReplies: 5 },
    )
    expect(session.quote?.messageId).toBe('q1')
    expect(session.refIndex).toBeUndefined()
  })
})
