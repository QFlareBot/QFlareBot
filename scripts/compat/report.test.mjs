import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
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

it('同样的错误仅豁免原来的调用位置，第二次失败或错误位置互换都算回归', () => {
  const base = [{ ...row, checks: [failure, check] }]
  for (const checks of [[failure, failure], [check, failure]]) {
    expect(compare([{ ...row, checks }], base).regressions).toEqual([[row.key, expect.stringContaining('#2')]])
  }
  expect(compare([{ ...row, checks: [check, check] }], base)).toEqual({ known: [], changed: [], regressions: [] })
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
