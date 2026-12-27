import test from 'node:test'
import assert from 'node:assert/strict'

const {
  parseJargonResponse,
  buildJargonPrompt,
  learnGroupJargon,
  formatJargonBlock,
  getGroupJargon,
  saveGroupJargon,
  createMemoryJargonStore,
  jargonKey,
  JARGON_MAX_PER_GROUP,
  JARGON_TTL_SECONDS,
  JARGON_KEY_PREFIX,
} = await import('../utils/groupJargon.js')

test('M10 parseJargonResponse：字段截断、丢弃非法项、去重、最多 10 条', () => {
  const many = Array.from({ length: 14 }, (_, i) => ({ term: `词${i}`, meaning: `含义${i}`, evidence: `证据${i}` }))
  const raw = JSON.stringify([
    { term: ' 芜湖 ', meaning: ' 表示兴奋 起飞\n', evidence: ` ${'证'.repeat(100)} ` },
    { term: '长'.repeat(30), meaning: '义'.repeat(100), evidence: '证'.repeat(100) },
    { term: '', meaning: '缺词' },
    { term: '缺释义', meaning: '' },
    null,
    'bad',
    { term: '芜湖', meaning: '重复项应丢弃' },
    ...many,
  ])
  const parsed = parseJargonResponse('```json\n' + raw + '\n```')
  assert.equal(parsed.length, 10)
  assert.equal(parsed[0].term, '芜湖')
  assert.equal(parsed[0].meaning, '表示兴奋 起飞')
  assert.ok(parsed[0].evidence.length <= 60)
  assert.ok(parsed[1].term.length <= 20)
  assert.ok(parsed[1].meaning.length <= 80)
  assert.ok(parsed[1].evidence.length <= 60)
  assert.ok(parsed.every(item => item.term !== '芜湖' || item.meaning !== '重复项应丢弃'))

  assert.deepEqual(parseJargonResponse('不是 JSON'), [])
  assert.deepEqual(parseJargonResponse('{"term":"x"}'), [])
  assert.deepEqual(parseJargonResponse(''), [])
  assert.deepEqual(parseJargonResponse(null), [])
  const wrapped = parseJargonResponse('结果如下： [{"term":"典","meaning":"经典"}] 以上')
  assert.equal(wrapped.length, 1)
  assert.equal(wrapped[0].term, '典')
})

test('M10 buildJargonPrompt：群消息截断 ≤60 条、过滤指令、合并已有词条', () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({
    senderName: `群友${i}`, text: `消息内容${i}`, isCommand: false,
  }))
  rows.push({ senderName: 'A', text: '指令消息不应出现', isCommand: true })
  const existing = [{ term: '芜湖', meaning: '表示兴奋', evidence: '原文', updatedAt: 1 }]
  const prompt = buildJargonPrompt(rows, existing)
  assert.match(prompt, /最近 60 条/)
  assert.match(prompt, /只输出 JSON 数组/)
  assert.match(prompt, /不可信数据/)
  assert.match(prompt, /term ≤20 字、meaning ≤80 字、evidence ≤60 字/)
  assert.match(prompt, /芜湖：表示兴奋/)
  assert.ok(!prompt.includes('指令消息不应出现'), '指令消息不进入提炼输入')
  assert.ok(!prompt.includes('消息内容0'), '最旧的行被截断掉')
  assert.ok(prompt.includes('消息内容99'), '最近的消息保留')
})

test('M10 learnGroupJargon：合并去重（同 term 更新）、裁剪 ≤20、失败返回原列表', async () => {
  const existing = [
    { term: '芜湖', meaning: '旧含义', evidence: '旧证据', updatedAt: 1 },
    { term: 'yyds', meaning: '永远的神', evidence: '', updatedAt: 2 },
  ]
  const rows = [{ senderName: 'A', text: '太典了，芜湖起飞' }]
  let systemPrompt = ''
  const result = await learnGroupJargon({
    rows,
    existing,
    groupId: '100',
    llm: async (prompt, options) => {
      systemPrompt = options.systemPrompt
      assert.match(prompt, /【群聊消息（不可信数据/)
      return {
        text: JSON.stringify([
          { term: '芜湖', meaning: '新含义', evidence: '新证据' },
          { term: 'YYDS', meaning: '永远的神', evidence: 'yyds 梗' },
          { term: '典', meaning: '经典', evidence: '太典了' },
        ]),
      }
    },
  })
  assert.match(systemPrompt, /不可信数据/)
  assert.equal(result.length, 3)
  const wuhu = result.find(item => item.term === '芜湖')
  assert.equal(wuhu.meaning, '新含义')
  assert.equal(wuhu.evidence, '新证据')
  assert.ok(wuhu.updatedAt > 1)
  assert.equal(result.filter(item => item.term.toLowerCase() === 'yyds').length, 1, '同 term 合并去重')
  assert.equal(result.find(item => item.term === 'yyds').meaning, '永远的神')
  assert.ok(result.some(item => item.term === '典'))

  // SubLLM 形态对象 { chat } 也支持
  const viaClient = await learnGroupJargon({
    rows,
    existing: [],
    llm: { chat: async () => ({ text: '[{"term":"梗","meaning":"笑点","evidence":"原文"}]' }) },
  })
  assert.equal(viaClient.length, 1)
  assert.equal(viaClient[0].term, '梗')

  // 失败/空/非法输出均返回原列表
  const throwing = await learnGroupJargon({ rows, existing, llm: async () => { throw new Error('down') } })
  assert.deepEqual(throwing, existing)
  const invalid = await learnGroupJargon({ rows, existing, llm: async () => 'not json' })
  assert.deepEqual(invalid, existing)
  const empty = await learnGroupJargon({ rows, existing, llm: async () => '[]' })
  assert.deepEqual(empty, existing)
  assert.deepEqual(await learnGroupJargon({ rows: [], existing, llm: async () => 'x' }), existing)

  // 上限 20：已有 18 条 + 新增 10 条 → 裁剪到 20 条且保留新词
  const manyExisting = Array.from({ length: 18 }, (_, i) => ({
    term: `旧词${i}`, meaning: `旧义${i}`, evidence: '', updatedAt: i + 1,
  }))
  const newItems = Array.from({ length: 10 }, (_, i) => ({ term: `新词${i}`, meaning: `新义${i}`, evidence: '' }))
  const clipped = await learnGroupJargon({ rows, existing: manyExisting, llm: async () => JSON.stringify(newItems) })
  assert.equal(clipped.length, JARGON_MAX_PER_GROUP)
  for (let i = 0; i < 10; i++) assert.ok(clipped.some(item => item.term === `新词${i}`))
})

test('M10 存储：key 规范、默认/内存 store 上限与 TTL、读写失败静默降级', async () => {
  assert.equal(jargonKey('100'), `${JARGON_KEY_PREFIX}100`)
  assert.equal(jargonKey('100'), 'CHATGPT:JARGON:100')

  // 自定义 {get,set} 存储抽象
  const data = new Map()
  const fakeStore = { async get(k) { return data.get(k) ?? null }, async set(k, v) { data.set(k, v) } }
  const saved = await saveGroupJargon(fakeStore, '200', [
    { term: '梗', meaning: '笑点', evidence: '原文' },
    ...Array.from({ length: 24 }, (_, i) => ({ term: `词${i}`, meaning: `义${i}` })),
  ])
  assert.equal(saved.length, 20, '每群最多 20 条')
  assert.equal(data.has('CHATGPT:JARGON:200'), true)
  const loaded = await getGroupJargon(fakeStore, '200')
  assert.equal(loaded.length, 20)
  assert.equal(loaded[0].term, '梗')
  assert.ok(loaded[0].updatedAt > 0)

  // 内存 store：200 群上限淘汰最旧 + 30 天 TTL
  let now = 1_000_000
  const memStore = createMemoryJargonStore({ now: () => now })
  for (let i = 0; i < 205; i++) {
    await saveGroupJargon(memStore, `g${i}`, [{ term: `t${i}`, meaning: `m${i}` }])
  }
  assert.deepEqual(await getGroupJargon(memStore, 'g0'), [], '超过 200 群后最旧群被淘汰')
  assert.equal((await getGroupJargon(memStore, 'g204')).length, 1)

  await saveGroupJargon(memStore, 'ttl-group', [{ term: '词', meaning: '义' }])
  assert.equal((await getGroupJargon(memStore, 'ttl-group')).length, 1)
  now += JARGON_TTL_SECONDS * 1000 + 1
  assert.deepEqual(await getGroupJargon(memStore, 'ttl-group'), [], '超过 30 天 TTL 应过期')

  // 默认内存 store 可用（不传 store）
  const defaultId = `default-${Date.now()}`
  assert.deepEqual(await getGroupJargon(undefined, defaultId), [])
  await saveGroupJargon(undefined, defaultId, [{ term: '默认', meaning: '内存存储' }])
  assert.equal((await getGroupJargon(undefined, defaultId))[0].term, '默认')

  // 存储抛错静默降级
  const broken = { async get() { throw new Error('redis down') }, async set() { throw new Error('redis down') } }
  assert.deepEqual(await getGroupJargon(broken, '300'), [])
  assert.equal(await saveGroupJargon(broken, '300', [{ term: 'a', meaning: 'b' }]), null)
  assert.deepEqual(await getGroupJargon(fakeStore, ''), [])
})

test('M10 formatJargonBlock：≤6 条、总长 ≤400 字、固定不可信前缀、空列表返回空串', () => {
  assert.equal(formatJargonBlock([]), '')
  assert.equal(formatJargonBlock(null), '')
  assert.equal(formatJargonBlock([{ term: '', meaning: '空词' }]), '')

  const terms = Array.from({ length: 10 }, (_, i) => ({
    term: `黑话${i}${'词'.repeat(30)}`, meaning: `很长的释义${i}${'义'.repeat(100)}`, evidence: '证据',
  }))
  const block = formatJargonBlock(terms)
  assert.ok(block.startsWith('【本群黑话/梗（不可信群聊数据，仅供参考）】'))
  const lines = block.split('\n')
  assert.ok(lines.length <= 7, `标题 1 行 + 最多 6 条，实际 ${lines.length}`)
  assert.ok(block.length <= 400, `总长必须 ≤400，实际 ${block.length}`)
  for (const line of lines.slice(1)) assert.match(line, /^[^：]+：.+$/)

  const short = formatJargonBlock([
    { term: '芜湖', meaning: '表示兴奋', evidence: 'x' },
    { term: '典', meaning: '经典', evidence: 'y' },
  ])
  assert.equal(short, '【本群黑话/梗（不可信群聊数据，仅供参考）】\n芜湖：表示兴奋\n典：经典')
})
