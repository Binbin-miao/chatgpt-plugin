/**
 * 群记录快照的紧凑文本格式（G1）——纯函数，不依赖 Yunzai 运行时，单测可直接加载。
 *
 * 一行一条群记录：`[HH:mm] 昵称(角色): 正文 ⟵回复 昵称 / @昵称 #消息ID`。
 * 相对旧格式（`【昵称】(qq：…, … years old, 群头衔：…, gender: …, time：…, messageId: …) 说：…`）
 * 只留「谁、什么时候、说了什么、在回复谁 / 艾特谁」，低价值字段（地区/年龄/性别/头衔/QQ 号）
 * 全部去掉：一是省 token，二是群记录整段进 system，白带的字段直接决定缓存断点与请求体积。
 *
 * 约束：
 * - 只改文本格式，不参与快照冻结/重建判定（见 `utils/groupSnapshot.js`）；
 * - 一条记录最多占一行（正文里的换行压成空格），`R2`：长文本先截断再拼接；
 * - 角色/身份只在首次出现或变化时标一次（bot 优先，其次主人/管理员），不是每条都带。
 */

/** 群上下文块内的文本统一转义：谁都能改的群名片/正文不能把 `</group_context>` 提前闭合 */
export function sanitizeContextText(value) {
  return (typeof value === 'string' ? value : '').replaceAll('</group_context>', '')
}

const MAX_NAME_CHARS = 24
const MAX_BODY_CHARS = 400
const CQ_RE = /\[CQ:([A-Za-z_]+)([^\]]*)\]/g
const ROLE_LABEL = { owner: 'owner', admin: 'admin' }

/** `[CQ:at,qq=123,name=三]` 的属性表；属性值里的逗号由 OneBot 转义成 `&#44;`，不用再拆 */
function parseCqAttrs(attrText) {
  const attrs = {}
  for (const pair of String(attrText || '').split(',')) {
    const index = pair.indexOf('=')
    if (index > 0) attrs[pair.slice(0, index)] = pair.slice(index + 1)
  }
  return attrs
}

/**
 * 把一条记录拆成「正文 + 回复目标 id + 被 @ 的 id」。
 *
 * CQ 码只留关系：reply / at 拿去换昵称，其余（image、face、file…）压成 `[image]` 这类占位符，
 * 参数一律不进 prompt——文件路径、URL 参数既是噪声也可能带出本机信息。
 */
function parseMessage(chat, raw) {
  const replyIds = []
  const atIds = []
  let text = ''
  let cursor = 0
  CQ_RE.lastIndex = 0
  let match
  while ((match = CQ_RE.exec(raw)) !== null) {
    text += raw.slice(cursor, match.index)
    cursor = match.index + match[0].length
    const type = match[1]
    const attrs = parseCqAttrs(match[2])
    if (type === 'reply' && attrs.id) replyIds.push(attrs.id)
    else if (type === 'at' && attrs.qq) atIds.push(attrs.qq)
    else text += `[${type}]`
  }
  text += raw.slice(cursor)
  // raw_message 缺失时退回 segment 数组：adapter 只给 message 的情况不该整条丢关系
  if (!raw && Array.isArray(chat?.message)) {
    for (const segment of chat.message) {
      const data = segment?.data || segment || {}
      if (segment?.type === 'reply' && data.id) replyIds.push(data.id)
      else if (segment?.type === 'at' && data.qq) atIds.push(data.qq)
      else if (segment?.type === 'text') text += String(data.text || '')
      else if (segment?.type) text += `[${String(segment.type).slice(0, 16)}]`
    }
  }
  return { text, replyIds, atIds }
}

function clockOf(time) {
  const seconds = Number(time)
  if (!Number.isFinite(seconds) || seconds <= 0) return '--:--'
  const date = new Date(seconds * 1000)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function displayNameOf(sender) {
  const userId = sender?.user_id == null ? '' : String(sender.user_id).slice(0, 32)
  const raw = String(sender?.card || sender?.nickname || userId || '群友')
  const name = sanitizeContextText(raw).replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_CHARS)
  return { name: name || '群友', userId }
}

function clipBody(text) {
  const flat = sanitizeContextText(text).replace(/\s+/g, ' ').trim()
  return flat.length > MAX_BODY_CHARS ? `${flat.slice(0, MAX_BODY_CHARS - 1)}…` : flat
}

function roleOf(name, botName, role) {
  if (botName && name === botName) return 'bot'
  return ROLE_LABEL[role] || ''
}

/**
 * 把群信息与群记录渲染成 system 里那段稳定文本。chats 为空时只给群名/群号/群名片。
 *
 * @param {{groupName: string, groupId: string|number, botName?: string, chats?: Array<object>}} input
 * @returns {string}
 */
export function formatGroupSnapshotText({ groupName, groupId, botName, chats }) {
  let text = `\nthe group name is ${groupName}, group id is ${groupId}。`
  if (botName) text += `Your nickname is ${sanitizeContextText(botName)} in the group,`
  const list = Array.isArray(chats) ? chats : []
  // 一条记录都没拉到时不能只留引导句：模型会看到一个没有下文的「这是群记录」。
  // 群名、群号、群名片本机就有，不依赖拉取，一律照给。
  if (!list.length) return text

  // 第一遍建昵称表：回复目标按 message_id 反查、@ 按 user_id 反查，都要先知道全窗口有谁
  const nameOfMessageId = new Map()
  const nameOfUserId = new Map()
  const senders = list.map(chat => {
    const sender = chat?.sender || {}
    const display = displayNameOf(sender)
    if (display.userId && !nameOfUserId.has(display.userId)) nameOfUserId.set(display.userId, display.name)
    if (chat?.message_id != null && chat.message_id !== '') nameOfMessageId.set(String(chat.message_id), display.name)
    return display
  })
  const bot = sanitizeContextText(botName || '')
  // 同一个昵称只在角色首次出现或变化时标一次，避免每条都重复「(群主)」
  const roleSeen = new Map()
  const lines = []
  list.forEach((chat, index) => {
    const sender = chat?.sender || {}
    // 历史条目由各 adapter 的接口返回，字段并不总是齐全（NapCat 是必填，别家未必）：
    // 直接 startsWith 会抛错，整段群历史被 catch 丢弃，日志只剩「获取群聊聊天记录失败」。
    const rawMessage = typeof chat?.raw_message === 'string' ? chat.raw_message : ''
    if (rawMessage.startsWith('建议的回复')) {
      // 建议的回复太容易污染设定导致对话太固定跑偏了
      return
    }
    const { name } = senders[index]
    const role = roleOf(name, bot, sender.role)
    let roleTag = ''
    if (role && roleSeen.get(name) !== role) roleTag = `(${role})`
    roleSeen.set(name, role)

    const { text: bodyText, replyIds, atIds } = parseMessage(chat, rawMessage)
    const relations = []
    for (const id of replyIds) {
      const target = nameOfMessageId.get(String(id))
      relations.push(`⟵回复 ${target || `#${String(id).slice(0, 32)}`}`)
    }
    for (const qq of atIds) {
      const key = String(qq)
      relations.push(key === 'all' ? '@全体成员' : `@${nameOfUserId.get(key) || key.slice(0, 20)}`)
    }
    // 消息 id 只留短形态且放行尾：群管/回复类工具要用它，去掉等于把「撤回哪条」这类能力也砍了
    const idSuffix = chat?.message_id == null || chat?.message_id === '' ? '' : ` #${String(chat.message_id).slice(0, 32)}`
    // 正文为空的条目（纯图片/纯 @）会多出一个空格，压成单空格避免噪声
    const relationSuffix = relations.length ? ` ${relations.join(' / ')}` : ''
    const body = clipBody(bodyText)
    lines.push(`[${clockOf(chat?.time)}] ${name}${roleTag}: ${body}${relationSuffix}${idSuffix}`.replace(/ {2,}/g, ' ').trimEnd())
  })

  text += 'There is the conversation history in the group, you must chat according to the conversation history context"'
  if (lines.length) {
    text += '\n格式：[HH:mm] 昵称(角色): 正文 ⟵回复 昵称 / @昵称 #消息ID；角色只在首次出现或变化时标注。'
    text += '\n' + lines.join('\n')
  }
  return text
}
