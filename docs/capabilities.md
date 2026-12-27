---
description: QQ 机器人 API v2 的各项能力在 QFlareBot 插件里怎么用，哪些有类型化封装、哪些要直调。
---

# 平台能力 → 插件契约 对照表

对照 [QQ 机器人 API v2](https://bot.q.qq.com/wiki/develop/api-v2/)（2026-09-16 版）梳理。"暴露方式"指插件在 `session` / `ctx.api` 上如何使用；标"raw"的表示暂无类型化封装，用 `ctx.api.raw(method, path, body)` 直调。

## 消息收发

| 平台能力 | 暴露方式 | 备注 |
| --- | --- | --- |
| 文本 `msg_type 0` | `session.reply('text')` / `{ text }` | |
| Markdown `msg_type 2` | `{ markdown: { content } }` | 原生 Markdown 权限被明确拒绝时自动退回纯文本；带键盘/模板不降级。模板 `customTemplateId` + `params` 已废弃但可传 |
| **内嵌按键 keyboard** | `{ text, keyboard }` 或 `{ markdown, keyboard }` | 平台要求挂在 markdown 上，只给 text 时自动升级；`keyboard()` / `button.*` builder 见 `@qqbot/sdk` |
| 富媒体 `msg_type 7`：图片 | `{ image: { url \| base64 } }` | |
| 富媒体：视频 / 语音 / 文件 | `{ media: { type: 'video' \| 'voice' \| 'file', url, filename } }` | 图 png/jpg、视频 mp4、语音 silk；软限 20–30MB |
| 分片上传大文件（upload_prepare / part_finish） | raw | 暂无高层封装；当前使用 URL/base64。官方列出的 200MB 是硬上限，不是分片起点 |
| 引用回复 `message_reference` | `{ quote: true }` 引用当前消息；`{ quote: refIndex }` 引用指定 | `session.refIndex` / `SendResult.refIndex` |
| 收到引用消息 | `session.quote` | 须存在显式引用标识（`message_reference.message_id`、`msg_elements[0]` 的 `id` / `message_id` / `msg_idx` 或 `message_scene.ext` 的 `ref_msg_idx`）才视为引用，无标识的 `message_type` 103 被动回显会忽略。原文与附件在 `message_type` 为 103 时取 `msg_elements[0]`，不从纯文本反推附件。消息 id 优先取 `message_reference.message_id` 或引用元素中的 `id` / `message_id`；`REFIDX_` 开头的 `message_reference.message_id` 按 ref index 处理。ref index 优先取 `message_scene.ext` 的 `ref_msg_idx`，再取 `msg_elements[0].msg_idx` 或上述 `REFIDX_` 值。缺少消息 id 时，按 ref index 查询当前实例的内存对照表；对照表记录收到和发出的消息，保留 2 分钟，查不到时 `messageId` 为空串 |
| 收到结构化卡片 `message_type 3` | `cards` 匹配器、`session.card` | 契约版本 8 起可按类型、标签、来源和场景筛选。原始 `ark_data` 仍保留在 `session.raw` 中。详见[卡片匹配器](./plugin-guide.md#卡片匹配器) |
| 被动回复 `msg_id` + `msg_seq` | `session.reply()` | `msg_seq` 集中分配，默认上限 5 |
| **被动回复 `event_id`** | `session.reply()` | 对 `GROUP_ADD_ROBOT`、`INTERACTION_CREATE`、`*_MSG_RECEIVE`、`FRIEND_ADD` 自动改用 event_id，不消耗主动额度；`session.canReply` 可判断 |
| 主动消息 | `session.send(msg, target?)` / `ctx.api.sendMessage()` | 群聊需群主在客户端打开「机器人主动在群聊内发言」；单聊/群聊均有频控与每日上限（单关系 20 QPM、1000 条/天） |
| 互动召回 `is_wakeup` | `ctx.api.sendMessage(t, msg, { wakeup: true })` | 仅单聊 |
| 输入中状态 `input_notify` | `session.typing(seconds)` | 仅单聊，≤60s |
| **流式消息** | `const w = session.stream(); w.write(); w.end()` | 仅单聊，首片立即发送，后续按 500ms 合并；一个流共用一个 msg_seq、占一条回复额度；必须 await end；群聊退化为 end 时一次性回复 |
| 撤回 | `session.recall(id?)` / `ctx.api.recallMessage()` | 2 分钟内；撤回成员消息需设为群管理员并在「机器人管理员权限设置」中单独开启「撤回成员消息」（撤回非 @ 消息还需开「获取群内全部消息」） |
| **用户昵称** | `session.userName` / `session.groupNickname` | 个人昵称与当前群昵称分别提供，平台未下发群昵称时为 `undefined` |
| **用户头像** | `session.avatarUrl` / `qqAvatar(botId, openid, size)` | 优先使用推送里的头像 URL，取不到时拼接 640 规格的官方 CDN 链接；`qqAvatar()` 可指定 40/100/140/640，全程不发请求 |
| **@ 提及**（拼接文本） | `qqAt(openid)` → `<@openid>` | 放进 text / markdown content 即可；`session.mentions` 反向读取消息里 @ 了谁 |
| **机器人自身资料** `/users/@me` | `session.botName` / `botAvatar`（随快照下发）或 `ctx.api.me()` 直调（`BotProfile`） | 快照方案运行时零 API，改资料后重新保存凭证即可刷新；`api.me()` 不缓存，频率插件自控 |
| Ark / Embed（频道） | raw | |
| 表情回应 / 置顶 / 公告（频道） | raw | |

## 事件

群聊、单聊、频道和频道私信的消息事件中，只有推送的 `d` 顶层满足 `message_type === 3` 且 `ark_data` 为非数组对象时，`session.card` 才有值。

| 平台事件 | 事件名 | Session 字段 |
| --- | --- | --- |
| GROUP_AT_MESSAGE_CREATE / GROUP_MESSAGE_CREATE | `qq.group.at_message` / `qq.group.message` | content、displayContent、attachments、refIndex、quote、mentions、atMe、userName、groupNickname、avatarUrl、memberRole、`card` |
| C2C_MESSAGE_CREATE | `qq.c2c.message` | content、displayContent、attachments、refIndex、quote、mentions、atMe、userName、avatarUrl、`card` |
| AT_MESSAGE_CREATE / MESSAGE_CREATE / DIRECT_MESSAGE_CREATE | `qq.guild.at_message` / `qq.guild.message` / `qq.guild.direct_message` | `card` |
| GROUP_ADD_ROBOT / GROUP_DEL_ROBOT | `qq.group.robot_added` / `robot_removed` | canReply（event_id） |
| GROUP_MSG_RECEIVE / REJECT、C2C_MSG_RECEIVE / REJECT | `qq.group.msg_receive` … | |
| FRIEND_ADD / FRIEND_DEL | `qq.c2c.friend_added` / `friend_removed` | |
| **GROUP_MEMBER_ADD / REMOVE** | `qq.group.member_added` / `member_removed` | userId = member_openid |
| **GROUP_JOIN_REQUEST** | `qq.group.join_request` | `raw.join_request_id`；审批用 `ctx.api.group.reviewJoinRequest` |
| **INTERACTION_CREATE** | `qq.interaction` + `buttons` 匹配器 | `session.interaction`：type / buttonId / buttonData / featureId / feedback / ack() |
| SUBSCRIBE_MESSAGE_STATUS | `qq.subscribe_status` | `raw.result[]` |
| GUILD_* / CHANNEL_* | `qq.guild.created` … | |
| 未列出的新事件 | `qq.raw.<t 小写>` | 不必等框架发版 |

### 按键回调的处理规则

- `buttons: { <按键 id>: { dataPattern?, handler } }`，只对 `action.type = 1` 的按键触发。
- 处理器**返回数字**即作为回应平台的 code（0 成功 · 1 失败 · 2 频繁 · 3 重复 · 4 无权限 · 5 仅管理员）；也可以 `interaction.ack(code)` 手动回应。
- 未匹配到任何插件、或插件没返回也没 ack，运行时在分发结束后自动以 0 回应——客户端永远不会转圈到超时。
- 按键回调可以 `session.reply()`：走 event_id 被动回复。

## 群管理（`ctx.api.group`，机器人需为群管理员；移除群成员等能力还需在客户端「机器人管理员权限设置」中单独授权）

| 接口 | 方法 |
| --- | --- |
| 群信息 / 机器人群内状态 | `info(g)`（`GroupInfo`）/ `botState(g)` |
| **入群自动审批策略**（白名单号码自动过审；机器人 ≤20 个策略，需有群管理员身份才运行；2026-09 实测闭环） | `joinStrategies(cursor?)` / `createJoinStrategy()` / `updateJoinStrategy()` / `deleteJoinStrategy()` / `executeJoinStrategy()` / `updateJoinStrategyWhitelist()` | 创建时 `groupOpenids` 与 `groupIds` 二选一（≤100）；`isEnable` on/off；不传 `expireAt` 默认一年 |
| 成员列表（游标分页，每页 30） / 成员信息 | `members(g, cursor)` / `member(g, m)` |
| 批量移除（≤20，可同时拉黑） | `removeMembers(g, ids, { addToBlacklist })` |
| 黑名单查询 / 操作 | `blacklist(g)` / `updateBlacklist(g, 'add' \| 'del', ids)` |
| 禁言（≤20 人，≤30 天） / 禁言状态 | `mute(g, [{ op: 'add', memberOpenid, expireAt }])` / `muteState(g)` |
| 入群申请列表 / 审批 | `joinRequests(g)` / `reviewJoinRequest(g, m, { approve } \| { approve: false, reason, addToBlacklist }, joinRequestId)` |

成员列表、批量移除、黑名单三组接口平台标注"内邀接入中"，未开白名单会返回 11253。

## 机器人全局配置（不属于单个插件，面板管理）

机器人的"外观"类配置改一次全局生效，由运营者在面板操作，不走插件契约（避免多个插件互相覆盖）。字段形状已对照官方文档，并于 2026-09 用真实机器人实测核对（探测工具：`scripts/probe-qq-api.mjs --from-kv`）。

| 能力 | QQ 端点 | 管理 API | 面板入口 |
| --- | --- | --- | --- |
| **指令面板**（用户点机器人看到的可点指令列表；scope=c2c/group/channel/dm；单面板 ≤20 项、机器人 ≤20 个面板；创建 10 QPM） | `GET/POST /v2/panels`、`DELETE /v2/panels/{panel_id}` | `GET/POST /admin/qq/panels`、`DELETE /admin/qq/panels/:panelId` | 设置 → 指令与菜单 → QQ 指令面板：列出已启用插件的命令，勾选、改名称与描述（实时显示宽度），声明了 `permission` 的命令自动带 `only_admin: true`，命令写了 `panelOnlyAdmin` 就按它来；能查看、删除已有面板；特殊配置可展开直接编辑请求体 |
| **分享/邀请链接**（点击直达机器人会话；请求体可为空，响应 `{ retcode, msg, data: { url } }`） | `/v2/generate_url_link` | `POST /admin/qq/url-link` | 设置 → 机器人 → 分享链接：一键生成，显示链接、复制按钮与二维码 |
| **自定义菜单**（仅单聊，全局一份；`menu.items` ≤10：switch/send_message/link/menu，子菜单 ≤5，PUT 5 QPM） | `GET/PUT /v2/menu` | `GET` / `PUT /admin/qq/menu` | 设置 → 指令与菜单：可视化编辑单聊自定义菜单（读取当前菜单回填、增删排序、实时宽度校验、支持子菜单与开关），特殊字段可展开直接编辑 JSON |
| 频道 API 权限申请 | — | 暂 raw | — |

指令面板创建请求体（官方 schema 摘录）：`{ scope, target_type?, group_openids?/user_openids?, panel: { items: [{ type: 'command'|'link', name, desc, only_admin?, link? }], remark?, version? } }` → 响应 `{ panel_id }`。`target_type=specific`（仅 c2c/group）配合 openid 列表可按群/用户定点生效。列表查询响应 `{ records: PanelRecord[], next_cursor, is_end }`。`items[].name` 显示宽度 ≤14、`desc` ≤30，**按宽度算不按字符数**：汉字算 2、英文数字算 1，也就是名称约 7 个汉字、描述约 15 个汉字（社区实测）。超了平台同样回 30013「超出数量限制」，看着像是面板数量满了，其实多半是某一项太长。名称要和命令名或别名一致，点了才对得上，所以面板生成时名称放不下就换别名、不截断。

## 错误语义

类型化方法在 HTTP 或业务错误时抛 `QQApiError`（结果型方法转为 `SendResult`，不再抛；`raw` 仍返回原始状态和数据）。message 由 `describeApiError` 生成：平台 message 优先，附加已收录错误码/状态码的中文说明与错误码原值（如 `主动消息失败, 无权限（错误码 40034）`）。`err.code` / `err.traceId` / `err.body` 可取原始信息；结果型方法也保留 `status` / `code` / `traceId` / `raw`，包括媒体上传失败。业务码兼容 `code` / `err_code` / `biz_code`，traceId 同时读取响应体和 `X-Tps-trace-ID`。

单次尝试最多 8 秒，包含取凭证、发送请求与读完响应；一次 `sendMessage` 的上传、重试和 Markdown 降级共用 20 秒预算。401 最多刷新凭证重试一次；读取、仅上传文件和带去重凭据的被动消息遇到临时错误最多重试一次，保持原消息序号。主动消息、append 流式分片和通用写操作遇到网络结果不明时不重放；权限、限流与额度错误直接返回。流式发送失败后停止续片，错误通过后续 `write()` / `end()` 返回。以上预算不延长事件处理的 30 秒时限。

## 未验证项

- `file_data`（base64 直传）在原型中实测可用，但当前文档只列 `url` 与分片上传；大文件请用 `url`。
- `api.bot.qq.com` 为文档统一域名（2026-08-10 起），已确认与 `api.sgroup.qq.com` 同网关；如需回退可传 `baseUrl`。
- 群管理接口按文档字段实现，未在有管理员权限的群里实测。
- 群消息 `author.member_role` 已透传到 `session.memberRole`，但按键回调（INTERACTION_CREATE）不带群角色——`group_admin` 门槛的按钮回调验不了，因此框架不给按钮回调设门槛。回调里有 `session.isBotAdmin`（按 Bot 管理员名单比对），插件要鉴权在处理器里用它或 `meetsPermission()` 自己判断。
- 入群自动审批策略已于 2026-09 实测完整闭环（创建关闭态策略 → 列表 → 白名单 → 删除，线上状态已还原）；自定义菜单的 PUT 已接入（schema 与 GET 同源），未单独线上回写验证。
