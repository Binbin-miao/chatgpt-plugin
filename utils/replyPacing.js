/**
 * E5：分段回复节奏（纯函数，确定性可测）。
 *
 * 只做计划，不做等待：返回每段发完后到下一段前的毫秒数，由调用方（apps/chat.js）自己
 * `sleep`。模块不读 Config、不建定时器、不留状态，单测直接加载。
 *
 * 规则：
 * - 段数超过 `maxSegments` 时，多出来的段按 `\n` 合并进最后一段，**不丢任何文字**；
 * - 短段快、长段稍慢：基准延迟在 `[minDelayMs, maxDelayMs]` 内按段长线性插值；
 * - 情绪系数见 `EMOTION_PACE_FACTOR`（快：excited/happy/angry，慢：sad/tired/shy），
 *   `intensity`（0..1）线性放大系数：0 时取半个情绪系数（方向仍生效），1 时取完整系数；
 * - 每条延迟先 clamp 到 `[minDelayMs, maxDelayMs]`，再保证总等待不超过 `maxTotalMs`：
 *   优先「每段压到下限 + 剩余额度按可压缩量分摊」（仍在 `[min, max]` 内）；
 *   连下限都容不下时总时长上限优先，按比例整体压缩（可低于 `minDelayMs`）；
 * - `delays[i]` 是第 i 段发完后到第 i+1 段前的等待；**最后一段的 delay 恒为 0**（后面没有段）。
 * - `rng` 仅用于 ±10% 抖动，缺省 `Math.random`；测试传固定函数即可完全确定。
 */

/** 情绪 → 节奏系数（<1 加速，>1 放慢）；中英文键都收，未命中按 1 处理 */
export const EMOTION_PACE_FACTOR = Object.freeze({
  excited: 0.7,
  兴奋: 0.7,
  happy: 0.8,
  开心: 0.8,
  angry: 0.85,
  生气: 0.85,
  愤怒: 0.85,
  shy: 1.15,
  害羞: 1.15,
  tired: 1.25,
  疲惫: 1.25,
  sad: 1.3,
  难过: 1.3,
  伤心: 1.3
})

/** 段长 → 基准延迟：≤ 6 字取 min，≥ 36 字取 max，中间线性插值 */
const SHORT_SEGMENT_CHARS = 6
const LONG_SEGMENT_CHARS = 36
/** 抖动幅度：±10% */
const JITTER_RATIO = 0.1
/** intensity 下限时的情绪强度：0 仍保留一半系数，避免「只传 emotion 不传 intensity」时完全不生效 */
const MIN_EMOTION_STRENGTH = 0.5

const clamp = (value, low, high) => Math.min(high, Math.max(low, value))
const clampUnit = value => clamp(Number.isFinite(Number(value)) ? Number(value) : 0.5, 0, 1)

/** 情绪与强度 → 生效系数；未命中情绪表返回 1 */
function effectiveEmotionFactor (emotion, intensityRatio) {
  const key = typeof emotion === 'string' ? emotion.trim().toLowerCase() : ''
  const base = EMOTION_PACE_FACTOR[key] ?? 1
  const strength = MIN_EMOTION_STRENGTH + (1 - MIN_EMOTION_STRENGTH) * intensityRatio
  return 1 + (base - 1) * strength
}

/**
 * 总等待超限时压到 `maxTotalMs` 以内。
 *
 * @param {number[]} delays 已 clamp 过的延迟（末段为 0）
 * @param {number} totalCap 总等待上限
 * @param {number} minDelayMs 单段下限
 * @returns {number[]}
 */
function fitTotal (delays, totalCap, minDelayMs) {
  const total = delays.reduce((sum, delay) => sum + delay, 0)
  if (total <= totalCap) return delays
  if (totalCap <= 0) return delays.map(() => 0)
  const active = delays.filter(delay => delay > 0).length
  if (active > 0 && minDelayMs * active <= totalCap) {
    // 上限还容得下每段下限：先全部回到下限，剩余额度按各段「可压缩量」比例分摊
    const flexible = delays.map(delay => Math.max(0, delay - minDelayMs))
    const flexibleTotal = flexible.reduce((sum, value) => sum + value, 0)
    if (flexibleTotal > 0) {
      const budget = totalCap - minDelayMs * active
      return delays.map((delay, index) => (delay > 0
        ? minDelayMs + Math.floor(flexible[index] * budget / flexibleTotal)
        : 0))
    }
  }
  // 连下限都容不下：总上限优先，按比例整体压缩（此时允许低于 minDelayMs）
  const ratio = totalCap / total
  return delays.map(delay => Math.floor(delay * ratio))
}

/**
 * 生成分段回复节奏计划。
 *
 * @param {string[]} segments 分段文本（空串/非字符串会被丢弃）
 * @param {object} [options]
 * @param {string} [options.emotion] 情绪词（英文或中文，见 EMOTION_PACE_FACTOR）
 * @param {number} [options.intensity=0] 情绪强度 0..1，线性放大情绪系数
 * @param {number} [options.minDelayMs=800] 单段延迟下限
 * @param {number} [options.maxDelayMs=3500] 单段延迟上限
 * @param {number} [options.maxTotalMs=9000] 总等待上限
 * @param {number} [options.maxSegments=6] 最大段数，超出合并到最后一段
 * @param {Function} [options.rng=Math.random] 抖动随机源，返回 [0, 1)
 * @returns {{segments: string[], delays: number[]}} 两者等长；末段 delay 恒为 0；空输入返回两个空数组
 */
export function planReplyPacing (segments, options = {}) {
  const {
    emotion,
    intensity = 0,
    minDelayMs = 800,
    maxDelayMs = 3500,
    maxTotalMs = 9000,
    maxSegments = 6,
    rng = Math.random
  } = options || {}

  const list = (Array.isArray(segments) ? segments : [segments])
    .filter(segment => typeof segment === 'string')
    .map(segment => segment.trim())
    .filter(Boolean)
  if (!list.length) return { segments: [], delays: [] }

  const limit = Math.max(1, Math.floor(Number.isFinite(Number(maxSegments)) ? Number(maxSegments) : 6))
  let planned = list
  if (list.length > limit) {
    planned = [...list.slice(0, limit - 1), list.slice(limit - 1).join('\n')]
  }

  const min = Math.max(0, Number.isFinite(Number(minDelayMs)) ? Number(minDelayMs) : 800)
  const max = Math.max(min, Number.isFinite(Number(maxDelayMs)) ? Number(maxDelayMs) : 3500)
  const totalCap = Math.max(0, Number.isFinite(Number(maxTotalMs)) ? Number(maxTotalMs) : 9000)
  const intensityRatio = clampUnit(intensity)
  const emotionFactor = effectiveEmotionFactor(emotion, intensityRatio)
  const random = typeof rng === 'function' ? rng : Math.random
  const lastIndex = planned.length - 1

  const delays = planned.map((segment, index) => {
    if (index === lastIndex) return 0
    const length = [...segment].length
    const lengthRatio = clamp((length - SHORT_SEGMENT_CHARS) / (LONG_SEGMENT_CHARS - SHORT_SEGMENT_CHARS), 0, 1)
    const base = min + (max - min) * lengthRatio
    const jitter = 1 + (clampUnit(random()) * 2 - 1) * JITTER_RATIO
    return Math.round(clamp(base * emotionFactor * jitter, min, max))
  })

  return { segments: planned, delays: fitTotal(delays, totalCap, min) }
}

/**
 * 取一个发送分组里的纯文本（分组由 convertSentenceToArray 生成，元素可能是字符串或 at/图片等 segment 对象）。
 * 只用于计算节奏长度；发送时仍使用原始分组，segment 对象不能被丢弃或拼成文本。
 *
 * @param {string|Array<string|object>} group
 * @returns {string}
 */
export function groupPlainText (group) {
  if (Array.isArray(group)) return group.filter(item => typeof item === 'string').join('')
  return String(group ?? '')
}

/**
 * 为原始发送分组计算每段发完后的等待毫秒数（与分组下标一一对应，长度恒等于 groups.length）。
 *
 * 与 planReplyPacing 的区别：这里不返回/不替换发送文本，只对每组的纯文本排节奏；
 * 纯 segment 分组（纯文本为空）不参与节奏计算，其 delay 为 0，但仍会被原样发送。
 * 末组 delay 恒为 0；空输入返回空数组。
 *
 * @param {Array<string|Array<string|object>>} groups 发送分组（原样来自 convertSentenceToArray）
 * @param {object} [options] 同 planReplyPacing 的 emotion/intensity/minDelayMs/maxDelayMs/maxTotalMs/rng
 * @returns {number[]} 与 groups 等长的延迟数组
 */
export function planGroupDelays (groups, options = {}) {
  const list = Array.isArray(groups) ? groups : [groups]
  const delays = new Array(list.length).fill(0)
  if (list.length === 0) return delays
  const texts = list.map(groupPlainText)
  const plannedInput = texts.filter(text => text.trim())
  if (plannedInput.length === 0) return delays
  // maxSegments 取非空文本组数，避免合并尾段导致 plan 与原始分组错位
  const plan = planReplyPacing(texts, { ...options, maxSegments: plannedInput.length })
  let planIndex = 0
  for (let i = 0; i < texts.length; i++) {
    if (!texts[i].trim()) continue
    delays[i] = plan.delays[planIndex] ?? 0
    planIndex++
  }
  return delays
}
