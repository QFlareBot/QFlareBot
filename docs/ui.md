---
description: QFlareBot 管理面板各页面的作用，以及插件怎样提供自己的 Web 页面。
---

# 管理面板与插件页面

## 面板（`@qqbot/ui`）

Vue 3 + Vite + Tailwind v4，hash 路由。构建产物由 `scripts/pack.mjs` 打成一张"路径 → 内容"表（`dist/ui.js`），作为普通模块进入 Worker bundle，由运行时在 `/` 下带 ETag 返回。不加载任何外部资源，字体用系统栈；侧栏底部支持「跟随系统 / 浅色 / 深色」三态循环切换主题。

| 页面 | 作用 |
| --- | --- |
| 登录 | 用 `ADMIN_TOKEN` 换 7 天会话令牌（HMAC 签名、无状态），浏览器不再保存管理密钥 |
| 概览 | 机器人状态、插件数、24h 事件/错误、回调地址一键复制、最近事件表（每事件一行分发摘要）。事件摘要平时从 Workers Logs 读（约 15 秒延迟，要构建 Token 带 Workers Observability 权限；默认不含正文，设置里开「日志里记录消息正文」才带），D1 不为每个事件存一行；点「开始实时调试」才把新事件连同正文写进 D1，最多留 50 条，关掉页面或切到后台即停 |
| 插件 | 已装插件列表（开关即时生效）；「检查全部更新」后勾选批量更新，只构建一次；「未上线的改动」列出写进了清单、线上还没生效的安装 / 升级 / 卸载（构建失败的可以直接卸载或撤销）；有构建在跑时顶部提示并轮询，结束后自动刷新列表；构建记录默认折叠；几个插件提供同一个服务时出现「同名服务」卡片，选由谁提供（平时不出现）。详情页分两张卡片各自保存：插件配置（按 JSON Schema 渲染：嵌套对象成组、对象数组成卡片列表、键值对逐行、字符串列表逐条输入、枚举数组成多选标签；`writeOnly` 的密钥不回显，只显示已设置并可更换或清除；`x-showIf` 按其他字段的值显示或隐藏；改过的字段标圆点，和默认不一样的可以恢复默认）与运行规则（优先级、生效的群：所有群 / 只在这些群 / 除了这些群，只管群消息与群事件）；两张卡片有改动没保存时标「未保存」、可以撤销，离开页面前会提醒；右侧是信息与触发器；最下面是**卸载**（确认框里可选连数据一起清，有插件依赖它时提示；仓库内置插件不显示按钮，改为提示改 `qqbot.manifest.json`；已卸载、等重建生效的显示「卸载待生效」） |
| 添加插件 | 从插件页右上角进，地址是 `/#/market`。「插件市场」标签在浏览器里读[插件目录](./market.md)的 `index.json`（加载失败时可直接点重试，无需刷新整页），搜索、按标签筛；勾选几个一起装：逐个解析最新 commit 并预检，结果就地弹出，确认后按依赖顺序写进清单（`build: false`），最后只触发一次构建。文档站市场页的「安装」跳到这里（`/#/market?install=a,b`）。「仓库链接」标签粘贴仓库链接安装（自动解析最新 commit，先预检：权限、第三方依赖、警告一次列出，确认后再装（声明 Durable Object 的插件不需要人工补 migrations，投影器自动以 exports 声明）） |
| 存储 | 每个插件占用的 KV 键 / D1 表与行数 / R2 对象与字节数；卸载后留下的数据列为「孤儿」，可单独彻底删除 |
| 调试 | 分两个标签。「模拟事件」是干跑：消息 / 按键点击 / 其他事件，可配置群角色与「模拟 Bot 管理员」，插件的回复画成聊天气泡（文字、markdown、图片、按键），回复里的按键可以直接点——回调按键模拟一次点击，指令按键填进输入框；每轮下面可展开会话解析、命中插件、权限拒绝、错误、交互回应、流式分片、撤回、`ctx.api` 干跑拦截与执行日志。回复与 `ctx.api` 均只记录不发给 QQ，没配机器人也能用；但插件里的存储读写是真的。「真实发送」会真的发出去，右侧记下这次打开页面以来发过的 |
| 设置 | 按分区切换（地址里的 `?section=`），有未保存改动时切换分区或离开页面前会确认提醒。**机器人**：凭证保存（先向 QQ 验证）、扫码创建机器人（凭证由 Worker 解密后直接保存）、已保存的机器人（换 AppID 时旧的自动存进来，可一键切回或删除；AppSecret 只留在 Worker 的 KV，不回显）、分享链接（带复制与二维码）。**运行**：安全模式、日志里记录消息正文（默认关；开了正文会在 Cloudflare 后台保留 3～7 天、删不掉）、命令前缀、机器人公开地址（插件的 `ctx.publicUrl`；一般不用填，不填时用 QQ 推送消息用的域名，想让图片走别的域名或定时推送里也要发图时才填）。**权限**：Bot 管理员 openid 名单（逐条输入，可一次粘贴多个）、权限不足时的回复文案。**指令与菜单**：QQ 指令面板（已启用插件的命令按插件分组、默认折叠，可搜索；勾选、改名称与描述，按 QQ 的显示宽度实时校验；发送成功后把勾选和修改存进 D1，下次打开接着用，插件有增减时提示重新发送；可查看、删除已有面板）、单聊自定义菜单（可视化编辑，支持 `send_message` / `link` / `switch` / `menu` 与最多 5 个子项、增删排序及实时宽度校验，可从 QQ 读取当前菜单回填，并可展开直接编辑原始 JSON）。**安全**：细粒度 API 令牌管理（给 Agent / CLI 签发按权限隔离的令牌、不消耗登录限流、可单独吊销，详见[调试 API 与远程 CLI](./api.md)）与安全建议 |
| 插件页面 | 侧栏「插件页面」下按插件出现，见下节 |

设计 token 与规则见 `design-system/qflarebot/MASTER.md`；机器可读版本是 `@qqbot/ui-bridge/tokens.css`。

## 确认部署版本

在「概览」的回调地址下方查看运行时版本、框架提交和构建时间。点击短提交号可打开该仓库的 GitHub 提交，点击旁边的复制图标可一并复制完整提交号、UTC 构建时间和投影哈希。构建时无法确认的信息会省略。静态入口和旧版部署仍显示原有字段。

## 自定义指令别名

打开插件详情的「运行规则」，点「添加别名」。例如填入 `抽卡`，原指令选 `pixiv random`，预设参数填 `猫`。保存后，`/抽卡 大图` 会把 `猫 大图` 交给 `pixiv random`。预设参数可以留空。原来的指令、别名、权限和生效范围都保留。

别名不用带命令前缀，也不能占用已有指令或它的参数位置。目标被删除、与新指令冲突或被更长的命令前缀截走时，该别名会暂停生效。可在原处改选目标、更名或删除，冲突解除后原规则会自动恢复。

## 插件更新预览

单独检查或检查全部更新后，展开插件下方的「更新预览」查看指令增删、新增必填配置和受影响的自定义别名。必填项按插件声明比较，已有配置或默认值可能已经满足要求。每个预览独立对照当前版本，批量检查不会模拟多个更新叠加后的效果。没有这些变化或缺少可比较的清单时不显示预览。

## 市场安装预检

预检缺少必需服务时，可以从候选插件中选一个「加入预检」。例如安装 `agent` 时缺少 `llm` 服务，就可以一起检查提供该服务的插件。推荐项以本次预检清单声明的服务为准。确认前可移除推荐项，也能继续补齐依赖。确认后按依赖顺序暂存或安装，可选依赖不会自动加入。

## 插件页面（解耦方案）

插件页面是**插件自己的路由返回的任意 HTML**，跑在 sandbox iframe 里，与面板框架无关。

```ts
export default definePlugin({
  name: 'foo',
  ui: { path: '/ui/', title: '我的页面' },          // 面板据此加菜单项
  routes: [
    { method: 'GET', path: '/ui/*', auth: 'admin', handler: async () => html(PAGE) },
    { method: 'GET', path: '/api/data', auth: 'admin', handler: async ({ ctx }) => Response.json(await ctx.kv.getJSON('data')) },
  ],
})
```

页面里：

```html
<link rel="stylesheet" href="/tokens.css" />        <!-- 与面板同色同字，跟随明暗 -->
<script type="module">
  import { createBridge } from '/bridge.js'         <!-- 协议版本永远与面板一致 -->
  const bridge = await createBridge()
  const res = await bridge.fetch('/api/data')       <!-- 自动带桥接令牌，相对路径以 /p/foo 解析 -->
  bridge.toast('已加载', 'success')
  bridge.setTitle('我的页面')
  bridge.setDirty(false)                            // 编辑时 true，保存或放弃后 false
  bridge.onTheme((t) => ...)
</script>
```

工作方式：

1. 面板向 `/admin/plugins/foo/bridge` 取一个 **1 小时、限定 foo** 的桥接令牌，首次通过 `?token=` 传给 iframe（iframe 首个请求带不了 Authorization 头），之后通过 postMessage 每 45 分钟刷新。在 iframe 里跳到同插件的下一页（`/p/foo/ui/` → `/p/foo/ui/detail`）时，新页面调 `createBridge()` 照常握手拿令牌。面板上的「新窗口打开」同样把一枚新令牌放进 `?token=`，但新窗口里没有桥来刷新，1 小时后要回面板重新打开。
2. iframe 带 `sandbox="allow-scripts allow-forms allow-popups allow-downloads"`，没有 `allow-same-origin`，所以是 opaque origin：读不到面板的 localStorage（会话令牌就存在那里）。运行时还会对 `/p/*` 下**所有**可渲染脚本的文档响应（HTML / XHTML / SVG / XML / `+*xml` 以及缺少 `Content-Type` 的响应，无论 `auth: 'admin'` 还是公开路由）附加 `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-downloads`，同时所有 `/p/*` 响应一律带 `X-Content-Type-Options: nosniff`（防止纯文本或无类型响应被嗅探成可执行文档；JSON / 纯文本等接口响应不加 sandbox CSP）。因此无论是在新窗口打开管理页还是直接访问公开页，都同样落在 opaque origin，见下面的[安全边界](#安全边界)。opaque origin 对同源接口的请求按跨域处理，因此面板资源与 `/p/*` 路由都返回 `Access-Control-Allow-Origin: *`——令牌走头部不走 cookie，放开 CORS 不扩大权限。
3. 运行时对 `auth: 'admin'` 的路由接受面板会话或**本插件**的桥接令牌，其他插件的令牌一律 401。`RouteInput.authenticated` 告诉公开路由当前请求是否已登录。
4. 令牌只在 iframe 的第一个请求里（`?token=`），页面再加载的脚本、样式、图片带不上它。所以 `auth: 'admin'` 的页面要么是单个 HTML 文件（内置插件都是这样），要么把静态资源设成公开、只把 `/api/*` 设成 `auth: 'admin'`、用 `bridge.fetch` 调。
5. 有构建步骤的插件页面（Vue/React 等）用 `serveAssets('/ui/*', assets)` 托管：前端在本地构建好，转成资源表提交进仓库（构建机不跑前端构建），做法见[插件开发指南 · 自带 Web 页面](./plugin-guide.md#_8-自带-web-页面与-http-接口)。
6. 插件 iframe 占满主内容区剩余视口，长内容只在 iframe 内滚动；外层面板不再按内容高度伸长。插件使用正常文档流即可，不要再给主内容套一层固定高度的滚动区。`bridge.resize()` 继续兼容旧面板或自定义宿主，新面板会忽略高度通知。
7. 表单有修改或保存请求尚未完成时调用 `bridge.setDirty(true)`；全部保存成功或放弃修改后调用 `bridge.setDirty(false)`。宿主会在切换页面时确认、刷新或关闭标签页时触发浏览器提醒。消息只传布尔状态，不传草稿内容；插件内部切换视图仍由插件处理。需要兼容旧面板时用 `bridge.setDirty?.(...)`。

示例：`plugins/t2i` 的「T2I 渲染服务」页面——通过桥调插件自己的 `auth: 'admin'` 接口测连通性、试渲染一段 HTML。

页面也可以不进面板：不写 `auth` 的路由是公开的，直接用 `https://<机器人域名>/p/<插件名>/…` 打开。这时 `createBridge()` 握手超时后按独立模式工作（`bridge.embedded` 为 false）：主题跟随系统，令牌只从地址里的 `?token=` 取，`bridge.fetch` 照样按 `/p/<插件名>` 解析相对路径。

### 安全边界

- **插件页不要用 `innerHTML` 拼用户数据。** 无论 `auth: 'admin'` 还是公开路由，`/p/*` 的可渲染文档响应都会带上 sandbox CSP 与 `X-Content-Type-Options: nosniff`，落在 opaque origin，读不到面板 `localStorage` 里的会话令牌。但 XSS 依然危险：`auth: 'admin'` 页面里的 XSS 仍能拿到本插件的桥接令牌、调用本插件接口；公开页面里的 XSS 仍会篡改该页面的 DOM 与行为（如伪造界面、诱导操作、窃取页面输入）。凡是渲染用户数据（QQ 消息、昵称、按键数据、地址参数……），一律用 `textContent` 或框架的文本插值。
- **插件页里的外链要开新窗口。** iframe 里所有文档的 origin 都是 `null`，面板分不清「同插件的下一页」和「链接过去的外站」。插件页里一个普通链接把 iframe 带到外站，外站发一条 `ready`，仍然能拿到一枚**该插件的、1 小时有效**的桥接令牌。面板能做的收紧是：每次 iframe 加载只应答一次 `ready`；每 45 分钟的刷新只推给本次加载里握过手的文档，iframe 换了文档、新文档还没握手时一枚都不推。外链请写 `target="_blank" rel="noopener"`：sandbox 带 `allow-popups`，新窗口里的页面接不到桥。
- 页面端 `createBridge()` 只认 `window.parent` 发来的消息，`init` 只认第一次（之后的令牌走刷新消息），页面里再嵌的 iframe 或弹出的窗口伪造不了。同一个页面多次调用返回同一个桥（选项以第一次为准）。消息格式没变，插件自己打包的旧版 `@qqbot/ui-bridge` 照常和新面板握手；只是旧版在同一个页面里调用两次的话，第二次的 `ready` 会被当成重复，那个桥等不到 `init`、按独立模式工作——只调一次，或改用 `/bridge.js`。

## 本地开发

```bash
pnpm dev                       # 构建面板并启动 wrangler dev（:8787）
pnpm --filter @qqbot/ui dev    # 面板热更新（:5173，/admin 与 /p 代理到 8787）
```
