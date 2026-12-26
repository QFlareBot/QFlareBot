---
description: 通过细粒度 API 令牌、调试与插件管理 HTTP API，以及 qqbot-plugin 远程 CLI 实现 Agent 与自动化脚本开发闭环。
---

# 调试 API 与远程 CLI

管理面板底层的所有能力都暴露在 `/admin/*` JSON 接口上。为了让开发 Agent、CLI 或 CI 脚本在不持有主管理密钥 `ADMIN_TOKEN` 的前提下安全地装卸插件、改配置和模拟调试，框架提供**细粒度 API 令牌（Scoped API Tokens）**、增强干跑调试端点与 `qqbot-plugin` 远程命令。

## 1. 细粒度 API 令牌

在管理面板 **设置 → 安全 → API 令牌** 中新建令牌（或由完整管理员调用 `POST /admin/tokens`）：

- 格式为 `qfb_…`，D1 仅保存 SHA-256 哈希，明文只在创建时展示一次。
- **不消耗登录限流**：有效 `qfb_` 令牌绕过 `ADMIN_LOGIN_RATE_LIMIT`，适合高频自动化调试；无效或过期令牌照常计入限流。
- **独立吊销**：吊销或轮换 API 令牌不影响 `ADMIN_TOKEN` 与当前面板登录态。
- **高危边界**：API 令牌永远无权管理其他令牌（`/admin/tokens`）、读写或切换 QQ 机器人凭证（`/admin/bot/*`）、全量覆盖快照（`PUT /admin/snapshot`）或修改 Bot 管理员名单（`PATCH /admin/snapshot` 中的 `admins`）。

### 权限范围（`scopes`）

| Scope | 说明 | 默认勾选 |
| --- | --- | --- |
| `debug` | `POST /admin/test-event`、`POST /admin/debug/cron`、`POST /admin/tools/:id/call`、`GET /admin/tools`、`GET /admin/status`、`POST /admin/plugins/:name/bridge`、插件 `auth: 'admin'` 路由 `/p/<插件>/*` | 是 |
| `plugins:read` | `GET /admin/status`、`GET /admin/manifest/plugins`、`POST /admin/manifest/plugins`（仅 `dryRun: true`）、`POST .../check-update`、`GET /admin/builds`、`GET /admin/tools`、`GET /admin/storage` | 是 |
| `plugins:write` | 安装 / 更新 / 卸载插件、触发构建、`PATCH /admin/plugins/:name`、`PUT /admin/services/:name`、`PUT /admin/tools/policy`、`DELETE /admin/storage/orphans/:name`、`POST /admin/plugins/:name/bridge`、插件 `auth: 'admin'` 路由（注意：插件与核心同 isolate 无沙箱，授予该权限即信任调用方部署插件代码） | 是 |
| `logs:read` | `GET /admin/logs`、`GET / DELETE /admin/events`、`POST /admin/live`、`GET /admin/storage`、`GET /admin/status` | 是 |
| `settings:read` | `GET /admin/snapshot`（密钥字段已脱敏）、`GET /admin/status` | 否 |
| `settings:write` | `PATCH /admin/snapshot`（允许 `safeMode`、`logContent`、`commandPrefixes`、`permissionDeniedReply`、`publicUrl`；**禁止改 `admins`**）、`GET /admin/snapshot`、`GET /admin/status` | 否 |
| `qq:send` | **高危**：`POST /admin/send`（会真实发送 QQ 消息） | 否 |
| `qq:manage` | **高危**：`/admin/qq/*`（修改线上 QQ 指令面板、自定义菜单、分享链接） | 否 |

查询当前凭证的身份与权限范围：

```bash
curl -H "Authorization: Bearer $QFLAREBOT_TOKEN" https://你的域名/admin/tokens/self
```

> 若面板挂在 Cloudflare Access 后，额外附带 `CF-Access-Client-Id` 与 `CF-Access-Client-Secret` 请求头（CLI 支持 `--cf-access-id` / `--cf-access-secret` 或环境变量 `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET`）。

## 2. 调试与干跑端点

以下端点在干跑期间**同时拦截 `session` 回复与 `ctx.api` 调用**（不向真实 QQ 发请求，未配置机器人凭证时也能本地或线上调试），隔离内存引用索引，并捕获插件 `ctx.logger` 日志及 `ctx.waitUntil` 后台任务输出。

::: warning 干跑副作用边界
插件自身的 **KV / D1 / R2 存储读写**、**Durable Object 内部 `this.plugin.api`** 以及 **`ctx.email` / `ctx.ai` / `ctx.browser` / `ctx.images`** 仍会真实执行或消耗账户额度。测试带 DO 或邮件能力的插件时，请使用测试 `targetId` / `userId`（勿传入真实群聊或用户 ID）。
:::

`GET /admin/status` 的可选字段 `frameworkBuild` 记录框架构建时间 `builtAt`（毫秒时间戳），以及构建机能确认的 `commit` 和 `repository`。可以通过 `qqbot-plugin status --compact --json` 查看。公开的 `/healthz` 不返回仓库信息。

### 模拟事件：`POST /admin/test-event`

请求体常用字段（均可选）：

- `scene`：`'group' | 'c2c' | 'guild' | 'guild_dm'`（默认 `'group'`）
- `targetId` / `userId` / `userName` / `groupNickname`
- `memberRole`：`'owner' | 'admin' | 'member'`（群聊角色，用于测 `group_admin` 权限）
- `asBotAdmin`：`true` / `false` 时仅在本次干跑显式把 `userId` 视为或降权为非 Bot 管理员（同步作用于 `session.isBotAdmin` 与 `ctx.botAdmins`，不修改真实快照）
- `content`：消息正文
- `atMe`：`false` 时自动改用全量消息事件（`GROUP_MESSAGE_CREATE` / `MESSAGE_CREATE`），便于测 `bare` 命令与非 @ 监听；`true` 时对全量消息自动注入自身提及
- `mentions`：`[{ id, username?, groupNickname?, bot?, isYou?, scope? }]`
- `quote`：`{ content?, messageId?, refIndex?, attachments? }`
- `attachments`：`[{ url, contentType?, filename?, width?, height?, size? }]`
- `buttonId` / `buttonData` / `interactionType`（`'button' | 'menu'` 或原始数字类型）
- `rawType` / `guildId` / `raw`（追加覆盖原始 QQ 事件 `d` 字段）

响应返回：`durationMs`、`session`、`matched`、`denied`（权限不足被跳过的命令/正则）、`errors`、`outbox`、`acks`、`recalls`、`streams`、`typing`、`apiCalls`、`logs`。

流式回复放在 `streams` 里。可按 `msgSeq` 区分多条回复，再按 `index` 拼接同一条回复的分片。旧版本可能不返回 `msgSeq`。

在模拟事件的 `logs` 里查找 `scope` 为 `runtime:command` 的条目，可以看到指令被跳过的原因，例如缺少前缀、当前群被排除、场景不支持或其他指令优先处理。权限不足仍见 `denied`。正常消息不收集这组日志。

### 手动触发定时任务：`POST /admin/debug/cron`

```json
{
  "plugin": "daily-report",
  "job": "morning",
  "all": false,
  "force": false
}
```

- 插件只有 1 个定时任务时可省略 `job`；有多个时需指定 `job` 或传 `all: true`。
- 同名任务按 `job` 调试时仍选第一项，`all: true` 会逐项执行。建议给各任务起不同的名称。
- 可选传 `scheduledAt`（ISO 字符串或毫秒时间戳，默认当前时间）；**生产环境切勿传入未来的 `scheduledAt`**，以免写时间游标或调度表的插件将真实 D1 游标推到未来导致后续线上轮询暂停。
- 安全模式开启或插件停用时默认拒绝，传 `force: true` 可强制调试。

### 直接调用插件工具：`POST /admin/tools/:id/call`

```json
{
  "input": { "city": "北京" },
  "actor": {
    "scene": "group",
    "targetId": "test-group",
    "userId": "test-user",
    "memberRole": "admin",
    "isBotAdmin": false
  },
  "caller": "agent"
}
```

校验逻辑与跨插件 `core.tools` 一致（启用状态、群范围、场景、权限、入参 JSON Schema 与返回值校验），但无需配置机器人密钥即可在本地或线上单测。

## 3. 插件安装、更新与卸载端点

- **安装 / 预检：`POST /admin/manifest/plugins`**
  - `source` 除精确提交 `git:<owner>/<repo>@<sha>[#<subdir>]` 外，还支持 `owner/repo[#subdir]`、`git:owner/repo@latest[#subdir]`、`git:owner/repo@<branch>[#subdir]` 以及公开 GitHub 仓库 / `/tree/<branch>/<subdir>` 链接——后端经 `commits.atom` 自动解析为 40 位 SHA。
  - `dryRun: true` 只预检不写库（`plugins:read` 即可调用）；`build: false` 只写清单不立即构建。
  - 按指定提交更新时可传 `expectedName`。上游清单名称不匹配时，预检和安装会返回 HTTP 409（`plugin_name_mismatch`）。按名称检查更新或更新时也会核对名称。
  - 更新时还可传 `expectedSource`，值为检查更新返回的 `current`。写入时若旧记录已删除或来源变化，返回 HTTP 409（`plugin_source_changed`），不写清单、不触发构建。普通安装无需传入。
- **对照线上状态：`GET /admin/manifest/plugins`**（`deployed` / `differs` / `not_deployed` / `removing` 与 `buildError`）
- **检查更新 / 更新**：`POST /admin/manifest/plugins/:name/check-update`、`POST /admin/manifest/plugins/:name/update`
  - 检查到更新且新旧清单可比较时，`check-update` 的 `diff` 包含新增和移除的指令名（`addedCommands`、`removedCommands`）、新增必填项路径（`addedRequiredConfig`）和按当前运行规则将失效的别名（`invalidatedAliases`，每项只含 `plugin`、`alias`、`command`）。已是最新或无法比较时省略 `diff`。
- **卸载**：`DELETE /admin/manifest/plugins/:name[?purge=true][&build=false]`
  - `build=false` 只推迟构建，卸载钩子仍会执行。API 的 `purge=true` 和 CLI 的 `--purge` 都会立即清理数据，撤销卸载无法恢复。面板选择「仅暂存」时不允许同时清空数据。
- **构建**：`POST /admin/builds`、`GET /admin/builds`
- **配置与开关**使用 `PATCH /admin/plugins/:name`，支持 `enabled`、`config`、`priority`、`groups`、`commandAliases`。
  - 编辑运行规则时可用 `expectedRules` 附上本次修改字段的原值（`priority`、`groups`、`commandAliases`）。如果读到的原值已变化，整次请求返回 HTTP 409（`plugin_rules_changed`）。省略时沿用原有行为。
  - 用 `{"commandAliases":[{"alias":"抽卡","command":"pixiv random","args":"猫"}]}` 替换本插件的自定义别名。目标必须是本插件声明的命令名，`args` 可省略。传 `[]` 或 `null` 清空，省略该字段则保留原值。
  - `GET /admin/status` 的插件条目把自定义别名放在 `commandAliases`，`commands` 保留插件原始声明。

## 4. `qqbot-plugin` 远程 CLI

`@qqbot/plugin-cli` 在原有的 `build` / `validate` 之外提供完整的远程管理与调试命令。每个子命令各自校验允许的参数（避免误传 `--dry-run` 给 `update`/`uninstall`），所有远程命令均支持 `--json` 输出与一致的非零退出码，适合 Agent 直接解析。仓库内已在 `.agents/skills/qflarebot-debug/SKILL.md` 附带了对应的 Agent Skill。

### 本地持久化登录

在管理面板 **设置 → 安全 → API 令牌** 创建令牌后，可直接复制弹窗内的「一步持久化登录」命令执行一次，之后所有终端窗口与本地 Agent 无需再反复配置环境变量即可直连：

```bash
# 默认先调用 /admin/tokens/self 校验连通性与令牌有效性，校验失败不会落盘
qqbot-plugin login --url 'https://你的域名' --token 'qfb_...'

# 多环境使用 --profile 区分（也支持 --cf-access-id / --cf-access-secret 与 --no-verify）
qqbot-plugin login --profile local --url 'http://localhost:8787' --token "$ADMIN_TOKEN"
qqbot-plugin login --profile prod --url 'https://bot.example.com' --token 'qfb_...'

# 管理已保存的 profile 与登出
qqbot-plugin profile list                 # 列出全部 profile（仅展示脱敏前缀，绝不回显明文）
qqbot-plugin profile use prod             # 切换当前激活 profile
qqbot-plugin profile path                 # 查看凭证文件实际路径
qqbot-plugin status --profile local       # 单次指定 profile（也可用环境变量 QFLAREBOT_PROFILE）
qqbot-plugin logout                       # 移除当前激活 profile（若无剩余项则删除文件）
qqbot-plugin logout --profile local       # 移除指定 profile
qqbot-plugin logout --all                 # 清除全部本地凭据
```

- **存储路径与权限**：默认写入 `~/.config/qflarebot/credentials.json`（优先读取 `QFLAREBOT_CONFIG_DIR/credentials.json`，其次 `XDG_CONFIG_HOME/qflarebot/credentials.json`）。父目录以 `0700` 创建，凭证文件采用同目录临时文件原子替换并以 `0600` 权限落盘；若目标路径是符号链接，CLI 会拒绝写入与删除。
- **凭据解析优先级**：
  1. Profile 选择：`--profile` > `QFLAREBOT_PROFILE` > 凭证文件中的 `active`（显式指定不存在的 profile 会直接报错，不静默降级）。
  2. 目标地址：`--url` > `QFLAREBOT_URL` > 所选 profile 的 `url`。
  3. 令牌与 Cloudflare Access 密钥：`--flag` > 环境变量 > 所选 profile。
- **跨主机防串用机制**：仅当最终目标地址来自已保存 profile，或归一化后与已保存 profile 的地址属于同一实例时，CLI 才会回退使用本地保存的 `token` 与 `cfAccessClientId` / `cfAccessClientSecret`。若通过 `--url` 或 `QFLAREBOT_URL` 临时指向另一个不同实例，CLI 绝不会把旧主机的令牌或 Access 密钥发送给新地址。

### 常用远程命令示例

已完成 `qqbot-plugin login` 后可直接免参运行以下命令（或按需通过 `QFLAREBOT_URL` / `QFLAREBOT_TOKEN` 临时覆盖）：

```bash
# 可选：多 Agent 并行调试时通过独立默认 ID 隔离会话存储
export QFLAREBOT_DEBUG_TARGET="dbg-agent-1"
export QFLAREBOT_DEBUG_USER="dbg-user-1"

# 校验连接、令牌权限与健康检查
qqbot-plugin whoami --json
qqbot-plugin healthz --plugins --json
qqbot-plugin status --compact --json          # 精简摘要（跳过各插件 configSchema / commands 等大字段）
qqbot-plugin status --plugin myplugin --json  # 仅查看单个插件完整状态与 D1 清单对照
qqbot-plugin status

# 等待 Workers Builds 完成并探测 /healthz?plugins=1
qqbot-plugin install owner/qflarebot-plugin-foo --dry-run
qqbot-plugin install owner/qflarebot-plugin-foo --wait
qqbot-plugin install . --wait                 # 在插件仓库目录内直接按当前 Git HEAD 安装
qqbot-plugin builds wait <buildUuid>          # 经 CLI / Web UI 触发的构建超时时断点续等（不含直接 git push 构建）

# 模拟调试（干跑）
qqbot-plugin debug "/hello world"
qqbot-plugin debug "/admin-cmd" --admin --role owner --json
qqbot-plugin debug "裸命令" --no-at --quote "被引用的内容"
qqbot-plugin debug --button confirm --button-data "id=1"

# 手动跑 Cron（默认当前时间；生产环境切勿传未来 --at 以免推高真实 D1 游标）、调 Tool、调插件路由、改配置、查日志
qqbot-plugin cron myplugin morning
qqbot-plugin tool list
qqbot-plugin tool call myplugin.query --input '{"q":"test"}' --json
qqbot-plugin route GET myplugin /api/status --query v=1 --json
qqbot-plugin plugin config myplugin '{"greeting":"你好"}' --merge
qqbot-plugin plugin disable myplugin
qqbot-plugin logs --limit 20

# 卸载并彻底清理测试数据
qqbot-plugin uninstall myplugin --purge --wait
qqbot-plugin storage purge myplugin --all
```

构建成功但健康探测不可用时，`--wait` 会提示「健康状态未知」，保留退出码 0。脚本可检查等待结果里的 `healthWarning`。如果健康检查明确报告插件错误，CLI 会以非零状态退出。
