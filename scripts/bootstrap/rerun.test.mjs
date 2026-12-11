import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BUILD_COMMAND,
  BUILD_PATH_EXCLUDES,
  DEPLOY_COMMAND,
  deployEnv,
  inspectWorker,
  manifestFilePayload,
  planTriggerSetup,
  runBootstrap,
} from './lib.mjs'

const ok = (result) => new Response(JSON.stringify({ success: true, errors: [], result }))
const fail = (status, code, message) => new Response(JSON.stringify({ success: false, errors: [{ code, message }], result: null }), { status })

function stubFetch(...responses) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url) => {
      const next = responses.shift()
      if (!next) throw new Error(`多出来的请求：${url}`)
      return next
    }),
  )
}

afterEach(() => vi.unstubAllGlobals())

describe('重跑引导：先看 Worker 部署过没有', () => {
  it('脚本不存在（404）= 首次部署；有就列出 secret 名；其余失败照常抛', async () => {
    stubFetch(fail(404, 10007, 'workers.api.error.script_not_found'))
    expect(await inspectWorker('tok', 'acc', 'qqbot')).toEqual({ exists: false, secretNames: [] })
    stubFetch(ok([{ name: 'ADMIN_TOKEN' }, { name: 'CF_BUILDS_TOKEN' }]))
    expect(await inspectWorker('tok', 'acc', 'qqbot')).toEqual({ exists: true, secretNames: ['ADMIN_TOKEN', 'CF_BUILDS_TOKEN'] })
    stubFetch(fail(403, 10000, 'Authentication error'))
    await expect(inspectWorker('tok', 'acc', 'qqbot')).rejects.toThrow('Authentication error')
  })

  it('首次部署走 wrangler 建脚本；重跑走带健康检查的路径，并同步 Cron 与 workers.dev', () => {
    const first = deployEnv({ token: 't', accountId: 'a', workerName: 'qqbot', bindings: { kvId: 'kv', d1Id: 'd1', r2Name: 'r2' } })
    expect(first).toMatchObject({ INITIAL_BOOTSTRAP: 'true', CF_KV_ID: 'kv', CF_D1_ID: 'd1', CF_R2_NAME: 'r2' })
    expect(first.BOOTSTRAP_REDEPLOY).toBeUndefined()
    const again = deployEnv({ token: 't', accountId: 'a', workerName: 'qqbot', bindings: { kvId: 'kv' }, redeploy: true })
    expect(again).toMatchObject({ BOOTSTRAP_REDEPLOY: 'true' })
    expect(again.INITIAL_BOOTSTRAP).toBeUndefined()
  })

  it('没有 D1 / R2（none、R2 降级）明确传 none：缺省会被部署护栏当成「没解析出来」拒绝', () => {
    expect(deployEnv({ token: 't', accountId: 'a', bindings: { kvId: 'kv' }, redeploy: true })).toMatchObject({ CF_D1_ID: 'none', CF_R2_NAME: 'none' })
  })

  it('重跑写入 MANIFEST_FILE 时保留 retiredDoClasses（防卸载带 DO 的插件后被 Cloudflare 10064 拒绝）', () => {
    const retired = [{ className: 'P_agent_Agent', plugin: 'agent', retiredAt: 1700000000000 }]
    expect(manifestFilePayload({})).toBeNull()
    expect(manifestFilePayload({ installedPlugins: [], retiredDoClasses: [] })).toEqual({ plugins: [] })
    expect(manifestFilePayload({ installedPlugins: [], retiredDoClasses: retired })).toEqual({
      plugins: [],
      retiredDoClasses: retired,
    })
    const plugins = [{ name: 'weather', version: '1.0.0', source: 'git:a/weather@abc1234' }]
    expect(manifestFilePayload({ installedPlugins: plugins, retiredDoClasses: retired })).toEqual({
      plugins,
      retiredDoClasses: retired,
    })
  })

  it('沿用原密码时不在远端操作之前拦，交由后续检查 Worker 上是否已有', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('network down')
    })
    vi.stubGlobal('fetch', fetchSpy)
    await expect(runBootstrap({ token: 'tok', keepAdminToken: true, repoRoot: '/x' })).rejects.toThrow()
    expect(fetchSpy).toHaveBeenCalled()
  })
})

describe('重跑时连接仓库这一步做哪些事', () => {
  const trigger = { uuid: 'tr', branch: 'main', pathExcludes: [...BUILD_PATH_EXCLUDES], buildCommand: BUILD_COMMAND, deployCommand: DEPLOY_COMMAND, buildCaching: true }
  const env = { MANIFEST_URL: { value: 'https://m', isSecret: false }, MANIFEST_TOKEN: { value: null, isSecret: true } }

  it('配置全都一致、上次构建成功：什么都不写，也不补跑', () => {
    expect(planTriggerSetup({ trigger, env, manifestUrl: 'https://m', buildToken: null, lastOutcome: 'success' })).toEqual({
      updateSettings: false,
      updateUrl: false,
      manifestToken: 'keep',
      startBuild: false,
    })
  })

  it('命令变了（破坏性更新之后重跑）：改命令、补跑一次；MANIFEST_TOKEN 对得上就不换', () => {
    const plan = planTriggerSetup({ trigger: { ...trigger, buildCommand: 'old' }, env, manifestUrl: 'https://m', buildToken: null, lastOutcome: 'success' })
    expect(plan).toMatchObject({ updateSettings: true, updateUrl: false, manifestToken: 'keep', startBuild: true })
  })

  it('上次构建没成功、trigger 上没有 MANIFEST_TOKEN、或读不到现状：换一个新值并补跑', () => {
    expect(planTriggerSetup({ trigger, env, manifestUrl: 'https://m', buildToken: null, lastOutcome: 'failure' }).manifestToken).toBe('rotate')
    expect(planTriggerSetup({ trigger, env: { MANIFEST_URL: env.MANIFEST_URL }, manifestUrl: 'https://m', buildToken: null, lastOutcome: 'success' }).manifestToken).toBe('rotate')
    expect(planTriggerSetup({ trigger: { ...trigger, buildCommand: undefined }, env: null, manifestUrl: 'https://m', buildToken: null, lastOutcome: null })).toEqual({
      updateSettings: true,
      updateUrl: true,
      manifestToken: 'rotate',
      startBuild: true,
    })
  })

  it('这次手里有 BUILD_TOKEN 的值（首次、显式给了）就照写；清单地址变了只改地址', () => {
    expect(planTriggerSetup({ trigger, env, manifestUrl: 'https://m', buildToken: 'bt', lastOutcome: 'success' }).manifestToken).toBe('write')
    expect(planTriggerSetup({ trigger, env, manifestUrl: 'https://new', buildToken: null, lastOutcome: 'success' })).toMatchObject({ updateUrl: true, manifestToken: 'keep', startBuild: true })
  })
})
