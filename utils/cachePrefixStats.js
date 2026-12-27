/**
 * X1 缓存前缀观测：按稳定前缀短哈希聚合上游 prompt cache 的读取/写入与命中率。
 *
 * - 默认关闭（`Config.cachePrefixStatsEnabled` 未开启时所有记录调用立即 return，不算哈希、不写状态）。
 * - 状态只在进程内存：最多 200 条聚合键（超出淘汰最旧），每条 TTL 6 小时（记录/查询时按序懒淘汰）。
 * - 只存 token 计数与短哈希，不落盘、不写 Redis、不保存 system/tools/会话 ID 原文。
 * - 记录调用内部 try/catch 吞错，不抛异常、不影响请求返回。
 */

import { createHash } from 'node:crypto'
import { Config } from './config.js'

export const CACHE_PREFIX_STATS_MAX_KEYS = 200
export const CACHE_PREFIX_STATS_TTL_MS = 6 * 60 * 60 * 1000

const HASH_HEX_LENGTH = 16
const MAX_MODEL_LENGTH = 80
const MAX_PREFIX_HASH_LENGTH = 64
const TOP_PREFIX_LIMIT = 5
const BY_MODEL_LIMIT = 10

/**
 * 聚合键 -> { model, prefixHash, count, read, write, input, output, lastAt }
 * Map 插入顺序即 lastAt 升序（每次命中先 delete 再 set 移到队尾），用于 O(过期数) TTL 清理与最旧淘汰。
 * 上限 200 条 × 约 200B ≈ 40KB 常驻。
 */
const stats = new Map()

/**
 * 是否开启缓存前缀统计（默认关闭，避免无谓的哈希计算与内存累计）。
 * @returns {boolean}
 */
export function isCachePrefixStatsEnabled () {
  try {
    return Config?.cachePrefixStatsEnabled === true
  } catch {
    return false
  }
}

/**
 * 从 system 字段提取纯文本：支持字符串、Anthropic 文本块数组、Gemini { parts: [{ text }] }。
 * @param {unknown} system
 * @returns {string}
 */
function extractSystemText (system) {
  if (!system) return ''
  if (typeof system === 'string') return system
  if (Array.isArray(system)) {
    return system.map(extractSystemText).filter(Boolean).join('\n')
  }
  if (typeof system === 'object') {
    if (Array.isArray(system.parts)) return extractSystemText(system.parts)
    if (typeof system.text === 'string') return system.text
    if (typeof system.content === 'string') return system.content
  }
  return ''
}

/**
 * tools 序列化为稳定文本；空数组/缺失视为无 tools，序列化失败（如循环引用）按无 tools 处理。
 * @param {unknown} tools
 * @returns {string}
 */
function stringifyTools (tools) {
  if (tools == null) return ''
  if (Array.isArray(tools) && tools.length === 0) return ''
  try {
    return JSON.stringify(tools) || ''
  } catch {
    return ''
  }
}

/**
 * 计算请求稳定前缀的短哈希（sha256 前 16 hex）。
 * 只应传入「同一会话重复请求时不变的字段」：model、system、tools；不要把本轮消息/时间戳传进来。
 * 取不到 system 与 tools 时退化为仅 model，并标记 prefixKnown:false（不参与命中率聚合）。
 * 任何异常都吞掉并返回空哈希，调用方无感知。
 *
 * @param {{ model?: string, system?: unknown, tools?: unknown }} [input]
 * @returns {{ prefixHash: string, prefixKnown: boolean }}
 */
export function computeCachePrefixHash ({ model, system, tools } = {}) {
  try {
    const modelName = String(model ?? '').trim()
    const systemText = extractSystemText(system)
    const toolsText = stringifyTools(tools)
    const prefixKnown = Boolean(systemText || toolsText)
    const hash = createHash('sha256')
    hash.update(modelName)
    hash.update('\n--system--\n')
    hash.update(systemText)
    hash.update('\n--tools--\n')
    hash.update(toolsText)
    return {
      prefixHash: hash.digest('hex').slice(0, HASH_HEX_LENGTH),
      prefixKnown
    }
  } catch {
    return { prefixHash: '', prefixKnown: false }
  }
}

function shortHash (text) {
  return createHash('sha256').update(String(text)).digest('hex').slice(0, HASH_HEX_LENGTH)
}

function toTokenCount (value) {
  const num = Number(value)
  return Number.isFinite(num) && num > 0 ? num : 0
}

/**
 * 命中率 = read / (read + write + fresh)，其中 input 为总输入 token（含缓存读写），
 * fresh = max(input - read - write, 0)；上游给的数不自洽时退化为 read / (read + write)。
 */
function calcHitRate (read, write, input) {
  const total = input >= read + write ? input : read + write
  return total > 0 ? Math.min(read / total, 1) : 0
}

/** 按 lastAt 升序清理队首过期项（顺序由 record 的 delete+set 维持） */
function purgeExpired (now) {
  for (const [key, entry] of stats) {
    if (now - entry.lastAt < CACHE_PREFIX_STATS_TTL_MS) break
    stats.delete(key)
  }
}

/**
 * 记录一次请求的缓存用量样本。
 * 关闭开关 / prefixKnown === false / 无有效 prefixHash 时直接返回 false，不累计。
 *
 * @param {{
 *   prefixHash?: string,
 *   model?: string,
 *   read?: number,
 *   write?: number,
 *   input?: number,
 *   output?: number,
 *   sessionKey?: string,
 *   prefixKnown?: boolean
 * }} sample
 * @param {number} [nowMs] 仅测试注入的当前时间
 * @returns {boolean} 是否已累计
 */
export function recordCachePrefixSample (sample = {}, nowMs = Date.now()) {
  try {
    if (!isCachePrefixStatsEnabled()) return false
    if (!sample || typeof sample !== 'object') return false
    const { prefixHash, model, read, write, input, output, sessionKey, prefixKnown } = sample
    if (prefixKnown === false) return false
    const hash = typeof prefixHash === 'string' ? prefixHash.trim().slice(0, MAX_PREFIX_HASH_LENGTH) : ''
    if (!hash) return false
    const modelName = (String(model ?? '').trim() || 'unknown').slice(0, MAX_MODEL_LENGTH)
    const sessionText = typeof sessionKey === 'string' ? sessionKey.trim() : ''
    // 会话键以短哈希入 Map，避免把原始会话 ID 留在统计里；无会话键时按前缀哈希聚合
    const key = `${sessionText ? `s:${shortHash(sessionText)}` : `p:${hash}`}|${modelName}`
    const now = Number.isFinite(nowMs) ? nowMs : Date.now()
    purgeExpired(now)
    const readTokens = toTokenCount(read)
    const writeTokens = toTokenCount(write)
    const inputTokens = toTokenCount(input)
    const outputTokens = toTokenCount(output)
    const existing = stats.get(key)
    if (existing) {
      // 移到队尾，保持 Map 顺序 = lastAt 升序
      stats.delete(key)
      existing.prefixHash = hash
      existing.count += 1
      existing.read += readTokens
      existing.write += writeTokens
      existing.input += inputTokens
      existing.output += outputTokens
      existing.lastAt = now
      stats.set(key, existing)
      return true
    }
    stats.set(key, {
      model: modelName,
      prefixHash: hash,
      count: 1,
      read: readTokens,
      write: writeTokens,
      input: inputTokens,
      output: outputTokens,
      lastAt: now
    })
    while (stats.size > CACHE_PREFIX_STATS_MAX_KEYS) {
      const oldestKey = stats.keys().next().value
      if (oldestKey === undefined) break
      stats.delete(oldestKey)
    }
    return true
  } catch {
    return false
  }
}

function emptyBucket () {
  return { count: 0, read: 0, write: 0, input: 0, output: 0, lastAt: 0 }
}

function addToBucket (bucket, entry) {
  bucket.count += entry.count
  bucket.read += entry.read
  bucket.write += entry.write
  bucket.input += entry.input
  bucket.output += entry.output
  if (entry.lastAt > bucket.lastAt) bucket.lastAt = entry.lastAt
}

function finalizeBucket (idKey, id, bucket) {
  return {
    [idKey]: id,
    count: bucket.count,
    read: bucket.read,
    write: bucket.write,
    input: bucket.input,
    output: bucket.output,
    hitRate: calcHitRate(bucket.read, bucket.write, bucket.input),
    lastAt: bucket.lastAt
  }
}

/**
 * 读取当前进程内的聚合汇总（查询前顺带清理过期项）。
 * @param {number} [nowMs] 仅测试注入的当前时间
 * @returns {{
 *   count: number, read: number, write: number, input: number, output: number,
 *   hitRate: number, lastAt: number, keys: number,
 *   byModel: Array<object>, topPrefixes: Array<object>
 * }}
 */
export function getCachePrefixStats (nowMs = Date.now()) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now()
  purgeExpired(now)
  const total = emptyBucket()
  const byModel = new Map()
  const byPrefix = new Map()
  for (const entry of stats.values()) {
    addToBucket(total, entry)
    let modelBucket = byModel.get(entry.model)
    if (!modelBucket) {
      modelBucket = emptyBucket()
      byModel.set(entry.model, modelBucket)
    }
    addToBucket(modelBucket, entry)
    let prefixBucket = byPrefix.get(entry.prefixHash)
    if (!prefixBucket) {
      prefixBucket = emptyBucket()
      byPrefix.set(entry.prefixHash, prefixBucket)
    }
    addToBucket(prefixBucket, entry)
  }
  const models = [...byModel.entries()]
    .map(([model, bucket]) => finalizeBucket('model', model, bucket))
    .sort((a, b) => b.count - a.count || b.input - a.input || a.model.localeCompare(b.model))
    .slice(0, BY_MODEL_LIMIT)
  const topPrefixes = [...byPrefix.entries()]
    .map(([prefixHash, bucket]) => finalizeBucket('prefixHash', prefixHash, bucket))
    .sort((a, b) => b.count - a.count || b.read - a.read || a.prefixHash.localeCompare(b.prefixHash))
    .slice(0, TOP_PREFIX_LIMIT)
  return {
    count: total.count,
    read: total.read,
    write: total.write,
    input: total.input,
    output: total.output,
    hitRate: calcHitRate(total.read, total.write, total.input),
    lastAt: total.lastAt,
    keys: stats.size,
    byModel: models,
    topPrefixes
  }
}

/**
 * 格式化为简短中文文本，供指令/日志展示。
 * @param {number} [nowMs]
 * @returns {string}
 */
export function formatCachePrefixStats (nowMs = Date.now()) {
  const summary = getCachePrefixStats(nowMs)
  if (!summary.count) {
    return '[缓存前缀统计] 暂无样本（需开启 cachePrefixStatsEnabled）'
  }
  const percent = rate => `${(rate * 100).toFixed(1)}%`
  const parts = [
    `样本 ${summary.count} 次`,
    `全局命中率 ${percent(summary.hitRate)}`,
    `读取 ${summary.read} / 写入 ${summary.write} / 输入 ${summary.input}`,
    `前缀键 ${summary.keys}/${CACHE_PREFIX_STATS_MAX_KEYS}`
  ]
  const models = summary.byModel
    .slice(0, 3)
    .map(item => `${item.model} ${item.count}次/${percent(item.hitRate)}`)
    .join('，')
  if (models) parts.push(`模型：${models}`)
  const prefixes = summary.topPrefixes
    .slice(0, 3)
    .map(item => `${item.prefixHash} ${item.count}次/${percent(item.hitRate)}`)
    .join('，')
  if (prefixes) parts.push(`前缀Top：${prefixes}`)
  return `[缓存前缀统计] ${parts.join(' | ')}`
}

/**
 * 清空进程内统计（测试/排障用）。
 */
export function resetCachePrefixStats () {
  stats.clear()
}
