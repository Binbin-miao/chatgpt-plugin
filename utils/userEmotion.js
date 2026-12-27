/**
 * E7：用户侧情绪识别（纯规则词表，启发式、无 LLM、无 IO、无状态）。
 *
 * 资源消耗：无（不建缓存、不建定时器、不联网）。单次调用只对 ≤ 1000 字的文本做
 * 67 个词的子串命中与 4 个正则计数，耗时可忽略。
 *
 * 明确是启发式：只给模型一个「对方可能有点情绪」的弱提示，结果不落盘、不代表事实。
 */

/** 参与判定的最大文本长度：超长文本只取前 1000 字，避免长消息上做无谓扫描 */
export const USER_EMOTION_MAX_TEXT_LENGTH = 1000

/** 生成提示的强度门槛：低于该值视为噪声，不注入 */
export const USER_EMOTION_HINT_THRESHOLD = 0.35

/**
 * 情绪词表（共 67 词，≤ 100）。按「整词子串命中」计数，刻意避开易误伤的短词
 * （如「操」会命中「操作」、「靠」会命中「可靠」，都不收）。
 */
export const USER_EMOTION_LEXICON = Object.freeze({
  angry: Object.freeze([
    '生气', '气愤', '愤怒', '气死', '火大', '烦死', '烦人', '闭嘴', '有病', '神经病',
    '讨厌', '妈的', '卧槽', '废物', '受不了', '可恶', '滚开', '别烦'
  ]),
  sad: Object.freeze([
    '难过', '伤心', '痛苦', '委屈', '绝望', '失落', '孤独', '崩溃', '呜呜', '眼泪',
    '想哭', '大哭', '心累', '难受', '唉'
  ]),
  anxious: Object.freeze([
    '焦虑', '紧张', '害怕', '担心', '恐慌', '慌张', '急死', '着急', '来不及', '压力',
    '失眠', '恐惧', '催', '快点', '怎么办', '救命'
  ]),
  happy: Object.freeze([
    '开心', '高兴', '快乐', '哈哈', '嘻嘻', '嘿嘿', '太好了', '谢谢', '感谢', '喜欢',
    '幸福', '满足', '恭喜', '厉害', '好棒', '真棒', '爽', '耶'
  ])
})

/** 情绪 → 中文标签（提示文案用）；neutral 也登记，方便调用方统一查表 */
export const USER_EMOTION_LABELS = Object.freeze({
  angry: '生气',
  sad: '难过',
  anxious: '焦虑',
  happy: '开心',
  neutral: '中性'
})

/** 同分时的优先顺序：负面情绪优先于正面（宁可多共情，不要误判为开心） */
const CATEGORY_ORDER = Object.freeze(['angry', 'sad', 'anxious', 'happy'])

const clamp01 = value => Math.min(1, Math.max(0, value))

function countMatches (text, pattern) {
  const matched = text.match(pattern)
  return matched ? matched.length : 0
}

function countHits (text, words) {
  let hits = 0
  for (const word of words) {
    if (text.includes(word)) hits += 1
  }
  return hits
}

/**
 * 识别用户当前情绪（启发式规则）。
 *
 * 打分：每命中 1 个词起 0.5，多命中每词 +0.2；标点只调强度不单独成类
 * （感叹号推高生气/开心，问号与连续问号推高焦虑，省略号推高难过/焦虑）。
 *
 * @param {string} text 用户原话
 * @returns {{emotion: 'angry'|'sad'|'anxious'|'happy'|'neutral', intensity: number}} intensity ∈ [0, 1]
 */
export function detectUserEmotion (text) {
  const raw = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text))
  const sample = raw.slice(0, USER_EMOTION_MAX_TEXT_LENGTH)
  if (!sample.trim()) return { emotion: 'neutral', intensity: 0 }

  const exclamations = countMatches(sample, /[!！]/g)
  const questions = countMatches(sample, /[?？]/g)
  const repeatedPunct = /([!！?？])\1/.test(sample)
  const ellipsis = /…{2,}|\.{3,}/.test(sample)

  let best = { emotion: 'neutral', intensity: 0 }
  for (const category of CATEGORY_ORDER) {
    const hits = countHits(sample, USER_EMOTION_LEXICON[category])
    if (!hits) continue
    let boost = 0
    if (category === 'angry') boost += Math.min(exclamations, 3) * 0.08 + (repeatedPunct ? 0.05 : 0)
    if (category === 'happy') boost += Math.min(exclamations, 3) * 0.06
    if (category === 'anxious') boost += Math.min(questions, 3) * 0.08 + (repeatedPunct ? 0.05 : 0) + (ellipsis ? 0.03 : 0)
    if (category === 'sad') boost += ellipsis ? 0.08 : 0
    const intensity = Math.round(clamp01(0.3 + 0.2 * hits + boost) * 100) / 100
    if (intensity > best.intensity) best = { emotion: category, intensity }
  }
  return best
}

/**
 * 把识别结果转成给模型的一句弱提示；非中性且强度 ≥ 0.35 才返回，否则空串。
 *
 * @param {{emotion?: string, intensity?: number}} result detectUserEmotion 的返回值
 * @returns {string} ≤ 40 字
 */
export function formatUserEmotionHint (result) {
  if (!result || typeof result !== 'object') return ''
  const emotion = typeof result.emotion === 'string' ? result.emotion : ''
  const label = USER_EMOTION_LABELS[emotion]
  if (!label || emotion === 'neutral') return ''
  const intensity = Number(result.intensity)
  if (!Number.isFinite(intensity) || intensity < USER_EMOTION_HINT_THRESHOLD) return ''
  return `对方当前可能有些${label}（规则判断，仅供参考）。`
}
