import type { Card } from './cards.js'
import type { EventName } from './events.js'
import type { Keyboard } from './keyboard.js'

/** 会话场景：决定回复走哪个 OpenAPI 端点 */
export type Scene = 'group' | 'c2c' | 'guild' | 'guild_dm' | 'unknown'

export interface Attachment {
  url: string
  contentType?: string
  filename?: string
  width?: number
  height?: number
  size?: number
}

/** 消息里 @ 的一个对象（`mentions` 数组项） */
export interface Mention {
  id: string
  username: string
  /** 被 @ 者在当前群的昵称；平台未提供时为 undefined */
  groupNickname?: string
  /** 平台标记的被 @ 者是否为机器人 */
  bot: boolean
  /** 平台提供的提及范围；all 不是一个可用作命令目标的群友 */
  scope?: 'single' | 'all'
}

/**
 * 这条消息引用（回复）的那条消息，读自推送里的 `message_reference`、`msg_elements[0]`（`message_type` 为 103 时）
 * 与 `message_scene.ext` 的 `ref_msg_idx`。除了 `messageId` 可能由运行时补上，平台给多少就是多少，哪样没给就是空值。
 */
export interface QuotedMessage {
  /**
   * 被引用消息的 id，撤回它就用这个：`session.recall(quote.messageId)`。
   * 群、单聊的推送不带这个 id，运行时拿 ref index 查自己在内存里记的对照表（收到和发出的消息都记，留 2 分钟，和平台的撤回时限一样）；
   * 查不到时是空串：消息超过 2 分钟、机器人没收到过（群主没开全量消息时，群友不 @ 机器人的消息收不到），或落在了别的 isolate
   */
  readonly messageId: string
  /** 被引用消息的原文，不去 `<@…>`、不去空白；平台没给时是空串 */
  readonly content: string
  readonly attachments: readonly Attachment[]
  /** 被引用消息的 ref index，想引用那条消息回复就发 `{ quote: refIndex }`；平台没给时没有 */
  readonly refIndex: string | undefined
}

export type MediaType = 'image' | 'video' | 'voice' | 'file'

/**
 * 富媒体来源。图片 png/jpg、视频 mp4、语音 silk、文件任意。
 * `url` 由平台拉取；`base64` 直传（原型实测可用，文档已不再列出，大文件请用 url）。
 */
export interface MediaSource {
  type: MediaType
  url?: string
  base64?: string
  filename?: string
}

/** `image` 是 `media: { type: 'image' }` 的简写 */
export interface ImageSource {
  url?: string
  base64?: string
}

export interface Markdown {
  content?: string
  /** 已废弃但仍可用的平台模板 */
  customTemplateId?: string
  params?: Array<{ key: string; values: string[] }>
  /** 图片转存失败时报错而不是静默发送 */
  forceVerifyImage?: boolean
}

/**
 * 出站消息。字符串即纯文本。
 * - `keyboard` 会自动把消息升级为 markdown（平台要求）
 * - `quote` 为 true 时引用当前收到的消息；传字符串则引用指定的 ref index
 */
export type OutgoingMessage =
  | string
  | {
      text?: string
      image?: ImageSource
      media?: MediaSource
      markdown?: Markdown
      keyboard?: Keyboard
      quote?: boolean | string
    }

export interface SendTarget {
  scene: Scene
  id: string
}

export interface SendOptions {
  /** 被动回复所依据的消息 id（与 eventId 互斥） */
  messageId?: string
  /** 被动回复所依据的事件 id（INTERACTION_CREATE / GROUP_ADD_ROBOT / *_MSG_RECEIVE / FRIEND_ADD） */
  eventId?: string
  msgSeq?: number
  /** 互动召回消息（单聊，30 天内有限次数） */
  wakeup?: boolean
}

export interface SendResult {
  ok: boolean
  status: number
  messageId?: string
  /** 供他人引用本条消息的 ref index（ext_info.ref_idx） */
  refIndex?: string
  error?: string
  /** 平台业务错误码；网络错误没有此字段 */
  code?: number
  /** QQ 链路追踪 ID，来自响应体或 X-Tps-trace-ID */
  traceId?: string
  /** OpenAPI 原始响应体 */
  raw: unknown
}

/** 流式消息写入器（仅单聊） */
export interface StreamWriter {
  /** 追加文本；首片立即发送，其余按 500ms 合并。ok=true/status=0 表示已缓冲，尚未发出 */
  write(chunk: string): Promise<SendResult>
  /** 必须 await：发完缓冲并结束流，返回最终结果；重复调用返回同一结果，结束后不能 write */
  end(chunk?: string): Promise<SendResult>
  readonly messageId: string | undefined
}

export type InteractionType =
  | 'button' // 11 消息按钮
  | 'menu' // 12 快捷菜单
  | 'feedback' // 13 点赞/点踩
  | 'clear_session' // 14
  | 'story' // 15
  | 'switch_model' // 16
  | 'user_authorize' // 18
  | 'group_authorize' // 19
  | 'group_authorize_status' // 20
  | 'unknown'

/** 交互回调结果：0 成功 · 1 失败 · 2 频繁 · 3 重复 · 4 无权限 · 5 仅管理员 */
export type InteractionCode = 0 | 1 | 2 | 3 | 4 | 5

/** INTERACTION_CREATE 的标准化视图 */
export interface Interaction {
  readonly id: string
  readonly type: InteractionType
  readonly rawType: number
  readonly buttonId: string
  readonly buttonData: string
  readonly featureId: string
  /** 被操作的消息 id（频道按钮 / 反馈） */
  readonly messageId: string
  readonly feedback: 'LIKE' | 'UNLIKE' | undefined
  /** 调用 ack 后立即为 true，平台拒绝或发送失败后变为 false。请用 await ack() 的返回值判断成功。 */
  readonly acked: boolean
  /**
   * 回应平台（PUT /interactions/{id}）。按钮与菜单必须回应，否则客户端一直转圈；
   * 插件不调用时运行时会在分发结束后自动以 0 回应。
   */
  ack(code?: InteractionCode): Promise<boolean>
}

/**
 * 标准化后的一次事件。所有字段均由运行时注入，插件不构造 Session。
 * `raw` 永远是 QQ 推送的原始 `d`，框架标准化字段不够用时直接读它。
 */
export interface Session {
  readonly botId: string
  /** 机器人昵称（面板保存凭证时从 /users/@me 拉取存快照；未保存过为空串） */
  readonly botName: string
  /** 机器人头像 URL（来源同 botName；未保存过为空串） */
  readonly botAvatar: string
  readonly platform: 'qq'
  readonly event: EventName
  /** QQ 原始事件类型（payload.t） */
  readonly rawType: string
  /** 事件唯一 id（幂等键，也是 event_id 被动回复的依据） */
  readonly id: string
  readonly timestamp: number
  readonly raw: unknown

  /** 当前消息顶层的结构化卡片（message_type 3），不从正文或引用推断。 */
  readonly card?: Card | undefined

  readonly scene: Scene
  /** 回复目标：group_openid / user_openid / channel_id */
  readonly targetId: string
  readonly userId: string
  /** 个人 QQ 昵称；平台未提供时为空串 */
  readonly userName: string
  /** 用户在当前群的昵称；群聊以外或平台未提供时为 undefined */
  readonly groupNickname?: string
  /**
   * 优先使用 QQ 推送里的头像 URL，取不到时按 botId + userId 拼接 640 规格的 CDN 直链。
   * 其他尺寸用 `qqAvatar(session.botId, session.userId, 140)`。
   */
  readonly avatarUrl: string
  /**
   * 群角色（仅群聊）：owner 群主 / admin 群管理员 / member 普通成员，来自入站事件的
   * author.member_role；单聊与频道没有此概念，未知值归一化为 undefined。
   */
  readonly memberRole: 'owner' | 'admin' | 'member' | undefined
  /**
   * 发起人是不是 Bot 管理员（面板「设置 → 权限」里的名单），和命令 `permission: 'bot_admin'` 同一个判断。
   * 所有场景都有，按钮回调也有（回调不带群角色，要鉴权就靠它）。连同群角色一起判断用 `meetsPermission()`。
   * 0.5 以前的机器人没有这个字段，读到 undefined，等于不是——只读它的插件不必提高 apiVersion
   */
  readonly isBotAdmin: boolean
  /** 被动回复所需的消息 id，非消息事件为 undefined */
  readonly messageId: string | undefined
  /** 当前消息可被引用的 ref index（message_scene.ext 中的 msg_idx） */
  readonly refIndex: string | undefined
  /**
   * 这条消息引用的那条消息，没引用时是 undefined。和发消息时的 `{ quote }` 方向相反：那个是「我引用谁」，
   * 这个是「对方引用了谁」。0.5 以前的机器人没有这个字段，读到 undefined 和没引用一样，所以只读它不必提高 apiVersion
   */
  readonly quote: QuotedMessage | undefined
  /** 本事件是否允许被动回复（消息 id 或受支持的 event_id 任一即可） */
  readonly canReply: boolean
  /** 去掉 @ 与首尾空白后的正文 */
  readonly content: string
  /**
   * 展示/AI 用正文：只移除明确指向本机器人的 @，保留其他提及的位置，将 QQ 表情转为可读描述。
   * 不改变 content 的命令匹配语义；旧运行时没有此字段时用 content 回退。
   */
  readonly displayContent?: string
  /** 消息里 @ 的对象（含机器人）；部分事件平台不下发，为空数组 */
  readonly mentions: ReadonlyArray<Mention>
  /**
   * 这条消息是否在呼叫本机器人：单聊/频道私信天然是；群/频道全量消息只认单独 @ 自己
   * （is_you 或自身 ID），不把 bot 标记、@全体或引用里的 @ 当成自己。专用 @ 事件可能省略自身提及，
   * 不凭剩余的开头 @ 推翻此事件；单纯 @全体和引用回复除外。引用回复必须有当前消息的明确自身提及，
   * 不以专用 @ 事件名作为唤醒依据。当前正文仍可用命令/唤醒前缀。
   * 非消息事件恒为 false。为 true 时命令不带前缀也能触发。
   */
  readonly atMe: boolean
  /**
   * 群/频道消息开头 @ 了别人，或 @ 全体，且没有单独 @ 本机器人。
   * 此时跳过命令、正则和卡片匹配。聊天插件也应在前缀唤醒前跳过。引用内容不参与判断。
   * 命令后面的 @群友仍可作为参数。旧运行时未提供此字段时为 undefined。
   */
  readonly addressedToOthers?: boolean
  readonly attachments: readonly Attachment[]
  /** 仅 INTERACTION_CREATE 事件有值 */
  readonly interaction: Interaction | undefined

  /** 被动回复当前事件；msg_seq 由运行时集中分配 */
  reply(message: OutgoingMessage): Promise<SendResult>
  /** 主动发送；不传 target 时发往当前会话 */
  send(message: OutgoingMessage, target?: SendTarget): Promise<SendResult>
  /** 显示"正在输入"（仅单聊，≤60 秒） */
  typing(seconds?: number): Promise<SendResult>
  /** 以流式方式被动回复（仅单聊）；群聊会退化为 end() 时一次性发送 */
  stream(): StreamWriter
  /** 撤回消息；不传 id 则撤回本次会话中最后一条成功发出的消息 */
  recall(messageId?: string): Promise<boolean>
}
