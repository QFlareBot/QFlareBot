import { describe, expect, it } from 'vitest'
import { runCommand } from '@qqbot/sdk/testing'
import type { OutgoingMessage } from '@qqbot/sdk'
import sid from './index.js'

const md = (reply: OutgoingMessage | undefined) => (typeof reply === 'object' ? (reply.markdown?.content ?? '') : '')

describe('sid', () => {
  it('群聊与单聊回复 markdown 代码块，转义特殊字符并按场景展示群字段', async () => {
    const group = await runCommand(sid, 'id', '', {
      session: { memberRole: 'owner', userName: '小_林', groupNickname: '*值班小林*', botName: '*小_助手*' },
    })
    const g = md(group.replies[0])
    for (const part of ['```\nmock-user\n```', '```\nmock-group\n```', '群主', '小\\_林', '\\*值班小林\\*', '\\*小\\_助手\\*']) {
      expect(g).toContain(part)
    }

    const c2c = md((await runCommand(sid, 'sid', '', { session: { scene: 'c2c', targetId: 'U1' } })).replies[0])
    expect(c2c).toContain('```\nU1\n```')
    expect(c2c).not.toMatch(/群昵称|群角色/)
  })

  it('频道场景回退为纯文本回复', async () => {
    const [reply] = (await runCommand(sid, 'sid', '', { session: { scene: 'guild', targetId: 'CH1' } })).replies
    expect(typeof reply).toBe('string')
    expect(reply).toContain('mock-user')
    expect(reply).toContain('CH1')
  })
})
