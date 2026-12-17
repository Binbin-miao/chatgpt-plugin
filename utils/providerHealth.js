import { createHash } from 'node:crypto'

/**
 * 「疑似上下文超限」的关键字表。
 *
 * 各家措辞互不相同，还会在句式里塞自己的上限数字，只能做小写子串匹配。
 * 新增一家只改这张表——业务代码里不许再另写 `includes('context_length_exceeded')`。
 */
export const CONTEXT_OVERFLOW_KEYWORDS = [
  'context_length_exceeded',
  'context length exceeded',
  'maximum context length',
  'exceeds the maximum number of tokens',
  'prompt is too long',
  'exceed context limit'
]

/** 是否疑似上下文超限（决定「不参与回退重试」与「先裁后清」两条策略） */
export function isContextOverflowError(error) {
  const message = String(error?.message ?? '').toLowerCase()
  return Boolean(message) && CONTEXT_OVERFLOW_KEYWORDS.some(keyword => message.includes(keyword))
}

function errorStatusOf(err) {
  for (const value of [err?.statusCode, err?.status, err?.response?.status]) {
    const code = Number(value)
    if (Number.isFinite(code) && code >= 100 && code <= 599) return code
  }
  return 0
}

/** Retry-After（秒）：支持标准 Headers 与普通对象，也接受错误对象上直接挂的秒数 */
export function retryAfterSecondsOf(err) {
  const headers = err?.response?.headers ?? err?.headers
  let raw
  if (headers && typeof headers.get === 'function') raw = headers.get('retry-after')
  else if (headers && typeof headers === 'object') raw = headers['retry-after'] ?? headers['Retry-After']
  if (raw == null) raw = err?.retryAfterSeconds ?? err?.retryAfter
  if (raw == null || raw === '') return 0
  const seconds = Number(raw)
  if (Number.isFinite(seconds)) return Math.max(0, seconds)
  const at = Date.parse(String(raw))
  return Number.isFinite(at) ? Math.max(0, (at - Date.now()) / 1000) : 0
}

const MESSAGE_RULES = [
  ['rate_limit', /\b429\b|rate[\s_-]?limit|too many requests/i],
  ['auth', /\b40[13]\b|unauthori[sz]ed|forbidden|invalid[ _-]?api[ _-]?key|authentication_error|permission_error/i],
  ['server', /\b5\d\d\b|internal server error|bad gateway|service unavailable|gateway timeout|overloaded/i],
  ['network', /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|ECONNABORTED)\b|socket hang up|fetch failed|network error|networkerror|timed? out|timeout/i],
  ['bad_request', /\b40[04]\b|\b422\b|bad request|invalid_request_error/i]
]
const NETWORK_CODES = ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'ECONNABORTED']

/**
 * 错误分类：优先 HTTP 状态码（statusCode / status / response.status），没有再看报文关键字。
 * 超限必须先于 400 判定——它同样是 400 文案，却必须「直接抛、不回退」。
 * @returns {'overflow'|'auth'|'bad_request'|'rate_limit'|'server'|'network'|'aborted'|'unknown'}
 */
export function classifyError(err) {
  if (isContextOverflowError(err)) return 'overflow'
  if (!err) return 'unknown'
  if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return 'aborted'
  const status = errorStatusOf(err)
  if (status === 429) return 'rate_limit'
  if (status === 401 || status === 403) return 'auth'
  if (status >= 400 && status < 500) return 'bad_request'
  if (status >= 500 && status < 600) return 'server'
  const message = String(err.message ?? '')
  for (const [kind, pattern] of MESSAGE_RULES) {
    if (pattern.test(message)) return kind
  }
  if (NETWORK_CODES.includes(String(err.code ?? '').toUpperCase())) return 'network'
  return 'unknown'
}

/** 冷却键：type:id:baseUrl；缺省字段一律空串，绝不能带随机值 */
export function cooldownKeyOf(row = {}) {
  const type = String(row?.type || '')
  const field = { api: 'openAiBaseUrl', responses: 'responsesApiBaseUrl', claude: 'claudeApiBaseUrl', gemini: 'geminiBaseUrl' }[type]
  const baseUrl = String((field && row?.[field]) || row?.apiBaseUrl || row?.openAiBaseUrl || row?.baseUrl || '')
  return `${type}:${String(row?.id || '')}:${baseUrl}`
}

const MAX_HEALTH_ENTRIES = 512
const RATE_LIMIT_MIN_MS = 60 * 1000
const RATE_LIMIT_MAX_MS = 10 * 60 * 1000
const SERVER_BASE_MS = 30 * 1000
const SERVER_MAX_MS = 5 * 60 * 1000
const healthState = new Map()

/**
 * 记录一次失败并返回冷却截止时间戳；只有 rate_limit / server / network 会进入冷却，
 * 其它类型（auth / bad_request / unknown 等）不冷却、也不清空已有状态。
 * 连续失败（冷却未到期前再次失败）指数退避：30s → 60s → 120s → 240s → 上限 5 分钟。
 */
export function markFailure(key, kind, retryAfterSeconds, now = Date.now()) {
  const id = String(key ?? '')
  if (!id) return 0
  if (!['rate_limit', 'server', 'network'].includes(kind)) return 0
  const previous = healthState.get(id)
  const failures = previous && previous.until > now ? previous.failures + 1 : 1
  let cooldownMs
  if (kind === 'rate_limit') {
    const retry = Number(retryAfterSeconds)
    const seconds = Number.isFinite(retry) && retry > 0 ? Math.max(60, retry) : 60
    cooldownMs = Math.min(RATE_LIMIT_MAX_MS, seconds * 1000)
  } else {
    cooldownMs = Math.min(SERVER_MAX_MS, SERVER_BASE_MS * 2 ** Math.min(failures - 1, 8))
  }
  const until = now + cooldownMs
  healthState.delete(id)
  healthState.set(id, { until, failures, kind })
  while (healthState.size > MAX_HEALTH_ENTRIES) healthState.delete(healthState.keys().next().value)
  return until
}

export function isCooling(key, now = Date.now()) {
  const entry = healthState.get(String(key ?? ''))
  return Boolean(entry && entry.until > now)
}

/** 成功清零：同时清掉连续失败计数与冷却 */
export function noteSuccess(key) {
  healthState.delete(String(key ?? ''))
}

/** 仅用于测试/诊断：当前健康记录条数（上限 512） */
export function providerHealthSize() {
  return healthState.size
}

/** 仅用于测试隔离 */
export function resetProviderHealth() {
  healthState.clear()
}

/** 分隔符沿用仓库既有口径：英文逗号、中文逗号、英文分号 */
export function splitProviderKeys(raw) {
  return String(raw ?? '').split(/[,，;]/).map(key => key.trim()).filter(Boolean)
}

function hashScope(text) {
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

let fallbackCursor = 0

/** 按 scope 稳定映射到候选下标；scope 缺失时轮转退化 */
export function stickyIndexOf(candidates, scope) {
  const list = Array.isArray(candidates) ? candidates : []
  if (list.length === 0) return -1
  const text = scope == null ? '' : String(scope).trim()
  if (text) return hashScope(text) % list.length
  return (fallbackCursor++) % list.length
}

/** 纯函数：同一 scope 永远返回同一候选，候选为空返回 undefined */
export function chooseSticky(candidates, scope) {
  const index = stickyIndexOf(candidates, scope)
  return index < 0 ? undefined : candidates[index]
}

function keyFingerprint(key) {
  return createHash('sha256').update(String(key)).digest('hex').slice(0, 12)
}

function keyHealthId(healthPrefix, key) {
  return `${healthPrefix}:key:${keyFingerprint(key)}`
}

/**
 * 会话粘性选 key：同 scope 优先同一把；粘住的那把在冷却中时顺延到下一把，
 * 全部冷却时仍返回粘住的那把（至少发一次，不因冷却彻底断流）。
 */
export function selectStickyKey(rawOrList, scope, healthPrefix = '') {
  const keys = Array.isArray(rawOrList) ? rawOrList.filter(Boolean) : splitProviderKeys(rawOrList)
  if (keys.length === 0) return ''
  const start = stickyIndexOf(keys, scope)
  if (!healthPrefix) return keys[start]
  for (let step = 0; step < keys.length; step += 1) {
    const key = keys[(start + step) % keys.length]
    if (!isCooling(keyHealthId(healthPrefix, key))) return key
  }
  return keys[start]
}

export function markKeyFailure(healthPrefix, key, kind, retryAfterSeconds, now = Date.now()) {
  if (!healthPrefix || !key) return 0
  return markFailure(keyHealthId(healthPrefix, key), kind, retryAfterSeconds, now)
}

export function noteKeySuccess(healthPrefix, key) {
  if (!healthPrefix || !key) return
  noteSuccess(keyHealthId(healthPrefix, key))
}
