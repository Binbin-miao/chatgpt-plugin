/**
 * G11 「等对方说完再判断」纯策略（groupReply 接线由 B4-I 完成）
 *
 * - `computeReplyWait`：在原有「最后一条活动后静默 quietMs」基础上，可选开启
 *   「同一人连续发言时再多等 waitForMoreMs」，并用 maxWaitMs 限制自首次活动起的总等待；
 *   waitForMoreMs ≤ 0 时与原逻辑逐值等价。
 * - `shouldMidWake`：Bot 刚说过话（60s 内）、对方在其后发了新消息（非 @ 软唤醒）、
 *   未达每分钟上限且当前没有正在处理时返回 true。
 *
 * 无状态、无定时器、无 IO；纯函数可测。
 */

const DEFAULT_QUIET_MS = 10000
const DEFAULT_MAX_WAIT_MS = 30000
/** Bot 最近发言的判定窗口：只在这个窗口内的新消息允许软唤醒 */
export const MID_WAKE_WINDOW_MS = 60000

function toTimestamp(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function toDuration(value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.floor(n))
}

function hasSender(value) {
  return value !== undefined && value !== null && String(value) !== ''
}

/**
 * 计算需要等待多久再判断（纯函数）。
 *
 * @param {Object} input
 * @param {number} [input.now] 当前时间（毫秒）
 * @param {number} [input.lastActivity] 最后一条群消息时间（毫秒）
 * @param {string|number} [input.lastSenderId] 最后一条消息发送者
 * @param {string|number} [input.recentSenderId] 上一条消息发送者（用于判断是否同人连续发言）
 * @param {number} [input.quietMs] 静默窗口，默认 10000
 * @param {number} [input.waitForMoreMs] 同人连续发言追加等待，默认 0（关闭，等价原逻辑）
 * @param {number} [input.maxWaitMs] 自首次活动起的总等待上限，默认 30000
 * @param {number} [input.firstActivityAt] 本轮首次活动时间（毫秒）；非法/缺失时以 lastActivity 为锚点
 * @returns {{ waitMs: number, reason: 'quiet'|'same-sender'|'max-wait' }}
 */
export function computeReplyWait({
  now,
  lastActivity,
  lastSenderId,
  recentSenderId,
  quietMs = DEFAULT_QUIET_MS,
  waitForMoreMs = 0,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  firstActivityAt,
} = {}) {
  const nowMs = toTimestamp(now)
  const lastMs = toTimestamp(lastActivity)
  const quiet = toDuration(quietMs, DEFAULT_QUIET_MS)
  const waitMore = toDuration(waitForMoreMs, 0)
  const maxWaitSetting = toDuration(maxWaitMs, DEFAULT_MAX_WAIT_MS)

  const baseWait = Math.max(0, Math.ceil(lastMs + quiet - nowMs))
  // 未开启追加等待：与原逻辑逐值等价
  if (waitMore <= 0) return { waitMs: baseWait, reason: 'quiet' }

  const firstRaw = Number(firstActivityAt)
  const firstAt = firstActivityAt !== undefined && firstActivityAt !== null && firstActivityAt !== '' && Number.isFinite(firstRaw)
    ? firstRaw
    : lastMs
  const maxRemaining = Math.max(0, Math.ceil(firstAt + maxWaitSetting - nowMs))
  const sameSender = hasSender(lastSenderId) && hasSender(recentSenderId) && String(lastSenderId) === String(recentSenderId)
  const desired = sameSender ? baseWait + waitMore : baseWait

  if (desired > maxRemaining) return { waitMs: maxRemaining, reason: 'max-wait' }
  if (sameSender) return { waitMs: desired, reason: 'same-sender' }
  return { waitMs: baseWait, reason: 'quiet' }
}

/**
 * 是否允许 mid-wake 软唤醒（Bot 发言后对方新消息、未 @、限额内、无正在处理）。
 *
 * @param {Object} input
 * @param {number} [input.botLastReplyAt] Bot 最近一次发言时间（毫秒）
 * @param {number} [input.now] 当前时间（毫秒）
 * @param {number} [input.memberMessageAt] 对方新消息时间（毫秒）
 * @param {boolean} [input.mentionedBot] 是否 @ 了 Bot（@ 走正常入口，不软唤醒）
 * @param {number} [input.limitPerMinute] 每分钟软唤醒上限，默认 1；≤0 表示禁用
 * @param {Array<number>} [input.recentMidWake] 最近软唤醒时间戳列表（由调用方保存，本函数只读计数）
 * @param {boolean} [input.busy] 是否正在处理上一条回复（可选，由调用方传入）
 * @returns {boolean}
 */
export function shouldMidWake({
  botLastReplyAt,
  now,
  memberMessageAt,
  mentionedBot = false,
  limitPerMinute = 1,
  recentMidWake = [],
  busy = false,
} = {}) {
  if (mentionedBot) return false
  if (busy) return false
  const nowMs = toTimestamp(now)
  const botAt = toTimestamp(botLastReplyAt)
  const memberAt = toTimestamp(memberMessageAt)
  if (botAt <= 0 || nowMs <= 0) return false
  const sinceBot = nowMs - botAt
  if (sinceBot < 0 || sinceBot > MID_WAKE_WINDOW_MS) return false
  // 必须是 Bot 发言之后、当前时间之前的新消息
  if (!(memberAt > botAt) || memberAt > nowMs) return false

  const limitRaw = Number(limitPerMinute)
  const limit = Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 1
  if (limit <= 0) return false
  let used = 0
  if (Array.isArray(recentMidWake)) {
    for (const item of recentMidWake) {
      const at = Number(item)
      if (!Number.isFinite(at)) continue
      const delta = nowMs - at
      if (delta >= 0 && delta < MID_WAKE_WINDOW_MS) used++
    }
  }
  if (used >= limit) return false
  return true
}
