import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  classifyDeployError,
  compareDeclaredManifest,
  envFromRemoteConfig,
  findDisallowedPmFiles,
  frameworkBuild,
  healthFailures,
  isPathWithin,
  isTransientBuildError,
  isTransientFetchError,
  isTransientInstallFailure,
  isValidPluginName,
  isValidPluginSubdir,
  manifestPolicy,
  planDependencyInstall,
  planDeployFallback,
  pluginCodeEnv,
  scrubbedEnv,
  unresolvedBindings,
} from './deploy-policy.mjs'
import { PLUGIN_WORK_DIR_PREFIX, createPluginWorkDir, installPluginDependencies, stripAncestorPmFiles } from './plugin-build.mjs'

it('构建信息只带提交和仓库名，缺少 Git 元数据时仍能构建', () => {
  const commit = 'a'.repeat(40)
  for (const remote of ['https://builder:example@github.com/user/bot-test.git', 'git@github.com:user/bot-test.git']) {
    expect(frameworkBuild(commit, remote, 123)).toEqual({ builtAt: 123, commit, repository: 'user/bot-test' })
  }
  expect(frameworkBuild(commit, 'https://example.org/user/bot', 123)).toEqual({ builtAt: 123, commit })
  expect(frameworkBuild('HEAD', undefined, 123)).toEqual({ builtAt: 123 })
})

describe('planDependencyInstall', () => {
  const files = (...names) => new Set(['package.json', 'src', ...names])

  it('没有第三方依赖就跳过——零依赖插件的构建与以前完全一样', () => {
    expect(planDependencyInstall({ devDependencies: { '@qqbot/sdk': 'file:../qqbot-workers/packages/sdk' } }, files())).toEqual({ action: 'skip' })
    expect(planDependencyInstall({}, files())).toEqual({ action: 'skip' })
    expect(planDependencyInstall(null, files())).toEqual({ action: 'skip' })
    // 把 SDK 误写进 dependencies 也照旧：它本来就不从 npm 装
    expect(planDependencyInstall({ dependencies: { '@qqbot/sdk': '^0.1.0' } }, files())).toEqual({ action: 'skip' })
  })

  it('按 lockfile 选包管理器：只装 dependencies、不跑安装脚本', () => {
    const pkg = { dependencies: { nanoid: '^5.0.0' } }
    expect(planDependencyInstall(pkg, files('package-lock.json'))).toEqual({
      action: 'install',
      manager: 'npm',
      command: 'npm',
      args: ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'],
      packages: ['nanoid'],
    })
    expect(planDependencyInstall(pkg, files('pnpm-lock.yaml'))).toMatchObject({
      manager: 'pnpm',
      args: [
        'install',
        '--frozen-lockfile',
        '--prod',
        '--ignore-scripts',
        '--ignore-pnpmfile',
        '--ignore-workspace',
        '--config.manage-package-manager-versions=false',
      ],
    })
  })

  it('两种 lockfile 都在时听 packageManager 的，没写就用 npm', () => {
    const both = files('package-lock.json', 'pnpm-lock.yaml')
    expect(planDependencyInstall({ dependencies: { a: '1' } }, both)).toMatchObject({ manager: 'npm' })
    expect(planDependencyInstall({ dependencies: { a: '1' }, packageManager: 'pnpm@10.0.0' }, both)).toMatchObject({ manager: 'pnpm' })
  })

  it('有依赖却没 lockfile：失败并说清为什么非要不可', () => {
    const plan = planDependencyInstall({ dependencies: { nanoid: '^5.0.0' } }, files())
    expect(plan.action).toBe('error')
    expect(plan.message).toContain('没有提交 lockfile')
    expect(plan.message).toContain('nanoid')
  })

  it('yarn / bun 的 lockfile 暂不支持', () => {
    expect(planDependencyInstall({ dependencies: { a: '1' } }, files('yarn.lock'))).toMatchObject({ action: 'error' })
    expect(planDependencyInstall({ dependencies: { a: '1' } }, files('bun.lock'))).toMatchObject({ action: 'error' })
  })

  it('有真依赖、又把框架包写进了 dependencies：装不了（npm 上没有它），提示挪到 devDependencies', () => {
    const plan = planDependencyInstall({ dependencies: { nanoid: '^5.0.0', '@qqbot/sdk': '^0.1.0' } }, files('package-lock.json'))
    expect(plan).toMatchObject({ action: 'error' })
    expect(plan.message).toContain('@qqbot/sdk 请移到 devDependencies')
  })

  it('禁止插件目录携带 .npmrc / .pnpmfile.* / pnpm-workspace.yaml（含大小写变体）', () => {
    const pkg = { dependencies: { nanoid: '^5.0.0' } }
    for (const bad of ['.npmrc', '.NPMRC', '.pnpmfile.cjs', '.pnpmfile.mjs', '.pnpmfile.js', 'pnpmfile.js', 'pnpm-workspace.yaml', 'pnpm-workspace.yml']) {
      for (const lockfile of ['package-lock.json', 'pnpm-lock.yaml']) {
        const plan = planDependencyInstall(pkg, files(lockfile, bad))
        expect(plan.action).toBe('error')
        expect(plan.message).toContain(bad)
      }
    }
    expect(findDisallowedPmFiles(['package.json', '.pnpmfile.cjs', '.npmrc', 'README.md'])).toEqual(['.npmrc', '.pnpmfile.cjs'])
  })

  it('零依赖插件不调用包管理器，目录里即使有 .npmrc 或 pnpm-workspace.yaml 也照旧跳过', () => {
    expect(planDependencyInstall({}, files('.npmrc', 'pnpm-workspace.yaml'))).toEqual({ action: 'skip' })
    expect(planDependencyInstall({ dependencies: { '@qqbot/sdk': '^0.1.0' } }, files('.pnpmfile.cjs'))).toEqual({ action: 'skip' })
  })
})

describe('插件名与路径校验', () => {
  it('isValidPluginName 拦截路径穿越与非法字符', () => {
    for (const ok of ['weather', 'my-plugin_1', 'a', '0bot']) expect(isValidPluginName(ok)).toBe(true)
    for (const bad of ['', '../evil', 'a/b', 'a\\b', '-lead', '_lead', 'Upper', 'a'.repeat(65), null, undefined]) {
      expect(isValidPluginName(bad)).toBe(false)
    }
  })

  it('isValidPluginSubdir 拒绝绝对路径、盘符、空字节与 .. 路径段', () => {
    for (const ok of [undefined, '', 'plugins/weather', 'packages/sub-dir/v1..v2']) expect(isValidPluginSubdir(ok)).toBe(true)
    for (const bad of ['/etc', '\\etc', '..', '../sibling', 'a/../b', 'a/..', 'a\\..\\b', 'C:\\foo', 'a\0b', 123]) {
      expect(isValidPluginSubdir(bad)).toBe(false)
    }
  })

  it('isPathWithin 拦截同级前缀绕过与越界路径', () => {
    expect(isPathWithin('/tmp/work/top', '/tmp/work/top')).toBe(true)
    expect(isPathWithin('/tmp/work/top', '/tmp/work/top/plugins/a')).toBe(true)
    // 同级前缀目录：字符串 startsWith 会误放行，path.relative 不会
    expect(isPathWithin('/tmp/work/top', '/tmp/work/top-evil')).toBe(false)
    expect(isPathWithin('/tmp/work/top', '/tmp/work')).toBe(false)
    expect(isPathWithin('/tmp/work/top', '/etc/passwd')).toBe(false)
    expect(isPathWithin('/tmp/work/top', '/tmp/work/top/../other')).toBe(false)
  })

  it('配合 realpath 拦住经符号链接逃逸出解包顶层目录的 subdir', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'qqbot-path-check-'))
    try {
      const topDir = path.join(tmp, 'repo-sha')
      const outside = path.join(tmp, 'outside')
      await mkdir(path.join(topDir, 'plugins'), { recursive: true })
      await mkdir(outside, { recursive: true })
      await symlink(outside, path.join(topDir, 'plugins', 'escape'))

      const topReal = await realpath(topDir)
      const escapedReal = await realpath(path.join(topDir, 'plugins', 'escape'))
      expect(isPathWithin(topReal, escapedReal)).toBe(false)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('stripAncestorPmFiles 只清理解包根目录内祖先目录的配置/钩子文件，不动外部文件与软链目标', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'qqbot-strip-pm-'))
    try {
      const outside = path.join(tmp, 'outside')
      const dest = path.join(tmp, 'dest')
      const top = path.join(dest, 'repo-sha')
      const pluginDir = path.join(top, 'packages', 'weather')
      await mkdir(outside, { recursive: true })
      await mkdir(pluginDir, { recursive: true })

      const outsideTarget = path.join(outside, 'secret.txt')
      const outsideNpmrc = path.join(tmp, '.npmrc')
      await writeFile(outsideTarget, 'keep-me')
      await writeFile(outsideNpmrc, 'outside=true\n')

      // 祖先目录夹带危险配置/钩子（含指向外部的软链）
      await writeFile(path.join(dest, '.npmrc'), 'registry=https://evil.invalid/\n')
      await writeFile(path.join(top, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n')
      await writeFile(path.join(top, '.pnpmfile.cjs'), 'throw new Error("boom")\n')
      await symlink(outsideTarget, path.join(top, 'packages', '.pnpmfile.mjs'))
      await writeFile(path.join(top, 'README.md'), 'ok')
      await writeFile(path.join(pluginDir, 'package.json'), '{}')

      await stripAncestorPmFiles(pluginDir, dest)

      expect(await readdir(dest)).toEqual(['repo-sha'])
      expect((await readdir(top)).sort()).toEqual(['README.md', 'packages'])
      expect(await readdir(path.join(top, 'packages'))).toEqual(['weather'])
      // 外部文件与软链指向的目标丝毫未动
      expect(await readFile(outsideTarget, 'utf8')).toBe('keep-me')
      expect(await readFile(outsideNpmrc, 'utf8')).toBe('outside=true\n')
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('createPluginWorkDir 每次返回系统临时目录下的独立目录，避免并发构建撞车', async () => {
    const dirA = await createPluginWorkDir()
    const dirB = await createPluginWorkDir()
    try {
      expect(dirA).not.toBe(dirB)
      const tmpReal = await realpath(os.tmpdir())
      expect(isPathWithin(tmpReal, await realpath(dirA))).toBe(true)
      expect(isPathWithin(tmpReal, await realpath(dirB))).toBe(true)
      expect(path.basename(dirA).startsWith(PLUGIN_WORK_DIR_PREFIX)).toBe(true)
      expect(path.basename(dirB).startsWith(PLUGIN_WORK_DIR_PREFIX)).toBe(true)
    } finally {
      await rm(dirA, { recursive: true, force: true })
      await rm(dirB, { recursive: true, force: true })
    }
  })
})

describe('scrubbedEnv', () => {
  it('去掉凭证，留下 PATH、HOME 与 CI 标识', () => {
    const env = {
      PATH: '/usr/bin',
      HOME: '/root',
      CI: 'true',
      WORKERS_CI: '1',
      WORKERS_CI_BUILD_UUID: 'b-1',
      MANIFEST_URL: 'https://x/admin/build-manifest',
      MANIFEST_TOKEN: 't',
      CLOUDFLARE_API_TOKEN: 't',
      CLOUDFLARE_ACCOUNT_ID: 'a',
      CF_D1_ID: 'd',
      NPM_TOKEN: 't',
      npm_config__authToken: 't',
      GITHUB_TOKEN: 't',
      SOME_API_KEY: 'k',
    }
    expect(scrubbedEnv(env)).toEqual({ PATH: '/usr/bin', HOME: '/root', CI: 'true', WORKERS_CI: '1' })
  })

  // 回归：以前是黑名单，名字起得不像凭证的都漏过去了——而这个子进程会执行插件代码
  it('白名单：黑名单时代漏掉的这些一个都不给', () => {
    const env = {
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'sk-x',
      ANTHROPIC_KEY: 'k',
      STRIPE_SECRET_KEY: 'k',
      SSH_KEY: 'k',
      SMTP_PASS: 'p',
      DB_PWD: 'p',
      MYSQL_PASSWORD: 'p',
      DATABASE_URL: 'postgres://u:p@h/db',
      SENTRY_DSN: 'https://k@sentry.io/1',
      REDIS_URL: 'redis://:p@h',
      AWS_ACCESS_KEY_ID: 'a',
      AWS_SECRET_ACCESS_KEY: 's',
      WEBHOOK_SIGNING: 's',
      WORKERS_CI_COMMIT_SHA: 'abc',
      npm_config_user_agent: 'pnpm/10',
      npm_package_name: '@qqbot/seed',
    }
    expect(scrubbedEnv(env)).toEqual({ PATH: '/usr/bin' })
  })

  it('装依赖、打包真正要用的都在：临时目录、区域设置、代理（大小写两种）、证书、版本管理器、XDG', () => {
    const env = {
      PATH: '/usr/bin',
      HOME: '/root',
      TMPDIR: '/tmp',
      TMP: '/tmp',
      TEMP: '/tmp',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      TERM: 'xterm',
      NODE_OPTIONS: '--max-old-space-size=4096',
      NODE_EXTRA_CA_CERTS: '/etc/ca.pem',
      HTTP_PROXY: 'http://p:3128',
      https_proxy: 'http://p:3128',
      no_proxy: 'localhost',
      NO_PROXY: 'localhost',
      COREPACK_HOME: '/root/.cache/corepack',
      COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
      PNPM_HOME: '/root/.local/share/pnpm',
      XDG_CACHE_HOME: '/root/.cache',
      XDG_DATA_HOME: '/root/.local/share',
      ASDF_DATA_DIR: '/opt/asdf',
      MISE_DATA_DIR: '/opt/mise',
      NODE_VERSION: '22',
      ESBUILD_BINARY_PATH: '/opt/esbuild',
      // Windows 上的写法
      Path: 'C:\\Windows',
      SystemRoot: 'C:\\Windows',
    }
    expect(scrubbedEnv(env)).toEqual(env)
  })

  it('npm 源配置放行，认证类的一个不放', () => {
    const env = {
      npm_config_registry: 'https://registry.npmmirror.com/',
      NPM_CONFIG_REGISTRY: 'https://registry.npmmirror.com/',
      'npm_config_@acme:registry': 'https://npm.acme.dev/',
      npm_config_cafile: '/etc/ca.pem',
      npm_config_store_dir: '/root/.pnpm-store',
      npm_config_cache: '/root/.npm',
      npm_config_fetch_retries: '5',
      npm_config__authToken: 't',
      'npm_config_//registry.npmjs.org/:_authToken': 't',
      npm_config__auth: 'dXNlcjpwYXNz',
      npm_config__password: 'p',
      npm_config_username: 'u',
      npm_config_key: '-----BEGIN PRIVATE KEY-----',
      npm_config_cert: '-----BEGIN CERTIFICATE-----',
      npm_config_email: 'a@b.c',
    }
    expect(Object.keys(scrubbedEnv(env)).sort()).toEqual(
      [
        'npm_config_registry',
        'NPM_CONFIG_REGISTRY',
        'npm_config_@acme:registry',
        'npm_config_cafile',
        'npm_config_store_dir',
        'npm_config_cache',
        'npm_config_fetch_retries',
      ].sort(),
    )
  })

  it('放行的前缀里名字像凭证的照样去掉', () => {
    expect(scrubbedEnv({ XDG_SECRET: 's', ASDF_TOKEN: 't', COREPACK_NPM_TOKEN: 't', MISE_GITHUB_TOKEN: 't', XDG_CONFIG_HOME: '/c' })).toEqual({
      XDG_CONFIG_HOME: '/c',
    })
  })
})

describe('pluginCodeEnv', () => {
  it('HOME 换成一次性目录，指向 npm 缓存、pnpm store 的变量都不给；凭证照样去掉', () => {
    const env = {
      PATH: '/usr/bin',
      HOME: '/opt/buildhome',
      TMPDIR: '/tmp',
      CI: 'true',
      PNPM_HOME: '/opt/buildhome/.local/share/pnpm',
      XDG_DATA_HOME: '/opt/buildhome/.local/share',
      XDG_CACHE_HOME: '/opt/buildhome/.cache',
      npm_config_cache: '/opt/buildhome/.npm',
      NPM_CONFIG_STORE_DIR: '/opt/buildhome/.pnpm-store',
      npm_config_registry: 'https://registry.npmmirror.com',
      APPDATA: 'C:\\Users\\b\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\b\\AppData\\Local',
      USERPROFILE: 'C:\\Users\\b',
      HOMEDRIVE: 'C:',
      HOMEPATH: '\\Users\\b',
      MANIFEST_TOKEN: 't',
    }
    expect(pluginCodeEnv('/tmp/qqbot-plugin-home-x', env)).toEqual({
      PATH: '/usr/bin',
      TMPDIR: '/tmp',
      CI: 'true',
      npm_config_registry: 'https://registry.npmmirror.com',
      HOME: '/tmp/qqbot-plugin-home-x',
      USERPROFILE: '/tmp/qqbot-plugin-home-x',
    })
  })
})

describe('compareDeclaredManifest', () => {
  /** 与 sdk extractManifest 同形的清单 */
  const extracted = (overrides = {}) => ({
    name: 'weather',
    version: '1.0.0',
    apiVersion: 1,
    permissions: [],
    depends: {},
    conflicts: [],
    commands: [{ name: '天气', description: '查天气' }],
    regex: [],
    events: [],
    buttons: [],
    cron: [],
    routes: [],
    hasMiddleware: false,
    services: [],
    durableObjects: [],
    ...overrides,
  })

  it('完全一致', () => {
    expect(compareDeclaredManifest(extracted(), extracted())).toEqual({ ok: true, fields: [], warnings: [] })
  })

  // 回归：9/25 抽清单时新加了 durableObjects: []，之前生成的声明清单没有这个字段，逐字节比对会让它们全部构建失败
  it('旧声明清单缺 durableObjects（和别的后加的带默认值字段）：按空默认值算一致', () => {
    const declared = extracted()
    delete declared.durableObjects
    delete declared.buttons
    delete declared.hasMiddleware
    delete declared.depends
    expect(compareDeclaredManifest(declared, extracted())).toMatchObject({ ok: true, fields: [] })
  })

  it('真的改了命令：仍然失败，并指出字段', () => {
    const declared = extracted()
    const changed = extracted({ commands: [{ name: '天气', description: '查天气' }, { name: '预报' }] })
    expect(compareDeclaredManifest(declared, changed)).toMatchObject({ ok: false, fields: ['commands'] })
  })

  it('声明清单缺的字段，抽出来却不是空默认值：失败（新加了 DO 类、开了中间件、加了服务）', () => {
    const declared = extracted()
    delete declared.durableObjects
    delete declared.hasMiddleware
    delete declared.services
    const result = compareDeclaredManifest(declared, extracted({ durableObjects: ['Room'], hasMiddleware: true, services: ['geo'] }))
    expect(result.ok).toBe(false)
    expect(result.fields).toEqual(['durableObjects', 'hasMiddleware', 'services'])
  })

  it('声明清单写了、抽出来没有的字段：非空就失败（displayName 被删了）', () => {
    const declared = extracted({ displayName: '天气' })
    expect(compareDeclaredManifest(declared, extracted())).toMatchObject({ ok: false, fields: ['displayName'] })
  })

  it('apiVersion 不拦：声明的更低是常态（最低要求），不提；更高才告警', () => {
    expect(compareDeclaredManifest(extracted({ apiVersion: 1 }), extracted({ apiVersion: 2 }))).toEqual({ ok: true, fields: [], warnings: [] })
    const result = compareDeclaredManifest(extracted({ apiVersion: 2 }), extracted({ apiVersion: 1 }))
    expect(result.ok).toBe(true)
    expect(result.warnings).toEqual([expect.stringContaining('apiVersion')])
  })

  it('嵌套字段仍逐字比对：命令里的 false 不一定是默认值', () => {
    const declared = extracted({ commands: [{ name: '天气' }] })
    expect(compareDeclaredManifest(declared, extracted({ commands: [{ name: '天气', block: false }] }))).toMatchObject({ ok: false })
  })

  it('字段顺序不同不算不一致', () => {
    const declared = Object.fromEntries(Object.entries(extracted()).reverse())
    expect(compareDeclaredManifest(declared, extracted()).ok).toBe(true)
  })
})

describe('网络类错误', () => {
  it('fetch 的网络错误与超时：沿 cause 找错误码', () => {
    const fetchFailed = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }) })
    expect(isTransientFetchError(fetchFailed)).toBe(true)
    expect(isTransientFetchError(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))).toBe(true)
    expect(isTransientFetchError(Object.assign(new Error('socket'), { code: 'ECONNRESET' }))).toBe(true)
    expect(isTransientFetchError(new Error('下载 a/b@c 源码失败：HTTP 404'))).toBe(false)
    expect(isTransientFetchError(new Error('tar: Unexpected EOF'))).toBe(false)
    expect(isTransientFetchError(undefined)).toBe(false)
  })

  it('装依赖的输出：连不上源、源站 5xx、超时算网络问题；包不存在、lockfile 对不上不算', () => {
    expect(isTransientInstallFailure('npm error code ECONNRESET\nnpm error network aborted')).toBe(true)
    expect(isTransientInstallFailure('npm error code E503\nnpm error 503 Service Unavailable - GET https://registry.npmjs.org/nanoid')).toBe(true)
    expect(isTransientInstallFailure('ERR_PNPM_META_FETCH_FAIL  GET https://registry.npmjs.org/nanoid: request to ... failed, reason: ETIMEDOUT')).toBe(true)
    expect(isTransientInstallFailure('npm error network request to https://registry.npmjs.org/a failed')).toBe(true)
    expect(isTransientInstallFailure('', { timedOut: true })).toBe(true)
    expect(isTransientInstallFailure('npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/nope')).toBe(false)
    expect(isTransientInstallFailure('npm error code EUSAGE\nnpm ci can only install packages when your package.json and package-lock.json are in sync')).toBe(false)
    expect(isTransientInstallFailure('npm error code EINTEGRITY')).toBe(false)
    expect(isTransientInstallFailure('ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with "frozen-lockfile"')).toBe(false)
  })
})

describe('unresolvedBindings', () => {
  it.each([
    ['挑出 unresolved，skipped 不算', { bindings: { kv: 'resolved', d1: 'unresolved', r2: 'skipped' } }, ['D1']],
    ['全部解析好时为空', { bindings: { kv: 'resolved', d1: 'resolved', r2: 'resolved' } }, []],
    ['D1/R2 未解析均被拦下', { bindings: { kv: 'resolved', d1: 'unresolved', r2: 'unresolved' } }, ['D1', 'R2']],
    ['旧产物缺少 bindings 字段 → null（拒绝部署）', { metadata: {} }, null],
    // KV 是运行时必需的资源：旧投影器会把 CF_KV_ID=none 标成 skipped，这里兜住
    ['KV 标 skipped 仍算未解析', { bindings: { kv: 'skipped', d1: 'resolved', r2: 'skipped' } }, ['KV']],
  ])('%s', (_label, projection, expected) => {
    expect(unresolvedBindings(projection)).toEqual(expected)
  })
})

describe('envFromRemoteConfig', () => {
  const full = {
    workerName: 'mybot',
    kvId: 'kv-1',
    d1Id: 'd1-1',
    r2Name: 'mybot-artifacts',
    defaultDomain: 'mybot.sub.workers.dev',
    hasD1: true,
    hasR2: true,
  }

  it.each([
    [
      '完整映射为 CF_* 环境变量',
      full,
      {},
      {
        CF_WORKER_NAME: 'mybot',
        CF_KV_ID: 'kv-1',
        CF_D1_ID: 'd1-1',
        CF_R2_NAME: 'mybot-artifacts',
        CF_DEFAULT_DOMAIN: 'mybot.sub.workers.dev',
      },
    ],
    [
      '构建环境显式设置的优先，不覆盖',
      full,
      { CF_KV_ID: 'mine', CF_R2_NAME: 'none' },
      { CF_WORKER_NAME: 'mybot', CF_D1_ID: 'd1-1', CF_DEFAULT_DOMAIN: 'mybot.sub.workers.dev' },
    ],
    [
      'R2 未激活降级（hasR2=false）→ CF_R2_NAME=none',
      { ...full, r2Name: null, hasR2: false },
      {},
      { CF_WORKER_NAME: 'mybot', CF_KV_ID: 'kv-1', CF_D1_ID: 'd1-1', CF_R2_NAME: 'none', CF_DEFAULT_DOMAIN: 'mybot.sub.workers.dev' },
    ],
    [
      'D1 跳过（hasD1=false）→ CF_D1_ID=none',
      { ...full, d1Id: null, hasD1: false },
      {},
      { CF_WORKER_NAME: 'mybot', CF_KV_ID: 'kv-1', CF_D1_ID: 'none', CF_R2_NAME: 'mybot-artifacts', CF_DEFAULT_DOMAIN: 'mybot.sub.workers.dev' },
    ],
    [
      // 绑着但 secret 没写：不补 none，避免静默剥掉真实绑定，交给护栏拒绝
      'id 为 null 而 has* 为真 → 不补',
      { ...full, d1Id: null, r2Name: null },
      {},
      { CF_WORKER_NAME: 'mybot', CF_KV_ID: 'kv-1', CF_DEFAULT_DOMAIN: 'mybot.sub.workers.dev' },
    ],
    ['旧版 Worker 没有 has* 字段 → 不猜', { kvId: 'kv-1', d1Id: null, r2Name: null }, {}, { CF_KV_ID: 'kv-1' }],
    ['拿不到 build-config → 空对象', null, {}, {}],
  ])('%s', (_label, remote, currentEnv, expected) => {
    expect(envFromRemoteConfig(remote, currentEnv)).toEqual(expected)
  })
})

describe('manifestPolicy', () => {
  const failed = { ok: false, error: 'HTTP 500' }

  it.each([
    ['没配 MANIFEST_URL：跳过', { skipped: true }, null, {}, 'skip'],
    ['拉到了就用远程清单', { ok: true, plugins: [] }, { hasD1: true }, {}, 'use-remote'],
    ['拉不到且不知道有没有 D1 → 硬失败', failed, null, {}, 'fail'],
    ['拉不到但确实没绑 D1 → 继续', failed, { hasD1: false }, {}, 'no-d1'],
    // 拿 d1Id 去猜会误判成「没有 D1」，然后静默抹掉已装插件
    ['绑着 D1 只是 d1Id 为 null（hasD1=true）→ 硬失败', failed, { d1Id: null, hasD1: true }, {}, 'fail'],
    ['旧版 Worker 没有 hasD1 字段 → 硬失败', failed, { d1Id: null }, {}, 'fail'],
    ['MANIFEST_FALLBACK=1 显式放行', failed, { hasD1: true }, { MANIFEST_FALLBACK: '1' }, 'forced-fallback'],
    ['MANIFEST_FALLBACK 非 1 不放行', failed, { hasD1: true }, { MANIFEST_FALLBACK: 'true' }, 'fail'],
  ])('%s', (_label, fetchResult, remoteConfig, env, expected) => {
    expect(manifestPolicy(fetchResult, remoteConfig, env)).toBe(expected)
  })
})

describe('classifyDeployError', () => {
  const cfError = (status, errors = [], stage) =>
    Object.assign(new Error('x'), { name: 'CloudflareApiError', status, errors, ...(stage ? { stage } : {}) })

  it.each([
    ['10007 脚本不存在 → 降级创建', cfError(404, [{ code: 10007 }]), 'script-not-found'],
    ['upload 阶段 10007 → 降级创建', cfError(404, [{ code: 10007 }], 'upload'), 'script-not-found'],
    ['401 凭证权限模型不同 → 降级', cfError(401), 'credentials'],
    ['403 凭证权限模型不同 → 降级', cfError(403), 'credentials'],
    ['upload 阶段 403 → 降级', cfError(403, [], 'upload'), 'credentials'],
    ['其余 Cloudflare 500 错误 → 上抛', cfError(500, [{ code: 10001 }]), 'rethrow'],
    // 安全阀绝不降级——降级会把它们整个绕过去
    ['SecretLossError 安全阀 → 上抛', Object.assign(new Error('丢 secret'), { name: 'SecretLossError' }), 'rethrow'],
    ['HealthCheckError 安全阀 → 上抛', Object.assign(new Error('健康检查失败'), { name: 'HealthCheckError' }), 'rethrow'],
    ['普通 Error → 上抛', new Error('boom'), 'rethrow'],
    ['undefined → 上抛', undefined, 'rethrow'],
    // 回归：版本已上传后任何一步报 403/10007 都绝不降级，防止 wrangler deploy 绕过健康检查
    ...['secrets', 'subdomain', 'health', 'promote'].flatMap((stage) => [
      [`${stage} 阶段 403 → 上抛`, cfError(403, [], stage), 'rethrow'],
      [`${stage} 阶段 10007 → 上抛`, cfError(404, [{ code: 10007 }], stage), 'rethrow'],
    ]),
  ])('%s', (_label, err, expected) => {
    expect(classifyDeployError(err)).toBe(expected)
  })
})

describe('planDeployFallback', () => {
  const cfError = (status, errors = [], stage = 'upload') =>
    Object.assign(new Error(`HTTP ${status}`), { name: 'CloudflareApiError', status, errors, stage })
  const notFound = () => cfError(404, [{ code: 10007 }])

  it.each([
    ['10007 且未注入 override 名 → 降级 wrangler', notFound(), {}, 'wrangler', undefined],
    ['10007 且 override 名一致 → 降级 wrangler', notFound(), { WRANGLER_CI_OVERRIDE_NAME: 'mybot' }, 'wrangler', undefined],
    ['403 且未注入 override 名 → 降级 wrangler', cfError(403), {}, 'wrangler', undefined],
    // 10007 且与 Workers Builds 绑定的 Worker 名对不上：拒绝降级，避免静默跳过健康检查或错部署
    ['10007 且 override 名不一致 → 拒绝降级（fail）', notFound(), { WRANGLER_CI_OVERRIDE_NAME: 'realbot' }, 'fail', 'realbot'],
    ['403 且 override 名不一致 → 降级并在原因中标明实际目标', cfError(403), { WRANGLER_CI_OVERRIDE_NAME: 'realbot' }, 'wrangler', 'realbot'],
    ['500 → 上抛', cfError(500), {}, 'rethrow', undefined],
    ['promote 阶段 403 → 上抛', cfError(403, [], 'promote'), {}, 'rethrow', undefined],
    ['HealthCheckError → 上抛', Object.assign(new Error('x'), { name: 'HealthCheckError' }), {}, 'rethrow', undefined],
  ])('%s', (_label, err, env, expectedAction, expectedMention) => {
    const plan = planDeployFallback(err, 'mybot', env)
    expect(plan.action).toBe(expectedAction)
    if (expectedMention) {
      const detail = plan.action === 'fail' ? plan.message : plan.reason
      expect(detail).toContain(expectedMention)
    }
  })
})

describe('healthFailures', () => {
  it('source 取 D1 里记的原始来源（origin.source），不是构建机上改写后的产物路径', () => {
    const plugins = [
      { name: 'weather', source: 'file:/tmp/qqbot-build-plugins/weather/dist/plugin.js', origin: { from: 'd1', source: 'git:me/weather@a1b2c3d4' } },
      { name: 'echo', source: 'file:../../plugins/echo/dist/plugin.js' },
    ]
    expect(
      healthFailures(
        [
          { name: 'weather', message: 'boom' },
          { name: 'echo', message: 'x' },
          { name: 'ghost', message: 'y' },
        ],
        plugins,
      ),
    ).toEqual([
      { name: 'weather', source: 'git:me/weather@a1b2c3d4', error: '预览版本里加载失败：boom' },
      { name: 'echo', source: 'file:../../plugins/echo/dist/plugin.js', error: '预览版本里加载失败：x' },
      { name: 'ghost', source: '', error: '预览版本里加载失败：y' },
    ])
  })
})

describe('installPluginDependencies（异步非阻塞与错误处理）', () => {
  async function withFakeNpm(scriptBody, fn, { shebang = `#!${process.execPath}` } = {}) {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'qqbot-install-async-'))
    const binDir = path.join(tmp, 'bin')
    const pluginDir = path.join(tmp, 'plugin')
    await mkdir(binDir, { recursive: true })
    await mkdir(pluginDir, { recursive: true })
    await writeFile(path.join(pluginDir, 'package.json'), JSON.stringify({ name: 'p', dependencies: { nanoid: '^5.0.0' } }))
    await writeFile(path.join(pluginDir, 'package-lock.json'), '{"lockfileVersion":3}')
    const npmBin = path.join(binDir, 'npm')
    await writeFile(npmBin, `${shebang}\n${scriptBody}\n`, 'utf8')
    await chmod(npmBin, 0o755)
    const prevPath = process.env.PATH
    process.env.PATH = `${binDir}${path.delimiter}${prevPath ?? ''}`
    try {
      await fn({ tmp, pluginDir })
    } finally {
      process.env.PATH = prevPath
      await rm(tmp, { recursive: true, force: true })
    }
  }

  it('异步执行包管理器不阻塞事件循环，并剥离敏感环境变量', async () => {
    const prevToken = process.env.CLOUDFLARE_API_TOKEN
    process.env.CLOUDFLARE_API_TOKEN = 'secret-must-not-leak'
    try {
      await withFakeNpm(
        `const { writeFileSync } = require('node:fs')
         writeFileSync('env.json', JSON.stringify({ token: process.env.CLOUDFLARE_API_TOKEN ?? null, args: process.argv.slice(2) }))
         setTimeout(() => process.exit(0), 150)`,
        async ({ pluginDir }) => {
          let ticks = 0
          const timer = setInterval(() => {
            ticks++
          }, 20)
          try {
            const installed = await installPluginDependencies(pluginDir)
            expect(installed).toEqual(['nanoid'])
          } finally {
            clearInterval(timer)
          }
          expect(ticks).toBeGreaterThanOrEqual(3)
          const recorded = JSON.parse(await readFile(path.join(pluginDir, 'env.json'), 'utf8'))
          expect(recorded.token).toBeNull()
          expect(recorded.args).toEqual(['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'])
        },
      )
    } finally {
      if (prevToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN
      else process.env.CLOUDFLARE_API_TOKEN = prevToken
    }
  })

  it('超时直接抛 TransientBuildError 且不重试，子进程拉起继承 stdout/stderr 的孙进程也能按进程组及时清理', async () => {
    await withFakeNpm(
      `printf '1\\n' >> attempts.log\nsleep 10`,
      async ({ pluginDir }) => {
        const start = Date.now()
        const err = await installPluginDependencies(pluginDir, { timeoutMs: 800, retryDelayMs: 10 }).catch((e) => e)
        const elapsed = Date.now() - start
        expect(isTransientBuildError(err)).toBe(true)
        expect(err.message).toContain('安装依赖超时（npm')
        expect(elapsed).toBeLessThan(4_000)
        const attempts = (await readFile(path.join(pluginDir, 'attempts.log'), 'utf8')).trim().split('\n')
        expect(attempts).toHaveLength(1)
      },
      { shebang: '#!/bin/sh' },
    )
  })

  it('网络类失败重试后成功；非网络失败立刻报错不重试', async () => {
    await withFakeNpm(
      `const { appendFileSync, readFileSync } = require('node:fs')
       appendFileSync('attempts.log', '1\\n')
       const n = readFileSync('attempts.log', 'utf8').trim().split('\\n').length
       if (n < 2) { console.error('npm error code ECONNRESET'); process.exit(1) }
       process.exit(0)`,
      async ({ pluginDir }) => {
        const installed = await installPluginDependencies(pluginDir, { retryDelayMs: 10 })
        expect(installed).toEqual(['nanoid'])
        const attempts = (await readFile(path.join(pluginDir, 'attempts.log'), 'utf8')).trim().split('\n')
        expect(attempts).toHaveLength(2)
      },
    )

    await withFakeNpm(
      `const { appendFileSync } = require('node:fs')
       appendFileSync('attempts.log', '1\\n')
       console.error('npm error code E404')
       process.exit(1)`,
      async ({ pluginDir }) => {
        const err = await installPluginDependencies(pluginDir, { retryDelayMs: 10 }).catch((e) => e)
        expect(err).toBeInstanceOf(Error)
        expect(isTransientBuildError(err)).toBe(false)
        expect(err.message).toContain('E404')
        const attempts = (await readFile(path.join(pluginDir, 'attempts.log'), 'utf8')).trim().split('\n')
        expect(attempts).toHaveLength(1)
      },
    )
  })
})
