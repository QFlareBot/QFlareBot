# QFlareBot 设计规范

面板（`@qqbot/ui`）、首次部署的网页向导（`scripts/bootstrap/ui`，直接复用面板的组件）与插件页面共用这一套。机器可读版本是 `packages/ui-bridge/src/tokens.css`：页面只用那里的 `--qb-*` 变量，不写死颜色。

**风格：柔光。** 带一点绿的中性底色，上面浮着白色卡片和半透明侧栏；靠柔和阴影而不是边框分层，圆角偏大，按钮是胶囊形。

**档位：** 变化 3/10（布局规整） · 动效 5/10（有，但只在状态变化时） · 密度 6/10（管理面板，留白比默认后台多一点）

---

## 颜色

两套主题共用同一组语义变量，侧栏提供「跟随系统 / 浅色 / 深色」三态循环切换，对应 `<html data-theme>`（跟随系统时不设该属性）。

| 角色 | 变量 | 浅色 | 深色 |
|------|------|------|------|
| 页面底色 | `--qb-bg` | `#E9EEEA`（加两团光晕 `--qb-bg-glow`） | `#0B0F0D` |
| 卡片 | `--qb-surface` | `#FFFFFF` | `#141A17` |
| 次级填充（代码块、中性徽标） | `--qb-surface-muted` | `#F0F4F1` | `#1C231F` |
| 输入框底 | `--qb-input` | `#F6F8F7` | `#111613` |
| 正文 | `--qb-fg` | `#18211C` | `#E7EDE9` |
| 次要文字（辅助说明、元信息） | `--qb-fg-muted` | `#5D6A63` | `#97A39C` |
| 弱文本（占位符、装饰性元素） | `--qb-fg-subtle` | `#8E9A93` | `#6A766F` |
| 分隔线 | `--qb-border` | `#E6EBE7` | `#222A26` |
| 控件边框 | `--qb-border-strong` | `#D2DAD4` | `#313B35` |
| 主按钮（淡绿底深绿字） | `--qb-primary` / `--qb-on-primary` | `#D5EADC` / `#1B5A38` | 16% 透明绿 / `#A6E8C1` |
| 强调色（开关、勾选、焦点、链接） | `--qb-accent` | `#277249` | `#5FC58A` |
| 焦点环 | `--qb-ring` | `#277249` | `#7FD9A5` |
| 品牌绿（只用于标志） | `--qb-brand` | `#16A34A` | `#22C55E` |
| 危险色 / 实心危险按钮前景 | `--qb-danger` / `--qb-on-danger` | `#BE2727` / `#FFFFFF` | `#EF6B6B` / `#240808` |

**状态色三档，旁边必须有文字或图标**，不靠颜色单独传达：成功 `--qb-success`、警告 `--qb-warning`、失败 `--qb-danger`，各有一个浅底 `*-bg` 用于徽标和提示条；实心危险按钮（`destructive`）文字用 `--qb-on-danger`。浅色与深色下三档状态色、强调色及 `destructive` 按钮对比度均在 4.5:1 以上。

文字层级上，`--qb-fg-subtle` 只用于占位符和装饰性元素，需要可读的辅助元信息一律用 `--qb-fg-muted`。

绿色分三档：主按钮用最淡的一档（`--qb-primary`，文字对比度约 6.5:1），开关、勾选框、焦点用压低饱和度的 `--qb-accent`，鲜艳的品牌绿只留给标志。其余交互用前景色的深浅表达。

## 层次

| 层 | 做法 |
|----|------|
| 卡片 | `--qb-surface` + `--qb-shadow`（柔和两层阴影），边框只是极淡的 `--qb-card-border` |
| 可点的卡片 | 悬停上移 2px，换 `--qb-shadow-hover`；不可点的卡片不做悬停效果 |
| 桌面侧栏、手机顶栏 | 半透明 `--qb-glass` + `backdrop-filter` 模糊；不支持模糊或用户要求减少透明度时换成实色 |
| 手机抽屉 | 浮在页面卡片上方，改用不透明 `--qb-surface-muted` 配模糊遮罩，避免底层文字透出干扰可读性，同时保留白色选中块层次 |
| 对话框、toast | `--qb-shadow-overlay`，遮罩 `--qb-overlay` |

## 字体与字号

不加载 webfont（大陆可用性是硬约束，面板不引任何外部资源）：

- 正文：`system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif`
- 等宽（id、hash、日志）：`ui-monospace, "SF Mono", Menlo, Consolas, monospace`

字号 12 / 13 / 14 / 16 / 20 / 24：正文 14，辅助 12（不低于 12），页面标题 24，统计数字 24 且用 `tabular-nums`。

## 形状与间距

- 圆角：控件 10px（`--qb-radius`），卡片 16px（`--qb-radius-lg`），对话框 20px，按钮与徽标是胶囊（`--qb-radius-full`）
- 间距刻度 4 / 8 / 12 / 16 / 20 / 24 / 32；卡片内边距 16，卡片之间 16
- 控件高 32，表格行高 40，触控目标不小于 44

## 动效

时长 `--qb-duration`（160ms，悬停、按下）、`--qb-duration-slow`（320ms，展开、遮罩）、`--qb-duration-slower`（480ms，入场）；曲线 `--qb-ease`、`--qb-ease-out`、`--qb-ease-spring`（带一点回弹，只用于小元素：开关圆钮、选中块、对话框、徽标）。

| 场景 | 做法 |
|------|------|
| 切页 | 旧页淡出上移 4px；新页各块依次上浮 8px，间隔 40ms |
| 侧栏选中 | 选中块滑到新位置 |
| 页内标签 | 选中块滑过去；内容旧的淡出、新的淡入并上浮 6px（`tab` 过渡，设置、调试、添加插件共用）。切回来要保留状态的面板套 `KeepAlive` |
| 按钮 | 按下缩到 0.97 |
| 开关 | 按住时圆钮拉长，松开弹到另一侧 |
| 对话框 | 遮罩淡入，面板从 0.96 放大上浮 |
| 手机抽屉 | 从左侧滑入 |
| toast | 桌面从右下、手机从顶栏下方滑入，底边进度条表示剩余时间 |
| 新数据 | 新出现的表格行淡入并短暂高亮 |
| 进行中 | 状态点外扩一圈光晕（实时调试、构建中），提示条底边不定进度条 |
| 加载 | 骨架屏，不只放一行"正在读取…" |
| 折叠 | 行高过渡（`QCollapse`） |

只动 `opacity` / `transform`（折叠例外）。系统开了「减弱动态效果」时 token 归零、循环动画停掉。不引 GSAP 等动画库。

## 布局

- **桌面（≥768px）**：左侧 240px 的浮动半透明侧栏，内容区最宽 1152px。页面跟着文档滚动。
- **手机**：顶栏（菜单按钮 + 标志 + 机器人状态）+ 左侧抽屉。**底部不放任何固定元素**：iOS 26 的 Safari 底栏是悬浮的，贴底的 fixed 元素会被画偏或挡住；toast 也放在顶栏下方。四周按 `env(safe-area-inset-*)` 留边。
- **主导航 5 项**：概览、插件、存储、调试、设置。「添加插件」（`/#/market`，市场 + 仓库链接）从插件页进，点亮「插件」。
- **一页里有几块不相干的内容时用页内标签**（`QSegmented`），标签记在地址的查询参数里（`useQueryTab`），刷新、分享都停在同一处：设置页的分区、调试页的模拟 / 真实发送、添加插件的两种方式。
- **说明文字一句话**：卡片标题下的说明只写一句，细节放进字段的 hint 或可展开的地方。

## 组件

基础组件在 `packages/ui/src/components/ui/`：`QButton`（primary 淡绿 / secondary / ghost / danger 浅红 / destructive 实心红）、`QCard`、`QBadge`、`QInput` / `QSelect` / `QTextarea`（共用 `.qb-control`）、`QListInput`、`QSegmented`、`QSettingRow`、`QSwitch`、`StatusDot`、`QEmpty`（可带图标与下一步按钮）、`QSkeleton`、`QCollapse`、`QDialog`。

- **按钮与链接一体**：`QButton` 支持传 `to` 或 `href` 直接渲染为路由链接或 `<a>`，不要写 `<RouterLink><QButton>` 嵌套两个可交互元素；`destructive` 变体前景使用 `--qb-on-danger`。
- **确认一律用 `useConfirm()`**，不用浏览器的 `confirm()`：危险操作用 `destructive` 按钮、默认聚焦「取消」，可带一条警告和一个勾选项（如「同时清空数据」）。危险确认里的勾选框加 `.qb-checkbox--danger`（勾选框是 `appearance: none` 自绘，通过 `--qb-check-bg` / `--qb-check-fg` 变量配色，不走 `accent-color`）。
- **列表型的值用 `QListInput` 逐条输入**（管理员 openid、群 ID、插件配置里的字符串列表），不用「一行一个」的文本框：回车新增下一条，空行退格删掉，一次粘贴多行自动拆开。对外仍是 `string[]`。
- **下拉框和勾选框统一画**：`QSelect` 是自定义 ARIA `combobox` 按钮加 `Teleport` 到 `body` 的 `listbox` 浮层（不用原生 `<select>`），通过监听外部 `pointerdown` / `focusin` 收起，避免手机端触摸滚动浮层时误收；勾选框在 base 层通过 `appearance: none` 统一样式。
- **触控热区**：触屏设备（`pointer: coarse`）下交互热区通过 `.qb-touch` 伪元素或 `pointer-coarse:` 工具类扩展到 ≥ 44px，保持桌面端紧凑高度不变。
- **设置项用 `QSettingRow`**：左边名称与说明，右边控件。

## 插件页面

插件页面在 iframe 里，引 `/tokens.css` 即拿到同一组 `--qb-*` 变量，`.qb-page` / `.qb-card` / `.qb-btn` / `.qb-input` 是最小基线。**变量名只增不改**，已发布插件的页面靠它们跟随面板换风格。

插件页面是文档滚动规则的例外：外层占满视口，iframe 填满标题下方剩余空间，只由 iframe 文档滚动。不要按插件内容撑高 iframe，也不要给插件主内容再套固定高度的滚动容器。未保存或正在保存的修改通过 `bridge.setDirty()` 通知宿主，离开前统一确认。

## 交付前检查

- [ ] 图标全用 lucide，不用 emoji
- [ ] 可点击的元素有 `cursor-pointer` 和悬停态
- [ ] 浅色、深色都看过，文字对比度 4.5:1 以上
- [ ] 键盘焦点可见；对话框和抽屉能用 Esc 关、焦点困在里面
- [ ] `prefers-reduced-motion` 下没有动画
- [ ] 375 / 768 / 1024 / 1440 宽度都看过，手机无横向滚动、底部无固定元素
