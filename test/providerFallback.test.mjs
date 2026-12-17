import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runProviderFallback, createAttemptHistory, trimConversation, trimForOverflow, isContextOverflowError } from '../utils/providerFallback.js'
import { ChatGPTAPI } from '../utils/openai/chatgpt-api.js'

const main = { id: 'main' }, backup = { id: 'backup' }
test('主失败重试一次再备用，下一轮重新优先主；独立任务只调用一次', async () => {
  const calls = []
  const execute = async (row, state) => {
    calls.push(row.id)
    state.requested = true
    if (row === main) throw new Error('额度不足')
    return { text: '备用回复' }
  }
  assert.equal((await runProviderFallback(main, backup, execute)).text, '备用回复')
  assert.deepEqual(calls, ['main', 'main', 'backup'])
  calls.length = 0
  await assert.rejects(runProviderFallback(main, backup, execute, { enabled: false }), /额度不足/)
  assert.deepEqual(calls, ['main'])
})

test('工具或生成输出开始后不重试；拒绝和本地校验失败不切换', async () => {
  for (const kind of ['tool', 'output', 'local', 'refusal', 'cancel']) {
    let count = 0
    await assert.rejects(runProviderFallback(main, backup, async (row, state) => {
      count++
      state.requested = kind !== 'local'
      state.irreversible = ['tool', 'output'].includes(kind)
      throw Object.assign(new Error(kind), { noRetry: ['refusal', 'cancel'].includes(kind) })
    }))
    assert.equal(count, 1, kind)
  }
  let count = 0
  assert.equal((await runProviderFallback(main, backup, async () => { count++; return { text: '拒绝', refused: true } })).refused, true)
  assert.equal(count, 1)
})

test('空回复可回退，全失败只尝试三次；历史缓冲与输入隔离', async () => {
  let count = 0
  await assert.rejects(runProviderFallback(main, backup, async (row, state) => { count++; state.requested = true; return { text: '' } }), /有效回复/)
  assert.equal(count, 3)
  const messages = [{ role: 'user', content: '问题' }, { role: 'assistant', content: '答案' }]
  const first = createAttemptHistory('gemini', messages)
  const second = createAttemptHistory('gemini', messages)
  await first.upsertMessage({ id: first.parentMessageId, text: '失败尝试' })
  assert.deepEqual((await second.getMessageById(second.parentMessageId)).parts, [{ text: '答案' }])
  assert.equal(messages[1].content, '答案')
})

const trimCfg = { chatgptBlockCount: 500, maxModelTokens: 600000, apiMaxToken: 65536 }
const pairs = n => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'x' }))

test('历史裁剪：未超上界不裁，超过才一次裁到 70% 且保持偶数', () => {
  assert.equal(trimConversation(pairs(400), trimCfg).length, 400)
  assert.equal(trimConversation(pairs(500), trimCfg).length, 500)
  const cut = trimConversation(pairs(501), trimCfg)
  assert.equal(cut.length, 350, '500 × 0.7 = 350')
  assert.equal(cut.length % 2, 0)
})

test('历史裁剪后能稳定累积很多轮才再次触发', () => {
  let history = []
  let cuts = 0
  for (let turn = 0; turn < 600; turn++) {
    const before = history.length
    history = trimConversation(history.concat(pairs(2)), trimCfg)
    // 必须比「加了两条之后」少，才算真的裁过。只比 before 会漏掉
    // 「每轮从头部挤掉一条」这种退化——那正是本改动要消灭的行为
    if (history.length < before + 2) cuts++
    assert.ok(history.length <= 500, '任何时候都不得超过上界')
  }
  assert.ok(cuts <= 7, `裁剪次数应远小于轮数，实际 ${cuts}`)
})

test('条数上限为奇数或极小值时仍安全，且结果为偶数', () => {
  for (const count of [1, 2, 3, 5, 7, 199]) {
    const out = trimConversation(pairs(40), { ...trimCfg, chatgptBlockCount: count })
    assert.ok(out.length <= Math.max(2, count), `count=${count} 超出上界`)
    assert.equal(out.length % 2, 0, `count=${count} 裁出了奇数条`)
  }
})

test('0 表示不按条数裁，交给 token 预算', () => {
  const out = trimConversation(pairs(600), { ...trimCfg, chatgptBlockCount: 0 })
  assert.equal(out.length, 600)
})

test('token 预算分支：超预算也一次裁到 70%，不会连轮丢一条', () => {
  // CJK 重消息：每条 1000 中文字 ≈ 1204 token，40 条 ≈ 4.8 万 token，×1.2 超过预算线
  const longPairs = n => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: '中'.repeat(1000) }))
  const cfg = { chatgptBlockCount: 0, maxModelTokens: 128000, apiMaxToken: 65536 }
  const out = trimConversation(longPairs(40), cfg)
  const chars = out.reduce((n, m) => n + m.content.length, 0)
  // budget = 128000 - 65536 = 62464；预留 turnContext 10% + 512 后 tokenCap = 55705；
  // 目标线 = tokenCap × 0.7 = 38993.5 token；按 CJK 1.2 token/字反推约 27079 字。
  assert.ok(chars <= 27079, `应收敛到 70% 预算以内，实际 ${chars}`)
  assert.ok(out.length < 40)
  assert.equal(out.length % 2, 0)

  // 稳态才是关键：触发线与目标线若写成同一个，裁完刚好停在目标线，
  // 下一轮加一对又超，于是每轮都裁——与本次要修的滑窗完全一样。
  let steady = out
  let steadyCuts = 0
  for (let turn = 0; turn < 20; turn++) {
    const before = steady.length
    steady = trimConversation(steady.concat(longPairs(2)), cfg)
    if (steady.length < before + 2) steadyCuts++
  }
  assert.ok(steadyCuts <= 5, `稳态下不应每轮裁剪，实际 20 轮裁了 ${steadyCuts} 次`)
})

test('上下文窗口按通道类型取值：claude / gemini 不会被当成 12.8 万来裁', () => {
  const longPairs = n => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'x'.repeat(4000) }))
  const history = longPairs(80)
  const cfg = { chatgptBlockCount: 0 }
  const api = trimConversation(history, cfg, { type: 'api' })
  const claude = trimConversation(history, cfg, { type: 'claude' })
  const gemini = trimConversation(history, cfg, { type: 'gemini' })
  assert.ok(claude.length > api.length, `200k 的 claude 应比 128k 的 api 留得多，实际 ${claude.length} vs ${api.length}`)
  assert.ok(gemini.length >= claude.length, '1M 的 gemini 应留得最多')
  assert.equal(gemini.length, 80, 'gemini 的窗口足够装下全部，不该裁')
})

test('输出预留大于窗口时不吃掉全部预算，否则历史每轮只剩 2 条', () => {
  const pairs = n => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'x'.repeat(100) }))
  const out = trimConversation(pairs(10), { chatgptBlockCount: 0, maxModelTokens: 8192, apiMaxToken: 16384 })
  assert.equal(out.length, 10, '窗口被输出上限吃掉时应退回保守预算，而不是砍到 2 条')
})

test('迁移遗留的奇数条 / assistant 起头历史会被收敛成 user 起头且偶数', () => {
  const cfg = { chatgptBlockCount: 500 }
  const mk = (role, i) => ({ role, content: `第${i}条` })
  // 以 assistant 起头的 5 条
  const dirty = [mk('assistant', 0), mk('user', 1), mk('assistant', 2), mk('user', 3), mk('assistant', 4)]
  const out = trimConversation(dirty, cfg, { type: 'gemini' })
  assert.equal(out[0].role, 'user', '首条必须是 user，否则 Gemini 直接 400')
  assert.equal(out.length % 2, 0, '长度必须是偶数才能保证 user/model 交替')
  assert.equal(out.length, 4, '从第一个 user 起算，尾部对齐成偶数对')

  // 正常数据不应被改动
  const clean = [mk('user', 0), mk('assistant', 1), mk('user', 2), mk('assistant', 3)]
  assert.deepEqual(trimConversation(clean, cfg, { type: 'gemini' }), clean)
  // 其他通道不做这层约束，正常数据同样不应被改动
  assert.deepEqual(trimConversation(clean, cfg), clean)
})

test('超限识别：各家措辞都认得，正常错误不许误判', () => {
  const overflow = [
    'Error: context_length_exceeded',
    '请求失败：This model\'s maximum context length is 128000 tokens',
    'context length exceeded: 210000 > 200000',
    'prompt is too long: 210000 tokens > 200000 maximum',
    'The input token count (300000) exceeds the maximum number of tokens allowed',
    'input length and `max_tokens` exceed context limit: 200000 + 8192 > 200000'
  ]
  for (const message of overflow) assert.equal(isContextOverflowError(new Error(message)), true, message)
  const normal = ['额度不足', 'Rate limit reached', '模型未返回有效回复', '', undefined]
  for (const message of normal) {
    const err = message === undefined ? undefined : new Error(message)
    assert.equal(isContextOverflowError(err), false, String(message))
  }
})

test('超限不进回退链：同一个超大 payload 重试纯浪费，只许打一次', async () => {
  const calls = []
  await assert.rejects(runProviderFallback(main, backup, async (row, state) => {
    calls.push(row.id)
    state.requested = true
    throw new Error('context_length_exceeded')
  }), /context_length_exceeded/)
  assert.deepEqual(calls, ['main'], '主通道一次都不许重试，更不许切备用')
})

test('trimForOverflow：首轮只有 system 种子 + 一条 user 时判「裁不动」', () => {
  const cfg = { ...trimCfg, chatgptBlockCount: 4 }
  // trimConversation 至少保留一轮；1 条 user 裁不出 2 条 → 没得裁
  assert.equal(trimForOverflow([
    { role: 'system', content: 'seed' },
    { role: 'user', content: '超长'.repeat(5000) }
  ], cfg), null)
})

test('trimForOverflow：只数 user/assistant，system 种子不许把「没裁」误判成「裁了」', () => {
  // 原始数组 3 条、裁剪结果 2 条 —— 拿原始长度比会恒判「裁成功」，于是白花一次满额请求
  const messages = [
    { role: 'system', content: 'seed' },
    { role: 'user', content: '问题' },
    { role: 'assistant', content: '回答' }
  ]
  assert.equal(trimForOverflow(messages, { ...trimCfg, chatgptBlockCount: 0, maxModelTokens: 600000 }), null)
})

test('trimForOverflow：100 条短消息确实能裁动，且结果比原来短', () => {
  const messages = Array.from({ length: 100 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'x' }))
  const trimmed = trimForOverflow(messages, { ...trimCfg, chatgptBlockCount: 60 })
  assert.ok(trimmed, '100 条超过 60 条上限时应当判为裁动')
  assert.equal(trimmed.length, 42, '一次裁到 70%（60 × 0.7 = 42）')
})

test('trimForOverflow 的窗口口径按「本次实际尝试的通道行」算，不许按全局 128k', () => {
  // 60 条 × 750 中文字 ≈ 54,240 token：×1.2 超 api 预算线（约 55.7k），但在 claude 的 200k 窗口内
  const messages = Array.from({ length: 60 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: '中'.repeat(750) }))
  assert.ok(trimForOverflow(messages, { chatgptBlockCount: 0 }, { type: 'api' }), 'api 行 128k 窗口，5.4 万 token 超预算')
  assert.equal(trimForOverflow(messages, { chatgptBlockCount: 0 }, { type: 'claude' }), null,
    'claude 行没有 maxModelTokens，必须按 200k 算，不许被当成 128k 裁掉一半')
})

test('统一 token 口径：CJK 重历史裁剪后进入 _buildMessages 不再二次丢消息', async () => {
  const history = Array.from({ length: 200 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: '中'.repeat(200)
  }))
  const config = { chatgptBlockCount: 0, maxModelTokens: 128000, apiMaxToken: 65536 }
  const trimmed = trimConversation(history, config)
  assert.ok(trimmed.length >= history.length * 0.3, `保留历史不应少于 30%，实际 ${trimmed.length}/${history.length}`)
  assert.equal(trimmed.length % 2, 0)

  const attempt = createAttemptHistory('api', trimmed)
  const api = new ChatGPTAPI({
    apiKey: 'fixture-key',
    apiBaseUrl: 'https://fixture.example/v1',
    completionParams: { model: 'gpt-4o-mini' },
    systemMessage: '系'.repeat(2000),
    maxModelTokens: 128000,
    maxResponseTokens: 65536,
    ...attempt
  })
  const currentMessages = [{
    id: 'current-turn',
    role: 'user',
    text: '新问题',
    originalContent: '新问题',
    parentMessageId: attempt.parentMessageId
  }]
  const { trimInfo } = await api._buildMessages(currentMessages, {
    turnContext: '群'.repeat(1000)
  }, {})
  assert.equal(trimInfo.trimmed, false, `裁剪后的历史不得在组包阶段再被丢：${JSON.stringify(trimInfo)}`)
  assert.equal(trimInfo.droppedHistoryMessages, 0)
})
