import { readFileSync } from 'node:fs'

const release = JSON.parse(readFileSync(0, 'utf8'))
const { tag_name: tag, published_at: publishedAt, html_url: url, body, draft, prerelease } = release
if (!/^v\d+\.\d+\.\d+$/.test(tag) || !Number.isFinite(Date.parse(publishedAt)) || typeof url !== 'string' || !url || draft || prerelease) {
  throw new Error('GitHub 没有返回有效的正式版')
}

// tag 附注也可以有「提交」标题，按末尾的对比链接和提交行识别自动追加的清单。
const notes = (body ?? '').trim()
const lines = notes.split(/\r?\n/)
const heading = lines.lastIndexOf('## 提交')
const footer = lines.at(-1)
const comparePrefix = `完整对比：${url.split('/releases/tag/')[0]}/compare/`
const hasCommitList = heading >= 0 && footer?.startsWith(comparePrefix) && footer.endsWith(`...${tag}`) &&
  lines.slice(heading + 1, -1).every((line) => !line || /^- .* \([0-9a-f]+\)$/.test(line))
const summary = hasCommitList ? lines.slice(0, heading).join('\n').trim() : notes
process.stdout.write(JSON.stringify({ version: tag.slice(1), publishedAt, url, summary }, null, 2) + '\n')
