import { QFlareBotClient } from '../client.js'
import {
  assertValidProfileName,
  deleteCredentialsFile,
  maskToken,
  normalizeBaseUrl,
  readCredentials,
  removeCredentialProfile,
  resolveCredentialsPath,
  setActiveCredentialProfile,
  upsertCredentialProfile,
  type CredentialProfile,
} from '../credentials.js'
import type { WhoamiResponse } from '../types.js'
import {
  BASE_CLI_OPTIONS,
  nonEmptyString,
  resolveCfAccessPair,
  resolveProfileArg,
  type RemoteCommandDef,
} from './shared.js'

function parseHttpUrl(raw: string): string {
  const trimmed = raw.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('机器人地址不是合法的 http(s) URL，请检查 --url 或 QFLAREBOT_URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`机器人地址必须以 http:// 或 https:// 开头（收到协议：${parsed.protocol}）`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('机器人地址不允许包含嵌入的用户名或密码（user:pass@）')
  }
  if (parsed.search || trimmed.includes('?')) {
    throw new Error('机器人地址不允许包含查询参数（?）')
  }
  if (parsed.hash || trimmed.includes('#')) {
    throw new Error('机器人地址不允许包含锚点片段（#）')
  }
  return normalizeBaseUrl(trimmed)
}

const loginCommand: RemoteCommandDef = {
  name: 'login',
  needsClient: false,
  options: {
    url: { type: 'string' },
    token: { type: 'string' },
    profile: { type: 'string' },
    'cf-access-id': { type: 'string' },
    'cf-access-secret': { type: 'string' },
    'no-verify': { type: 'boolean' },
    ...BASE_CLI_OPTIONS,
  },
  help: `用法：qqbot-plugin login [选项]
  --url <URL>                机器人地址（默认读 QFLAREBOT_URL）
  --token <TOKEN>            API 令牌（默认读 QFLAREBOT_TOKEN）
  --profile <名称>           保存为指定 profile 并设为激活（默认读 QFLAREBOT_PROFILE 或 default）
  --cf-access-id <ID>        Cloudflare Access Service Token ID（默认读 CF_ACCESS_CLIENT_ID）
  --cf-access-secret <SEC>   Cloudflare Access Service Token Secret（默认读 CF_ACCESS_CLIENT_SECRET）
  --no-verify                跳过远程 whoami 校验直接保存
  --json                     以 JSON 输出登录摘要（不含明文令牌与密钥）`,
  async run(ctx) {
    if (ctx.positionals.length > 0) {
      throw new Error('login 命令不接受位置参数，请使用 --url <URL> --token <TOKEN>')
    }

    const rawUrl = nonEmptyString(ctx.values['url']) ?? nonEmptyString(ctx.env['QFLAREBOT_URL'])
    if (!rawUrl) {
      throw new Error('缺少机器人地址：请传 --url <URL> 或设置环境变量 QFLAREBOT_URL')
    }
    const url = parseHttpUrl(rawUrl)

    const token = nonEmptyString(ctx.values['token']) ?? nonEmptyString(ctx.env['QFLAREBOT_TOKEN'])
    if (!token) {
      throw new Error('缺少访问令牌：请传 --token <TOKEN> 或设置环境变量 QFLAREBOT_TOKEN')
    }

    const cfAccess = resolveCfAccessPair(ctx.values, ctx.env)
    const profileName = resolveProfileArg(ctx.values, ctx.env) ?? 'default'
    assertValidProfileName(profileName)

    const verify = ctx.values['no-verify'] !== true
    let identity: WhoamiResponse | undefined
    if (verify) {
      const client =
        ctx.client ??
        new QFlareBotClient({
          baseUrl: url,
          token,
          ...(cfAccess.cfAccessClientId && cfAccess.cfAccessClientSecret
            ? {
                cfAccessClientId: cfAccess.cfAccessClientId,
                cfAccessClientSecret: cfAccess.cfAccessClientSecret,
              }
            : {}),
          ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
        })
      identity = await client.whoami()
    }

    const profile: CredentialProfile = {
      url,
      token,
      ...(cfAccess.cfAccessClientId && cfAccess.cfAccessClientSecret
        ? {
            cfAccessClientId: cfAccess.cfAccessClientId,
            cfAccessClientSecret: cfAccess.cfAccessClientSecret,
          }
        : {}),
      updatedAt: Date.now(),
    }
    const { path: credPath } = upsertCredentialProfile(profileName, profile, ctx.env)
    const tokenPrefix = maskToken(token)
    const hasCfAccess = Boolean(cfAccess.cfAccessClientId && cfAccess.cfAccessClientSecret)

    if (ctx.jsonMode) {
      ctx.emitJson({
        ok: true,
        profile: profileName,
        url,
        tokenPrefix,
        hasCfAccess,
        path: credPath,
        verified: verify,
        ...(identity
          ? {
              identity: {
                kind: identity.kind,
                ...(identity.token
                  ? {
                      id: identity.token.id,
                      name: identity.token.name,
                      prefix: identity.token.prefix,
                      scopes: identity.token.scopes,
                      expiresAt: identity.token.expiresAt,
                    }
                  : {}),
              },
            }
          : {}),
      })
      return 0
    }

    ctx.log(`已保存登录凭据并设为当前 profile「${profileName}」`)
    ctx.log(`  地址：${url}`)
    ctx.log(`  令牌：${tokenPrefix}`)
    if (hasCfAccess) ctx.log('  CF Access：已配置')
    if (identity) {
      if (identity.kind === 'admin') {
        ctx.log('  身份：完整管理员（ADMIN_TOKEN / 会话令牌）')
      } else if (identity.token) {
        ctx.log(`  身份：API 令牌「${identity.token.name}」（${identity.token.prefix}…）`)
        ctx.log(`  权限：${identity.token.scopes.join(', ')}`)
      }
    } else {
      ctx.log('  校验：已跳过（--no-verify）')
    }
    ctx.log(`  路径：${credPath}`)
    return 0
  },
}

const logoutCommand: RemoteCommandDef = {
  name: 'logout',
  needsClient: false,
  options: {
    ...BASE_CLI_OPTIONS,
    profile: { type: 'string' },
    all: { type: 'boolean' },
  },
  help: `用法：qqbot-plugin logout [--profile <名称>] [--all] [--json]
  --profile <名称>   仅移除指定 profile（默认读 QFLAREBOT_PROFILE，未设则移除当前激活 profile）
  --all              删除整个本地凭证文件`,
  async run(ctx) {
    if (ctx.positionals.length > 0) throw new Error(logoutCommand.help)

    const all = ctx.values['all'] === true
    if (all && typeof ctx.values['profile'] === 'string') {
      throw new Error('--all 与 --profile 不能同时使用')
    }

    if (all) {
      const credPath = resolveCredentialsPath(ctx.env)
      const cleared = deleteCredentialsFile(ctx.env)
      if (ctx.jsonMode) {
        ctx.emitJson({ ok: true, all: true, cleared, path: credPath })
        return 0
      }
      ctx.log(cleared ? `已清空全部本地登录凭据（${credPath}）` : '当前尚未登录，无需清理')
      return 0
    }

    const targetProfile = resolveProfileArg(ctx.values, ctx.env)
    const res = removeCredentialProfile(targetProfile, ctx.env)
    if (res.removed === null) {
      if (ctx.jsonMode) {
        ctx.emitJson({ ok: true, removed: null, active: null, fileDeleted: false, path: res.path })
        return 0
      }
      ctx.log('当前尚未登录，无需退出')
      return 0
    }

    if (ctx.jsonMode) {
      ctx.emitJson({
        ok: true,
        removed: res.removed,
        active: res.nextActive,
        fileDeleted: res.fileDeleted,
        path: res.path,
      })
      return 0
    }

    if (res.fileDeleted) {
      ctx.log(`已移除 profile「${res.removed}」并删除凭证文件（${res.path}）`)
    } else if (res.switchedActive) {
      ctx.log(`已移除 profile「${res.removed}」，当前激活已自动切换为「${res.nextActive}」`)
    } else {
      ctx.log(`已移除 profile「${res.removed}」，当前激活仍为「${res.nextActive}」`)
    }
    return 0
  },
}

const profileCommand: RemoteCommandDef = {
  name: 'profile',
  needsClient: false,
  options: { ...BASE_CLI_OPTIONS },
  help: `用法：qqbot-plugin profile [list | use <名称> | path] [--json]
  profile / profile list     列出所有已保存的 profile（不含明文令牌）
  profile use <名称>         切换当前激活的 profile
  profile path               显示本地凭证文件路径`,
  async run(ctx) {
    const sub = ctx.positionals[0] ?? 'list'

    if (sub === 'path') {
      if (ctx.positionals.length > 1) throw new Error(profileCommand.help)
      const credPath = resolveCredentialsPath(ctx.env)
      if (ctx.jsonMode) ctx.emitJson({ ok: true, path: credPath })
      else ctx.log(credPath)
      return 0
    }

    if (sub === 'use') {
      const name = ctx.positionals[1]
      if (!name || ctx.positionals.length > 2) {
        throw new Error('请指定要切换的 profile 名称：qqbot-plugin profile use <名称>')
      }
      const { path: credPath, profile } = setActiveCredentialProfile(name, ctx.env)
      const tokenPrefix = maskToken(profile.token)
      const hasCfAccess = Boolean(profile.cfAccessClientId && profile.cfAccessClientSecret)
      if (ctx.jsonMode) {
        ctx.emitJson({
          ok: true,
          active: name,
          url: profile.url,
          tokenPrefix,
          hasCfAccess,
          updatedAt: profile.updatedAt,
          path: credPath,
        })
        return 0
      }
      ctx.log(`已切换当前 profile 为「${name}」（${profile.url} · ${tokenPrefix}）`)
      return 0
    }

    if (sub === 'list') {
      if (ctx.positionals.length > 1) throw new Error(profileCommand.help)
      const credPath = resolveCredentialsPath(ctx.env)
      const creds = readCredentials(ctx.env)
      const names = creds ? Object.keys(creds.profiles).sort() : []
      const active = creds && names.length > 0 ? creds.active : null
      const profiles = names.map((name) => {
        const p = creds!.profiles[name]!
        return {
          name,
          active: name === active,
          url: p.url,
          tokenPrefix: maskToken(p.token),
          hasCfAccess: Boolean(p.cfAccessClientId && p.cfAccessClientSecret),
          updatedAt: p.updatedAt,
        }
      })

      if (ctx.jsonMode) {
        ctx.emitJson({ ok: true, path: credPath, active, profiles })
        return 0
      }

      if (profiles.length === 0) {
        ctx.log(`尚未保存任何 profile（${credPath}）。可运行 qqbot-plugin login --url <URL> --token <TOKEN> 登录。`)
        return 0
      }
      for (const p of profiles) {
        const marker = p.active ? '*' : ' '
        const cf = p.hasCfAccess ? '  [CF Access]' : ''
        ctx.log(`${marker} ${p.name}  ${p.url}  ${p.tokenPrefix}${cf}  (${new Date(p.updatedAt).toISOString()})`)
      }
      return 0
    }

    throw new Error(profileCommand.help)
  },
}

export const AUTH_COMMANDS: readonly RemoteCommandDef[] = [loginCommand, logoutCommand, profileCommand]
