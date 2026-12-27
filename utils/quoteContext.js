/**
 * G5 引用旧消息的时间与前后文格式化（纯函数，无状态、无定时器）
 *
 * 引用块沿用 utils/common.js 的 markdown 引用风格：
 *   > ##### [HH:mm] 昵称：
 *   > ---
 *   > 正文行...
 * 昵称可选时间前缀；没有昵称时只输出 `> 行`（与 common.js 一致）。
 * 所有输出都做长度上限（引用块默认 1200 字，前文正文默认截 120 字）。
 */

const DEFAULT_QUOTE_MAX_CHARS = 1200
const DEFAULT_PREV_MAX_CHARS = 120
const QUOTE_HEADER_PREFIX = '> ##### '

/** 单行化：控制字符与连续空白压成一个空格 */
function oneLine(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
}

function normalizeCap(value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.floor(n))
}

/** 截断并带省略号，结果长度 ≤ cap */
function truncateWithEllipsis(text, cap) {
  if (cap <= 0) return ''
  if (text.length <= cap) return text
  if (cap === 1) return '…'
  return `${text.slice(0, cap - 1)}…`
}

/**
 * 毫秒时间戳 → `[HH:mm]`（本地时区）；非法/缺失返回空串
 *
 * @param {number|string} sourceTimeMs
 * @returns {string}
 */
export function formatQuoteTime(sourceTimeMs) {
  const ms = Number(sourceTimeMs)
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return ''
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `[${hh}:${mm}]`
}

/**
 * 生成引用消息块（markdown 引用格式），总长 ≤ maxChars
 *
 * @param {{ senderNickname?: string, sourceTimeMs?: number, lines?: string[]|string }} input
 * @param {{ maxChars?: number }} [options]
 * @returns {string}
 */
export function formatQuotedMessage({ senderNickname, sourceTimeMs, lines } = {}, { maxChars = DEFAULT_QUOTE_MAX_CHARS } = {}) {
  const cap = normalizeCap(maxChars, DEFAULT_QUOTE_MAX_CHARS)
  if (cap === 0) return ''
  const raw = Array.isArray(lines) ? lines.join('\n') : (typeof lines === 'string' ? lines : '')
  const normalizedLines = raw.split(/\r?\n/).map(line => line.replace(/\s+$/, ''))
  while (normalizedLines.length > 0 && normalizedLines[normalizedLines.length - 1] === '') normalizedLines.pop()
  if (!normalizedLines.some(line => line.trim() !== '')) return ''

  const nickname = oneLine(senderNickname)
  let header = ''
  if (nickname) {
    const timeLabel = formatQuoteTime(sourceTimeMs)
    const title = timeLabel ? `${timeLabel} ${nickname}` : nickname
    header = `${QUOTE_HEADER_PREFIX}${title}：\n> ---\n`
    // 昵称过长放不下时退回无标题的纯引用行，保证不会超出上限
    if (header.length >= cap) header = ''
  }

  const outLines = []
  let bodyLen = 0
  for (const rawLine of normalizedLines) {
    const sep = outLines.length > 0 ? 1 : 0
    const remaining = cap - header.length - bodyLen - sep
    if (remaining < 3) break
    let line = `> ${rawLine}`
    if (line.length > remaining) line = `${line.slice(0, remaining - 1)}…`
    outLines.push(line)
    bodyLen += sep + line.length
  }
  if (outLines.length === 0) return ''
  return header + outLines.join('\n')
}

/**
 * 生成紧接上一条消息的简短上下文；正文为空返回空串
 * 输出：`（紧接的上一条：[HH:mm] 昵称：正文）`
 *
 * @param {{ senderNickname?: string, text?: string, atMs?: number }} input
 * @param {{ maxChars?: number }} [options] maxChars 仅约束正文长度
 * @returns {string}
 */
export function formatPreviousMessage({ senderNickname, text, atMs } = {}, { maxChars = DEFAULT_PREV_MAX_CHARS } = {}) {
  const cap = normalizeCap(maxChars, DEFAULT_PREV_MAX_CHARS)
  const body = oneLine(text)
  if (!body || cap === 0) return ''
  const truncated = truncateWithEllipsis(body, cap)
  const timeLabel = formatQuoteTime(atMs)
  const nickname = oneLine(senderNickname)
  let prefix = ''
  if (timeLabel) prefix += `${timeLabel} `
  if (nickname) prefix += `${nickname}：`
  return `（紧接的上一条：${prefix}${truncated}）`
}

/**
 * 组合入口：引用块 + 可选的前一条消息（先引用块，后前文，换行分隔）
 *
 * 调用方式：`formatQuoteContext({ quote: {...}, previous: {...} })`；
 * 也兼容把 quote 字段（senderNickname/sourceTimeMs/lines）直接平铺到第一层。
 * 没有前文时只输出引用块。
 *
 * @param {{ quote?: Object, previous?: Object, senderNickname?: string, sourceTimeMs?: number, lines?: string[]|string }} input
 * @param {{ maxChars?: number, prevMaxChars?: number }} [options]
 * @returns {string}
 */
export function formatQuoteContext({ quote, previous, ...rest } = {}, { maxChars = DEFAULT_QUOTE_MAX_CHARS, prevMaxChars = DEFAULT_PREV_MAX_CHARS } = {}) {
  const quoteInput = quote && typeof quote === 'object'
    ? quote
    : { senderNickname: rest.senderNickname, sourceTimeMs: rest.sourceTimeMs, lines: rest.lines }
  const quoteBlock = formatQuotedMessage(quoteInput, { maxChars })
  const prevBlock = previous && typeof previous === 'object'
    ? formatPreviousMessage(previous, { maxChars: prevMaxChars })
    : ''
  return [quoteBlock, prevBlock].filter(Boolean).join('\n')
}
