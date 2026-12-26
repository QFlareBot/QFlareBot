import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { compare, eventOutput, quotaIncreases, summarize } from './report.mjs'

const check = { mode: 'manifest', kind: 'command', label: '/llm', ok: true, hash: 'a', sample: 'ok', usage: {} }
const row = { key: 'llm-32d283d4', hash: 'built', fields: [], checks: [check] }
function failedCommand(extra = {}) {
  const message = '插件 llm 没有在 depends 中声明服务 llm'
  const sample = JSON.stringify(eventOutput({
    outbox: [], matched: [{ plugin: 'llm', kind: 'command', name: 'llm' }],
    denied: [], acks: [], streams: [], apiCalls: [],
    errors: [{ plugin: 'llm', stage: 'command:llm', message }],
    logs: [{ level: 'error', scope: 'runtime', message: '插件执行出错', data: { message } }],
    ...extra,
  }, 200))
  return { ...check, ok: false, hash: createHash('sha256').update(sample).digest('hex'), sample: sample.slice(0, 210) }
}
const failure = failedCommand()

it.each([
  { outbox: [{ target: { scene: 'group', id: 'G1' }, message: '意外回复' }] },
  { recalls: ['dry-run-1'] },
  { typing: [{ userOpenid: 'U1', seconds: 5, options: { msgSeq: 1 } }] },
])('已知错误前新增动作 %j，默认检查和基线对照均报告回归', (action) => {
  const extra = failedCommand(action)
  for (const base of [undefined, [{ ...row, checks: [failure] }]]) {
    expect(compare([{ ...row, checks: [extra] }], base).regressions).toHaveLength(1)
  }
})

it('成功时保留撤回对象和输入状态的目标、时长、序号，忽略随机消息 ID', () => {
  const typing = [{ userOpenid: 'U1', seconds: 5, options: { messageId: 'random', msgSeq: 2 } }]
  expect(eventOutput({ recalls: ['m1'], typing }, 200)).toMatchObject({
    recalls: ['m1'], typing: [['U1', 5, 2]],
  })
})

it('后台错误日志被截断不改变失败摘要，也不掩盖新增写入', () => {
  const errors = [{ stage: 'waitUntil', message: '后台错误' }]
  const logs = [{ level: 'error', scope: 'waitUntil', message: '后台任务执行失败' }]
  const before = failedCommand({ errors, logs })
  const after = failedCommand({ errors, logs: [] })
  const diff = compare([{ ...row, checks: [{ ...after, usage: { 'kv.put': 1 } }] }], [{ ...row, checks: [before] }])
  expect(diff.regressions).toEqual([])
  expect(diff.increases).toEqual([[expect.any(String), 'kv.put', 0, 1]])
})

it('仅固定样本的已知错误可以通过，新样本或新原因仍报告回归', () => {
  const old = { ...row, checks: [failure] }
  expect(compare([old]).known).toEqual([old.key])
  expect(compare([{ ...old, key: 'llm-00000000' }]).regressions).toHaveLength(1)
  // 新增错误可能在样例截断位置之后。
  expect(compare([{ ...row, checks: [{ ...failure, hash: 'changed' }] }]).regressions).toHaveLength(1)
  expect(compare([row], [old])).toEqual({ known: [], changed: [], regressions: [], increases: [] })
})

it('已知异常恢复不能抵消另一份样本的打包错误', () => {
  const other = { ...row, key: 'other' }
  const target = [row, { key: other.key, error: '打包失败', checks: [] }]
  const base = [{ ...row, checks: [failure] }, other]
  expect(compare(target, base).regressions).toHaveLength(1)
  expect(summarize(target)).toMatchObject({ samples: 2, built: 1, matched: 1, passed: 1, checks: 1 })
})

it('显式基线曾经通过，后来复发的历史异常也算回归', () => {
  expect(compare([{ ...row, checks: [failure] }], [row]).regressions).toHaveLength(1)
})

it('同一命令重复执行，第二次结果变化或漏跑都能定位', () => {
  const base = [{ ...row, checks: [check, check] }]
  for (const checks of [[check], [check, { ...check, hash: 'c' }]]) {
    expect(compare([{ ...row, checks }], base).changed).toEqual([[row.key, 'manifest', 'command', '/llm']])
  }
  expect(compare(base, base).changed).toEqual([])
})

it('同样的错误仅豁免原来的调用位置，第二次失败或错误位置互换都算回归', () => {
  const base = [{ ...row, checks: [failure, check] }]
  for (const checks of [[failure, failure], [check, failure]]) {
    expect(compare([{ ...row, checks }], base).regressions).toEqual([[row.key, expect.stringContaining('#2')]])
  }
  expect(compare([{ ...row, checks: [check, check] }], base)).toEqual({ known: [], changed: [], regressions: [], increases: [] })
})

it('按调用比较，第一次省下的查询不能抵消第二次增加的读写', () => {
  const more = { ...check, usage: { d1: 1, 'kv.put': 1 } }
  const target = [{ ...row, checks: [check, more] }]
  expect(compare(target, [{ ...row, checks: [more, check] }]).increases).toEqual([
    [expect.stringContaining('#2'), 'd1', 0, 1],
    [expect.stringContaining('#2'), 'kv.put', 0, 1],
  ])
  expect(compare(target, [{ ...row, checks: [more, failure] }]).increases).toEqual([])
  expect(compare(target).increases).toEqual([])
})

it('同样失败的调用也比较读写，失败恢复时不误报', () => {
  const prior = [{ ...row, checks: [failure] }]
  const usage = { 'kv.put': 1, d1: 2, changes: 1 }
  const diff = compare([{ ...row, checks: [{ ...failure, usage }] }], prior)
  expect(diff.known).toEqual([row.key])
  expect(diff.increases.map((entry) => entry.slice(1))).toEqual([['kv.put', 0, 1], ['d1', 0, 2], ['changes', 0, 1]])
  expect(compare([{ ...row, checks: [{ ...check, usage }] }], prior).increases).toEqual([])
})

it('额度场景漏跑或漏配上限都不能静默通过', () => {
  expect(() => quotaIncreases({})).toThrow('缺少额度场景')
  expect(() => quotaIncreases({ extra: {} })).toThrow('未设置额度上限的场景 extra')
  expect(() => quotaIncreases({}, { extra: {} })).toThrow('未设置额度上限的场景 extra')
})

it('回复变化不遮住其他调用的增量，同次 scheduled 的用量按整轮报告', () => {
  const cron = { ...check, kind: 'scheduled', label: 'votes' }
  const old = { ...row, checks: [check, cron] }
  const next = { ...row, checks: [{ ...check, hash: 'b' }, { ...cron, usage: { changes: 1 } }] }
  const diff = compare([next], [old])
  expect(diff.changed).toHaveLength(1)
  expect(diff.increases).toEqual([[expect.stringContaining('scheduled 整轮'), 'changes', 0, 1]])
})

it('默认豁免只覆盖两种清单各自第一次 /llm 调用', () => {
  const declared = { ...failure, mode: 'declared' }
  expect(compare([{ ...row, checks: [failure, declared] }]).known).toEqual([row.key])
  for (const checks of [[failure, failure, declared], [check, failure], [failure, declared, declared]]) {
    expect(compare([{ ...row, checks }]).regressions).toEqual([[row.key, expect.stringContaining('#2')]])
  }
})

it('旧版群管缺少事件优先级的豁免不覆盖同一字段的新差异', () => {
  const old = {
    ...row, key: 'qqadmin-13d088af', fields: ['events'],
    fieldHashes: { events: '70f44de562a30c986117444c8f51a8ee623bfe6bb5f5ab9c6cc0abea0292b672' },
  }
  const changed = { ...old, fieldHashes: { events: 'missing-join-request' } }
  for (const base of [undefined, [old]]) {
    expect(compare([old], base).known).toEqual([old.key])
    expect(compare([changed], base).regressions).toHaveLength(1)
    expect(compare([{ ...old, fieldHashes: undefined }], base).regressions).toHaveLength(1)
  }
})

it('拒绝同时对照基线和刷新固定样本', () => {
  const cli = fileURLToPath(new URL('./run.mjs', import.meta.url))
  const res = spawnSync(process.execPath, [cli, '--refresh', '--base', 'invalid:ref'], { encoding: 'utf8' })
  expect(res.status).toBe(2)
  expect(res.stderr).toContain('--refresh 不能和 --base 同时使用')
})
