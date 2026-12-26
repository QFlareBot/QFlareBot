// 未指定 --base 时，只豁免固定提交在特定环节的已知异常。
const known = {
  'agent-85418c25': 'build', 'agent-c55af717': 'build', 'agent-138d472f': 'build',
  // 仅豁免两条群消息事件缺失 priority: 10 的原始差异。
  'qqadmin-13d088af': '清单 events 70f44de562a30c986117444c8f51a8ee623bfe6bb5f5ab9c6cc0abea0292b672',
  'wifepicker-00db168d': '清单 events ca46eb7714ca326ed7cd7e73f0272548fef1e50617a6b2598dd78e000db77d1c',
  'llm-32d283d4': 'llm', 'llm-4ca07ee1': 'llm', 'llm-93fb155f': 'llm', 'llm-ccee9532': 'llm', 'llm-ecb3e3b1': 'llm',
}

// 5 份旧清单都有同一个未声明服务错误，只认整次输出的摘要，不能用截短的样例放行。
const llmFailure = 'command /llm #1 fb6f18819b03f585b0087f5433ddbb84157420dceaa40d4b5351ceee3df194ba'

// 失败前也可能已经回复或调用 API。两条路径共用同一份去掉动态 ID、时间戳的输出。
export function eventOutput(b, code, lifecycleError) {
  const result = {
    message: b.outbox?.map((o) => [o.target, o.message, o.options?.msgSeq]),
    matches: b.matched,
    denied: b.denied,
    acks: b.acks?.map((a) => a.code),
    streams: b.streams,
    api: b.apiCalls?.map((a) => [a.method, a.args]),
    errors: b.errors,
  }
  if (b.recalls?.length) result.recalls = b.recalls
  if (b.typing?.length) result.typing = b.typing.map((t) => [t.userOpenid, t.seconds, t.options?.msgSeq])
  if (code === 200 && !b.errors?.length && !lifecycleError) return result
  // waitUntil 已独立计入 errors，日志截断不应改变同一错误的摘要。
  const logs = b.logs?.filter((l) => l.level === 'error' && l.scope !== 'waitUntil')
    .map((l) => [l.scope, l.message, l.data?.message])
  return [code, b.error, lifecycleError, logs, result]
}

function issues(row) {
  if (row.error) return ['打包 ' + row.error]
  const errors = row.fields.map((field) => `清单 ${field} ${row.fieldHashes?.[field] ?? '缺少摘要'}`)
  // 每种清单按用例分别计次，前一次成功也占一个序号。
  const counts = new Map()
  for (const c of row.checks) {
    const key = `${c.mode} ${c.kind} ${c.label}`
    const n = (counts.get(key) ?? 0) + 1
    counts.set(key, n)
    if (!c.ok) errors.push(`${key} #${n} ${c.hash} ${c.sample}`)
  }
  return errors
}

function expected(key, issue) {
  switch (known[key]) {
    case 'build': return issue.startsWith('打包 插件 agent 的 durableObjects 键名与入口的导出名不一致')
    case 'llm': return ['manifest', 'declared'].some((mode) => issue.startsWith(`${mode} ${llmFailure} `))
    default: return issue === known[key]
  }
}

export function summarize(rows) {
  const checks = rows.flatMap((r) => r.checks)
  return {
    samples: rows.length,
    built: rows.filter((r) => r.hash).length,
    matched: rows.filter((r) => r.hash && !r.fields.length).length,
    passed: rows.filter((r) => !issues(r).length).length,
    checks: checks.length,
    passedChecks: checks.filter((c) => c.ok).length,
  }
}

/** 逐个样本比较，避免一个旧问题恢复把另一个新问题抵消。 */
export function compare(rows, baseline) {
  const before = new Map(baseline?.map((r) => [r.key, r]))
  const result = { known: [], regressions: [], changed: [], increases: [] }
  for (const row of rows) {
    const old = before.get(row.key)
    const errors = issues(row)
    const prior = old && issues(old)
    const added = errors.filter((issue) => !(prior ? prior.includes(issue) : expected(row.key, issue)))
    if (added.length) result.regressions.push([row.key, ...added])
    else if (errors.length) result.known.push(row.key)
    if (!old?.hash || !row.hash) continue
    // 同一命令可能执行多次。按顺序比对调用及输出，排除原来失败、这次恢复的用例。
    let first
    for (let i = 0; i < Math.max(old.checks.length, row.checks.length); i++) {
      const prev = old.checks[i]
      const c = row.checks[i]
      if (!prev || !c || prev.mode !== c.mode || prev.kind !== c.kind || prev.label !== c.label) {
        first ??= prev ?? c
        continue
      }
      if (prev.ok !== c.ok) continue
      if (prev.hash !== c.hash) {
        first ??= prev
        if (!c.ok) continue
      }
      // 相同的失败路径也会读写存储。
      const action = c.kind === 'scheduled' ? 'scheduled 整轮' : `${c.kind} ${c.label}`
      const label = `${row.key} ${c.mode} #${i + 1} ${action}`
      result.increases.push(...increasesFor(label, c.usage, prev.usage))
    }
    if (first && !added.length) result.changed.push([row.key, first.mode, first.kind, first.label])
  }
  return result
}

// 每个场景独立设上限，没列出的计数均为 0。
const budgets = {
  'miss-cold': { d1: 4, changes: 1, 'kv.get': 1 },
  'miss-warm': { d1: 1, changes: 1 },
  'non-at-cold': { d1: 4, changes: 1, 'kv.get': 1 },
  'non-at-warm': { d1: 1, changes: 1 },
  'command-cold': { d1: 4, changes: 1, 'kv.get': 2, 'kv.put': 1 },
  'command-warm': { d1: 1, changes: 1 },
  'command-duplicate': { d1: 1 },
  'kv-only-cold': { 'kv.get': 3, 'kv.put': 2 },
  'kv-only-warm': { 'kv.get': 1, 'kv.put': 1 },
  'kv-only-duplicate': { 'kv.get': 1 },
  'cron-cold': { d1: 8 },
  'cron-warm': { d1: 1 },
  'cron-ledger': { d1: 2 },
}

function increasesFor(label, usage, limit) {
  const increases = []
  for (const [key, n] of Object.entries(usage)) {
    if (n > (limit[key] ?? 0)) increases.push([label, key, limit[key] ?? 0, n])
  }
  return increases
}

export function quotaIncreases(usage, before = budgets) {
  for (const label of Object.keys({ ...before, ...usage })) {
    if (!Object.hasOwn(budgets, label)) throw new Error('未设置额度上限的场景 ' + label)
  }
  return Object.keys(budgets).flatMap((label) => {
    if (!usage[label] || !before[label]) throw new Error('缺少额度场景 ' + label)
    return increasesFor(label, usage[label], before[label])
  })
}
