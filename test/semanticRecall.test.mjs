import test from 'node:test'
import assert from 'node:assert/strict'

const {
  embedTexts,
  cosineSimilarity,
  rankHybrid,
  hybridRecallCandidates,
  clearEmbeddingCache,
  getEmbeddingCacheSize,
  EMBEDDING_CACHE_TTL_MS,
} = await import('../utils/memory/semanticRecall.js')
const { Config } = await import('../utils/config.js')

if (!globalThis.logger) {
  globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {}, trace() {}, log() {} }
}

/** 临时覆盖 Config 字段并在结束后恢复（直接改内存配置对象，不写磁盘） */
async function withConfig(patch, work) {
  const cfg = Config.getConfig()
  const previous = {}
  for (const key of Object.keys(patch)) {
    previous[key] = Object.prototype.hasOwnProperty.call(cfg, key) ? { had: true, value: cfg[key] } : { had: false }
    cfg[key] = patch[key]
  }
  try {
    return await work()
  } finally {
    for (const key of Object.keys(patch)) {
      if (previous[key].had) cfg[key] = previous[key].value
      else delete cfg[key]
    }
  }
}

/** fake fetch：记录请求并按输入文本返回确定性向量 */
function makeFakeFetch(vectorFor) {
  const calls = []
  const fn = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url, init, body })
    return {
      ok: true,
      json: async () => ({
        data: body.input.map((text, index) => ({ index, embedding: vectorFor(text, index, body) })),
      }),
    }
  }
  fn.calls = calls
  return fn
}

test('M9 默认关闭/未配置 baseUrl：零请求、零缓存开销，混合检索回退字面', async () => {
  clearEmbeddingCache()
  let fetchCalls = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => { fetchCalls++; throw new Error('不应发请求') }
  try {
    assert.deepEqual(await embedTexts(['a'], { enabled: false, baseUrl: 'http://embed.invalid' }), [])
    assert.deepEqual(await embedTexts(['a'], { enabled: true, baseUrl: '' }), [])
    const memories = [
      { id: 'a', scope: 'user', ownerId: 'u1', factKey: 'preference.game', factValue: 'genshin', text: '用户喜欢原神' },
      { id: 'b', scope: 'user', ownerId: 'u1', factKey: 'preference.tea', factValue: 'tea', text: '用户喜欢喝茶' },
    ]
    const result = await hybridRecallCandidates(memories, '原神', { enabled: false, baseUrl: 'http://embed.invalid' })
    assert.equal(result.semanticUsed, false)
    assert.equal(result.ranked[0].id, 'a')
    assert.equal(fetchCalls, 0, '关闭/未配置时不得发起任何 HTTP 请求')
    assert.equal(getEmbeddingCacheSize(), 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('M9 embedTexts：≤32 条分批、单条截断 512 字、Bearer/模型/URL 正确、第二次命中缓存', async () => {
  clearEmbeddingCache()
  const fake = makeFakeFetch(text => [text.length, 1, 2])
  const texts = Array.from({ length: 40 }, (_, i) => (i === 0 ? 'x'.repeat(1000) : `text-${i}`))
  const opts = {
    enabled: true,
    baseUrl: 'http://embed.test/v1/',
    apiKey: 'test-key',
    model: 'test-model',
    timeoutMs: 500,
    cacheMax: 100,
    fetchImpl: fake,
  }
  const vectors = await embedTexts(texts, opts)
  assert.equal(fake.calls.length, 2, '40 条应分 32 + 8 两批')
  assert.equal(fake.calls[0].body.input.length, 32)
  assert.equal(fake.calls[1].body.input.length, 8)
  assert.equal(fake.calls[0].url, 'http://embed.test/v1/embeddings')
  assert.equal(fake.calls[0].init.method, 'POST')
  assert.equal(fake.calls[0].init.headers.Authorization, 'Bearer test-key')
  assert.match(fake.calls[0].init.headers['Content-Type'], /application\/json/)
  assert.equal(fake.calls[0].body.model, 'test-model')
  assert.equal(fake.calls[0].body.input[0].length, 512, '单条文本必须截断到 512 字')
  assert.equal(vectors.length, 40)
  assert.ok(vectors[0] instanceof Float32Array)
  assert.equal(vectors[0][0], 512)

  const again = await embedTexts(texts, opts)
  assert.equal(fake.calls.length, 2, '全部命中缓存时不得再请求')
  assert.equal(again[1][0], vectors[1][0])
})

test('M9 向量缓存：硬上限淘汰最旧 + 24 小时 TTL 懒过期', async () => {
  clearEmbeddingCache()
  const fake = makeFakeFetch(text => [text.length, 1])
  const opts = {
    enabled: true,
    baseUrl: 'http://embed.test',
    model: 'cache-model',
    cacheMax: 2,
    fetchImpl: fake,
  }
  await embedTexts(['a', 'b'], { ...opts, now: 1000 })
  assert.equal(fake.calls.length, 1)
  await embedTexts(['a', 'b'], { ...opts, now: 2000 })
  assert.equal(fake.calls.length, 1, '未过期应命中缓存')

  await embedTexts(['c'], { ...opts, now: 3000 })
  assert.equal(fake.calls.length, 2)
  assert.equal(getEmbeddingCacheSize(), 2, '缓存不得超过上限 2')
  // 最旧的 a 已被淘汰：再次请求会重新拉取
  await embedTexts(['a'], { ...opts, now: 4000 })
  assert.equal(fake.calls.length, 3, '超限后最旧项应被淘汰')
  assert.equal(getEmbeddingCacheSize(), 2)

  // TTL 过期后必须重新请求
  await embedTexts(['c'], { ...opts, now: 4000 + EMBEDDING_CACHE_TTL_MS + 1 })
  assert.equal(fake.calls.length, 4, '超过 24 小时 TTL 应懒过期并重新请求')
})

test('M9 请求失败/网络异常返回空数组并可回退字面排序', async () => {
  clearEmbeddingCache()
  const badStatus = async () => ({ ok: false, json: async () => ({}) })
  const throwing = async () => { throw new Error('network down') }
  const opts = { enabled: true, baseUrl: 'http://embed.test', model: 'fail-model' }
  assert.deepEqual(await embedTexts(['a'], { ...opts, fetchImpl: badStatus }), [])
  assert.deepEqual(await embedTexts(['a'], { ...opts, fetchImpl: throwing }), [])
  assert.deepEqual(await embedTexts(['a'], { ...opts, enabled: true, fetchImpl: badStatus, model: 'fail-2' }), [])

  const memories = [
    { id: 'a', scope: 'user', ownerId: 'u1', factKey: 'k.a', factValue: 'v', text: '用户喜欢原神' },
    { id: 'b', scope: 'user', ownerId: 'u1', factKey: 'k.b', factValue: 'v', text: '用户喜欢喝茶' },
  ]
  const result = await hybridRecallCandidates(memories, '原神', { ...opts, model: 'fail-3', fetchImpl: throwing })
  assert.equal(result.semanticUsed, false)
  assert.equal(result.ranked[0].id, 'a', '失败时按字面相关度排序')
})

test('M9 cosineSimilarity 纯函数边界', () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1)
  assert.ok(Math.abs(cosineSimilarity([1, 0], [0, 1])) < 1e-9)
  assert.ok(Math.abs(cosineSimilarity(new Float32Array([1, 1]), new Float32Array([1, 0])) - Math.SQRT1_2) < 1e-6)
  assert.equal(cosineSimilarity([0, 0], [1, 1]), 0)
  assert.equal(cosineSimilarity([1], [1, 0]), 0)
  assert.equal(cosineSimilarity(null, [1]), 0)
  assert.equal(cosineSimilarity([], []), 0)
})

test('M9 rankHybrid：混合分排序、语义缺失/部分缺失回退字面', () => {
  const memories = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  const hybrid = rankHybrid(memories, [0.9, 0.1, null], [0.1, 0.9, 0.8], { semanticWeight: 0.6 })
  // a=0.6*.95+0.4*.1=0.61, b=0.6*.55+0.4*.9=0.69, c 语义缺失按字面 0.8
  assert.deepEqual(hybrid.map(m => m.id), ['c', 'b', 'a'])

  const lexicalOnly = rankHybrid(memories, [], [0.1, 0.9, 0.8])
  assert.deepEqual(lexicalOnly.map(m => m.id), ['b', 'c', 'a'], '语义分整体缺失回退纯字面')

  const zeroWeight = rankHybrid(memories, [1, 1, 1], [0.1, 0.9, 0.8], { semanticWeight: 0 })
  assert.deepEqual(zeroWeight.map(m => m.id), ['b', 'c', 'a'])

  const mapped = rankHybrid(memories, new Map([['a', 0.9], ['b', 0.1]]), new Map([['a', 0.1], ['b', 0.9], ['c', 0.8]]), { semanticWeight: 0.6 })
  assert.deepEqual(mapped.map(m => m.id), ['c', 'b', 'a'], '支持 Map 形式的分数')
})

test('M9 hybridRecallCandidates：无字面命中但语义相似者进入前列', async () => {
  clearEmbeddingCache()
  const memories = [
    { id: 'a', scope: 'user', ownerId: 'u1', factKey: 'preference.game', factValue: 'genshin', text: '用户喜欢原神' },
    { id: 'b', scope: 'user', ownerId: 'u1', factKey: 'preference.fruit', factValue: 'apple', text: '用户爱吃苹果' },
    { id: 'c', scope: 'user', ownerId: 'u1', factKey: 'preference.tea', factValue: 'tea', text: '用户喜欢喝茶' },
  ]
  const fake = makeFakeFetch(text => {
    if (text === '原神') return [1, 0, 0]
    if (text.includes('苹果')) return [0.99, 0.14, 0]
    if (text.includes('原神')) return [0.95, 0.31, 0]
    return [0, 1, 0]
  })
  const result = await hybridRecallCandidates(memories, '原神', {
    enabled: true,
    baseUrl: 'http://embed.test',
    model: 'hybrid-model',
    fetchImpl: fake,
  })
  assert.equal(result.semanticUsed, true)
  assert.equal(fake.calls.length, 1)
  assert.equal(fake.calls[0].body.input.length, 4, 'query + 3 条候选合并一次请求')
  assert.equal(result.semanticScores.length, 3)
  assert.equal(result.ranked[0].id, 'a')
  assert.equal(result.ranked[1].id, 'b', '无字面命中的语义相似候选应排第二并进入召回')
  assert.equal(result.ranked[2].id, 'c')
})

test('M9 模块从 Config 读取开关/baseUrl/model，并使用全局 fetch', async () => {
  clearEmbeddingCache()
  const originalFetch = globalThis.fetch
  const fake = makeFakeFetch(text => [text.length, 3])
  globalThis.fetch = fake
  try {
    await withConfig({
      memoryEmbeddingEnabled: true,
      memoryEmbeddingBaseUrl: 'http://cfg-embed.test/v1',
      memoryEmbeddingApiKey: 'cfg-key',
      memoryEmbeddingModel: 'cfg-model',
      memoryEmbeddingTimeoutMs: 2000,
      memoryEmbeddingCacheMax: 5,
    }, async () => {
      const vectors = await embedTexts(['hello'])
      assert.equal(vectors.length, 1)
      assert.equal(fake.calls.length, 1)
      assert.equal(fake.calls[0].url, 'http://cfg-embed.test/v1/embeddings')
      assert.equal(fake.calls[0].body.model, 'cfg-model')
      assert.equal(fake.calls[0].init.headers.Authorization, 'Bearer cfg-key')
    })
  } finally {
    globalThis.fetch = originalFetch
    clearEmbeddingCache()
  }
})

test('M9 接入 recall：开启时用混合排序替代 requireHit，无字面命中的语义相似记忆可进入', async () => {
  clearEmbeddingCache()
  const { buildMemoryPrompt } = await import('../utils/memory/recall.js')
  const memories = [
    { id: 'a', scope: 'user', ownerId: 'u1', factKey: 'preference.game', factValue: 'genshin', text: '用户喜欢原神' },
    { id: 'b', scope: 'user', ownerId: 'u1', factKey: 'preference.fruit', factValue: 'apple', text: '用户爱吃苹果' },
    { id: 'c', scope: 'user', ownerId: 'u1', factKey: 'preference.tea', factValue: 'tea', text: '用户喜欢喝茶' },
  ]
  const fake = makeFakeFetch(text => {
    if (text === '原神') return [1, 0, 0]
    if (text.includes('苹果')) return [0.99, 0.14, 0]
    if (text.includes('原神')) return [0.95, 0.31, 0]
    return [0, 1, 0]
  })
  const prompt = await buildMemoryPrompt({ user_id: 'u1' }, '原神', {
    store: { async listRecallCandidates() { return memories } },
    config: {
      memoryContextLimit: 2,
      maxMemoriesPerUser: 100,
      memoryEmbeddingEnabled: true,
      memoryEmbeddingBaseUrl: 'http://embed.test',
      memoryEmbeddingModel: 'recall-integration-model',
    },
    fetchImpl: fake,
  })
  assert.ok(fake.calls.length >= 1, '开启后应调用 embedding 接口')
  assert.match(prompt, /用户喜欢原神/)
  assert.match(prompt, /用户爱吃苹果/, '无字面命中但语义相似的第二名应进入召回')
  assert.doesNotMatch(prompt, /用户喜欢喝茶/, 'limit=2 时最不相关候选不进注入')
  assert.match(prompt, /【用户长期记忆】/)
})
