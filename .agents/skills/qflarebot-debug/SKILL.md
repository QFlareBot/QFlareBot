---
name: qflarebot-debug
description: >-
  Use this skill when developing, testing, debugging, installing, updating, configuring,
  or uninstalling QFlareBot or QFlareBot plugins against a local wrangler dev server or
  a deployed Cloudflare Worker via the qqbot-plugin CLI and /admin/* APIs.
---

# QFlareBot 远程调试与插件运维（`qqbot-plugin` CLI）

本技能指导 Agent 在开发 QFlareBot 框架或插件时，直接通过 `qqbot-plugin` CLI 完成「校验 → 装卸与等构建 → 干跑模拟调试 → 查日志/配置/存储」闭环，无需人工操作 Web UI。完整 HTTP 接口规范见 [docs/api.md](../../../docs/api.md)。

## 1. 调用方式、持久化登录与环境变量

- **在本仓库（QFlareBot）内**（若刚改过 `packages/plugin-cli`，先跑 `pnpm --filter @qqbot/plugin-cli build`）：
  ```bash
  node packages/plugin-cli/dist/cli.js <命令> [选项]
  ```
- **在独立插件仓库内**：`npx qqbot-plugin <命令> [选项]`
- **自动读取本地凭证**：`qqbot-plugin` 会自动读取 `~/.config/qflarebot/credentials.json`（优先遵循 `QFLAREBOT_CONFIG_DIR` / `XDG_CONFIG_HOME`）中当前激活的 profile。**Agent 开始调试前，应先直接执行 `qqbot-plugin whoami --json` 检查本机是否已登录**，不要一上来就让用户手动导出环境变量。
- **未登录或多环境管理**（由用户在终端执行一次即可，凭据以 `0600` 权限落盘，输出绝不回显明文令牌或 CF Access Secret）：
  ```bash
  # 校验并持久化登录（默认保存为 active profile "default"；可加 --profile prod / --no-verify）
  qqbot-plugin login --url 'https://<机器人域名>' --token 'qfb_...'
  # 若挂在 Cloudflare Access 后，可同时保存 Service Token：
  qqbot-plugin login --url 'https://<机器人域名>' --token 'qfb_...' \
    --cf-access-id '...' --cf-access-secret '...'

  # 多环境 profile 查看、切换、查路径与登出
  qqbot-plugin profile list --json
  qqbot-plugin profile use <name> --json
  qqbot-plugin profile path --json
  qqbot-plugin logout [--profile <name> | --all] --json
  ```
- **按次覆盖与环境变量**（全局选项放命令前后均可；优先级：`--flag` > 环境变量 > 已保存 profile）：
  ```bash
  # 单次切换已保存 profile（不存在直接报错，不静默降级）
  qqbot-plugin status --profile staging --compact --json
  export QFLAREBOT_PROFILE="staging"

  # 临时覆盖地址或令牌（若地址与已保存 profile 不同，CLI 禁止跨主机复用旧令牌）
  export QFLAREBOT_URL="https://<机器人域名>"   # 本地调试用 http://localhost:8787
  export QFLAREBOT_TOKEN="qfb_..."              # 面板「设置 → 安全 → API 令牌」签发，本地也可用 ADMIN_TOKEN
  export CF_ACCESS_CLIENT_ID="..."
  export CF_ACCESS_CLIENT_SECRET="..."

  # 多 Agent 并发调试同一环境时，务必设置独立会话 ID 避免存储串台：
  export QFLAREBOT_DEBUG_TARGET="dbg-<agent-id>"
  export QFLAREBOT_DEBUG_USER="dbg-user-<agent-id>"
  ```
- **始终优先加 `--json`** 以便准确解析输出；所有命令在 HTTP 异常、处理器报错、构建失败或健康检查不通过时都会返回非零退出码。

## 2. 调试前先核对连通性与权限

先免参直接检查本机是否已有可用登录态：

```bash
qqbot-plugin whoami --json
qqbot-plugin healthz --plugins --json
qqbot-plugin status --compact --json
```

> 默认优先加 `--compact`：完整 `status --json` 会带上全部插件的 `configSchema` / `commands` 等完整定义，插件较多时体积可达百 KB 以上。需查看单个插件的完整配置与详情时，使用 `qqbot-plugin status --plugin <name> --json`。

若提示缺少地址/令牌、`401` 或缺少所需 scope，请让用户在面板 **设置 → 安全 → API 令牌** 签发含对应权限（通常为 `debug`、`plugins:read`、`plugins:write`、`logs:read`）的令牌，并直接复制弹窗内的 `qqbot-plugin login ...` 命令运行一次（不要要求或回显主密钥 `ADMIN_TOKEN`）。

## 3. 标准开发与调试闭环

### A. 干跑模拟事件（命令、正则、按键、权限）

```bash
# 普通群 @ 命令
qqbot-plugin debug "/sid" --json

# 测试权限分支（不改动真实管理员名单）
qqbot-plugin debug "/admin-cmd" --admin --json
qqbot-plugin debug "/mod-cmd" --role admin --no-admin --json

# 测试非 @ 群消息（自动走 GROUP_MESSAGE_CREATE）、引用与 @ 提及
qqbot-plugin debug "裸命令" --no-at --quote "前文" --mention user-2 --json

# 测试按键或菜单回调
qqbot-plugin debug --button confirm --button-data "id=42" --json
qqbot-plugin debug --interaction menu --button menu_1 --scene c2c --json
```

排查顺序：先看返回 JSON 中的 `errors` → `denied`（区分「未命中」还是「权限被拒」）→ `matched` → `outbox` → `apiCalls` → `logs`。

### B. 手动触发 Cron、直接调用 Tool 与测试插件路由

```bash
# 手动触发定时任务（干跑，默认按当前时间触发）
qqbot-plugin cron <plugin> [job] --json
qqbot-plugin cron <plugin> --all --force --json
# 指定模拟触发时间（仅用于本地或确认无时间游标的插件；线上环境切勿传未来时间）：
qqbot-plugin cron <plugin> [job] --at 2026-01-01T08:00:00Z --json

# 列出并直接调用插件声明的 tools（本地未配 Bot 凭证也能跑）
qqbot-plugin tool list --json
qqbot-plugin tool call <plugin.tool> --input '{"k":"v"}' --admin --json

# 直接调用插件自定义 HTTP 路由 /p/<plugin>/<path>
qqbot-plugin route GET <plugin> /api/health --query foo=1 --json
```

### C. 安装、更新、等构建与卸载插件

> 安装远端 GitHub 源码前，务必先确保本地改动已 `npm run sync`（更新根目录 `manifest.json`）、`git commit` 并 `git push` 到公开仓库。

```bash
# 1. 先预检（不写 D1、不触发构建）
qqbot-plugin install owner/qflarebot-plugin-foo --dry-run --json
# 或在插件仓库目录内直接按当前 Git HEAD 预检：
qqbot-plugin install . --cwd /path/to/plugin --dry-run --json

# 2. 安装/升级并自动轮询 Workers Builds 直到上线且 /healthz?plugins=1 通过
qqbot-plugin install owner/qflarebot-plugin-foo --wait --json
qqbot-plugin update <name> --wait --json

# 3. 经 CLI / Web UI / /admin/* 触发的构建若 --wait 超时，或配合 --no-build + builds trigger 时可断点续等
#    （注意：直接 git push 触发的构建不会写入 D1 构建账本，无法通过 builds / builds wait 轮询）
qqbot-plugin builds --json
qqbot-plugin builds wait <buildUuid> --timeout 300 --json

# 4. 测试完毕卸载并清理残留数据
qqbot-plugin uninstall <name> --purge --wait --json
qqbot-plugin storage purge <name> --all --json
```

### D. 读写插件配置、开关与排查日志

```bash
# 查看当前配置（writeOnly 密钥以占位符展示）
qqbot-plugin plugin config <name> --json

# 局部修改配置时务必加 --merge（顶层浅合并），避免覆盖未修改字段或清空 writeOnly 密钥；
# 若改动的是含 writeOnly 密钥的嵌套对象，须在该对象内保留原有密钥占位符
qqbot-plugin plugin config <name> '{"greeting":"你好"}' --merge --json

# 启停插件与查看日志/存储
qqbot-plugin plugin disable <name> --json
qqbot-plugin plugin enable <name> --json
qqbot-plugin logs --limit 20 --json
qqbot-plugin storage --json
```

## 4. 安全与并发注意事项

1. **干跑边界**：`debug` / `cron` / `tool call` 会拦截 `session` 回复与 `ctx.api` 调用，但**不会拦截**插件自身的 KV / D1 / R2 存储读写、Durable Object 内部 `this.plugin.api` 主动发消息或 `ctx.email` 真实发信。测试带 DO 或邮件的插件时切勿传入真实群/用户 ID；线上执行 `cron` 切勿传入未来 `--at`，以免写游标/调度表的插件（如 `schedule` / `gamewatch`）把真实 D1 游标推到未来导致线上轮询暂停。
2. **禁止整包盲覆盖配置**：修改含密钥字段的插件配置时，必须使用 `plugin config <name> <patch> --merge`（注意它是顶层浅合并，修改嵌套对象时仍须保留原有 `writeOnly` 密钥占位符）。
3. **单 Worker 共享资源**：多 Agent 并发调试同一 Worker 时，各自设置不同的 `QFLAREBOT_DEBUG_TARGET` / `QFLAREBOT_DEBUG_USER`；不要并发执行 `install` / `uninstall` / `logs --live-on|--live-off`。
4. **不要使用真实发消息接口**：除非用户明确要求，禁止请求 `qq:send` 或调用 `/admin/send`。
