/**
 * M9 语义/混合记忆检索（默认关闭，外部 embedding 可选）
 *
 * 资源说明（硬性约束 R1/R3/R5）：
 * - 默认关闭且未配置 baseUrl 时零请求、零缓存分配；
 * - 向量缓存为模块级 Map：按 sha256(model + text) 命中，硬上限 500 条（默认 300 条，
 *   text-embedding-3-small 1536 维 Float32Array ≈ 6KB/条，300 条约 1.8MB，500 条约 3MB）；
 *   TTL 24 小时，懒清理 + 超限淘汰最旧；无定时器/无模块顶层大对象；
 * - 开启后每轮对话会发起 embedding HTTP 调用（每批最多 32 条文本，单条截断 512 字，
 *   每批独立超时默认 8s），属于高外部调用功能；2G 内存/弱网部署建议保持关闭。
 */

import { createHash } from 'node:crypto'
import { Config } from '../config.js'
import { tokenize, relevanceScore } from './recall.js'

export const EMBEDDING_DEFAULT_MODEL = 'text-embedding-3-small'
export const EMBEDDING_CACHE_TTL_MS = 24 * 60 * 60 * 1000
export const EMBEDDING_CACHE_DEFAULT_MAX = 300
export const EMBEDDING_CACHE_HARD_MAX = 500
export const EMBEDDING_MAX_BATCH = 32
export const EMBEDDING_MAX_TEXT_CHARS = 512
export const EMBEDDING_DEFAULT_TIMEOUT_MS = 8000

/** key -> { vector: Float32Array, at: number }；懒清理，不做定时器 */
const embeddingCache = new Map()

/** 读取配置：选项优先于 Config；缺省/非法值回退安全默认 */
function readEmbeddingConfig(opts = {}) {
  const pick = (optKey, cfgKey) => {
    if (opts && opts[optKey] !== undefined) return opts[optKey]
    if (opts && opts[cfgKey] !== undefined) return opts[cfgKey]
    try {
      return Config?.[cfgKey]
    } catch {
      return undefined
    }
  }
  const rawEnabled = pick('enabled', 'memoryEmbeddingEnabled')
  const enabled = rawEnabled === true || rawEnabled === 'true'
  const baseUrl = String(pick('baseUrl', 'memoryEmbeddingBaseUrl') ?? '').trim().replace(/\/+$/, '')
  const apiKey = String(pick('apiKey', 'memoryEmbeddingApiKey') ?? '').trim()
  const rawModel = pick('model', 'memoryEmbeddingModel')
  const model = typeof rawModel === 'string' && rawModel.trim() ? rawModel.trim() : EMBEDDING_DEFAULT_MODEL
  const rawTimeout = Number(pick('timeoutMs', 'memoryEmbeddingTimeoutMs'))
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.min(60000, Math.trunc(rawTimeout))
    : EMBEDDING_DEFAULT_TIMEOUT_MS
  const rawCacheMax = Number(pick('cacheMax', 'memoryEmbeddingCacheMax'))
  const cacheMax = Number.isFinite(rawCacheMax) && rawCacheMax > 0
    ? Math.min(EMBEDDING_CACHE_HARD_MAX, Math.trunc(rawCacheMax))
    : EMBEDDING_CACHE_DEFAULT_MAX
  return { enabled, baseUrl, apiKey, model, timeoutMs, cacheMax }
}

function embeddingCacheKey(model, text) {
  return createHash('sha256').update(`${model}\u0000${text}`).digest('hex')
}

/** 懒清理过期项 + 按插入顺序淘汰最旧，保证缓存永不超过 max */
function pruneEmbeddingCache(now, max) {
  for (const [key, entry] of embeddingCache) {
    if (!entry || now - entry.at >= EMBEDDING_CACHE_TTL_MS) embeddingCache.delete(key)
  }
  while (embeddingCache.size > max) {
    const oldest = embeddingCache.keys().next().value
    if (oldest === undefined) break
    embeddingCache.delete(oldest)
  }
}

function storeEmbedding(key, vector, now, max) {
  if (embeddingCache.has(key)) embeddingCache.delete(key) // 刷新插入顺序
  embeddingCache.set(key, { vector, at: now })
  while (embeddingCache.size > max) {
    const oldest = embeddingCache.keys().next().value
    if (oldest === undefined) break
    embeddingCache.delete(oldest)
  }
}

/** 清空向量缓存（测试/配置切换用；正常运行时靠 TTL 与上限自动收敛） */
export function clearEmbeddingCache() {
  embeddingCache.clear()
}

/** 当前缓存条数（诊断/测试用，不暴露缓存内容） */
export function getEmbeddingCacheSize() {
  return embeddingCache.size
}

function toFloat32Vector(value) {
  if (!Array.isArray(value) || value.length === 0) return null
  const out = new Float32Array(value.length)
  for (let i = 0; i < value.length; i++) {
    const n = Number(value[i])
    if (!Number.isFinite(n)) return null
    out[i] = n
  }
  return out
}

/** 单批请求 OpenAI 兼容 /embeddings；任何失败返回 null（不抛） */
async function requestEmbeddingBatch(batch, cfg, fetchFn) {
  if (typeof fetchFn !== 'function') return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs)
  timer.unref?.()
  try {
    const headers = { 'Content-Type': 'application/json' }
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`
    const res = await fetchFn(`${cfg.baseUrl}/embeddings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: cfg.model, input: batch }),
      signal: controller.signal,
    })
    if (!res || res.ok === false || typeof res.json !== 'function') return null
    const json = await res.json()
    const data = json?.data
    if (!Array.isArray(data) || data.length !== batch.length) return null
    const ordered = new Array(batch.length)
    for (let i = 0; i < data.length; i++) {
      const item = data[i]
      const index = Number.isInteger(item?.index) ? item.index : i
      if (index < 0 || index >= batch.length || ordered[index] !== undefined) return null
      const vector = toFloat32Vector(item?.embedding)
      if (!vector) return null
      ordered[index] = vector
    }
    for (const vector of ordered) if (!vector) return null
    return ordered
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 批量取文本向量：仅开启且配置 baseUrl 时发请求；命中缓存免请求。
 * 任何失败返回 []（不抛），由调用方回退字面检索。
 * @param {Array<string>} texts 文本列表
 * @param {Object} [opts] { enabled, baseUrl, apiKey, model, timeoutMs, cacheMax, now, fetchImpl }
 * @returns {Promise<Array<Float32Array>>} 与输入等长的向量数组；失败/未启用为 []
 */
export async function embedTexts(texts, opts = {}) {
  try {
    if (!Array.isArray(texts) || texts.length === 0) return []
    const cfg = readEmbeddingConfig(opts)
    if (!cfg.enabled || !cfg.baseUrl) return []
    const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now()
    pruneEmbeddingCache(now, cfg.cacheMax)

    const inputs = texts.map(text => String(text ?? '').slice(0, EMBEDDING_MAX_TEXT_CHARS))
    const result = new Array(inputs.length)
    const missing = []
    for (let i = 0; i < inputs.length; i++) {
      const key = embeddingCacheKey(cfg.model, inputs[i])
      const hit = embeddingCache.get(key)
      if (hit && now - hit.at < EMBEDDING_CACHE_TTL_MS) {
        result[i] = hit.vector
        continue
      }
      if (hit) embeddingCache.delete(key)
      missing.push({ index: i, key, text: inputs[i] })
    }

    const fetchFn = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch
    for (let offset = 0; offset < missing.length; offset += EMBEDDING_MAX_BATCH) {
      const batch = missing.slice(offset, offset + EMBEDDING_MAX_BATCH)
      const vectors = await requestEmbeddingBatch(batch.map(item => item.text), cfg, fetchFn)
      if (!vectors) return []
      for (let i = 0; i < batch.length; i++) {
        result[batch[i].index] = vectors[i]
        storeEmbedding(batch[i].key, vectors[i], now, cfg.cacheMax)
      }
    }
    return result
  } catch {
    return []
  }
}

/**
 * 余弦相似度（纯函数）：长度不一致/空向量/零向量返回 0
 * @param {Array<number>|Float32Array} a
 * @param {Array<number>|Float32Array} b
 * @returns {number}
 */
export function cosineSimilarity(a, b) {
  if (!a || !b || typeof a.length !== 'number' || typeof b.length !== 'number') return 0
  if (a.length === 0 || a.length !== b.length) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
    const x = Number(a[i]) || 0
    const y = Number(b[i]) || 0
    dot += x * y
    normA += x * x
    normB += y * y
  }
  if (normA <= 0 || normB <= 0) return 0
  const sim = dot / Math.sqrt(normA * normB)
  return Number.isFinite(sim) ? sim : 0
}

/** 从数组/Map/普通对象中取某条记忆的分数；缺失返回 NaN */
function scoreAt(scores, index, memory) {
  if (scores === null || scores === undefined) return NaN
  const toNum = value => (value === null || value === undefined ? NaN : Number(value))
  if (Array.isArray(scores)) return toNum(scores[index])
  if (scores instanceof Map) {
    if (memory && scores.has(memory.id)) return toNum(scores.get(memory.id))
    return toNum(scores.get(index))
  }
  if (typeof scores === 'object' && memory && memory.id !== undefined
    && Object.prototype.hasOwnProperty.call(scores, memory.id)) {
    return toNum(scores[memory.id])
  }
  if (typeof scores === 'object' && Object.prototype.hasOwnProperty.call(scores, index)) {
    return toNum(scores[index])
  }
  return NaN
}

/**
 * 混合分排序：语义分按余弦 [-1,1] 归一到 [0,1] 后与字面分加权；
 * 语义分整体缺失时回退纯字面排序（稳定保留原始顺序），单条缺失时该条按字面分参与。
 * @param {Array<Object>} memories 候选记忆
 * @param {Array<number>|Map|Object} semanticScores 语义相似度（按索引/id）
 * @param {Array<number>|Map|Object} lexicalScores 字面相关度
 * @param {Object} [options] { semanticWeight = 0.6 }
 * @returns {Array<Object>} 排序后的记忆（新数组）
 */
export function rankHybrid(memories, semanticScores, lexicalScores, options = {}) {
  const list = Array.isArray(memories) ? memories : []
  const rawWeight = Number(options.semanticWeight)
  const weight = Number.isFinite(rawWeight) ? Math.max(0, Math.min(1, rawWeight)) : 0.6

  const rows = list.map((memory, index) => {
    const lexRaw = scoreAt(lexicalScores, index, memory)
    const lexical = Number.isFinite(lexRaw) ? Math.max(0, Math.min(1, lexRaw)) : 0
    const semRaw = scoreAt(semanticScores, index, memory)
    const hasSemantic = Number.isFinite(semRaw)
    const semantic = hasSemantic ? (Math.max(-1, Math.min(1, semRaw)) + 1) / 2 : null
    return { memory, index, lexical, hasSemantic, semantic }
  })
  const anySemantic = rows.some(row => row.hasSemantic)
  for (const row of rows) {
    row.score = anySemantic && row.hasSemantic
      ? weight * row.semantic + (1 - weight) * row.lexical
      : row.lexical
  }
  rows.sort((a, b) => b.score - a.score || a.index - b.index)
  return rows.map(row => row.memory)
}

/** 记忆转 embedding 输入文本（截断 ≤512 字） */
function memoryEmbeddingText(memory) {
  const m = memory || {}
  const tags = Array.isArray(m.tags) ? m.tags.join(' ') : ''
  return [m.factKey, m.factValue, m.text, tags]
    .filter(value => value !== undefined && value !== null && value !== '')
    .map(String)
    .join(' ')
}

/**
 * 混合召回的候选排序：先算字面分；启用 embedding 时取 query/候选向量并算相似度，
 * 返回 { ranked, semanticUsed, lexicalScores, semanticScores }。
 * 关闭/未配置/请求失败时 semanticUsed=false 并回退纯字面排序（不抛）。
 * @param {Array<Object>} memories 候选记忆
 * @param {string} query 当前问题
 * @param {Object} [options] { semanticWeight, enabled, baseUrl, fetchImpl, now, ... }（未传读取 Config）
 * @returns {Promise<{ranked: Array<Object>, semanticUsed: boolean, lexicalScores: Array<number>, semanticScores: Array<number>}>}
 */
export async function hybridRecallCandidates(memories, query, options = {}) {
  const list = Array.isArray(memories) ? memories : []
  const q = String(query ?? '')
  const tokens = tokenize(q)
  const lexicalScores = list.map(memory => relevanceScore(memory, tokens))
  const lexicalFallback = () => ({
    ranked: rankHybrid(list, [], lexicalScores, { semanticWeight: 0 }),
    semanticUsed: false,
    lexicalScores,
    semanticScores: [],
  })

  const cfg = readEmbeddingConfig(options)
  if (!cfg.enabled || !cfg.baseUrl || !q.trim() || list.length < 2) return lexicalFallback()

  try {
    const texts = list.map(memoryEmbeddingText)
    const vectors = await embedTexts([q, ...texts], {
      ...options,
      enabled: cfg.enabled,
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      model: cfg.model,
      timeoutMs: cfg.timeoutMs,
      cacheMax: cfg.cacheMax,
    })
    if (!Array.isArray(vectors) || vectors.length !== list.length + 1) return lexicalFallback()
    const queryVector = vectors[0]
    if (!queryVector) return lexicalFallback()
    const semanticScores = []
    for (let i = 0; i < list.length; i++) {
      const vector = vectors[i + 1]
      semanticScores.push(vector ? cosineSimilarity(queryVector, vector) : 0)
    }
    const semanticWeight = options.semanticWeight === undefined ? 0.6 : options.semanticWeight
    const ranked = rankHybrid(list, semanticScores, lexicalScores, { semanticWeight })
    return { ranked, semanticUsed: true, lexicalScores, semanticScores }
  } catch {
    return lexicalFallback()
  }
}
