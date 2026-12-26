# 市场插件兼容性测试

在仓库根目录用 Node 22.13+、pnpm、Git 和 tar 运行。首次先用 `pnpm install --frozen-lockfile` 准备框架依赖缓存。运行时使用内存 KV、SQLite 和模拟的 QQ、邮件、Pixiv 响应，无需机器人凭据。**只运行可信源码**。打包和加载都会执行插件代码，临时目录与隔离环境变量不能限制代码访问本机文件或网络。

```sh
pnpm test:compat --fetch-missing
pnpm test:compat
pnpm test:compat --plugins ../my-plugins --base f2280ea --target HEAD --report compat.json
```

- 默认离线测试当前 Git 提交，忽略未提交改动。框架和插件都临时导出，不切换分支。插件仓库默认在项目上级目录，支持 `qflarebot-plugin-名字`、同名裸仓库加 `.git` 后缀和旧的 `qqbot-plugin-名字`。
- `--fetch-missing` 允许从 GitHub 公开仓库补齐缺失的提交，缓存放在 `node_modules/.cache/qflarebot-compat`。不改本地插件仓库。样本目前均不需要额外安装插件依赖。
- 每份源码检查打包和清单差异，再分别用重抽清单与原始清单运行。覆盖加载、命令、权限拒绝、按钮、路由、定时任务和部分存储结果。部分命令仅覆盖缺参或未配置服务时的行为。
- 默认按 [report.mjs](./report.mjs) 识别已知异常。旧版 llm 仅豁免原调用位置上错误与输出摘要都相同的情况。离线干跑在生成响应前等完嵌套的 `waitUntil` 任务，后台失败独立记录一次，不依赖日志是否已满。即使处理器失败，也会保留回复、撤回、输入状态和 API 调用。
- 指定 `--base` 后，按相同样本在两版的实际结果比较，同时检查消息内容、序号、命中、任务等输出变化。插件包哈希供查阅，单独变化不导致失败。新增失败或输出变化返回 1，环境或样本准备失败返回 2。
- `--report` 写入逐提交 JSON，含构建摘要、各项检查的哈希和截短样例。`fieldHashes` 记录清单中每个不一致字段的声明值与重抽值的联合摘要。重复调用同一命令时按调用顺序逐项比较。

## D1 和 KV 额度回归

日常运行 `pnpm test` 会在支持内置 SQLite 的 Node 上检查框架的固定上限。新克隆的仓库装好依赖后，也可以单独运行下面两步，无需下载市场插件。完整的 `pnpm test:compat` 会自动构建所需依赖。

```sh
pnpm --filter '@qqbot/projector...' build
pnpm exec vitest run scripts/compat/quota.test.mjs
```

用例通过本地签名的 webhook 重放非 @ 群消息、@ 后未命中的消息、命令和重复投递，区分冷启动与缓存命中，覆盖无 D1 时的 KV 去重。等嵌套的后台任务全部结束再取数。框架和市场插件的定时任务都先建好各版本的清单表并重置缓存，排除框架的首次迁移。框架另测空闲分钟和检查构建账本的分钟。

运行 `pnpm test:compat` 时，报告的 `target.quota` 记录框架场景，插件的 `checks[].usage` 记录每步增量。同一轮定时任务共享一次调度，整轮用量记在第一条 `scheduled` 检查上。

默认只检查框架固定上限。加 `--base` 后，两版共用当前探针，按同一场景的实测值比较。插件调用两版都通过，或两版都失败且错误摘要相同，都会比较用量。任一计数增加都会列入 `increases`，显示位置、指标、原值和新值，退出码为 1。框架场景漏跑、漏配上限或测量失败返回 2。

- `d1` 按执行的语句计，`batch` 分开计各子语句，`exec` 每行一条。SQLite 的 `changes` 取 `total_changes()` 差值，包含后来回滚的改动。
- 离线 `prepare` 仅支持单条 SQL，按 `?` 和 `?NNN` 检查参数数量，最多 100 个。BLOB 读回为字节数组。多条语句使用 `exec` 或 `batch`。命名参数等未覆盖用法可用本地 Miniflare 复核。
- `kv.get` 按请求的键数统计，包含未命中，批量请求支持 1 到 100 个键。`kv.put`、`kv.list`、`kv.delete` 分开计次，零值省略。测试不接触线上存储。
- 这些数值用于定位新增调用。修改查询条件或索引时，用本地 Miniflare 的 D1 在同一批数据上对照 `meta.rows_read` 和 `meta.rows_written`。SQL 次数和 SQLite 改动数都无法直接换算成线上账单。

## 更新样本

[sources.json](./sources.json) 每个仓库保存一组完整 Git SHA，末项为该仓库的代表版本。初始 13 个仓库、93 份源码中 83 份全部通过。已知异常包括 3 份 agent 导出名不匹配、2 份群管理与抽老婆插件的事件声明不同、5 份 llm 请求未声明服务。

先更新可信的本地插件仓库，再运行 `pnpm test:compat --refresh`。它只追加清单里尚未收录的本地 HEAD，不拉取最新分支，不删除旧样本。刷新时按默认规则检查，不能同时指定 `--base`，避免把两个版本都失败的新样本写进清单。检查通过后才写入清单，提交前请复核差异。新增插件还应在 [cases.mjs](./cases.mjs) 中补充对应的输入与预期效果。
