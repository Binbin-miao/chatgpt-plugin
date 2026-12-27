import assert from 'node:assert/strict'
import test, { afterEach, beforeEach } from 'node:test'
import { Config } from '../utils/config.js'
import {
  CACHE_PREFIX_STATS_MAX_KEYS,
  CACHE_PREFIX_STATS_TTL_MS,
  computeCachePrefixHash,
  formatCachePrefixStats,
  getCachePrefixStats,
  isCachePrefixStatsEnabled,
  recordCachePrefixSample,
  resetCachePrefixStats
} from '../utils/cachePrefixStats.js'

const rawConfig = Config.getConfig()

function enableStats () {
  rawConfig.cachePrefixStatsEnabled = true
}

beforeEach(() => {
  resetCachePrefixStats()
  delete rawConfig.cachePrefixStatsEnabled
})

afterEach(() => {
  delete rawConfig.cachePrefixStatsEnabled
  resetCachePrefixStats()
})

test('前缀哈希：同等稳定前缀（不同本轮消息）同哈希，换 system/tools/model 则不同', () => {
  const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }]
  const base = computeCachePrefixHash({ model: 'gpt-4o-mini', system: '稳定系统', tools })
  const same = computeCachePrefixHash({ model: 'gpt-4o-mini', system: '稳定系统', tools })
  assert.match(base.prefixHash, /^[0-9a-f]{16}$/)
  assert.equal(base.prefixHash, same.prefixHash)
  assert.equal(base.prefixKnown, true)
  // 只改本轮消息不会改变哈希：前缀只由调用方传入的稳定字段决定
  assert.notEqual(
    computeCachePrefixHash({ model: 'gpt-4o-mini', system: '另一段系统', tools }).prefixHash,
    base.prefixHash
  )
  assert.notEqual(
    computeCachePrefixHash({ model: 'gpt-4o-mini', system: '稳定系统', tools: [{ type: 'function', function: { name: 'search' } }] }).prefixHash,
    base.prefixHash
  )
  assert.notEqual(
    computeCachePrefixHash({ model: 'gpt-5', system: '稳定系统', tools }).prefixHash,
    base.prefixHash
  )
})

test('前缀哈希：兼容字符串/文本块/parts 结构，缺失 system 与 tools 时降级并标记 prefixKnown:false', () => {
  const plain = computeCachePrefixHash({ model: 'm', system: '同文', tools: [] })
  const blocks = computeCachePrefixHash({ model: 'm', system: [{ type: 'text', text: '同文' }] })
  const parts = computeCachePrefixHash({ model: 'm', system: { parts: [{ text: '同文' }] } })
  assert.equal(plain.prefixHash, blocks.prefixHash)
  assert.equal(plain.prefixHash, parts.prefixHash)
  assert.equal(plain.prefixKnown, true)

  const fallback = computeCachePrefixHash({ model: 'm' })
  assert.match(fallback.prefixHash, /^[0-9a-f]{16}$/)
  assert.equal(fallback.prefixKnown, false)
  // 只有 tools 也算已知稳定前缀
  assert.equal(computeCachePrefixHash({ model: 'm', tools: [{ name: 't' }] }).prefixKnown, true)
})

test('命中率与聚合：按前缀哈希+模型聚合，保留 read/write/input/output 原始数', () => {
  enableStats()
  const { prefixHash } = computeCachePrefixHash({ model: 'gpt-4o-mini', system: '稳定系统' })
  assert.equal(recordCachePrefixSample({
    prefixHash, model: 'gpt-4o-mini', read: 800, write: 100, input: 1000, output: 50
  }), true)
  assert.equal(recordCachePrefixSample({
    prefixHash, model: 'gpt-4o-mini', read: 200, write: 0, input: 1000, output: 30
  }), true)

  const stats = getCachePrefixStats()
  assert.equal(stats.count, 2)
  assert.equal(stats.read, 1000)
  assert.equal(stats.write, 100)
  assert.equal(stats.input, 2000)
  assert.equal(stats.output, 80)
  assert.equal(stats.hitRate, 0.5)
  assert.equal(stats.keys, 1)
  assert.equal(stats.byModel.length, 1)
  assert.equal(stats.byModel[0].model, 'gpt-4o-mini')
  assert.equal(stats.byModel[0].count, 2)
  assert.equal(stats.byModel[0].hitRate, 0.5)
  assert.equal(stats.topPrefixes.length, 1)
  assert.equal(stats.topPrefixes[0].prefixHash, prefixHash)
  assert.equal(stats.topPrefixes[0].count, 2)
})

test('传 sessionKey 时按会话哈希+模型聚合，统计结果不含原始会话 ID', () => {
  enableStats()
  const h1 = computeCachePrefixHash({ model: 'm', system: 'sys-a' }).prefixHash
  const h2 = computeCachePrefixHash({ model: 'm', system: 'sys-b' }).prefixHash
  recordCachePrefixSample({ prefixHash: h1, model: 'm', read: 100, write: 0, input: 1000, sessionKey: 'group:123456' })
  recordCachePrefixSample({ prefixHash: h2, model: 'm', read: 0, write: 0, input: 1000, sessionKey: 'group:123456' })

  const stats = getCachePrefixStats()
  assert.equal(stats.keys, 1)
  assert.equal(stats.count, 2)
  assert.equal(stats.byModel[0].count, 2)
  assert.equal(JSON.stringify(stats).includes('group:123456'), false)
})

test('上限淘汰：超过 200 个前缀键时最旧的被淘汰', () => {
  enableStats()
  const total = CACHE_PREFIX_STATS_MAX_KEYS + 1
  for (let i = 0; i < total; i++) {
    assert.equal(recordCachePrefixSample({
      prefixHash: `p${i}`, model: 'm', read: i, write: 0, input: 1000
    }, 1000 + i), true)
  }
  const stats = getCachePrefixStats(1000 + total)
  assert.equal(stats.keys, CACHE_PREFIX_STATS_MAX_KEYS)
  assert.equal(stats.count, CACHE_PREFIX_STATS_MAX_KEYS)
  // 最旧的 p0（read=0）被淘汰，剩 p1..p200：read 合计 1+2+…+200
  assert.equal(stats.read, (total * (total - 1)) / 2)
  assert.equal(stats.topPrefixes[0].prefixHash, 'p200')
})

test('TTL 过期：6 小时后样本不再计入，并被清理', () => {
  enableStats()
  recordCachePrefixSample({ prefixHash: 'ttl', model: 'm', read: 50, write: 0, input: 100 }, 1000)
  assert.equal(getCachePrefixStats(1000 + CACHE_PREFIX_STATS_TTL_MS - 1).count, 1)

  const expired = getCachePrefixStats(1000 + CACHE_PREFIX_STATS_TTL_MS)
  assert.equal(expired.count, 0)
  assert.equal(expired.keys, 0)
  assert.match(formatCachePrefixStats(1000 + CACHE_PREFIX_STATS_TTL_MS), /暂无样本/)
})

test('开关默认关闭：关闭时直接 return 不累计，开启后才记录', () => {
  assert.equal(isCachePrefixStatsEnabled(), false)
  assert.equal(recordCachePrefixSample({ prefixHash: 'off', model: 'm', read: 10, write: 0, input: 100 }), false)
  assert.equal(getCachePrefixStats().count, 0)

  enableStats()
  assert.equal(isCachePrefixStatsEnabled(), true)
  assert.equal(recordCachePrefixSample({ prefixHash: 'on', model: 'm', read: 10, write: 0, input: 100 }), true)
  assert.equal(getCachePrefixStats().count, 1)
})

test('prefixKnown:false 的样本不参与命中率聚合', () => {
  enableStats()
  const fallback = computeCachePrefixHash({ model: 'm' })
  assert.equal(fallback.prefixKnown, false)
  assert.equal(recordCachePrefixSample({ ...fallback, model: 'm', read: 10, write: 0, input: 100 }), false)
  assert.equal(getCachePrefixStats().count, 0)
})

test('异常路径：非法样本与循环引用都不抛异常且不污染统计', () => {
  enableStats()
  assert.equal(recordCachePrefixSample(), false)
  assert.equal(recordCachePrefixSample(null), false)
  assert.equal(recordCachePrefixSample({ prefixHash: '', model: 'm' }), false)
  assert.equal(recordCachePrefixSample({ prefixHash: 123, model: 'm' }), false)

  const circular = {}
  circular.self = circular
  const hash = computeCachePrefixHash({ model: 'm', system: '稳定系统', tools: circular })
  assert.equal(hash.prefixKnown, true)
  assert.match(hash.prefixHash, /^[0-9a-f]{16}$/)

  // 非法数值按 0 计，不产生负数/NaN
  recordCachePrefixSample({
    prefixHash: 'safe', model: 'm', read: -5, write: 'NaN', input: undefined, output: Infinity
  })
  const stats = getCachePrefixStats()
  assert.equal(stats.count, 1)
  assert.equal(stats.read, 0)
  assert.equal(stats.write, 0)
  assert.equal(stats.input, 0)
  assert.equal(stats.output, 0)
  assert.equal(stats.hitRate, 0)
})

test('formatCachePrefixStats 返回简短中文文本，含命中率与模型/前缀信息', () => {
  enableStats()
  const { prefixHash } = computeCachePrefixHash({ model: 'claude-x', system: '稳定系统' })
  recordCachePrefixSample({ prefixHash, model: 'claude-x', read: 600, write: 0, input: 1000 })
  const text = formatCachePrefixStats()
  assert.match(text, /^\[缓存前缀统计\]/)
  assert.match(text, /全局命中率 60\.0%/)
  assert.match(text, /claude-x/)
  assert.ok(text.includes(prefixHash))
})
