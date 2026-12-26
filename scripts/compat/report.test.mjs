import { expect, it } from 'vitest'
import { compare, summarize } from './report.mjs'

const check = { mode: 'manifest', kind: 'command', label: '/llm', ok: true, hash: 'a', sample: 'ok' }
const row = { key: 'llm-32d283d4', hash: 'built', fields: [], checks: [check] }
const failure = { ...check, ok: false, hash: 'b', sample: '插件 llm 没有在 depends 中声明服务 llm' }

it('仅固定样本的已知错误可以通过，新样本或新原因仍报告回归', () => {
  const old = { ...row, checks: [failure] }
  expect(compare([old]).known).toEqual([old.key])
  expect(compare([{ ...old, key: 'llm-00000000' }]).regressions).toHaveLength(1)
  expect(compare([{ ...row, checks: [{ ...failure, sample: '其他异常' }] }]).regressions).toHaveLength(1)
  expect(compare([row], [old])).toEqual({ known: [], changed: [], regressions: [] })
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
