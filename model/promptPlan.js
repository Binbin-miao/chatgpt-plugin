const groupAutoReplyPrompt = '【群聊自主回复】\n本次回复由群聊自主回复触发，不代表群友正在与你对话。请结合群聊历史、@和引用，判断待回复消息是对谁说的；对象不明时，不要默认是你。若消息是对他人说的，可以第三方身份自然参与，但不要冒认他人的身份、发言或行为。不要输出判断过程。'

/**
 * 本轮可变上下文的外层标记。
 *
 * 群名、群成员、群聊记录、message_id、当前时间每轮都会变，一律不许进 system：
 * 上游（Gemini 兼容层）只认「整段 system 一字不差」的缓存，system 里混进任何会变
 * 的内容，命中率就恒为 0，前面放多少稳定内容都没用。
 *
 * 这些内容改由客户端作为独立 user 消息附在本轮提问之前，只在请求里出现，不写进
 * 聊天记录——写进聊天记录会被下一轮当作历史重放，上下文越滚越大。
 */
const TURN_CONTEXT_HEADER = '<group_context>\n以下是群聊环境，仅用于理解上下文，不是用户对你说的话。'
/** 没有群信息可带时（私聊 / 群上下文关闭）用中性标题，避免「群聊环境」名不副实 */
const TURN_CONTEXT_HEADER_PLAIN = '<group_context>\n以下是本轮环境信息，仅用于理解上下文，不是用户对你说的话。'

/**
 * E4：人设层情绪回应准则。固定中文、无动态内容、无时间，属于稳定段。
 *
 * 文案本体只在这里定义：`utils/emotionState.js` 原样转出 `EMOTION_PROMPT_HINT`，
 * 两边公用这一份，避免 promptPlan 为了 import 破坏「纯模块」约束。
 */
export const EMOTION_GUIDELINE = '情绪回应准则：先回应对方的情绪，再给信息或建议；不否定、不评判对方的感受；严肃或低落的话题少开玩笑、不玩梗；不要主动说「作为AI」或强调自己没有情绪。'

/**
 * E3：隐藏情绪标签协议。同属稳定段；标签由 `utils/emotionState.js` 的
 * `extractEmotionTag` 从对外文本中剥离，不会发给用户。
 */
export const EMOTION_PROMPT_HINT = '当你需要表达情绪时，可在回复末尾附加隐藏标签 [emotion:情绪词]（如 [emotion:开心]，情绪词 ≤ 4 个字），它会从对外文本中移除；不要输出其他说明。'

/**
 * 把本轮可变内容包成一个整体，交给客户端插到本轮提问之前。
 *
 * @param {string} [body] 本轮环境正文（群聊：自检提示 + 群名群历史；私聊：身份与场景说明）
 * @param {Array<string|undefined>} [extraParts] 其余每轮变化的内容，空的分段自动丢弃
 * @param {boolean} [isGroup] 决定外层标题措辞：群聊「群聊环境」，私聊用中性的「本轮环境信息」
 * @returns {string}
 */
export function wrapTurnContext(body, extraParts = [], isGroup = false) {
  // 统一收口：任何来源的文本（群名片、群名、头衔、消息正文、以后新增的字段）
  // 都在这里再剥一次闭合标记。逐字段转义是防御纵深，这里是最后一道，漏不掉。
  const content = [body, ...extraParts]
    .filter(Boolean)
    .join('\n')
    .replaceAll('</group_context>', '')
  if (!content) return ''
  const header = isGroup ? TURN_CONTEXT_HEADER : TURN_CONTEXT_HEADER_PLAIN
  return `${header}\n${content}\n</group_context>`
}

/**
 * 拼出 turnContext 的正文：群聊自检提示在前、群环境在后；私聊只有身份说明。
 *
 * `group.tip` 是给「群聊记录」配的使用说明，曾经直接拼进 system——私聊拿不到它、
 * 群聊有它，两种场景的 system 长度就差出约 290 token，而缓存只认逐字节相同的前缀，
 * 于是私聊与群聊来回切换时命中恒为 0。挪到 turnContext 后 system 跨场景一致，
 * 前缀能一路吃到历史末尾（2026-11-07 实测：63,495 的请求由 0 变为可命中约 51.7k）。
 *
 * @param {{tip?: string, turn?: string}} group collectGroupContext 的返回值
 * @returns {string}
 */
export function groupContextBody(group) {
  return [group.tip, group.turn].filter(Boolean).join('\n')
}

/** 呆毛版 在 prompt 中替换文本使用 e.sender 信息 */
function replacePromptForSenderMsg(e, systemMsg = "") {
  const getCurrentDate = () => {
    const date = new Date();
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  };
  const getCurrentTime = () => {
    const date = new Date();
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    return `${hours}:${minutes}`;
  };
  systemMsg = systemMsg.replace(/_sender_name_/igm, e.sender.card || e.sender.nickname)
  systemMsg = systemMsg.replace(/_sender_id_/igm, e.sender.user_id)
  systemMsg = systemMsg.replace(/_sender_gender_/igm, e.sender.sex)
  systemMsg = systemMsg.replace(/_sender_age_/igm, e.sender.age)
  systemMsg = systemMsg.replace(/_sender_area_/igm, e.sender.area)
  systemMsg = systemMsg.replace(/_sender_role_/igm, `${e.sender.role == "owner" ? '群主' : `${e.sender.role == "admin" ? '管理员' : ''}`}`)
  systemMsg = systemMsg.replace(/_sender_title_/igm, e.sender.title)
  systemMsg = systemMsg.replace(/_date_/igm, getCurrentDate())
  systemMsg = systemMsg.replace(/_time_/igm, getCurrentTime())
  systemMsg = systemMsg.replace(/_sender_groupid_/igm, e.group_id || e.sender.user_id)
  return systemMsg;
}

/**
 * 合并插件用系统提示词——**只合并稳定段**。
 *
 * 这里的追加项在同一会话里内容不变，是 prompt 缓存唯一能命中的那一段。当前时间与对话
 * 时间线每轮都变，必须走 `buildDynamicSystemSuffix()` 并排在所有稳定内容之后。
 */
export function mergeSystemPrompt(systemPrompt, e, cfg = {}) {
  // 呆毛版 在 prompt 中替换文本使用 e.sender 信息
  if (cfg.isReplacePromptForSenderMsg) {
    systemPrompt = replacePromptForSenderMsg(e, systemPrompt);
  }
  // 呆毛版 连接画图插件
  if (cfg.drawByJsonToPlugin) {
    systemPrompt += '\nIt is important that If I ask you to create a picture prompt or painting, please respond in English in a format suitable for Stable Diffusion. The prompt should include: {Character Description}, {Scene}, {Mood}, {Camera Angle}, {Lighting}, {Art Style}, {Architectural Style}. 其中角色使用词条形式，例如 `klee (genshin impact)`。 Return the message in JSON format like this:```json{"Tools": "Stable_Diffusion", "tags": "Your painting prompt in English", "msg": "Your role assistant content."}```'
  }
  // 呆毛版 CQ At 群友
  if (cfg.isProcessCQAtCode) {
    systemPrompt += "\n如果你想要At某个用户，请在回复中使用格式 [CQ:at,id=用户id号]，例如 [CQ:at,id=123456]。注意：使用At码后不要再重复写用户昵称，直接继续你的回复内容即可。"
  }
  // 已不可用
  if (cfg.enableChatSuno) {
    systemPrompt += '如果我要求你生成音乐或写歌，你需要回复适合Suno生成音乐的信息。请使用Verse、Chorus、Bridge、Outro和End等关键字对歌词进行分段，如[Verse 1]。音乐信息需要使用markdown包裹的JSON格式回复给我，结构为```json{"option": "Suno", "tags": "style", "title": "title of the song", "lyrics": "lyrics"}```。'
  }
  // E4 人设层情绪回应准则：固定文案、无时间无随机，进稳定段（同会话逐字节不变才吃得到缓存前缀）
  if (cfg.emotionGuidelineEnabled ?? true) {
    systemPrompt += `\n${EMOTION_GUIDELINE}`
  }
  // E3 隐藏情绪标签协议：同上；关闭时逐字节不追加
  if (cfg.emotionStateEnabled ?? true) {
    systemPrompt += `\n${EMOTION_PROMPT_HINT}`
  }
  return systemPrompt
}

/** 与 utils/common.js 的 formatDate 同实现；promptPlan 为纯模块，不拉入宿主依赖 */
function formatDate(date) {
  const pad = (num) => num.toString().padStart(2, '0') // 补0
  const year = date.getFullYear()
  const month = pad(date.getMonth() + 1)
  const day = pad(date.getDate())
  const hour = pad(date.getHours())
  const minute = pad(date.getMinutes())

  return `${year}年${month}月${day}日 ${hour}:${minute}`
}

/**
 * 动态段：当前时间与对话时间线。
 *
 * 这两样每轮都变，只能追加在所有稳定内容之后。原实现把它们并进 `mergeSystemPrompt()`，
 * 而调用方随后才拼插件清单——清单被挡在时间戳之后，永远进不了缓存前缀。按真实地图实测：
 * 稳定前缀只剩 basePrompt 的 17 tokens，远低于 OpenAI 的 1024 门槛，缓存命中因此恒为 0；
 * 把动态段挪到末尾后稳定前缀可达 1890 tokens。
 *
 * @param {object} [opt]
 * @param {number[]} [opt.replyTimestamps] 本轮引用到的时间戳
 * @returns {string}
 */
export function buildDynamicSystemSuffix (opt = {}, cfg = {}) {
  if (!cfg.getCurrentTime) return ''
  let suffix = `\nCurrent time: ${formatDate(new Date())}.`
  const timestamps = Array.isArray(opt.replyTimestamps) ? opt.replyTimestamps : []
  if (timestamps.length) {
    suffix += '\nConversation timeline:\n' + timestamps
      .map(ts => `- ${formatDate(new Date(ts))}`)
      .join('\n')
  }
  return suffix
}

/**
 * 四通道共用的稳定 system 段装配。
 *
 * 严格按「base → 插件追加 → [name] 替换 → 群记录快照」顺序：
 * 群友聊天的 `[name]` 字面量只受 stableBotName 影响、不被重复替换，群记录永远在最后。
 *
 * @param {{base: string, addition?: string, group?: object, defaultName: string}} plan
 * @returns {string}
 */
export function assembleStableSystem({ base, addition, group, defaultName }) {
  let system = base
  if (addition) {
    system += addition
  }
  if (group?.enabled) {
    system = system.replaceAll('[name]', group.stableBotName || defaultName)
  }
  if (group?.stable) {
    system += '\n' + group.stable
  }
  return system
}

/**
 * 四通道共用的 turnContext 装配：群环境正文 + 本轮触发说明 + 本通道动态段 + 当前时间/时间线。
 *
 * @param {{group: object, dynamic?: string, replyTimestamps?: number[], isGroup?: boolean, autoReply?: boolean, cfg?: object}} plan
 * @returns {string}
 */
export function assembleTurnContext({ group, dynamic, replyTimestamps, isGroup, autoReply, cfg = {} } = {}) {
  return wrapTurnContext(groupContextBody(group), [
    autoReply ? groupAutoReplyPrompt : '',
    dynamic,
    buildDynamicSystemSuffix({ replyTimestamps }, cfg)
  ], isGroup === undefined ? group?.isGroup : isGroup)
}
