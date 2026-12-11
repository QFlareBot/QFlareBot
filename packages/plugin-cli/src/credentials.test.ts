import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assertValidProfileName,
  deleteCredentialsFile,
  isValidProfileName,
  maskToken,
  normalizeBaseUrl,
  readCredentials,
  removeCredentialProfile,
  resolveCredentialsPath,
  setActiveCredentialProfile,
  upsertCredentialProfile,
  writeCredentials,
  type CredentialsFile,
} from './credentials.js'

const tempDirs: string[] = []

function makeConfigEnv(): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qfb-creds-'))
  tempDirs.push(dir)
  return { dir, env: { QFLAREBOT_CONFIG_DIR: dir } }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      chmodSync(dir, 0o700)
    } catch {
      // 忽略目录已被删除或权限无需恢复的情况
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('credentials 路径解析与基础工具', () => {
  it('resolveCredentialsPath 按 QFLAREBOT_CONFIG_DIR > XDG_CONFIG_HOME > ~/.config 顺序解析并归一化相对路径', () => {
    expect(resolveCredentialsPath({ QFLAREBOT_CONFIG_DIR: '/custom/dir', XDG_CONFIG_HOME: '/xdg' })).toBe(
      path.join(path.resolve('/custom/dir'), 'credentials.json'),
    )
    expect(resolveCredentialsPath({ QFLAREBOT_CONFIG_DIR: './rel-cfg' })).toBe(
      path.join(path.resolve('./rel-cfg'), 'credentials.json'),
    )
    expect(resolveCredentialsPath({ QFLAREBOT_CONFIG_DIR: '   ', XDG_CONFIG_HOME: '/xdg/base' })).toBe(
      path.join(path.resolve('/xdg/base'), 'qflarebot', 'credentials.json'),
    )
    expect(resolveCredentialsPath({})).toBe(path.join(os.homedir(), '.config', 'qflarebot', 'credentials.json'))
  })

  it('profile 名称校验接受合法标识并拒绝越界、空白、路径穿越与原型链保留键名', () => {
    expect(isValidProfileName('default')).toBe(true)
    expect(isValidProfileName('prod_1.eu-west')).toBe(true)
    expect(isValidProfileName('a'.repeat(40))).toBe(true)

    for (const bad of [
      '',
      ' ',
      '-leading',
      '.hidden',
      '_under',
      '../evil',
      'a/b',
      'has space',
      'a'.repeat(41),
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'valueOf',
      'hasOwnProperty',
    ]) {
      expect(isValidProfileName(bad)).toBe(false)
      expect(() => assertValidProfileName(bad)).toThrow(/无效的 profile 名称/)
    }
  })

  it('normalizeBaseUrl 规范化空白、尾部斜杠、主机大小写与默认端口', () => {
    expect(normalizeBaseUrl('  https://BOT.Example.com///  ')).toBe('https://bot.example.com')
    expect(normalizeBaseUrl('https://bot.example.com:443/')).toBe('https://bot.example.com')
    expect(normalizeBaseUrl('http://BOT.example.com:80/api/')).toBe('http://bot.example.com/api')
    expect(normalizeBaseUrl('http://localhost:8787/')).toBe('http://localhost:8787')
    expect(normalizeBaseUrl('https://bot.example.com/sub/')).toBe('https://bot.example.com/sub')
  })

  it('maskToken 仅保留脱敏前缀，绝不回显完整短令牌或长令牌', () => {
    expect(maskToken('')).toBe('')
    expect(maskToken('abcd')).toBe('…')
    expect(maskToken('short123')).toBe('shor…')
    expect(maskToken('qfb_12345678901')).toBe('qfb_…')
    expect(maskToken('qfb_1234567890123456')).toBe('qfb_12345678…')
  })
})

describe('credentials 安全读写、权限与异常处理', () => {
  it('原子写入凭证文件（文件 0600、目录 0700 且收紧已有 0755 目录）、返回 null 原型字典并支持删除', () => {
    const { dir } = makeConfigEnv()
    const nestedDir = path.join(dir, 'nested', 'cfg')
    mkdirSync(nestedDir, { recursive: true, mode: 0o755 })
    if (process.platform !== 'win32') chmodSync(nestedDir, 0o755)
    const nestedEnv: NodeJS.ProcessEnv = { QFLAREBOT_CONFIG_DIR: nestedDir }
    expect(readCredentials(nestedEnv)).toBeNull()

    const data: CredentialsFile = {
      version: 1,
      active: 'default',
      profiles: {
        default: {
          url: 'https://bot.example.com',
          token: 'qfb_secret_token_0123456789abcdef',
          cfAccessClientId: 'cf-id-1',
          cfAccessClientSecret: 'cf-secret-1',
          updatedAt: 1_700_000_000_000,
        },
      },
    }
    const writtenPath = writeCredentials(data, nestedEnv)
    expect(writtenPath).toBe(path.join(nestedDir, 'credentials.json'))
    if (process.platform !== 'win32') {
      expect(statSync(nestedDir).mode & 0o777).toBe(0o700)
      expect(statSync(writtenPath).mode & 0o777).toBe(0o600)
    }
    const loaded = readCredentials(nestedEnv)
    expect(loaded).not.toBeNull()
    expect(Object.getPrototypeOf(loaded!.profiles)).toBeNull()
    expect({ ...loaded!.profiles }).toEqual(data.profiles)

    expect(deleteCredentialsFile(nestedEnv)).toBe(true)
    expect(existsSync(writtenPath)).toBe(false)
    expect(deleteCredentialsFile(nestedEnv)).toBe(false)
  })

  it('目标文件或配置目录为符号链接时拒绝读/写/删，且不触碰真实指向文件', () => {
    const { dir, env } = makeConfigEnv()
    const decoy = path.join(dir, 'decoy.json')
    const target = resolveCredentialsPath(env)
    const sample: CredentialsFile = {
      version: 1,
      active: 'default',
      profiles: { default: { url: 'https://bot.test', token: 'qfb_1234567890abcdef', updatedAt: 1 } },
    }
    writeFileSync(decoy, JSON.stringify(sample), 'utf8')
    symlinkSync(decoy, target)

    expect(() => readCredentials(env)).toThrow(/符号链接/)
    expect(() => writeCredentials(sample, env)).toThrow(/符号链接/)
    expect(() => deleteCredentialsFile(env)).toThrow(/符号链接/)
    expect(readFileSync(decoy, 'utf8')).toBe(JSON.stringify(sample))

    // 配置目录本身为符号链接时，同样拒绝读/写/删
    const realCfgDir = path.join(dir, 'real-dir')
    const linkCfgDir = path.join(dir, 'link-dir')
    mkdirSync(realCfgDir)
    writeFileSync(path.join(realCfgDir, 'credentials.json'), JSON.stringify(sample), 'utf8')
    symlinkSync(realCfgDir, linkCfgDir)
    const linkEnv: NodeJS.ProcessEnv = { QFLAREBOT_CONFIG_DIR: linkCfgDir }

    expect(() => readCredentials(linkEnv)).toThrow(/符号链接/)
    expect(() => writeCredentials(sample, linkEnv)).toThrow(/符号链接/)
    expect(() => deleteCredentialsFile(linkEnv)).toThrow(/符号链接/)
    expect(existsSync(path.join(realCfgDir, 'credentials.json'))).toBe(true)
  })

  it('写入或原子 rename 失败后不遗留任何 .tmp 临时文件', async () => {
    const { dir, env } = makeConfigEnv()
    const target = resolveCredentialsPath(env)
    const sample: CredentialsFile = {
      version: 1,
      active: 'default',
      profiles: { default: { url: 'https://bot.test', token: 'qfb_1234567890abcdef', updatedAt: 1 } },
    }

    // 1. 目标路径被目录占据：提前拒绝且不生成 .tmp
    mkdirSync(target)
    expect(() => writeCredentials(sample, env)).toThrow(/目录/)
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([])
    rmSync(target, { recursive: true, force: true })

    // 2. 临时文件落盘后 renameSync 故障：必须自动清理真实生成的 .tmp 文件
    let createdTmpPath = ''
    vi.resetModules()
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs')>()
      return {
        ...actual,
        renameSync(oldPath: Parameters<typeof actual.renameSync>[0]) {
          createdTmpPath = String(oldPath)
          if (!actual.existsSync(createdTmpPath)) {
            throw new Error('expected temp file to exist before renameSync')
          }
          throw new Error('simulated rename failure')
        },
      }
    })
    try {
      const fresh = await import('./credentials.js')
      expect(() => fresh.writeCredentials(sample, env)).toThrow(/simulated rename failure/)
      expect(createdTmpPath).toMatch(/\.tmp$/)
      expect(existsSync(createdTmpPath)).toBe(false)
      expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([])
      expect(existsSync(target)).toBe(false)
    } finally {
      vi.doUnmock('node:fs')
      vi.resetModules()
    }
  })

  it('JSON 损坏、保留键名、缺失 active 或半边 CF Access 凭证文件均抛出带文件路径的清晰中文错误', () => {
    const { env } = makeConfigEnv()
    const filePath = resolveCredentialsPath(env)

    writeFileSync(filePath, '{ broken json', 'utf8')
    expect(() => readCredentials(env)).toThrow(filePath)

    writeFileSync(filePath, JSON.stringify({ version: 2, active: 'default', profiles: {} }), 'utf8')
    expect(() => readCredentials(env)).toThrow(filePath)

    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        active: 'constructor',
        profiles: { constructor: { url: 'https://bot.test', token: 'qfb_1234567890abcdef', updatedAt: 1 } },
      }),
      'utf8',
    )
    expect(() => readCredentials(env)).toThrow(filePath)

    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        active: 'missing',
        profiles: { default: { url: 'https://bot.test', token: 'qfb_1234567890abcdef', updatedAt: 1 } },
      }),
      'utf8',
    )
    expect(() => readCredentials(env)).toThrow(filePath)

    // 半边 CF Access 凭证文件必须拒绝
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        active: 'default',
        profiles: {
          default: { url: 'https://bot.test', token: 'qfb_1234567890abcdef', cfAccessClientId: 'only-id', updatedAt: 1 },
        },
      }),
      'utf8',
    )
    expect(() => readCredentials(env)).toThrow(filePath)

    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        active: 'default',
        profiles: {
          default: {
            url: 'https://bot.test',
            token: 'qfb_1234567890abcdef',
            cfAccessClientId: 'id-1',
            cfAccessClientSecret: '   ',
            updatedAt: 1,
          },
        },
      }),
      'utf8',
    )
    expect(() => readCredentials(env)).toThrow(filePath)
  })

  it('支持多 profile 新增、切换、删除自动切 active 及删空时清理文件', () => {
    const { env } = makeConfigEnv()
    const filePath = resolveCredentialsPath(env)

    upsertCredentialProfile('staging', { url: 'https://staging.test', token: 'qfb_staging_token_1234', updatedAt: 10 }, env)
    upsertCredentialProfile('prod', { url: 'https://prod.test', token: 'qfb_prod_token_123456', updatedAt: 20 }, env)
    upsertCredentialProfile('alpha', { url: 'https://alpha.test', token: 'qfb_alpha_token_12345', updatedAt: 30 }, env)

    expect(readCredentials(env)?.active).toBe('alpha')

    setActiveCredentialProfile('prod', env)
    expect(readCredentials(env)?.active).toBe('prod')

    // 删除当前激活 prod -> 自动切换为排序后的第一个剩余项 alpha
    const r1 = removeCredentialProfile(undefined, env)
    expect(r1).toMatchObject({ removed: 'prod', nextActive: 'alpha', switchedActive: true, fileDeleted: false })
    expect(readCredentials(env)?.active).toBe('alpha')

    // 删除非激活 staging -> 保持 active 为 alpha
    const r2 = removeCredentialProfile('staging', env)
    expect(r2).toMatchObject({ removed: 'staging', nextActive: 'alpha', switchedActive: false, fileDeleted: false })

    // 删除最后一个 alpha -> 自动删除文件
    const r3 = removeCredentialProfile(undefined, env)
    expect(r3).toMatchObject({ removed: 'alpha', nextActive: null, fileDeleted: true })
    expect(existsSync(filePath)).toBe(false)

    // 未登录时删除指定不存在 profile 抛错；不指定时返回 removed: null
    expect(() => removeCredentialProfile('ghost', env)).toThrow(/未找到/)
    expect(removeCredentialProfile(undefined, env)).toMatchObject({ removed: null, fileDeleted: false })
  })
})
