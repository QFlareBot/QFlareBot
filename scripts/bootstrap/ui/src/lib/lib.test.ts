import { describe, expect, it } from 'vitest'
import { resourcePlan } from './names.js'

describe('resourcePlan', () => {
  const base = { workerName: '', defaultWorkerName: 'qqbot', kvName: '', d1Name: '', r2Name: '' }

  it('留空用默认名，R2 默认是 <Worker名>-artifacts', () => {
    expect(resourcePlan(base).map((r) => r.name)).toEqual(['qqbot', 'qqbot', 'qqbot', 'qqbot-artifacts'])
    expect(resourcePlan({ ...base, workerName: ' bot ' }).map((r) => r.name)).toEqual(['bot', 'bot', 'bot', 'bot-artifacts'])
  })

  it('none 表示不启用；KV 必须有，填 none 也按 Worker 名', () => {
    const plan = resourcePlan({ ...base, kvName: 'none', d1Name: 'none', r2Name: 'none' })
    expect(plan.map((r) => r.name)).toEqual(['qqbot', 'qqbot', null, null])
  })
})
