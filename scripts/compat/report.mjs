// 未指定 --base 时，只豁免固定提交在特定环节的已知异常。
const known = {
  'agent-85418c25': 'build', 'agent-c55af717': 'build', 'agent-138d472f': 'build',
  // 仅豁免两条群消息事件缺失 priority: 10 的原始差异。
  'qqadmin-13d088af': '清单 events 70f44de562a30c986117444c8f51a8ee623bfe6bb5f5ab9c6cc0abea0292b672',
  'wifepicker-00db168d': '清单 events ca46eb7714ca326ed7cd7e73f0272548fef1e50617a6b2598dd78e000db77d1c',
  'llm-32d283d4': 'llm', 'llm-4ca07ee1': 'llm', 'llm-93fb155f': 'llm', 'llm-ccee9532': 'llm', 'llm-ecb3e3b1': 'llm',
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
    if (!c.ok) errors.push(`${key} #${n} ${c.sample}`)
  }
  return errors
}

function expected(key, issue) {
  switch (known[key]) {
    case 'build': return issue.startsWith('打包 插件 agent 的 durableObjects 键名与入口的导出名不一致')
    case 'llm': return /^(manifest|declared) command \/llm #1 .*没有在 depends 中声明服务 llm/.test(issue)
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
  const result = { known: [], regressions: [], changed: [] }
  for (const row of rows) {
    const old = before.get(row.key)
    const errors = issues(row)
    const prior = old && issues(old)
    const added = errors.filter((issue) => !(prior ? prior.includes(issue) : expected(row.key, issue)))
    if (added.length) {
      result.regressions.push([row.key, ...added])
      continue
    }
    if (errors.length) result.known.push(row.key)
    if (!old?.hash || !row.hash) continue
    // 同一命令可能执行多次。按顺序比对调用及输出，排除原来失败、这次恢复的用例。
    const index = old.checks.findIndex((c, i) => {
      const next = row.checks[i]
      return !next || c.mode !== next.mode || c.kind !== next.kind || c.label !== next.label ||
        (c.ok === next.ok && c.hash !== next.hash)
    })
    const first = old.checks[index] ?? row.checks[old.checks.length]
    if (first) result.changed.push([row.key, first.mode, first.kind, first.label])
  }
  return result
}
