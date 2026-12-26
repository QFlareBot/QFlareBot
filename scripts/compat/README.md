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
- 默认按 [report.mjs](./report.mjs) 识别已知异常。指定 `--base` 后，按相同样本在两版的实际结果比较，同时检查消息内容、序号、命中、任务等输出变化。插件包哈希供查阅，单独变化不导致失败。新增失败或输出变化返回 1，环境或样本准备失败返回 2。
- `--report` 写入逐提交 JSON，含构建摘要、各项检查的哈希和截短样例。`fieldHashes` 记录清单中每个不一致字段的声明值与重抽值的联合摘要。重复调用同一命令时按调用顺序逐项比较。

## 更新样本

[sources.json](./sources.json) 每个仓库保存一组完整 Git SHA，末项为该仓库的代表版本。初始 13 个仓库、93 份源码中 83 份全部通过。已知异常包括 3 份 agent 导出名不匹配、2 份群管理与抽老婆插件的事件声明不同、5 份 llm 请求未声明服务。

先更新可信的本地插件仓库，再运行 `pnpm test:compat --refresh`。它只追加清单里尚未收录的本地 HEAD，不拉取最新分支，不删除旧样本。刷新时按默认规则检查，不能同时指定 `--base`，避免把两个版本都失败的新样本写进清单。检查通过后才写入清单，提交前请复核差异。新增插件还应在 [cases.mjs](./cases.mjs) 中补充对应的输入与预期效果。
