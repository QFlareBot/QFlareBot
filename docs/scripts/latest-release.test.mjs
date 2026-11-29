import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const repo = 'https://github.com/QFlareBot/QFlareBot'
const script = fileURLToPath(new URL('./latest-release.mjs', import.meta.url))
const footer = `完整对比：${repo}/compare/v0.7.3...v0.8.0`

function generateRelease(body) {
  return JSON.parse(execFileSync(process.execPath, [script], {
    encoding: 'utf8',
    input: JSON.stringify({
      tag_name: 'v0.8.0',
      published_at: '2026-11-27T06:01:46Z',
      html_url: `${repo}/releases/tag/v0.8.0`,
      body,
    }),
  }))
}

describe('面板发布摘要', () => {
  it('保留 tag 附注中的同名标题，只移除自动追加的提交清单', () => {
    const notes = '发布摘要\n\n## 提交\n\n- 插件可以使用邮件服务\n\n## 升级\n\n同步上游即可'
    const body = [notes, '', '## 提交', '', '- feat: 支持邮件 (845119f)', '', footer].join('\n')
    expect(generateRelease(body)).toEqual({
      version: '0.8.0',
      publishedAt: '2026-11-27T06:01:46Z',
      url: `${repo}/releases/tag/v0.8.0`,
      summary: notes,
    })
  })

  it('没有自动追加的清单时，保留完整的附注', () => {
    const notes = '## 提交\n\n这些说明需要保留'
    expect(generateRelease(notes).summary).toBe(notes)
  })

  it('自动追加的清单没有提交时，也只保留附注', () => {
    const body = ['发布摘要', '', '## 提交', '', '', footer].join('\r\n')
    expect(generateRelease(body).summary).toBe('发布摘要')
  })
})
