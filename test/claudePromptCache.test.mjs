import assert from 'node:assert/strict'
import test from 'node:test'
import {
  attachRollingCacheBreakpoints,
  cacheControl,
  downgradeCacheTtl,
  normalizeClaudeMessages
} from '../client/claudePromptCache.js'

test('滚动断点：只给本轮之前的最近 3 条历史消息各挂 1 个，本轮不挂', () => {
  const messages = [
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'u2' },
    { role: 'assistant', content: 'a2' },
    { role: 'user', content: '本轮' }
  ]
  const out = attachRollingCacheBreakpoints(messages)
  assert.equal(out.length, 5)
  assert.equal(JSON.stringify(out.at(-1)).includes('cache_control'), false, '本轮消息不得挂断点')
  assert.equal(JSON.stringify(out[0]).includes('cache_control'), false, '第 1 条已超出最近 3 条')
  for (const index of [1, 2, 3]) {
    const blocks = out[index].content
    assert.equal(blocks.at(-1).cache_control?.type, 'ephemeral', `第 ${index} 条应有断点`)
    assert.equal(blocks.at(-1).cache_control.ttl, undefined, '默认 5m 不发送 ttl')
  }
  const breakpoints = JSON.stringify(out).split('"cache_control"').length - 1
  assert.equal(breakpoints, 3)
})

test('所有字符串 content 统一规范化为 text block，空字符串保持原样', () => {
  const messages = [
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '' },
    { role: 'user', content: [{ type: 'text', text: '已经是数组' }] }
  ]
  const out = normalizeClaudeMessages(messages)
  assert.deepEqual(out[0].content, [{ type: 'text', text: '你好' }])
  assert.equal(out[1].content, '')
  assert.deepEqual(out[2].content, [{ type: 'text', text: '已经是数组' }])
  assert.equal(messages[0].content, '你好', '不得原地改写调用方')
})

test('纯 tool_use / tool_result 轮把断点挂在工具块上，不破坏配对', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '查一下' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'lookup', input: { q: 'x' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '结果' }] },
    { role: 'assistant', content: [{ type: 'text', text: '完成' }] },
    { role: 'user', content: [{ type: 'text', text: '下一轮' }] }
  ]
  const out = attachRollingCacheBreakpoints(messages)
  const assistantTool = out[1].content[0]
  assert.equal(assistantTool.type, 'tool_use')
  assert.equal(assistantTool.cache_control.type, 'ephemeral')
  assert.equal(assistantTool.id, 'tu_1')
  const toolResult = out[2].content[0]
  assert.equal(toolResult.type, 'tool_result')
  assert.equal(toolResult.cache_control.type, 'ephemeral')
  assert.equal(toolResult.tool_use_id, 'tu_1')
  assert.equal(out[3].content[0].cache_control.type, 'ephemeral', '最近第 3 条（索引 3 的 assistant 文本）也应挂断点')
  assert.equal(JSON.stringify(out[0]).includes('cache_control'), false, '超出最近 3 条的历史不挂断点')
  assert.equal(JSON.stringify(out.at(-1)).includes('cache_control'), false)
})

test('只含 thinking 块的消息没有合法断点，跳过它继续往前找', () => {
  const messages = [
    { role: 'user', content: '早' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '想' }] },
    { role: 'assistant', content: '答' },
    { role: 'user', content: '本轮' }
  ]
  const out = attachRollingCacheBreakpoints(messages)
  assert.equal(JSON.stringify(out[1]).includes('cache_control'), false)
  assert.equal(out[2].content[0].cache_control.type, 'ephemeral')
  assert.equal(out[0].content[0].cache_control.type, 'ephemeral')
})

test('不原地修改调用方消息与 content 数组', () => {
  const messages = [
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: [{ type: 'text', text: 'a1' }] },
    { role: 'user', content: '本轮' }
  ]
  const snapshot = JSON.parse(JSON.stringify(messages))
  const out = attachRollingCacheBreakpoints(messages)
  assert.deepEqual(messages, snapshot)
  assert.equal(out[1].content[0].cache_control.type, 'ephemeral')
  assert.notEqual(out[1].content, messages[1].content)
  assert.equal(out[1].content[0].cache_control === messages[1].content[0].cache_control, false)
})

test('TTL 1h 同时写到 system 与历史断点；maxBreakpoints 可关闭历史断点', () => {
  assert.deepEqual(cacheControl('1h'), { type: 'ephemeral', ttl: '1h' })
  assert.deepEqual(cacheControl('5m'), { type: 'ephemeral' })
  const messages = [
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: '本轮' }
  ]
  const out = attachRollingCacheBreakpoints(messages, { ttl: '1h' })
  assert.equal(out[1].content[0].cache_control.ttl, '1h')
  assert.equal(out[0].content[0].cache_control.ttl, '1h')
  const noHistory = attachRollingCacheBreakpoints(messages, { maxBreakpoints: 0 })
  assert.equal(JSON.stringify(noHistory).includes('cache_control'), false)
})

test('downgradeCacheTtl 去掉 ttl 但保留断点，且不改原请求体', () => {
  const body = {
    system: [{ type: 'text', text: 's', cache_control: { type: 'ephemeral', ttl: '1h' } }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'u', cache_control: { type: 'ephemeral', ttl: '1h' } }] }]
  }
  const snapshot = JSON.parse(JSON.stringify(body))
  const out = downgradeCacheTtl(body)
  assert.deepEqual(body, snapshot)
  assert.deepEqual(out.system[0].cache_control, { type: 'ephemeral' })
  assert.deepEqual(out.messages[0].content[0].cache_control, { type: 'ephemeral' })
})
