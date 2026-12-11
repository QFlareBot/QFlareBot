import { randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface CredentialProfile {
  url: string
  token: string
  cfAccessClientId?: string
  cfAccessClientSecret?: string
  updatedAt: number
}

export interface CredentialsFile {
  version: 1
  active: string
  profiles: Record<string, CredentialProfile>
}

export const PROFILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/

const RESERVED_PROFILE_NAMES = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
])

function createProfileMap(): Record<string, CredentialProfile> {
  return Object.create(null) as Record<string, CredentialProfile>
}

export function isValidProfileName(name: string): boolean {
  return PROFILE_NAME_PATTERN.test(name) && !RESERVED_PROFILE_NAMES.has(name)
}

export function assertValidProfileName(name: string): void {
  if (!PROFILE_NAME_PATTERN.test(name)) {
    throw new Error(
      `无效的 profile 名称「${name}」：仅允许字母、数字、点、下划线和连字符，须以字母或数字开头且不超过 40 个字符`,
    )
  }
  if (RESERVED_PROFILE_NAMES.has(name)) {
    throw new Error(`无效的 profile 名称「${name}」：不能使用保留关键字`)
  }
}

/**
 * 解析本地凭证文件路径：
 * 1. QFLAREBOT_CONFIG_DIR -> path.resolve(dir)/credentials.json
 * 2. XDG_CONFIG_HOME      -> path.resolve(xdg)/qflarebot/credentials.json
 * 3. 默认                 -> ~/.config/qflarebot/credentials.json
 */
export function resolveCredentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  const configDir = env['QFLAREBOT_CONFIG_DIR']?.trim()
  if (configDir) return path.join(path.resolve(configDir), 'credentials.json')
  const xdgHome = env['XDG_CONFIG_HOME']?.trim()
  if (xdgHome) return path.join(path.resolve(xdgHome), 'qflarebot', 'credentials.json')
  return path.join(os.homedir(), '.config', 'qflarebot', 'credentials.json')
}

/** 规范化标准 HTTP(S) URL（origin 小写、默认端口折叠、pathname 去尾斜杠），用于判断是否同一机器人实例 */
export function normalizeBaseUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '')
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const pathname = parsed.pathname.replace(/\/+$/, '')
      return `${parsed.origin}${pathname}`
    }
  } catch {
    // 非标准 URL 退回纯字符串规范化
  }
  return trimmed
}

/**
 * 脱敏展示令牌：仅保留前缀，绝不回显完整明文。
 * - 长度 >= 16：保留前 12 位 + `…`
 * - 长度 5..15：保留前 4 位 + `…`
 * - 长度 1..4：返回 `…`
 */
export function maskToken(token: string): string {
  const t = token.trim()
  if (!t) return ''
  if (t.length >= 16) return `${t.slice(0, 12)}…`
  if (t.length > 4) return `${t.slice(0, 4)}…`
  return '…'
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNodeErrWithCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === code
}

function parseCredentialsFile(raw: unknown, filePath: string): CredentialsFile {
  if (!isPlainObject(raw)) {
    throw new Error(`凭证文件结构非法（${filePath}）：根节点必须是 JSON 对象`)
  }
  if (raw['version'] !== 1) {
    throw new Error(`凭证文件结构非法（${filePath}）：不支持的版本 ${String(raw['version'])}`)
  }
  if (typeof raw['active'] !== 'string') {
    throw new Error(`凭证文件结构非法（${filePath}）：缺少字符串字段 active`)
  }
  if (!isPlainObject(raw['profiles'])) {
    throw new Error(`凭证文件结构非法（${filePath}）：profiles 必须是对象`)
  }

  const profiles = createProfileMap()
  for (const [name, entry] of Object.entries(raw['profiles'])) {
    if (!isValidProfileName(name)) {
      throw new Error(`凭证文件结构非法（${filePath}）：包含非法的 profile 名称「${name}」`)
    }
    if (!isPlainObject(entry)) {
      throw new Error(`凭证文件结构非法（${filePath}）：profile「${name}」必须是对象`)
    }
    const url = entry['url']
    const token = entry['token']
    const updatedAt = entry['updatedAt']
    const cfId = entry['cfAccessClientId']
    const cfSecret = entry['cfAccessClientSecret']
    if (typeof url !== 'string' || !url.trim()) {
      throw new Error(`凭证文件结构非法（${filePath}）：profile「${name}」缺少有效 url`)
    }
    if (typeof token !== 'string' || !token.trim()) {
      throw new Error(`凭证文件结构非法（${filePath}）：profile「${name}」缺少有效 token`)
    }
    if (cfId !== undefined && typeof cfId !== 'string') {
      throw new Error(`凭证文件结构非法（${filePath}）：profile「${name}」的 cfAccessClientId 必须是字符串`)
    }
    if (cfSecret !== undefined && typeof cfSecret !== 'string') {
      throw new Error(`凭证文件结构非法（${filePath}）：profile「${name}」的 cfAccessClientSecret 必须是字符串`)
    }
    const trimmedCfId = cfId?.trim() ?? ''
    const trimmedCfSecret = cfSecret?.trim() ?? ''
    if ((cfId !== undefined && !trimmedCfId) || (cfSecret !== undefined && !trimmedCfSecret)) {
      throw new Error(
        `凭证文件结构非法（${filePath}）：profile「${name}」的 cfAccessClientId 与 cfAccessClientSecret 不能为空字符串`,
      )
    }
    if (Boolean(trimmedCfId) !== Boolean(trimmedCfSecret)) {
      throw new Error(
        `凭证文件结构非法（${filePath}）：profile「${name}」的 cfAccessClientId 与 cfAccessClientSecret 必须同时提供或同时省略`,
      )
    }
    if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) {
      throw new Error(`凭证文件结构非法（${filePath}）：profile「${name}」缺少有效 updatedAt`)
    }
    profiles[name] = {
      url: url.trim(),
      token: token.trim(),
      ...(trimmedCfId ? { cfAccessClientId: trimmedCfId, cfAccessClientSecret: trimmedCfSecret } : {}),
      updatedAt,
    }
  }

  const profileNames = Object.keys(profiles)
  if (profileNames.length > 0 && !Object.hasOwn(profiles, raw['active'])) {
    throw new Error(`凭证文件结构非法（${filePath}）：active profile「${raw['active']}」不存在`)
  }

  return {
    version: 1,
    active: raw['active'],
    profiles,
  }
}

/** 仅检查配置目录自身非符号链接且为目录（不遍历 /tmp 等系统祖先目录以免 macOS 误报） */
function assertDirNotSymlink(dir: string, action: string): void {
  try {
    const stat = lstatSync(dir)
    if (stat.isSymbolicLink()) {
      throw new Error(`拒绝${action}符号链接配置目录：${dir}`)
    }
    if (!stat.isDirectory()) {
      throw new Error(`配置路径不是目录：${dir}`)
    }
  } catch (err) {
    if (isNodeErrWithCode(err, 'ENOENT')) return
    throw err
  }
}

function assertNotSymlink(target: string, action: string): boolean {
  try {
    const stat = lstatSync(target)
    if (stat.isSymbolicLink()) {
      throw new Error(`拒绝${action}符号链接凭证文件：${target}`)
    }
    if (stat.isDirectory()) {
      throw new Error(`凭证路径是目录而非文件：${target}`)
    }
    return true
  } catch (err) {
    if (isNodeErrWithCode(err, 'ENOENT')) return false
    throw err
  }
}

function tryChmod(target: string, mode: number): void {
  try {
    chmodSync(target, mode)
  } catch {
    // Windows 等平台不支持 POSIX chmod 时忽略
  }
}

export function readCredentials(env: NodeJS.ProcessEnv = process.env): CredentialsFile | null {
  const target = resolveCredentialsPath(env)
  assertDirNotSymlink(path.dirname(target), '读取')
  if (!assertNotSymlink(target, '读取')) return null
  let text: string
  try {
    text = readFileSync(target, 'utf8')
  } catch (err) {
    if (isNodeErrWithCode(err, 'ENOENT')) return null
    throw new Error(`读取凭证文件失败（${target}）：${err instanceof Error ? err.message : String(err)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch (err) {
    throw new Error(`凭证文件损坏（${target}）：${err instanceof Error ? err.message : String(err)}`)
  }
  return parseCredentialsFile(parsed, target)
}

export function writeCredentials(data: CredentialsFile, env: NodeJS.ProcessEnv = process.env): string {
  const target = resolveCredentialsPath(env)
  const validated = parseCredentialsFile(data, target)
  const dir = path.dirname(target)
  assertDirNotSymlink(dir, '写入')
  assertNotSymlink(target, '写入')

  mkdirSync(dir, { recursive: true, mode: 0o700 })
  tryChmod(dir, 0o700)

  const tmpPath = path.join(dir, `.credentials.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
  const content = `${JSON.stringify(validated, null, 2)}\n`
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    tryChmod(tmpPath, 0o600)
    // 再次检查配置目录与目标文件，缩小 TOCTOU 窗口
    assertDirNotSymlink(dir, '写入')
    assertNotSymlink(target, '写入')
    renameSync(tmpPath, target)
    tryChmod(target, 0o600)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // 忽略清理临时文件失败
    }
    throw err
  }
  return target
}

export function deleteCredentialsFile(env: NodeJS.ProcessEnv = process.env): boolean {
  const target = resolveCredentialsPath(env)
  assertDirNotSymlink(path.dirname(target), '删除')
  const exists = assertNotSymlink(target, '删除')
  if (!exists) return false
  unlinkSync(target)
  return true
}

export function upsertCredentialProfile(
  name: string,
  profile: CredentialProfile,
  env: NodeJS.ProcessEnv = process.env,
): { path: string; data: CredentialsFile } {
  assertValidProfileName(name)
  const existing = readCredentials(env)
  const profiles = createProfileMap()
  if (existing) Object.assign(profiles, existing.profiles)
  const cfId = profile.cfAccessClientId?.trim()
  const cfSecret = profile.cfAccessClientSecret?.trim()
  profiles[name] = {
    url: profile.url.trim(),
    token: profile.token.trim(),
    ...(cfId ? { cfAccessClientId: cfId } : {}),
    ...(cfSecret ? { cfAccessClientSecret: cfSecret } : {}),
    updatedAt: profile.updatedAt,
  }
  const next: CredentialsFile = {
    version: 1,
    active: name,
    profiles,
  }
  const filePath = writeCredentials(next, env)
  return { path: filePath, data: next }
}

export interface RemoveProfileResult {
  removed: string | null
  nextActive: string | null
  switchedActive: boolean
  fileDeleted: boolean
  path: string
}

export function removeCredentialProfile(
  name?: string,
  env: NodeJS.ProcessEnv = process.env,
): RemoveProfileResult {
  const filePath = resolveCredentialsPath(env)
  if (name !== undefined) assertValidProfileName(name)
  const existing = readCredentials(env)
  if (!existing || Object.keys(existing.profiles).length === 0) {
    if (name !== undefined) {
      throw new Error(`未找到名为「${name}」的 profile（当前尚未保存任何登录凭据）`)
    }
    return { removed: null, nextActive: null, switchedActive: false, fileDeleted: false, path: filePath }
  }

  const targetName = name ?? existing.active
  if (!Object.hasOwn(existing.profiles, targetName)) {
    const savedNames = Object.keys(existing.profiles).sort().join('、')
    throw new Error(`profile「${targetName}」不存在（已保存：${savedNames || '无'}）`)
  }

  const nextProfiles = createProfileMap()
  for (const [key, value] of Object.entries(existing.profiles)) {
    if (key !== targetName) nextProfiles[key] = value
  }
  const remaining = Object.keys(nextProfiles).sort()
  if (remaining.length === 0) {
    deleteCredentialsFile(env)
    return { removed: targetName, nextActive: null, switchedActive: false, fileDeleted: true, path: filePath }
  }

  const switchedActive = existing.active === targetName
  const nextActive = switchedActive ? remaining[0]! : existing.active
  writeCredentials({ version: 1, active: nextActive, profiles: nextProfiles }, env)
  return { removed: targetName, nextActive, switchedActive, fileDeleted: false, path: filePath }
}

export function setActiveCredentialProfile(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): { path: string; data: CredentialsFile; profile: CredentialProfile } {
  assertValidProfileName(name)
  const existing = readCredentials(env)
  if (!existing || !Object.hasOwn(existing.profiles, name)) {
    const savedNames = existing ? Object.keys(existing.profiles).sort().join('、') : ''
    throw new Error(
      savedNames
        ? `profile「${name}」不存在（已保存：${savedNames}）`
        : `profile「${name}」不存在（当前尚未保存任何登录凭据）`,
    )
  }
  const profiles = Object.assign(createProfileMap(), existing.profiles)
  const next: CredentialsFile = {
    version: 1,
    active: name,
    profiles,
  }
  const filePath = writeCredentials(next, env)
  return { path: filePath, data: next, profile: profiles[name]! }
}
