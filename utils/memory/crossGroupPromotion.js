/**
 * M7 跨群复现自动升级（纯函数，不做全库扫描、不做 IO）
 *
 * 输入 rows 已经是由调用方按「某用户授权数据」查询出来的 `user_group` 记忆行；
 * 同一条事实在 ≥2 个不同群都出现时才算跨群复现，可建议升级为 `user` 作用域。
 * 写入默认 dryRun：只有显式 `apply: true` 且调用方提供 `write(candidate)` 时才落库，
 * 具体写哪个 store、用什么接口由集成处决定（本模块不依赖 store 实现）。
 *
 * 资源：无模块级状态、无缓存、无定时器；所有结果都是入参的短数组拷贝。
 */

const MAX_FIELD_CHARS = 160
const MAX_TEXT_CHARS = 200
const PREVIEW_MAX_ITEMS = 5
const PREVIEW_MAX_CHARS = 400

/** 归一化键/值：小写、去空白与常见标点、截断（不改变语义，只用于分组比较） */
function normalizeToken(value) {
  if (value === undefined || value === null) return ''
  return String(value)
    .replace(/[\s，。,.、！!？?；;：:"'“”‘’（）()【】\[\]《》<>~-]/g, '')
    .toLowerCase()
    .slice(0, MAX_FIELD_CHARS)
}

/** 单行文本：控制字符折成空格、压空白、截断 */
function oneLine(value, maxChars) {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  return Array.from(text).slice(0, maxChars).join('')
}

function toUnit(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.min(1, Math.max(0, n))
}

function toMinGroups(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 2
  // 跨群语义要求至少 2 个群；显式传 1 或更小按 2 处理
  return Math.max(2, Math.floor(n))
}

/**
 * 找出跨群复现的事实候选。
 *
 * @param {Array<{groupId: string, scope: string, userId?: string, factKey: string, factValue: string, text?: string, kind?: string, confidence?: number, importance?: number}>} rows
 * @param {{ minGroups?: number }} [options]
 * @returns {Array<{factKey: string, factValue: string, text: string, kind: string, evidenceGroups: string[], confidence: number, importance: number, suggestedScope: 'user'}>}
 */
export function findCrossGroupPromotionCandidates(rows, { minGroups = 2 } = {}) {
  const list = Array.isArray(rows) ? rows : []
  const threshold = toMinGroups(minGroups)
  /** key -> 聚合中的候选；Map 插入顺序保证结果按首次出现排序 */
  const groups = new Map()

  for (const row of list) {
    if (!row || typeof row !== 'object') continue
    if (row.scope !== 'user_group') continue
    const groupId = String(row.groupId ?? '').trim()
    const nk = normalizeToken(row.factKey)
    const nv = normalizeToken(row.factValue)
    if (!groupId || !nk || !nv) continue

    const dedupeKey = `${nk}\u0000${nv}`
    let entry = groups.get(dedupeKey)
    if (!entry) {
      entry = {
        factKey: String(row.factKey ?? '').trim(),
        factValue: String(row.factValue ?? '').trim(),
        text: '',
        kind: '',
        groups: [],
        groupSet: new Set(),
        confidence: 0,
        importance: 0,
      }
      groups.set(dedupeKey, entry)
    }
    if (!entry.groupSet.has(groupId)) {
      entry.groupSet.add(groupId)
      entry.groups.push(groupId)
    }
    if (!entry.text) {
      const text = oneLine(row.text, MAX_TEXT_CHARS)
      if (text) entry.text = text
    }
    if (!entry.kind) {
      const kind = oneLine(row.kind, 20)
      if (kind) entry.kind = kind
    }
    entry.confidence = Math.max(entry.confidence, toUnit(row.confidence))
    entry.importance = Math.max(entry.importance, toUnit(row.importance))
  }

  const candidates = []
  for (const entry of groups.values()) {
    if (entry.groups.length < threshold) continue
    candidates.push({
      factKey: entry.factKey,
      factValue: entry.factValue,
      text: entry.text,
      kind: entry.kind || 'preference',
      evidenceGroups: entry.groups.slice(),
      confidence: entry.confidence,
      importance: entry.importance,
      suggestedScope: 'user',
    })
  }
  return candidates
}

/**
 * 生成中文短预览（≤5 条、总长 ≤400 字）；空候选返回空串。
 * @param {Array<Object>} candidates
 * @returns {string}
 */
export function formatPromotionPreview(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return ''
  const header = '【跨群复现候选（同一条记忆出现在多个群，可升级为跨群个人记忆）】'
  if (header.length > PREVIEW_MAX_CHARS) return ''
  const lines = []
  let total = header.length
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue
    if (lines.length >= PREVIEW_MAX_ITEMS) break
    const groups = Array.isArray(candidate.evidenceGroups) ? candidate.evidenceGroups.length : 0
    const detail = candidate.text || (candidate.factKey || candidate.factValue ? `${candidate.factKey ?? ''}：${candidate.factValue ?? ''}` : '')
    const label = oneLine(detail, 80)
    if (!label) continue
    const line = `- ${label}（${groups} 个群）`
    if (total + 1 + line.length > PREVIEW_MAX_CHARS) continue
    lines.push(line)
    total += 1 + line.length
  }
  if (lines.length === 0) return ''
  return [header, ...lines].join('\n')
}

/**
 * 应用升级候选。默认 dryRun（不写，只回传候选）；显式 `apply: true` 且传入 `write` 时逐条写入。
 * 每条候选（按归一化键+值去重）最多写一次；写入抛错或返回 `{ ok: false }` 计入 failed，不向外抛。
 *
 * @param {Array<Object>} candidates
 * @param {{ apply?: boolean, write?: (candidate: Object, ctx: { store?: Object }) => Promise<any>|any, store?: Object }} [options]
 * @returns {Promise<{written: number, failed: number, candidates: Array<Object>}>}
 */
export async function applyCrossGroupPromotions(candidates, { apply = false, write, store } = {}) {
  const list = Array.isArray(candidates) ? candidates.slice() : []
  if (apply !== true || typeof write !== 'function') {
    return { written: 0, failed: 0, candidates: list }
  }
  let written = 0
  let failed = 0
  const seen = new Set()
  for (const candidate of list) {
    if (!candidate || typeof candidate !== 'object') continue
    const dedupeKey = `${normalizeToken(candidate.factKey)}\u0000${normalizeToken(candidate.factValue)}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    try {
      const result = await write(candidate, { store })
      if (result && result.ok === false) failed++
      else written++
    } catch {
      failed++
    }
  }
  return { written, failed, candidates: list }
}
