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

  it('折叠行内代码与查询中的换行防止 Markdown 注入，并截断超长未匹配查询', async () => {
    const injected = 'x\n\n[点此钓鱼](https://evil.example)'
    const mdSession = await runCommand(help, 'helps', injected, {
      session: { scene: 'group' },
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(sampleSnapshot) } },
    })
    const mdReply = markdownOf(mdSession.replies[0])
    expect(mdReply).not.toMatch(/[\r\n]/)
    expect(mdReply).toContain('`x [点此钓鱼](https://evil.example)`')

    // 同时包含 CRLF 与反引号时也保持单行并安全加倍围栏
    const crlfBacktick = 'a\r\n\r\n`[evil](https://evil.example)`'
    const crlfSession = await runCommand(help, 'helps', crlfBacktick, {
      session: { scene: 'group' },
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(sampleSnapshot) } },
    })
    const crlfReply = markdownOf(crlfSession.replies[0])
    expect(crlfReply).not.toMatch(/[\r\n]/)
    expect(crlfReply).toContain('`` a `[evil](https://evil.example)` ``')

    // 纯文本场景同样折叠换行
    const textSession = await runCommand(help, 'helps', injected, {
      session: { scene: 'guild' },
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(sampleSnapshot) } },
    })
    expect(textSession.replies[0]).toBe(
      '未找到与「x [点此钓鱼](https://evil.example)」匹配的插件或指令，发送 /helps 查看全部可用指令。',
    )

    // 超长查询截断到 64 字符内并保留省略号（兼容 emoji 不劈开代理对）
    const longEmoji = '🎉'.repeat(80)
    const longSession = await runCommand(help, 'helps', longEmoji, {
      session: { scene: 'group' },
      ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(sampleSnapshot) } },
    })
    const longReply = markdownOf(longSession.replies[0])
    const expectedTruncated = `${'🎉'.repeat(63)}…`
    expect(longReply).toContain(`\`${expectedTruncated}\``)
    expect(longReply).not.toContain('🎉'.repeat(64))
  })

  it('规范化多行插件与指令元数据（description / usage），避免破坏详情与列表排版', async () => {
    const multiline = buildSnapshot([
      {
        plugin: 'multi',
        displayName: '多行\n插件',
        description: '第一行简介\r\n\r\n# 伪造标题',
        commands: [
          {
            plugin: 'multi',
            pluginDisplayName: '多行\n插件',
            name: 'run',
            aliases: ['r'],
            description: '执行任务\n\n[链接](https://evil.example)',
            usage: '/run <参数>\n\n[注入](https://evil.example)',
            bare: false,
            permission: 'member',
            permitted: true,
          },
        ],
      },
    ])

    const overview = markdownOf(
      (
        await runCommand(help, 'helps', '', {
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(multiline) } },
        })
      ).replies[0],
    )
    expect(overview).toContain('**多行 插件**（multi）')
    expect(overview).toContain('- `/run` — 执行任务 \\[链接\\]\\(https://evil.example\\)')

    const pluginDetail = markdownOf(
      (
        await runCommand(help, 'helps', 'multi', {
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(multiline) } },
        })
      ).replies[0],
    )
    expect(pluginDetail).toContain('第一行简介 \\# 伪造标题')
    expect(pluginDetail).toContain('`/run` — 执行任务 \\[链接\\]\\(https://evil.example\\)')
    expect(pluginDetail).toContain('- 用法：`/run <参数> [注入](https://evil.example)`')
    // 用法行内绝不能残留换行
    const usageLine = pluginDetail.split('\n').find((line) => line.includes('用法：'))!
    expect(usageLine).toBe('- 用法：`/run <参数> [注入](https://evil.example)`')

    const cmdDetail = markdownOf(
      (
        await runCommand(help, 'helps', '/run', {
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(multiline) } },
        })
      ).replies[0],
    )
    const descLine = cmdDetail.split('\n').find((line) => line.includes('说明：'))!
    expect(descLine).toBe('- 说明：执行任务 \\[链接\\]\\(https://evil.example\\)')
    const cmdUsageLine = cmdDetail.split('\n').find((line) => line.includes('用法：'))!
    expect(cmdUsageLine).toBe('- 用法：`/run <参数> [注入](https://evil.example)`')
  })

  it('总览超长时按 1500 字节上限分页并支持 /helps <页码>，同时截断总览中的超长单行描述', async () => {
    const utf8Bytes = (text: string) => new TextEncoder().encode(text).length
    const manyPlugins: PluginCommandCatalog[] = Array.from({ length: 10 }, (_, pi) => ({
      plugin: `plugin-${pi + 1}`,
      displayName: `功能插件${pi + 1}`,
      description: `第 ${pi + 1} 个测试插件`,
      commands: Array.from({ length: 4 }, (_, ci) => ({
        plugin: `plugin-${pi + 1}`,
        pluginDisplayName: `功能插件${pi + 1}`,
        name: `cmd-${pi + 1}-${ci + 1}`,
        aliases: [],
        description:
          pi === 0 && ci === 0
            ? '这是一个非常非常长的命令描述用于验证总览阶段会自动把单行简介裁剪到六十字符以内以免撑爆整页字节预算并且保持阅读简洁清晰不会超出既定字符上限的示例文案'
            : `执行插件${pi + 1}的第${ci + 1}项常规业务操作`,
        bare: false,
        permission: 'member' as const,
        permitted: true,
      })),
    }))
    const bigSnapshot = buildSnapshot(manyPlugins)

    // 1. 群聊 markdown 分页：遍历每一页，每页 <= 1500 字节且覆盖全部 40 条指令
    const page1 = markdownOf(
      (
        await runCommand(help, 'helps', '', {
          session: { scene: 'group' },
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(bigSnapshot) } },
        })
      ).replies[0],
    )
    expect(utf8Bytes(page1)).toBeLessThanOrEqual(1500)
    const pageMatch = /（第 1\/(\d+) 页，发送 `\/helps 2` 查看下一页）/.exec(page1)
    expect(pageMatch).not.toBeNull()
    const totalPages = Number(pageMatch![1])
    expect(totalPages).toBeGreaterThanOrEqual(2)
    // 第一条超长描述已被裁剪为不超过 60 字符并带省略号
    const firstCmdLine = page1.split('\n').find((l) => l.includes('`/cmd-1-1`'))!
    const renderedDesc = firstCmdLine.split(' — ')[1]!
    expect(Array.from(renderedDesc).length).toBeLessThanOrEqual(60)
    expect(renderedDesc.endsWith('…')).toBe(true)

    const allPages = [page1]
    for (let p = 2; p <= totalPages; p += 1) {
      const pageContent = markdownOf(
        (
          await runCommand(help, 'helps', String(p), {
            session: { scene: 'group' },
            ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(bigSnapshot) } },
          })
        ).replies[0],
      )
      expect(utf8Bytes(pageContent)).toBeLessThanOrEqual(1500)
      expect(pageContent).toContain(`第 ${p}/${totalPages} 页`)
      allPages.push(pageContent)
    }
    const combined = allPages.join('\n')
    for (let pi = 1; pi <= 10; pi += 1) {
      for (let ci = 1; ci <= 4; ci += 1) {
        expect(combined).toContain(`\`/cmd-${pi}-${ci}\``)
      }
    }

    // 2. 页码越界给出明确提示
    const outOfRange = markdownOf(
      (
        await runCommand(help, 'helps', '99', {
          session: { scene: 'group' },
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(bigSnapshot) } },
        })
      ).replies[0],
    )
    expect(outOfRange).toContain(`页码 99 超出范围（共 ${totalPages} 页）`)
    expect(outOfRange).toContain('`/helps 1`')

    // 3. 频道纯文本同样遵守 1500 字节上限与分页提示
    const guildPage1 = (
      await runCommand(help, 'helps', '', {
        session: { scene: 'guild', targetId: 'CH1' },
        ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(bigSnapshot) } },
      })
    ).replies[0] as string
    expect(typeof guildPage1).toBe('string')
    expect(utf8Bytes(guildPage1)).toBeLessThanOrEqual(1500)
    expect(guildPage1).toContain('发送 /helps 2 查看下一页）')
  })

  it('单插件超长详情与多插件同名指令均受 1500 字节保护，数字查询优先命中真实指令', async () => {
    const utf8Bytes = (text: string) => new TextEncoder().encode(text).length
    const giantPlugin: PluginCommandCatalog = {
      plugin: 'giant',
      displayName: '巨型插件',
      description: '包含大量子指令的插件',
      commands: Array.from({ length: 24 }, (_, i) => ({
        plugin: 'giant',
        pluginDisplayName: '巨型插件',
        name: `op-${i + 1}`,
        aliases: [`别名${i + 1}`],
        description: `执行第 ${i + 1} 项数据统计与导出操作`,
        usage: `/op-${i + 1} [选项]`,
        bare: false,
        permission: 'member' as const,
        scenes: ['group', 'c2c'] as const,
        permitted: true,
      })),
    }
    // 额外添加一个名为 "2" 的指令，验证 /helps 2 优先匹配该指令而非翻页
    const numPlugin: PluginCommandCatalog = {
      plugin: 'num',
      displayName: '数字指令',
      commands: [
        {
          plugin: 'num',
          pluginDisplayName: '数字指令',
          name: '2',
          aliases: [],
          description: '数字二专用指令',
          bare: false,
          permission: 'member',
          permitted: true,
        },
      ],
    }
    const snap = buildSnapshot([giantPlugin, numPlugin])

    // 总览拆分巨型插件时应带（续）且不超 1500 字节
    const ov1 = markdownOf(
      (
        await runCommand(help, 'helps', '', {
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(snap) } },
        })
      ).replies[0],
    )
    expect(utf8Bytes(ov1)).toBeLessThanOrEqual(1500)
    expect(ov1).toContain('第 1/')

    // /helps 2 命中真实指令 "2"，不被翻页劫持
    const hitNumCmd = markdownOf(
      (
        await runCommand(help, 'helps', '2', {
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(snap) } },
        })
      ).replies[0],
    )
    expect(hitNumCmd).toContain('`/2`')
    expect(hitNumCmd).toContain('数字二专用指令')

    // /helps giant 详情分页且每页 <= 1500 字节
    const detail1 = markdownOf(
      (
        await runCommand(help, 'helps', 'giant', {
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(snap) } },
        })
      ).replies[0],
    )
    expect(utf8Bytes(detail1)).toBeLessThanOrEqual(1500)
    const detailMatch = /（第 1\/(\d+) 页，发送 `\/helps giant 2` 查看下一页）/.exec(detail1)
    expect(detailMatch).not.toBeNull()
    const detailPages = Number(detailMatch![1])
    const allDetail = [detail1]
    for (let p = 2; p <= detailPages; p += 1) {
      const next = markdownOf(
        (
          await runCommand(help, 'helps', `giant ${p}`, {
            ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(snap) } },
          })
        ).replies[0],
      )
      expect(utf8Bytes(next)).toBeLessThanOrEqual(1500)
      expect(next).toContain('**巨型插件**（giant）（续）')
      allDetail.push(next)
    }
    const mergedDetail = allDetail.join('\n')
    for (let i = 1; i <= 24; i += 1) {
      expect(mergedDetail).toContain(`\`/op-${i}\``)
    }

    // 25 个插件定义同名 /ping 时，详情结果仍严格 <= 1500 字节并提示省略数
    const manySame = buildSnapshot(
      Array.from({ length: 25 }, (_, i) => ({
        plugin: `dup-${i + 1}`,
        displayName: `重复插件${i + 1}`,
        commands: [
          {
            plugin: `dup-${i + 1}`,
            pluginDisplayName: `重复插件${i + 1}`,
            name: 'ping',
            aliases: [],
            description: `插件 ${i + 1} 的网络连通性检测命令`,
            usage: `/ping [目标${i + 1}]`,
            bare: false,
            permission: 'member' as const,
            permitted: true,
          },
        ],
      })),
    )
    const dupReply = markdownOf(
      (
        await runCommand(help, 'helps', 'ping', {
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(manySame) } },
        })
      ).replies[0],
    )
    expect(utf8Bytes(dupReply)).toBeLessThanOrEqual(1500)
    expect(dupReply).toContain('条同名指令已省略')
  })

  it('/helps help 在其他插件注册了 /help 时同时展示同名指令，带前缀 /helps /help 直接查看指令详情', async () => {
    const withAgentHelp = buildSnapshot([
      ...sampleSnapshot.plugins,
      {
        plugin: 'agent',
        displayName: '智能助手',
        description: 'AI 对话助手',
        commands: [
          {
            plugin: 'agent',
            pluginDisplayName: '智能助手',
            name: 'help',
            aliases: [],
            description: '查看智能助手的使用说明',
            usage: '/help [主题]',
            bare: false,
            permission: 'member',
            permitted: true,
          },
        ],
      },
    ])

    // 1. /helps help（无前缀）：展示 help 插件详情 + 其他插件中的 /help 指令提示
    const mdReply = markdownOf(
      (
        await runCommand(help, 'helps', 'help', {
          session: { scene: 'group' },
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(withAgentHelp) } },
        })
      ).replies[0],
    )
    expect(mdReply).toContain('**指令帮助**（help）')
    expect(mdReply).toContain('`/helps`')
    expect(mdReply).toContain('**其他插件中的同名指令**')
    expect(mdReply).toContain('`/help` · 智能助手（agent） — 查看智能助手的使用说明')
    expect(mdReply).toContain('发送 `/helps /help` 查看指令详情')

    // 频道纯文本同样包含其他插件同名指令区
    const textReply = (
      await runCommand(help, 'helps', 'help', {
        session: { scene: 'guild', targetId: 'CH1' },
        ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(withAgentHelp) } },
      })
    ).replies[0] as string
    expect(textReply).toContain('【其他插件中的同名指令】')
    expect(textReply).toContain('/help · 智能助手（agent） — 查看智能助手的使用说明')
    expect(textReply).toContain('发送 /helps /help 查看指令详情')

    // 2. /helps /help（带前缀）：直接命中 agent 的 /help 指令详情，不显示 help 插件
    const prefixedReply = markdownOf(
      (
        await runCommand(help, 'helps', '/help', {
          session: { scene: 'group' },
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(withAgentHelp) } },
        })
      ).replies[0],
    )
    expect(prefixedReply).toContain('`/help`')
    expect(prefixedReply).toContain('所属插件：智能助手（agent）')
    expect(prefixedReply).toContain('用法：`/help [主题]`')
    expect(prefixedReply).not.toContain('**指令帮助**')

    // 3. /helps sid（插件 sid 自身拥有 /sid，没有其他插件注册 /sid）：不重复展示同名指令区
    const sidReply = markdownOf(
      (
        await runCommand(help, 'helps', 'sid', {
          session: { scene: 'group' },
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(withAgentHelp) } },
        })
      ).replies[0],
    )
    expect(sidReply).toContain('**会话信息**（sid）')
    expect(sidReply).not.toContain('其他插件中的同名指令')
  })

  it('转义行首 Setext 标题、分隔线与列表符号（--- / === / - - - / + / -），同时保留行内 - / + / = 可读性', async () => {
    const setext = buildSnapshot([
      {
        plugin: 'dash-plugin',
        displayName: '短横线助手',
        description: '---',
        commands: [
          {
            plugin: 'dash-plugin',
            pluginDisplayName: '短横线助手',
            name: 'sep',
            aliases: [],
            description: '=== 分隔线与 + 列表 - 条目',
            bare: false,
            permission: 'member',
            permitted: true,
          },
        ],
      },
      {
        plugin: 'my-plugin',
        displayName: '开发助手 v1-beta',
        description: '- - -',
        commands: [
          {
            plugin: 'my-plugin',
            pluginDisplayName: '开发助手 v1-beta',
            name: 'build',
            aliases: [],
            description: '支持 my-plugin、a=1、c++ 与 https://example.com/my-plugin?a=1+2',
            bare: false,
            permission: 'member',
            permitted: true,
          },
          {
            plugin: 'my-plugin',
            pluginDisplayName: '开发助手 v1-beta',
            name: 'list-item',
            aliases: [],
            description: '+ 行首加号',
            bare: false,
            permission: 'member',
            permitted: true,
          },
        ],
      },
    ])

    const detail = markdownOf(
      (
        await runCommand(help, 'helps', 'dash-plugin', {
          session: { scene: 'group' },
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(setext) } },
        })
      ).replies[0],
    )
    const lines = detail.split('\n')
    expect(lines.some((line) => /^\s*(?:[-=]\s*)+$/.test(line))).toBe(false)
    expect(detail).toContain('**短横线助手**（dash-plugin）')
    expect(detail).toContain('\\-\\-\\-')
    expect(detail).toContain('\\=\\=\\= 分隔线与 + 列表 - 条目')

    // 行内标识/参数/表达式/URL 不应被误转义，整行分隔线 - - - 与行首 + 仍被转义
    const readable = markdownOf(
      (
        await runCommand(help, 'helps', 'my-plugin', {
          session: { scene: 'group' },
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(setext) } },
        })
      ).replies[0],
    )
    expect(readable.split('\n').some((line) => /^\s*(?:[-=]\s*)+$/.test(line))).toBe(false)
    expect(readable).toContain('**开发助手 v1-beta**（my-plugin）')
    expect(readable).toContain('\\- \\- \\-')
    expect(readable).toContain('支持 my-plugin、a=1、c++ 与 https://example.com/my-plugin?a=1+2')
    expect(readable).not.toContain('my\\-plugin')
    expect(readable).not.toContain('a\\=1')
    expect(readable).not.toContain('c\\+\\+')
    expect(readable).toContain('\\+ 行首加号')

    const overview = markdownOf(
      (
        await runCommand(help, 'helps', '', {
          session: { scene: 'group' },
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(setext) } },
        })
      ).replies[0],
    )
    expect(overview).toContain('**开发助手 v1-beta**（my-plugin）')
    expect(overview).toContain('支持 my-plugin、a=1、c++')
  })

  it('所有 /helps 渲染路径在极端多字节输入下严格满足 <= 1500 字节、合法 UTF-16、Markdown 闭合且不出现 1/1 页脚', async () => {
    const utf8Bytes = (text: string) => new TextEncoder().encode(text).length
    const hasLoneSurrogate = (text: string) =>
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)

    /** 剥除合法配对的行内代码围栏，若存在未闭合反引号则断言失败 */
    const stripBalancedInlineCode = (line: string): string => {
      let out = ''
      let i = 0
      while (i < line.length) {
        if (line[i] === '\\' && i + 1 < line.length) {
          out += line.slice(i, i + 2)
          i += 2
          continue
        }
        if (line[i] === '`') {
          let ticks = 0
          while (i + ticks < line.length && line[i + ticks] === '`') ticks += 1
          const fence = '`'.repeat(ticks)
          let j = i + ticks
          let closedAt = -1
          while (j < line.length) {
            if (line[j] === '`') {
              let run = 0
              while (j + run < line.length && line[j + run] === '`') run += 1
              if (run === ticks) {
                closedAt = j
                break
              }
              j += run
            } else {
              j += 1
            }
          }
          expect(closedAt, `未闭合的行内代码围栏 ${fence}：${line}`).toBeGreaterThan(-1)
          i = closedAt + ticks
          continue
        }
        out += line[i]
        i += 1
      }
      return out
    }

    const assertRenderInvariants = (reply: OutgoingMessage | undefined, markdown: boolean) => {
      expect(reply).toBeDefined()
      const content = markdown ? markdownOf(reply) : (reply as string)
      if (!markdown) expect(typeof reply).toBe('string')
      expect(content.length).toBeGreaterThan(0)
      expect(utf8Bytes(content)).toBeLessThanOrEqual(1500)
      expect(hasLoneSurrogate(content)).toBe(false)
      expect(content).not.toContain('第 1/1 页')

      if (markdown) {
        for (const line of content.split('\n')) {
          expect(/^\s*[-=]+\s*$/.test(line)).toBe(false)
          const outsideCode = stripBalancedInlineCode(line)
          // 行尾不得存在未配对的悬挂反斜杠
          const trailingSlashes = outsideCode.match(/\\+$/)?.[0].length ?? 0
          expect(trailingSlashes % 2, `悬挂反斜杠：${line}`).toBe(0)
          // 剥除转义字符后，** 粗体标记必须成对闭合
          const unescaped = outsideCode.replace(/\\./g, '')
          const boldMarkers = unescaped.match(/\*\*/g) ?? []
          expect(boldMarkers.length % 2, `未闭合粗体标记：${line}`).toBe(0)
        }
      }
      return content
    }

    const emoji64 = '🎉'.repeat(64)
    const cjk200 = '测'.repeat(200)
    const emoji240 = '🚀'.repeat(240)
    const hugeAliases = Array.from({ length: 12 }, (_, i) => `${'别'.repeat(40)}${i}`)

    // 1. 单指令超大插件详情（验证 P1-13：displayName / description 按 UTF-8 裁剪，不超 1500 字节，不出现 第 1/1 页）
    const singleHugePlugin: PluginCommandCatalog = {
      plugin: emoji64,
      displayName: `${emoji64}${cjk200}*_~`,
      description: `${emoji240}\n---\n${cjk200}`,
      commands: [
        {
          plugin: emoji64,
          pluginDisplayName: `${emoji64}${cjk200}*_~`,
          name: `cmd-${cjk200}`,
          aliases: hugeAliases,
          description: `${cjk200}---===`,
          usage: `/${cjk200} \`arg\``,
          bare: true,
          permission: 'bot_admin',
          scenes: ['group', 'c2c'],
          permitted: true,
        },
      ],
    }

    // 2. 带大量其他插件同名指令的极端插件详情（验证 P1-14：formatOtherCommandsSection 严守 maxBytes 预算）
    const otherPlugins: PluginCommandCatalog[] = Array.from({ length: 16 }, (_, i) => ({
      plugin: `other-${i}-${cjk200.slice(0, 60)}`,
      displayName: `其他插件${i}-${emoji64}`,
      description: `说明${cjk200}`,
      commands: [
        {
          plugin: `other-${i}-${cjk200.slice(0, 60)}`,
          pluginDisplayName: `其他插件${i}-${emoji64}`,
          name: emoji64,
          aliases: [`alias-${i}`],
          description: `同名描述${i}-${emoji64}-${cjk200}`,
          usage: `/${emoji64} ${cjk200}`,
          bare: false,
          permission: 'group_admin' as const,
          permitted: true,
        },
      ],
    }))

    // 3. 多命令极端插件（触发多页详情 + 总览拆页）
    const multiHugePlugin: PluginCommandCatalog = {
      plugin: `mega-${emoji64}`,
      displayName: `${cjk200}${emoji64}`,
      description: `${cjk200}${emoji240}`,
      commands: Array.from({ length: 6 }, (_, i) => ({
        plugin: `mega-${emoji64}`,
        pluginDisplayName: `${cjk200}${emoji64}`,
        name: `op-${i}-${emoji64.slice(0, 20)}`,
        aliases: hugeAliases.slice(0, 4),
        description: `操作${i}-${cjk200}`,
        usage: `/op-${i} ${cjk200}`,
        bare: false,
        permission: 'member' as const,
        permitted: true,
      })),
    }

    const extremeSingleOnly = buildSnapshot([singleHugePlugin])
    const extremeWithOthers = buildSnapshot([singleHugePlugin, ...otherPlugins, multiHugePlugin])
    const extremeHugePrefix = buildSnapshot([singleHugePlugin], ['前'.repeat(300)])

    for (const scene of ['group', 'guild'] as const) {
      const md = scene === 'group'

      // (a) 单个超大插件详情：无 1/1 页脚，严格 <= 1500 字节
      const singleDetail = await runCommand(help, 'helps', emoji64, {
        session: { scene },
        ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(extremeSingleOnly) } },
      })
      assertRenderInvariants(singleDetail.replies[0], md)

      // (b) 单个超大插件详情 + 16 条其他插件同名指令（同时测首页、续页、越界页）
      const withOthers1 = await runCommand(help, 'helps', emoji64, {
        session: { scene },
        ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(extremeWithOthers) } },
      })
      const withOthers1Text = assertRenderInvariants(withOthers1.replies[0], md)
      const detailTotalMatch = /第 1\/(\d+) 页/.exec(withOthers1Text)
      if (detailTotalMatch) {
        const total = Number(detailTotalMatch[1])
        expect(total).toBeGreaterThanOrEqual(2)
        for (let p = 2; p <= total; p += 1) {
          const next = await runCommand(help, 'helps', `${emoji64} ${p}`, {
            session: { scene },
            ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(extremeWithOthers) } },
          })
          assertRenderInvariants(next.replies[0], md)
        }
        const oob = await runCommand(help, 'helps', `${emoji64} 99`, {
          session: { scene },
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(extremeWithOthers) } },
        })
        assertRenderInvariants(oob.replies[0], md)
      }

      // (c) 总览分页（全量极端插件 + 越界页码）
      const ov1 = await runCommand(help, 'helps', '', {
        session: { scene },
        ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(extremeWithOthers) } },
      })
      const ov1Text = assertRenderInvariants(ov1.replies[0], md)
      const ovMatch = /第 1\/(\d+) 页/.exec(ov1Text)
      expect(ovMatch).not.toBeNull()
      const ovTotal = Number(ovMatch![1])
      expect(ovTotal).toBeGreaterThanOrEqual(2)
      for (let p = 2; p <= ovTotal; p += 1) {
        const ovNext = await runCommand(help, 'helps', String(p), {
          session: { scene },
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(extremeWithOthers) } },
        })
        assertRenderInvariants(ovNext.replies[0], md)
      }
      const ovOob = await runCommand(help, 'helps', '999', {
        session: { scene },
        ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(extremeWithOthers) } },
      })
      assertRenderInvariants(ovOob.replies[0], md)

      // (d) 指令详情（16 条同名极端指令 & 单条超长指令）
      const cmdDetails = await runCommand(help, 'helps', `/${emoji64}`, {
        session: { scene },
        ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(extremeWithOthers) } },
      })
      assertRenderInvariants(cmdDetails.replies[0], md)

      const singleCmdDetail = await runCommand(help, 'helps', `/cmd-${cjk200}`, {
        session: { scene },
        ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(extremeSingleOnly) } },
      })
      assertRenderInvariants(singleCmdDetail.replies[0], md)

      // (e) 未找到（超长 emoji、CJK、反引号、以及超长前缀）
      for (const badQuery of [emoji240, cjk200, `${'`'.repeat(64)}bad`, 'a\n---\n===']) {
        const nf = await runCommand(help, 'helps', badQuery, {
          session: { scene },
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(extremeWithOthers) } },
        })
        assertRenderInvariants(nf.replies[0], md)
      }
      const nfHugePrefix = await runCommand(help, 'helps', 'missing-with-huge-prefix', {
        session: { scene },
        ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(extremeHugePrefix) } },
      })
      assertRenderInvariants(nfHugePrefix.replies[0], md)

      const detailHugePrefix = await runCommand(help, 'helps', emoji64, {
        session: { scene },
        ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(extremeHugePrefix) } },
      })
      assertRenderInvariants(detailHugePrefix.replies[0], md)
    }
  })

  it('单页场景下页码越界按未找到处理，超长插件名或超长前缀下分页与回退仍严格 <= 1500 字节', async () => {
    const utf8Bytes = (text: string) => new TextEncoder().encode(text).length
    const extractText = (reply: OutgoingMessage | undefined, md: boolean): string =>
      md ? markdownOf(reply) : (reply as string)

    // 单页总览与单页插件：请求第 2 页时回退未找到，而非提示「共 1 页」
    const singleOverviewOob = markdownOf(
      (
        await runCommand(help, 'helps', '2', {
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(sampleSnapshot) } },
        })
      ).replies[0],
    )
    expect(singleOverviewOob).toContain('未找到与 `2` 匹配的插件或指令')

    const singlePluginOob = markdownOf(
      (
        await runCommand(help, 'helps', 'mod 2', {
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(sampleSnapshot) } },
        })
      ).replies[0],
    )
    expect(singlePluginOob).toContain('未找到与 `mod 2` 匹配的插件或指令')

    const makeManyCommands = (pluginId: string, count = 20): PluginCommandCatalog => ({
      plugin: pluginId,
      displayName: '超长测试插件',
      description: '用于验证超长插件名与超长前缀下分页安全上限的插件',
      commands: Array.from({ length: count }, (_, i) => ({
        plugin: pluginId,
        pluginDisplayName: '超长测试插件',
        name: `task-${i + 1}`,
        aliases: [`t${i + 1}`],
        description: `执行第 ${i + 1} 项批处理与状态校验任务`,
        usage: `/task-${i + 1} [参数]`,
        bare: false,
        permission: 'member' as const,
        permitted: true,
      })),
    })

    // 超长插件名（触发短页脚回退）在多页详情中每页 <= 1500 字节
    const longPluginId = 'a'.repeat(300)
    const longPluginSnap = buildSnapshot([makeManyCommands(longPluginId, 24)])
    for (const scene of ['group', 'guild'] as const) {
      const md = scene === 'group'
      const p1 = extractText(
        (
          await runCommand(help, 'helps', longPluginId, {
            session: { scene },
            ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(longPluginSnap) } },
          })
        ).replies[0],
        md,
      )
      expect(utf8Bytes(p1)).toBeLessThanOrEqual(1500)
      const total = Number(/第 1\/(\d+) 页/.exec(p1)![1])
      expect(total).toBeGreaterThanOrEqual(2)
      for (let p = 2; p <= total; p += 1) {
        const next = extractText(
          (
            await runCommand(help, 'helps', `${longPluginId} ${p}`, {
              session: { scene },
              ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(longPluginSnap) } },
            })
          ).replies[0],
          md,
        )
        expect(utf8Bytes(next)).toBeLessThanOrEqual(1500)
        expect(next).toContain(`第 ${p}/${total} 页`)
      }
    }

    // 超长前缀（含 1400 字节极端前缀）：总览、详情、指令详情、未找到均 <= 1500 字节
    for (const prefix of ['/'.repeat(300), '/'.repeat(1400)]) {
      const snap = buildSnapshot([makeManyCommands('mod-1', 8), makeManyCommands('mod-2', 8)], [prefix])
      for (const scene of ['group', 'guild'] as const) {
        const md = scene === 'group'
        for (const query of ['', '2', 'mod-1', 'mod-1 2', `${prefix}task-1`, 'not-found-cmd']) {
          const text = extractText(
            (
              await runCommand(help, 'helps', query, {
                session: { scene },
                ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(snap) } },
              })
            ).replies[0],
            md,
          )
          expect(text.length).toBeGreaterThan(0)
          expect(utf8Bytes(text)).toBeLessThanOrEqual(1500)
        }
      }
    }
  })

  it('总览分页按实际页脚预算切分：可放单页时不拆（续），多页时绝不同页出现标题与（续）', async () => {
    const utf8Bytes = (text: string) => new TextEncoder().encode(text).length
    const makeCommands = (plugin: string, displayName: string, count: number, desc: string): CommandCatalogEntry[] =>
      Array.from({ length: count }, (_, i) => ({
        plugin,
        pluginDisplayName: displayName,
        name: `${plugin}-${String(i + 1).padStart(2, '0')}`,
        aliases: [],
        description: desc,
        bare: false,
        permission: 'member' as const,
        permitted: true,
      }))

    // 插件 A 约 1226B（旧逻辑在 1180B 处误拆）：配 ~60B 插件 B 时整体可放单页，零（续）
    const pluginA1220: PluginCommandCatalog = {
      plugin: 'plugin-a',
      displayName: '插件甲',
      commands: makeCommands(
        'plugin-a',
        '插件甲',
        12,
        '插件甲功能操作说明用于验证总览分页字节预算边界测试项',
      ),
    }
    const pluginB60: PluginCommandCatalog = {
      plugin: 'plugin-b',
      displayName: '插件乙',
      commands: makeCommands('plugin-b', '插件乙', 1, '简短指令'),
    }

    const singleSnap = buildSnapshot([pluginA1220, pluginB60])
    const singleOverview = markdownOf(
      (
        await runCommand(help, 'helps', '', {
          session: { scene: 'group' },
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(singleSnap) } },
        })
      ).replies[0],
    )
    expect(utf8Bytes(singleOverview)).toBeGreaterThan(1300)
    expect(utf8Bytes(singleOverview)).toBeLessThanOrEqual(1500)
    expect(singleOverview).toContain('**插件甲**（plugin-a）')
    expect(singleOverview).toContain('**插件乙**（plugin-b）')
    expect(singleOverview).not.toContain('（续）')
    expect(singleOverview).not.toContain('第 1/')

    // 插件 A 约 1226B + 插件 B 约 540B：进入多页，但插件 A 未超真实正文预算，整块放第 1 页且零（续）
    const pluginB500: PluginCommandCatalog = {
      plugin: 'plugin-b',
      displayName: '插件乙',
      commands: makeCommands(
        'plugin-b',
        '插件乙',
        6,
        '插件乙常规业务操作说明用于撑开多页总览布局',
      ),
    }
    const multiSnap = buildSnapshot([pluginA1220, pluginB500])
    const multiP1 = markdownOf(
      (
        await runCommand(help, 'helps', '', {
          session: { scene: 'group' },
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(multiSnap) } },
        })
      ).replies[0],
    )
    const multiP2 = markdownOf(
      (
        await runCommand(help, 'helps', '2', {
          session: { scene: 'group' },
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(multiSnap) } },
        })
      ).replies[0],
    )
    expect(utf8Bytes(multiP1)).toBeGreaterThan(1300)
    expect(utf8Bytes(multiP1)).toBeLessThanOrEqual(1500)
    expect(utf8Bytes(multiP2)).toBeLessThanOrEqual(1500)
    expect(multiP1).toContain('**插件甲**（plugin-a）')
    expect(multiP1).not.toContain('（续）')
    expect(multiP2).toContain('**插件乙**（plugin-b）')
    expect(multiP2).not.toContain('**插件甲**（plugin-a）')

    // 插件 A 约 1426B（真超真实正文预算）+ 插件 B 约 540B：拆出的（续）块强制新页，绝不同页出现
    const pluginA1420: PluginCommandCatalog = {
      plugin: 'plugin-a',
      displayName: '插件甲',
      commands: makeCommands(
        'plugin-a',
        '插件甲',
        14,
        '插件甲功能操作说明用于验证总览分页字节预算边界测试项',
      ),
    }
    const splitSnap = buildSnapshot([pluginA1420, pluginB500])
    const splitP1 = markdownOf(
      (
        await runCommand(help, 'helps', '', {
          session: { scene: 'group' },
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(splitSnap) } },
        })
      ).replies[0],
    )
    const totalPages = Number(/第 1\/(\d+) 页/.exec(splitP1)![1])
    expect(totalPages).toBeGreaterThanOrEqual(2)
    const pages = [splitP1]
    for (let p = 2; p <= totalPages; p += 1) {
      pages.push(
        markdownOf(
          (
            await runCommand(help, 'helps', String(p), {
              session: { scene: 'group' },
              ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(splitSnap) } },
            })
          ).replies[0],
        ),
      )
    }
    for (const pageText of pages) {
      expect(utf8Bytes(pageText)).toBeLessThanOrEqual(1500)
      const lines = pageText.split('\n')
      const hasStart = lines.includes('**插件甲**（plugin-a）')
      const hasCont = lines.includes('**插件甲**（plugin-a）（续）')
      expect(hasStart && hasCont).toBe(false)
    }
    expect(pages.some((p) => p.split('\n').includes('**插件甲**（plugin-a）'))).toBe(true)
    expect(pages.some((p) => p.split('\n').includes('**插件甲**（plugin-a）（续）'))).toBe(true)
  })

  it('插件详情按真实页脚预算排版并在超预算时做中间裁剪，避免长描述骤然塌缩为单行', async () => {
    const utf8Bytes = (text: string) => new TextEncoder().encode(text).length
    const pluginDesc100 = '插'.repeat(100)
    const cmdDesc200 = '说'.repeat(200)

    // 1. 100 汉字插件简介 + 200 汉字指令说明 + 用法/别名/权限/场景：按真实页脚预算可完整保留详情字段
    const normalRichPlugin: PluginCommandCatalog = {
      plugin: 'rich',
      displayName: '丰富插件',
      description: pluginDesc100,
      commands: [
        {
          plugin: 'rich',
          pluginDisplayName: '丰富插件',
          name: 'analyze',
          aliases: ['分析', '统计', '报表', '导出', '摘要'],
          description: cmdDesc200,
          usage: '/analyze <目标> [--format json|csv] [--range 7d]',
          bare: true,
          permission: 'group_admin',
          scenes: ['group', 'c2c'],
          permitted: true,
        },
        {
          plugin: 'rich',
          pluginDisplayName: '丰富插件',
          name: 'status',
          aliases: [],
          description: '查看当前运行状态',
          bare: false,
          permission: 'member',
          permitted: true,
        },
      ],
    }

    const normalReply = markdownOf(
      (
        await runCommand(help, 'helps', 'rich', {
          session: { scene: 'group' },
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(buildSnapshot([normalRichPlugin])) } },
        })
      ).replies[0],
    )
    expect(utf8Bytes(normalReply)).toBeLessThanOrEqual(1500)
    expect(normalReply).toContain('`/analyze` [群管]')
    expect(normalReply).toContain('- 别名：')
    expect(normalReply).toContain('- 用法：`/analyze <目标> [--format json|csv] [--range 7d]`')
    expect(normalReply).toContain('- 权限：群主/群管理员')
    expect(normalReply).toContain('- 场景：群聊、单聊')
    expect(normalReply).toContain('- 触发：支持不带前缀直接触发')

    // 2. 完整块超出真实页预算时触发中间裁剪（描述约 80 字、用法约 60 字、别名限 3 个并标注「等 N 个」），不塌缩为单行
    const denseRichPlugin: PluginCommandCatalog = {
      plugin: 'dense',
      displayName: '密集插件',
      description: pluginDesc100,
      commands: [
        {
          plugin: 'dense',
          pluginDisplayName: '密集插件',
          name: 'analyze',
          aliases: ['分析一', '统计二', '报表三', '导出四', '摘要五', '归档六'],
          description: cmdDesc200,
          usage: `/analyze ${'参'.repeat(100)}`,
          bare: false,
          permission: 'group_admin',
          scenes: ['group', 'c2c'],
          permitted: true,
        },
        {
          plugin: 'dense',
          pluginDisplayName: '密集插件',
          name: 'status',
          aliases: [],
          description: '查看当前状态',
          bare: false,
          permission: 'member',
          permitted: true,
        },
      ],
    }

    const trimmedReply = markdownOf(
      (
        await runCommand(help, 'helps', 'dense', {
          session: { scene: 'group' },
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(buildSnapshot([denseRichPlugin])) } },
        })
      ).replies[0],
    )
    expect(utf8Bytes(trimmedReply)).toBeLessThanOrEqual(1500)
    expect(trimmedReply).toContain('`/analyze` [群管] — ')
    expect(trimmedReply).toContain(`— ${'说'.repeat(79)}…`)
    expect(trimmedReply).toContain('- 别名：`/分析一`、`/统计二`、`/报表三` 等 6 个')
    expect(trimmedReply).toContain(`- 用法：\`/analyze ${'参'.repeat(50)}…\``)
    expect(trimmedReply).toContain('- 权限：群主/群管理员')
    expect(trimmedReply).toContain('- 场景：群聊、单聊')
  })

  it('同名指令冲突详情退化为单行摘要时仍保留所属插件标识', async () => {
    const utf8Bytes = (text: string) => new TextEncoder().encode(text).length
    // 4 个超长别名使完整块与中间裁剪块（3 个别名）均超出单块上限，强制退化到 formatCommandLine
    const hugeAliases = Array.from({ length: 4 }, (_, i) => `别名${i}-${'超'.repeat(180)}`)
    const conflictSnap = buildSnapshot([
      {
        plugin: 'alpha',
        displayName: '阿尔法插件',
        commands: [
          {
            plugin: 'alpha',
            pluginDisplayName: '阿尔法插件',
            name: 'deploy',
            aliases: hugeAliases,
            description: '阿尔法发布指令',
            usage: '/deploy <环境>',
            bare: false,
            permission: 'bot_admin',
            permitted: true,
          },
        ],
      },
      {
        plugin: 'beta',
        displayName: '贝塔插件',
        commands: [
          {
            plugin: 'beta',
            pluginDisplayName: '贝塔插件',
            name: 'deploy',
            aliases: [],
            description: '贝塔发布指令',
            usage: '/deploy [目标]',
            bare: false,
            permission: 'member',
            permitted: true,
          },
        ],
      },
    ])

    const mdReply = markdownOf(
      (
        await runCommand(help, 'helps', '/deploy', {
          session: { scene: 'group' },
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(conflictSnap) } },
        })
      ).replies[0],
    )
    expect(utf8Bytes(mdReply)).toBeLessThanOrEqual(1500)
    expect(mdReply).toContain('`/deploy` [超管] · 阿尔法插件（alpha） — 阿尔法发布指令')
    expect(mdReply).toContain('所属插件：贝塔插件（beta）')

    // 极端场景：冲突指令名本身超过 1452 字节，裁剪指令名时也保留所属插件标识
    const ultraLongCmd = 'c'.repeat(1450)
    const longNameConflict = buildSnapshot([
      {
        plugin: 'alpha',
        displayName: '阿尔法插件',
        commands: [
          {
            plugin: 'alpha',
            pluginDisplayName: '阿尔法插件',
            name: ultraLongCmd,
            aliases: [],
            description: '超长名指令',
            bare: false,
            permission: 'member',
            permitted: true,
          },
        ],
      },
      {
        plugin: 'beta',
        displayName: '贝塔插件',
        commands: [
          {
            plugin: 'beta',
            pluginDisplayName: '贝塔插件',
            name: ultraLongCmd,
            aliases: [],
            description: '贝塔超长名指令',
            bare: false,
            permission: 'member',
            permitted: true,
          },
        ],
      },
    ])
    const longNameReply = markdownOf(
      (
        await runCommand(help, 'helps', `/${ultraLongCmd}`, {
          session: { scene: 'group' },
          ctx: { services: { [CORE_COMMANDS_SERVICE]: makeService(longNameConflict) } },
        })
      ).replies[0],
    )
    expect(utf8Bytes(longNameReply)).toBeLessThanOrEqual(1500)
    expect(longNameReply).toContain('阿尔法插件（alpha）')
  })
})
