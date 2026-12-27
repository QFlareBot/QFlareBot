---
description: 在本地搭环境，开发、测试 QFlareBot 框架本身。
---

# 参与开发

需要 Node ≥ 22 与 pnpm 10。

```bash
git clone https://github.com/QFlareBot/QFlareBot
cd QFlareBot
pnpm install
pnpm build                                           # 包之间靠 dist/ 互相引用，先构建一次
pnpm test
cp apps/seed/.dev.vars.example apps/seed/.dev.vars   # 至少填 ADMIN_TOKEN
pnpm dev                                             # 打开 http://localhost:8787
```

本地没有 QQ 回调，主要靠面板「调试」页的事件模拟器驱动插件：它不发消息给 QQ，没配机器人也能用。

`.dev.vars` 里的 `BOT_APPID` / `BOT_SECRET` 可以不填，到面板「设置」里保存凭证也行。填了的话它们优先于面板保存的凭证，面板上就不能再切换或扫码新建机器人。线上同理：别把这两个配成 Worker Secret。

## 市场插件兼容性测试

使用 Node 22.13 或更新版本。在本地备好可信的插件仓库后，运行 `pnpm test:compat` 离线测试当前 Git 提交。用 `pnpm test:compat --base HEAD~1 --report compat.json` 逐份对比两个提交的构建、清单和运行结果。未提交的改动不会参与测试。获取缺失源码和更新固定样本的方法见[兼容性测试说明](https://github.com/QFlareBot/QFlareBot/blob/main/scripts/compat/README.md)。

## 目录

| 目录 | 说明 |
| --- | --- |
| `packages/sdk` | 插件契约与测试工具 |
| `packages/api` | QQ OpenAPI 客户端 |
| `packages/runtime` | Worker 运行时与管理 API |
| `packages/projector` | 清单投影与部署 |
| `packages/plugin-cli` | 插件构建工具 `qqbot-plugin` |
| `packages/ui`、`packages/ui-bridge` | 管理面板与插件页面桥 |
| `plugins/` | 内置插件，见[内置插件](./builtin-plugins.md) |
| `apps/seed` | 部署到 Cloudflare 的 Worker |
| `scripts/bootstrap` | 首次部署引导 |
| `templates/plugin` | 插件仓库模板 |
| `docs/` | 本文档站（VitePress） |

## 新增 Cloudflare 绑定

以邮件为例，`apps/seed/wrangler.jsonc` 中的 `send_email` 供首次部署使用。普通升级通过 Workers Versions API 上传版本，投影器的 `deriveBindings` 读取同一份配置，`buildBindings` 将名字和收发地址限制写入上传元数据。改动这条链路时，检查 `wrangler.generated.jsonc` 和 `dist/projection.json` 的 `metadata.bindings` 是否使用相同的绑定名和限制。版本上传会替换绑定清单，已有资源需继续列出，Secret 由 `metadata.keep_bindings` 保留。

给插件新增可选字段时，在 SDK 定义类型，在运行时按实际绑定注入，并让 `createMockContext` 支持同名测试替身。用绑定存在和缺失两种环境验证插件。若某项能力还需账户开通或域名验证，可在该能力的配置说明中列出这些步骤。[插件的最低契约版本](./plugin-guide.md#_2-规则)

## 文档站

`docs/` 的依赖独立于 workspace，Workers Builds 装依赖时不会带上 VitePress。安装时必须带 `--ignore-workspace`，否则会写进根目录的 lockfile：

```bash
cd docs
pnpm install --ignore-workspace
pnpm dev
```

推到 main 后由 Actions 构建并发布到 <https://qflarebot.github.io>。

## CI

推到 main 和每个 PR 都会跑 `.github/workflows/ci.yml`：

1. `pnpm build`、`pnpm -r typecheck`、`pnpm test`；
2. 投影种子应用（`pnpm --filter @qqbot/seed run project`），用构建产物真跑一遍 CLI；
3. 自部署准备脚本（`manifest:prepare`）：拉取与合并清单、就地构建插件；
4. `deploy:check`：对生成的部署配置跑 `wrangler deploy --dry-run`，不需要 Cloudflare 凭证。

## 提交

问题与建议请提 [Issue](https://github.com/QFlareBot/QFlareBot/issues)。提交 PR 前请确保 `pnpm build && pnpm -r typecheck && pnpm test` 通过。PR 的约定（向后兼容、提交信息格式等）见仓库 [README · 参与贡献](https://github.com/QFlareBot/QFlareBot#参与贡献)。

## 发版

`scripts/version.mjs` 统一更新和校验根目录 README 的源码版本、根包与 `packages/*`、`apps/seed` 的包版本、面板显示的 `RUNTIME_VERSION` 以及 `qqbot.manifest.json` 中的 `core` 和 `ui` 版本。内置插件独立发版。

先提交本次功能改动和新增文件，再单独提交版本号变更。

```bash
node scripts/version.mjs set 0.2.0
node scripts/version.mjs check v0.2.0
git commit -am "chore: 0.2.0" && git push
git tag -a v0.2.0 -m "这一版的主要变化"      # 附注会写进 Release 说明
git push origin v0.2.0
```

推 tag 后 `.github/workflows/release.yml` 会核对版本号与 tag 一致、跑一遍构建与测试，再建 GitHub Release（自带源码包）。说明是 tag 附注加上与上一个 tag 之间的提交列表。带 `-` 的版本（如 `0.2.0-beta.1`）标成预发布。框架和插件都不发 npm。
