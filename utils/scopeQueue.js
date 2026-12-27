/**
 * G9 工具循环期间新消息排队（纯内存有界队列，无定时器）
 *
 * 资源与上限（R1/R2）：
 * - 每 scope 最多 maxPerScope 条（默认 5），满则丢弃最旧一条并在返回值里标记 dropped；
 * - 全局最多 maxScopes 个 scope（默认 200），超限先清过期再淘汰最旧 scope（按创建时间）；
 * - 每条消息 TTL ttlMs（默认 300s，需覆盖一轮长任务/工作代理的耗时，避免排队消息在等待中过期）；
 * - 正文入库前压成单行并截断到 maxTextLen（默认 800 字符），不保留原始全文副本；
 * - 另存 messageId 与 isMaster 两个短字段：前者用于回复引用正确消息，后者用于按真实发送者恢复主人身份
 *   （合并多条时由调用方按「是否全部为主人」决定，避免非主人消息混入后获得工作代理权限）。
 * - 最坏内存：200 × 5 × 800 字符（UTF-16 约 1.6KB）≈ 1.6MB + 对象开销，属偏上界，
 *   实际群聊量远低于此；如需更低可调小 maxScopes / maxPerScope / maxTextLen。
 */

const DEFAULT_MAX_PER_SCOPE = 5
const DEFAULT_MAX_SCOPES = 200
const DEFAULT_TTL_MS = 300000
const DEFAULT_MAX_TEXT_LEN = 800
const DEFAULT_MERGE_MAX_CHARS = 1200

function toInt(value, fallback, min) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.floor(n))
}

/** 压成单行（控制字符与空白归一）并截断 */
function cleanLine(value, maxLen) {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (maxLen <= 0) return ''
  return text.length > maxLen ? text.slice(0, maxLen) : text
}

/**
 * 合并排队消息为按行的 `昵称：正文`（同正文去重，总长 ≤ maxChars）
 *
 * @param {Array<{text?: string, nickname?: string, userId?: string}>} items
 * @param {{ maxChars?: number }} [options]
 * @returns {string}
 */
export function mergeQueuedMessages(items, { maxChars = DEFAULT_MERGE_MAX_CHARS } = {}) {
  const cap = Number.isFinite(Number(maxChars)) ? Math.max(0, Math.floor(Number(maxChars))) : DEFAULT_MERGE_MAX_CHARS
  if (!Array.isArray(items) || cap === 0) return ''
  const seen = new Set()
  const lines = []
  let used = 0
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue
    const text = cleanLine(raw.text, Number.MAX_SAFE_INTEGER)
    if (!text) continue
    const dedupeKey = text.toLowerCase()
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    const name = cleanLine(raw.nickname, 40) || cleanLine(raw.userId, 40)
    const line = name ? `${name}：${text}` : text
    const sep = lines.length > 0 ? 1 : 0
    const remaining = cap - used - sep
    if (remaining <= 0) break
    if (line.length > remaining) {
      if (remaining <= 1) break
      lines.push(`${line.slice(0, remaining - 1)}…`)
      break
    }
    lines.push(line)
    used += sep + line.length
  }
  return lines.join('\n')
}

/**
 * 创建有界消息队列（纯内存，无定时器）
 *
 * @param {Object} [options]
 * @param {number} [options.maxPerScope]
 * @param {number} [options.maxScopes]
 * @param {number} [options.ttlMs]
 * @param {number} [options.maxTextLen]
 * @param {() => number} [options.now]
 */
export function createScopeQueue({
  maxPerScope = DEFAULT_MAX_PER_SCOPE,
  maxScopes = DEFAULT_MAX_SCOPES,
  ttlMs = DEFAULT_TTL_MS,
  maxTextLen = DEFAULT_MAX_TEXT_LEN,
  now = () => Date.now()
} = {}) {
  const perScopeLimit = toInt(maxPerScope, DEFAULT_MAX_PER_SCOPE, 1)
  const scopeLimit = toInt(maxScopes, DEFAULT_MAX_SCOPES, 1)
  const ttl = toInt(ttlMs, DEFAULT_TTL_MS, 0)
  const textLimit = toInt(maxTextLen, DEFAULT_MAX_TEXT_LEN, 0)
  const nowFn = typeof now === 'function' ? now : () => Date.now()

  /** scope -> { createdAt: number, items: Array<{text,userId,nickname,at}> } */
  const scopes = new Map()

  const isExpired = (item, current) => current - item.at >= ttl

  function pruneScope(scopeKey, current) {
    const entry = scopes.get(scopeKey)
    if (!entry) return null
    entry.items = entry.items.filter(item => !isExpired(item, current))
    if (entry.items.length === 0) {
      scopes.delete(scopeKey)
      return null
    }
    return entry
  }

  function pruneExpired(current) {
    for (const scopeKey of [...scopes.keys()]) pruneScope(scopeKey, current)
  }

  function evictOldestScope() {
    let oldestKey
    let oldestAt = Infinity
    let found = false
    for (const [key, entry] of scopes) {
      if (!found || entry.createdAt < oldestAt) {
        found = true
        oldestAt = entry.createdAt
        oldestKey = key
      }
    }
    if (found) scopes.delete(oldestKey)
  }

  /**
   * 入队一条消息
   *
   * @param {string|number} scope 队列作用域（如会话键 / 群号）
   * @param {{ text?: string, userId?: string|number, nickname?: string, at?: number, messageId?: string|number, isMaster?: boolean }} payload
   * @returns {{ accepted: boolean, dropped: boolean }} dropped=true 表示因每 scope 上限丢弃了最旧一条
   */
  function enqueue(scope, { text, userId, nickname, at, messageId, isMaster } = {}) {
    const current = nowFn()
    const scopeKey = String(scope ?? '')
    const content = cleanLine(text, textLimit)
    if (!content) return { accepted: false, dropped: false }

    let entry = pruneScope(scopeKey, current)
    if (!entry) {
      if (scopes.size >= scopeLimit) {
        pruneExpired(current)
        while (scopes.size >= scopeLimit) evictOldestScope()
      }
      entry = { createdAt: current, items: [] }
      scopes.set(scopeKey, entry)
    }

    let dropped = false
    while (entry.items.length >= perScopeLimit) {
      entry.items.shift()
      dropped = true
    }
    const atMs = Number.isFinite(Number(at)) ? Number(at) : current
    const item = {
      text: content,
      userId: userId == null ? '' : String(userId),
      nickname: nickname == null ? '' : String(nickname),
      at: atMs
    }
    // 可选字段只在有值时写入，保持旧调用/旧测试的 drain 结构不变
    if (messageId !== undefined && messageId !== null && String(messageId) !== '') item.messageId = String(messageId)
    if (isMaster === true) item.isMaster = true
    entry.items.push(item)
    return { accepted: true, dropped }
  }

  /**
   * 取出并清空该 scope 的未过期消息（按时间升序）
   *
   * @param {string|number} scope
   * @returns {Array<{text: string, userId: string, nickname: string, at: number}>}
   */
  function drain(scope) {
    const scopeKey = String(scope ?? '')
    const entry = scopes.get(scopeKey)
    if (!entry) return []
    scopes.delete(scopeKey)
    const current = nowFn()
    return entry.items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => !isExpired(item, current))
      .sort((a, b) => a.item.at - b.item.at || a.index - b.index)
      .map(({ item }) => ({ ...item }))
  }

  /** 清空指定 scope；不传 scope 时清空全部 */
  function clear(scope) {
    if (scope === undefined) {
      scopes.clear()
      return
    }
    scopes.delete(String(scope ?? ''))
  }

  /** 当前缓冲的消息总数（懒清理前；不含已过期但尚未被清理的条目） */
  function size() {
    let total = 0
    for (const entry of scopes.values()) total += entry.items.length
    return total
  }

  return { enqueue, drain, clear, size }
}
