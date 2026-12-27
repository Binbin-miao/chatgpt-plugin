/**
 * E3：通用情绪标签协议 + 跨轮氛围状态。
 *
 * 资源消耗（spec 第 3 节 R1/R4/R5/R7）：
 * - 状态只存 Redis：键 `CHATGPT:EMOTION_STATE:<scope>`，值是一个 JSON 小对象
 *   （`{"emotion":"开心","degree":0.8,"at":1767225600000}`，约 60 字节），TTL 默认 1800 秒；
 * - 进程内没有任何常驻 Map / 列表 / 定时器；模块顶层不碰 Redis，客户端由调用方注入；
 * - 每轮最多 1 次 get + 1 次 set，失败静默降级（返回 null / false），不阻断主对话。
 */

/** Redis 键前缀，scope 由调用方给出：`group:<gid>:<uid>` 或 `user:<uid>` */
export const EMOTION_STATE_PREFIX = 'CHATGPT:EMOTION_STATE'

/** 状态 TTL（秒）：与氛围行 30 分钟有效期一致，过期后键由 Redis 自动清除 */
export const EMOTION_STATE_TTL_SECONDS = 1800

/** 氛围行有效期（毫秒）：超过 30 分钟的上轮情绪视为过期，不再注入 */
export const EMOTION_AMBIANCE_MAX_AGE_MS = 30 * 60 * 1000

/** 情绪词长度上限：新协议标签里只认 1–12 个字符 */
const EMOTION_WORD_MAX = 12

/**
 * 新协议隐藏标签：`[emotion:开心]` / `[emotion:开心:0.8]`。
 *
 * 词只收「中英文/数字/下划线、且不以数字开头」的 1–12 字符，冒号兼容全角：
 * 这样 `[emotion:]`、`[emotion:开心:abc]`、超过 12 字的词都不会被当成标签，原样保留。
 */
const EMOTION_TAG_PATTERN = /\[\s*emotion\s*[:：]\s*([\u4e00-\u9fffA-Za-z][\u4e00-\u9fffA-Za-z0-9_]{0,11})(?:\s*[:：]\s*([0-9]+(?:\.[0-9]+)?))?\s*\]/g

/**
 * 旧 TTS 标签：`['happy',1.5]` / `[happy, 1.5]`。
 *
 * 与 apps/chat.js 原有正则同一形状（引号兼容中英文、逗号兼容全角与顿号、只认数字程度）；
 * `[1, 2]`、`[a, b]` 这类普通方括号内容不匹配，不会被误删。
 */
const LEGACY_TAG_PATTERN = /\[\s*['`’‘"]?([\u4e00-\u9fffA-Za-z][\u4e00-\u9fffA-Za-z0-9_]{0,11})['`’‘"]?\s*[,，、]\s*([0-9]+(?:\.[0-9]+)?)\s*\]/g

/**
 * 情绪标签指令。文案本体定义在 `model/promptPlan.js`（该模块是纯模块、不能 import，
 * 又要把它嵌进稳定 system 段），这里原样转出，全仓只留一份文案。
 */
export { EMOTION_PROMPT_HINT } from '../model/promptPlan.js'

/** 程度归一：非法值回退 1，并夹在 [0, 2]（TTS 常用 1.5，留余量但不让脏数据放大） */
function normalizeDegree (value) {
  if (value === undefined || value === null || value === '') return 1
  const num = Number(value)
  if (!Number.isFinite(num)) return 1
  return Math.min(2, Math.max(0, num))
}

/**
 * 从回复文本里剥出隐藏情绪标签。
 *
 * - 同时兼容新协议 `[emotion:开心]` / `[emotion:开心:0.8]` 与旧 TTS `['happy',1.5]`；
 * - **所有**匹配到的标签都从 `text` 里移除并 `trim()`；畸形/超长/非词表形状的方括号内容原样保留；
 * - 多个标签同时出现时，以位置最靠后的那个为 `emotion` / `degree`（提示词要求在回复末尾附加）；
 * - 新协议省略程度时 `degree` 视为 1。
 *
 * @param {string} text 模型原始回复
 * @returns {{text: string, emotion: (string|undefined), degree: (number|undefined), found: boolean}}
 */
export function extractEmotionTag (text) {
  const raw = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text))
  const matches = [...raw.matchAll(EMOTION_TAG_PATTERN), ...raw.matchAll(LEGACY_TAG_PATTERN)]
  if (!matches.length) {
    return { text: raw.trim(), emotion: undefined, degree: undefined, found: false }
  }
  // matchAll 返回的 index 是原串位置，按出现顺序取最后一个
  matches.sort((left, right) => left.index - right.index)
  const last = matches[matches.length - 1]
  const cleaned = raw
    .replace(EMOTION_TAG_PATTERN, '')
    .replace(LEGACY_TAG_PATTERN, '')
    // 标签被抽走后留下的水平空白收成一个空格，换行等其它字符不动
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
  return { text: cleaned, emotion: last[1], degree: normalizeDegree(last[2]), found: true }
}

/**
 * 生成上一轮氛围行（≤ 60 字中文）。
 *
 * @param {{emotion?: string, degree?: number, at?: number}} state 上一轮保存的情绪状态
 * @param {number} [now] 当前时间戳，测试可注入；缺省取 Date.now()
 * @returns {string} 空状态 / 缺 `at` / 超过 30 分钟一律返回空串
 */
export function buildAmbianceLine (state, now = Date.now()) {
  if (!state || typeof state !== 'object') return ''
  const emotion = typeof state.emotion === 'string' ? state.emotion.trim() : ''
  const at = Number(state.at)
  if (!emotion || !Number.isFinite(at)) return ''
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  if (nowMs - at > EMOTION_AMBIANCE_MAX_AGE_MS) return ''
  const word = emotion.slice(0, EMOTION_WORD_MAX)
  const hasDegree = state.degree !== undefined && state.degree !== null && state.degree !== '' && Number.isFinite(Number(state.degree))
  const degreePart = hasDegree ? `（程度 ${normalizeDegree(state.degree).toFixed(1)}）` : ''
  return `上一轮氛围：你当时情绪为「${word}」${degreePart}，回复时可自然延续但不要生硬提及。`
}

/**
 * 从会话事件推导情绪状态的 scope：群聊 `group:<gid>:<uid>`，私聊 `user:<uid>`。
 *
 * 纯字符串逻辑，不依赖 Yunzai 运行时，事件形状与 `e.isGroup / e.group_id / e.user_id` 对齐。
 *
 * @param {object} e 会话事件
 * @returns {string} 取不到用户时返回空串
 */
export function emotionStateScope (e) {
  const uid = String(e?.sender?.user_id ?? e?.user_id ?? '').trim()
  const gid = e?.isGroup ? String(e?.group_id ?? e?.group?.group_id ?? '').trim() : ''
  if (gid && uid) return `group:${gid}:${uid}`
  if (uid) return `user:${uid}`
  return ''
}

/**
 * 事件 → Redis 键 `CHATGPT:EMOTION_STATE:<scope>`。
 *
 * 也接受已经拼好的 scope 字符串或完整键（避免调用方二次拼前缀）；空输入返回空串。
 *
 * @param {object|string} e 会话事件 / scope / 完整键
 * @returns {string}
 */
export function formatEmotionStateKey (e) {
  const scope = typeof e === 'string' ? e.trim() : emotionStateScope(e)
  if (!scope) return ''
  return scope.startsWith(`${EMOTION_STATE_PREFIX}:`) ? scope : `${EMOTION_STATE_PREFIX}:${scope}`
}

/** 键归一：`saveEmotionState` / `loadEmotionState` 既收完整键也收裸 scope */
function normalizeStateKey (key) {
  return formatEmotionStateKey(key)
}

/**
 * 保存本轮情绪状态到 Redis（带 TTL）。失败静默，返回 false。
 *
 * @param {{set: Function}} redisClient Redis 客户端（调用方注入；测试用假实现）
 * @param {string} key 完整键、scope 或会话事件
 * @param {{emotion: string, degree?: number, at?: number}} state 情绪状态
 * @param {number} [ttlSec] TTL 秒，缺省 1800
 * @returns {Promise<boolean>}
 */
export async function saveEmotionState (redisClient, key, state, ttlSec = EMOTION_STATE_TTL_SECONDS) {
  const redisKey = normalizeStateKey(key)
  if (!redisKey || typeof redisClient?.set !== 'function') return false
  const emotion = typeof state?.emotion === 'string' ? state.emotion.trim().slice(0, EMOTION_WORD_MAX) : ''
  if (!emotion) return false
  const at = Number(state.at)
  const payload = {
    emotion,
    degree: normalizeDegree(state.degree),
    at: Number.isFinite(at) ? at : Date.now()
  }
  const ttl = Number.isFinite(Number(ttlSec)) && Number(ttlSec) > 0 ? Math.round(Number(ttlSec)) : EMOTION_STATE_TTL_SECONDS
  try {
    const result = await redisClient.set(redisKey, JSON.stringify(payload), { EX: ttl })
    return result !== null && result !== false && result !== undefined
  } catch {
    // Redis 异常不能阻断主对话，按「这轮没有历史情绪」继续
    return false
  }
}

/**
 * 读取上一轮情绪状态。不存在 / 脏数据 / Redis 异常一律返回 null。
 *
 * @param {{get: Function}} redisClient Redis 客户端（调用方注入）
 * @param {string} key 完整键、scope 或会话事件
 * @returns {Promise<{emotion: string, degree: number, at: number}|null>}
 */
export async function loadEmotionState (redisClient, key) {
  const redisKey = normalizeStateKey(key)
  if (!redisKey || typeof redisClient?.get !== 'function') return null
  try {
    const raw = await redisClient.get(redisKey)
    if (!raw) return null
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!parsed || typeof parsed !== 'object') return null
    const emotion = typeof parsed.emotion === 'string' ? parsed.emotion.trim().slice(0, EMOTION_WORD_MAX) : ''
    const at = Number(parsed.at)
    if (!emotion || !Number.isFinite(at)) return null
    return { emotion, degree: normalizeDegree(parsed.degree), at }
  } catch {
    return null
  }
}
