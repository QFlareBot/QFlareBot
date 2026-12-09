import { describe, expect, it } from 'vitest'
import {
  COMMAND_CATALOG_CONTRACT_VERSION,
  CORE_COMMANDS_SERVICE,
  extractManifest,
  validateManifest,
  type CommandCatalogEntry,
  type CommandCatalogSnapshot,
  type CoreCommandsService,
  type OutgoingMessage,
  type PluginCommandCatalog,
} from '@qqbot/sdk'
import { runCommand } from '@qqbot/sdk/testing'
import help from './index.js'

const markdownOf = (reply: OutgoingMessage | undefined): string => {
  if (!reply || typeof reply === 'string') throw new Error('应当回复 markdown')
  return reply.markdown?.content ?? ''
}

function makeService(snapshot: CommandCatalogSnapshot): CoreCommandsService {
  return {
    contractVersion: COMMAND_CATALOG_CONTRACT_VERSION,
    list: () => snapshot,
  }
}

function buildSnapshot(
  plugins: PluginCommandCatalog[],
  prefixes: string[] = ['/'],
): CommandCatalogSnapshot {
  const commands: CommandCatalogEntry[] = plugins.flatMap((p) => p.commands)
  return { prefixes, plugins, commands }
}

const sampleSnapshot = buildSnapshot([
  {
    plugin: 'help',
    displayName: '指令帮助',
    description: '查看当前会话可用的全部指令',
    commands: [
      {
        plugin: 'help',
        pluginDisplayName: '指令帮助',
        name: 'helps',
        aliases: ['指令', '命令'],
        description: '查看当前可用指令列表或指令详情',
        usage: '/helps [插件名或指令名]',
        bare: false,
        permission: 'member',
        permitted: true,
      },
    ],
  },
  {
    plugin: 'sid',
    displayName: '会话信息',
    description: '查询身份与会话 ID',
    commands: [
      {
        plugin: 'sid',
        pluginDisplayName: '会话信息',
        name: 'sid',
        aliases: ['id'],
        description: '查看本会话的身份信息',
        bare: false,
        permission: 'member',
        permitted: true,
      },
    ],
  },
  {
    plugin: 'mod',
    displayName: '群管工具',
    description: '群聊管理与维护',
    commands: [
      {
        plugin: 'mod',
        pluginDisplayName: '群管工具',
        name: 'mute',
        aliases: ['禁言'],
        description: '禁言指定成员',
        usage: '/mute @成员 <分钟>',
        bare: false,
        permission: 'group_admin',
        scenes: ['group'],
        permitted: true,
      },
      {
        plugin: 'mod',
        pluginDisplayName: '群管工具',
        name: 'reboot',
        aliases: [],
        description: '重建后台索引',
        bare: true,
        permission: 'bot_admin',
        permitted: true,
      },
    ],
  },
  {
    plugin: 'pixiv',
    displayName: '插画助手',
    description: '搜图与随机插画',
    commands: [
      {
        plugin: 'pixiv',
        pluginDisplayName: '插画助手',
        name: 'pixiv random',
        aliases: ['随机插画'],
        description: '随机获取一张插画',
        usage: '/pixiv random [标签]',
        bare: false,
        permission: 'member',
        scenes: ['group', 'c2c'],
        permitted: true,
      },
    ],
  },
])

describe('help 内置插件', () => {
  it('清单合法，要求 apiVersion 7，且只注册 helps 不抢占 help', () => {
    const manifest = extractManifest(help, { version: '0.1.0' })
    expect(validateManifest(manifest)).toEqual([])
    expect(manifest.apiVersion).toBe(7)
    expect(manifest.depends).toEqual({ [CORE_COMMANDS_SERVICE]: '*' })
    expect(manifest.commands.map((c) => c.name)).toEqual(['helps'])
    expect(manifest.commands[0]?.aliases).toEqual(['指令', '命令'])
  })

  it('群聊与单聊无参输出 markdown 总览，按插件分组并标注权限徽章', async () => {
    const groupSession = await runCommand(help, 'helps', '', {
      session: { scene: 'group' },
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(sampleSnapshot) } },
    })
    const content = markdownOf(groupSession.replies[0])
    expect(content).toContain('**可用指令**')
    expect(content).toContain('**指令帮助**（help）')
    expect(content).toContain('**会话信息**（sid）')
    expect(content).toContain('- `/sid` — 查看本会话的身份信息')
    expect(content).toContain('- `/mute` [群管] — 禁言指定成员')
    expect(content).toContain('- `/reboot` [超管] — 重建后台索引')
    expect(content).toContain('发送 `/helps <插件名或指令名>` 查看详细用法')

    // 单聊同样输出 markdown，别名「指令」「命令」均可触发
    const c2cSession = await runCommand(help, '指令', '', {
      session: { scene: 'c2c', targetId: 'U1' },
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(sampleSnapshot) } },
    })
    expect(markdownOf(c2cSession.replies[0])).toContain('**可用指令**')

    const aliasSession = await runCommand(help, '命令', '', {
      session: { scene: 'c2c', targetId: 'U1' },
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(sampleSnapshot) } },
    })
    expect(markdownOf(aliasSession.replies[0])).toContain('**会话信息**')
  })

  it('频道与频道私聊不支持 markdown，输出纯文本总览', async () => {
    for (const scene of ['guild', 'guild_dm'] as const) {
      const session = await runCommand(help, 'helps', '', {
        session: { scene, targetId: 'CH1' },
        ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(sampleSnapshot) } },
      })
      const reply = session.replies[0]
      expect(typeof reply).toBe('string')
      expect(reply).toContain('【会话信息（sid）】')
      expect(reply).toContain('- /mute [群管] — 禁言指定成员')
      expect(reply).toContain('- /reboot [超管] — 重建后台索引')
      expect(reply).toContain('发送 /helps <插件名或指令名> 查看详细用法')
    }
  })

  it('普通成员只看到目录过滤后的命令，不出现管理员徽章', async () => {
    const memberOnly = buildSnapshot([sampleSnapshot.plugins[0]!, sampleSnapshot.plugins[1]!])
    const session = await runCommand(help, 'helps', '', {
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(memberOnly) } },
    })
    const content = markdownOf(session.replies[0])
    expect(content).toContain('`/sid`')
    expect(content).not.toContain('[群管]')
    expect(content).not.toContain('[超管]')
    expect(content).not.toContain('mute')
  })

  it('按插件名或展示名（不分大小写）查看插件详情与全部指令信息', async () => {
    const byName = await runCommand(help, 'helps', 'MOD', {
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(sampleSnapshot) } },
    })
    const content = markdownOf(byName.replies[0])
    expect(content).toContain('**群管工具**（mod）')
    expect(content).toContain('群聊管理与维护')
    expect(content).toContain('`/mute` [群管] — 禁言指定成员')
    expect(content).toContain('别名：`/禁言`')
    expect(content).toContain('用法：`/mute @成员 <分钟>`')
    expect(content).toContain('权限：群主/群管理员')
    expect(content).toContain('场景：群聊')
    expect(content).toContain('`/reboot` [超管] — 重建后台索引')
    expect(content).toContain('权限：Bot 管理员')
    expect(content).toContain('触发：支持不带前缀直接触发')

    const byDisplayName = await runCommand(help, 'helps', '会话信息', {
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(sampleSnapshot) } },
    })
    expect(markdownOf(byDisplayName.replies[0])).toContain('**会话信息**（sid）')
  })

  it('按指令名、别名或子命令查看详情，带不带前缀与多空白均匹配', async () => {
    // 带前缀 /sid 直接命中命令而非插件
    const withPrefix = await runCommand(help, 'helps', '/sid', {
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(sampleSnapshot) } },
    })
    const sidContent = markdownOf(withPrefix.replies[0])
    expect(sidContent).toContain('`/sid`')
    expect(sidContent).toContain('所属插件：会话信息（sid）')
    expect(sidContent).toContain('别名：`/id`')
    expect(sidContent).toContain('权限：所有成员')

    // 别名命中
    const byAlias = await runCommand(help, 'helps', 'id', {
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(sampleSnapshot) } },
    })
    expect(markdownOf(byAlias.replies[0])).toContain('`/sid`')

    // 子命令 + 大小写 + 多余空白 + 前缀
    const subcommand = await runCommand(help, 'helps', '/Pixiv   RANDOM', {
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(sampleSnapshot) } },
    })
    const pixivContent = markdownOf(subcommand.replies[0])
    expect(pixivContent).toContain('`/pixiv random`')
    expect(pixivContent).toContain('所属插件：插画助手（pixiv）')
    expect(pixivContent).toContain('别名：`/随机插画`')
    expect(pixivContent).toContain('用法：`/pixiv random [标签]`')
    expect(pixivContent).toContain('场景：群聊、单聊')

    // 自定义多前缀（最长前缀优先剥离）
    const customPrefixes = buildSnapshot(sampleSnapshot.plugins, ['!', '!!'])
    const custom = await runCommand(help, 'helps', '!!id', {
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(customPrefixes) } },
    })
    const customContent = markdownOf(custom.replies[0])
    expect(customContent).toContain('`!sid`')
    expect(customContent).toContain('别名：`!id`')
  })

  it('查无匹配时返回简洁提示并引导使用 /helps', async () => {
    const mdSession = await runCommand(help, 'helps', 'nonexistent', {
      session: { scene: 'group' },
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(sampleSnapshot) } },
    })
    expect(markdownOf(mdSession.replies[0])).toContain('未找到与 `nonexistent` 匹配的插件或指令')
    expect(markdownOf(mdSession.replies[0])).toContain('`/helps`')

    const textSession = await runCommand(help, 'helps', 'nonexistent', {
      session: { scene: 'guild' },
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(sampleSnapshot) } },
    })
    expect(textSession.replies[0]).toBe('未找到与「nonexistent」匹配的插件或指令，发送 /helps 查看全部可用指令。')
  })

  it('转义插件与描述中的 markdown 特殊字符，安全包裹含反引号的查询', async () => {
    const tricky = buildSnapshot([
      {
        plugin: 'foo_bar',
        displayName: '*星_助手*[v1]',
        description: '支持 <HTML> 与 _斜体_ 语法',
        commands: [
          {
            plugin: 'foo_bar',
            pluginDisplayName: '*星_助手*[v1]',
            name: 'echo',
            aliases: [],
            description: '回显 *加粗* 与 [链接](x)',
            bare: false,
            permission: 'member',
            permitted: true,
          },
        ],
      },
    ])

    const overview = await runCommand(help, 'helps', '', {
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(tricky) } },
    })
    const overviewMd = markdownOf(overview.replies[0])
    expect(overviewMd).toContain('**\\*星\\_助手\\*\\[v1\\]**（foo\\_bar）')
    expect(overviewMd).toContain('回显 \\*加粗\\* 与 \\[链接\\]\\(x\\)')

    const detail = await runCommand(help, 'helps', 'foo_bar', {
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(tricky) } },
    })
    expect(markdownOf(detail.replies[0])).toContain('支持 \\<HTML\\> 与 \\_斜体\\_ 语法')

    const notFound = await runCommand(help, 'helps', '`bad`', {
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(tricky) } },
    })
    expect(markdownOf(notFound.replies[0])).toContain('`` `bad` ``')
  })

  it('同名指令出现在多个插件时展示全部匹配项', async () => {
    const duplicated = buildSnapshot([
      {
        plugin: 'p1',
        displayName: '插件甲',
        commands: [
          {
            plugin: 'p1',
            pluginDisplayName: '插件甲',
            name: 'ping',
            aliases: [],
            description: '甲的探活',
            bare: false,
            permission: 'member',
            permitted: true,
          },
        ],
      },
      {
        plugin: 'p2',
        displayName: '插件乙',
        commands: [
          {
            plugin: 'p2',
            pluginDisplayName: '插件乙',
            name: 'ping',
            aliases: [],
            description: '乙的探活',
            bare: false,
            permission: 'member',
            permitted: true,
          },
        ],
      },
    ])
    const session = await runCommand(help, 'helps', 'ping', {
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(duplicated) } },
    })
    const content = markdownOf(session.replies[0])
    expect(content).toContain('所属插件：插件甲（p1）')
    expect(content).toContain('甲的探活')
    expect(content).toContain('所属插件：插件乙（p2）')
    expect(content).toContain('乙的探活')
  })

  it('当前会话没有任何可用指令时给出优雅的空状态提示', async () => {
    const empty = buildSnapshot([])
    const mdSession = await runCommand(help, 'helps', '', {
      session: { scene: 'group' },
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(empty) } },
    })
    expect(markdownOf(mdSession.replies[0])).toBe('当前会话没有可用的指令。')

    const textSession = await runCommand(help, 'helps', '', {
      session: { scene: 'guild' },
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(empty) } },
    })
    expect(textSession.replies[0]).toBe('当前会话没有可用的指令。')
  })
})
