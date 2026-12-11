---
name: qflarebot-debug
description: >-
  Use this skill when developing, testing, debugging, installing, updating, configuring,
  or uninstalling QFlareBot or QFlareBot plugins against a local wrangler dev server or
  a deployed Cloudflare Worker via the qqbot-plugin CLI and /admin/* APIs.
---

# QFlareBot 远程调试与插件运维（`qqbot-plugin` CLI）

本技能指导 Agent 在开发 QFlareBot 框架或插件时，直接通过 `qqbot-plugin` CLI 完成「校验 → 装卸与等构建 → 干跑模拟调试 → 查日志/配置/存储」闭环，无需人工操作 Web UI。完整 HTTP 接口规范见 [docs/api.md](../../../docs/api.md)。

## 1. 调用方式与环境变量

- **在本仓库（QFlareBot）内**（若刚改过 `packages/plugin-cli`，先跑 `pnpm --filter @qqbot/plugin-cli build`）：
  ```bash
  node packages/plugin-cli/dist/cli.js <命令> [选项]
  ```
- **在独立插件仓库内**：`npx qqbot-plugin <命令> [选项]`
- **环境变量**（也可用 `--url` / `--token` 等参数显式覆盖，全局选项放命令前后均可）：
  ```bash
  export QFLAREBOT_URL="https://<机器人域名>"   # 本地调试用 http://localhost:8787
  export QFLAREBOT_TOKEN="qfb_..."              # 面板「设置 → 安全 → API 令牌」签发，本地也可用 ADMIN_TOKEN
  # 如挂在 Cloudflare Access 后，再配：
  export CF_ACCESS_CLIENT_ID="..."
  export CF_ACCESS_CLIENT_SECRET="..."
  # 多 Agent 并发调试同一环境时，务必设置独立会话 ID 避免存储串台：
  export QFLAREBOT_DEBUG_TARGET="dbg-<agent-id>"
  export QFLAREBOT_DEBUG_USER="dbg-user-<agent-id>"
  ```
- **始终优先加 `--json`** 以便准确解析输出；所有命令在 HTTP 异常、处理器报错、构建失败或健康检查不通过时都会返回非零退出码。

## 2. 调试前先核对连通性与权限

```bash
qqbot-plugin whoami --json
qqbot-plugin healthz --plugins --json
qqbot-plugin status --json
```

若 `whoami` 提示 `401` 或缺少所需 scope，请让用户在面板「设置 → 安全 → API 令牌」签发含对应权限（通常为 `debug`、`plugins:read`、`plugins:write`、`logs:read`）的令牌，不要要求或回显主密钥 `ADMIN_TOKEN`。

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
# 手动触发定时任务（干跑）
qqbot-plugin cron <plugin> [job] --at 2026-12-12T08:00:00Z --json
qqbot-plugin cron <plugin> --all --force --json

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
qqbot-plugin plugin config <name>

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

1. **干跑边界**：`debug` / `cron` / `tool call` 会拦截 `session` 回复与 `ctx.api` 调用，但**不会拦截**插件自身的 KV / D1 / R2 存储读写、Durable Object 内部 `this.plugin.api` 主动发消息或 `ctx.email` 真实发信。测试带 DO 或邮件的插件时切勿传入真实群/用户 ID。
2. **禁止整包盲覆盖配置**：修改含密钥字段的插件配置时，必须使用 `plugin config <name> <patch> --merge`（注意它是顶层浅合并，修改嵌套对象时仍须保留原有 `writeOnly` 密钥占位符）。
3. **单 Worker 共享资源**：多 Agent 并发调试同一 Worker 时，各自设置不同的 `QFLAREBOT_DEBUG_TARGET` / `QFLAREBOT_DEBUG_USER`；不要并发执行 `install` / `uninstall` / `logs --live-on|--live-off`。
4. **不要使用真实发消息接口**：除非用户明确要求，禁止请求 `qq:send` 或调用 `/admin/send`。
