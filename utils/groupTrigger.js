/**
 * G6 群触发收紧（纯判定 / 别名表，无状态、无定时器）
 *
 * 目标：群里消息「@了别人」且没有叫 bot 名字时，收紧模式（strict）下不直接触发回复。
 * 兼容的 @ 形态：
 * - e.at（单值或数组）、e.message 段 `{ type: 'at', qq/id/user_id }`；
 * - e.raw_message / e.msg 里的 CQ 码 `[CQ:at,qq=xxx]`。
 *
 * @all 处理说明：`qq=all` 不算「@了别人」（hasAtOtherMarker 返回 false），
 * 避免群里 @全体 时把正常接话误判为「只 @ 了别人」而收紧拦截。
 * 若同时既 @all 又 @了具体他人，仍按 @了别人处理。
 */

const MAX_ALIASES = 10
const CQ_AT_RE = /\[CQ:at,qq=([^,\]\s]+)/gi

/** 别名入参统一成数组；字符串按常见分隔符拆开 */
function toAliasList(aliases) {
  if (Array.isArray(aliases)) return aliases
  if (typeof aliases === 'string') return aliases.split(/[,，、\n]/)
  return []
}

/** 判断某个 @ 目标是否是「非 bot 的别人」（all 不算） */
function isOtherAtTarget(value, selfId) {
  const target = String(value ?? '').trim()
  if (!target) return false
  if (target.toLowerCase() === 'all') return false
  if (selfId && target === selfId) return false
  return true
}

/** 文本里是否含指向 selfId 的 CQ at 码 */
function cqAtIncludesSelf(text, selfId) {
  if (typeof text !== 'string' || !selfId || !text.includes('[CQ:at')) return false
  for (const match of text.matchAll(CQ_AT_RE)) {
    if (String(match[1] ?? '').trim() === selfId) return true
  }
  return false
}

/** 消息是否 @ 了机器人本人（标志位 / e.at / message 段 / CQ 码） */
function hasBotAt(e, selfId) {
  if (e.atme || e.atBot) return true
  const at = e.at
  if (Array.isArray(at)) {
    if (selfId && at.some(item => String(item ?? '').trim() === selfId)) return true
  } else if (selfId && String(at ?? '').trim() === selfId) {
    return true
  }
  const segments = Array.isArray(e.message) ? e.message : []
  for (const seg of segments) {
    if (!seg || seg.type !== 'at') continue
    const id = String(seg.qq ?? seg.id ?? seg.user_id ?? seg.uin ?? '').trim()
    if (selfId && id === selfId) return true
  }
  return cqAtIncludesSelf(e.raw_message, selfId) || cqAtIncludesSelf(e.msg, selfId)
}

/**
 * 归一化 bot 别名表：去空、去重（按小写比较、原样保留首个写法）、上限 10 个；
 * 主名优先并入（即使 aliases 已满 10 个也先占位）。
 *
 * @param {{ botName?: string, aliases?: string[]|string }} [input]
 * @returns {string[]}
 */
export function normalizeBotAliases({ botName, aliases } = {}) {
  const result = []
  const seen = new Set()
  const add = value => {
    if (result.length >= MAX_ALIASES) return
    const trimmed = String(value ?? '').trim()
    if (!trimmed) return
    const key = trimmed.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    result.push(trimmed)
  }
  add(botName)
  for (const alias of toAliasList(aliases)) add(alias)
  return result
}

/**
 * 正文是否喊到任一别名（alias 去前导 @、trim 后长度 ≥ 1，忽略大小写）
 *
 * @param {string} text
 * @param {string[]|string} aliases
 * @returns {boolean}
 */
export function isCalledByName(text, aliases) {
  const content = String(text ?? '')
  if (!content) return false
  const lowered = content.toLowerCase()
  for (const raw of toAliasList(aliases)) {
    const alias = String(raw ?? '').trim().replace(/^[@＠]+/, '').trim()
    if (!alias) continue
    if (lowered.includes(alias.toLowerCase())) return true
  }
  return false
}

/**
 * 消息是否 @ 了至少一个非 bot 的人（@all 不计）
 *
 * @param {Object} e 消息事件
 * @param {string|number} [selfId] 机器人 QQ（缺失时回退 e.self_id / e.bot.uin）
 * @returns {boolean}
 */
export function hasAtOtherMarker(e, selfId) {
  if (!e || typeof e !== 'object') return false
  const self = String(selfId ?? e.self_id ?? e.bot?.uin ?? '').trim()
  const at = e.at
  if (Array.isArray(at)) {
    if (at.some(item => isOtherAtTarget(item, self))) return true
  } else if (isOtherAtTarget(at, self)) {
    return true
  }
  const segments = Array.isArray(e.message) ? e.message : []
  for (const seg of segments) {
    if (!seg || seg.type !== 'at') continue
    const id = seg.qq ?? seg.id ?? seg.user_id ?? seg.uin
    if (isOtherAtTarget(id, self)) return true
  }
  for (const source of [e.raw_message, e.msg]) {
    if (typeof source !== 'string' || !source.includes('[CQ:at')) continue
    for (const match of source.matchAll(CQ_AT_RE)) {
      if (isOtherAtTarget(match[1], self)) return true
    }
  }
  return false
}

/**
 * 收紧判定：strict 开启、@了别人、且没有 @bot / 喊到别名（含 bot 主名）时返回 true
 *
 * @param {Object} e 消息事件
 * @param {{ botName?: string, aliases?: string[]|string, strict?: boolean }} [options]
 * @returns {boolean}
 */
export function shouldStrictBlockReply(e, { botName, aliases, strict } = {}) {
  if (!strict || !e || typeof e !== 'object') return false
  const self = String(e.self_id ?? e.bot?.uin ?? '').trim()
  if (hasBotAt(e, self)) return false
  const aliasList = normalizeBotAliases({ botName, aliases })
  const text = String(e.msg ?? '')
  if (isCalledByName(text, aliasList) || isCalledByName(e.raw_message, aliasList)) return false
  // 正文/别名包含 bot 名或 @bot 已在上面排除；剩下只有「@了别人且未叫 bot」才收紧
  return hasAtOtherMarker(e, self)
}
