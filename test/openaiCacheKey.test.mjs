import assert from 'node:assert/strict'
import test from 'node:test'
import { buildPromptCacheKey, supportsPromptCacheKey } from '../utils/openai/cacheKey.js'
import { ChatGPTAPI } from '../utils/openai/chatgpt-api.js'
import { ResponsesAPI } from '../utils/openai/responses-api.js'

globalThis.logger = globalThis.logger || { info() {}, debug() {}, warn() {}, error() {}, mark() {} }

test('prompt_cache_key 只对 OpenAI 官方与 OpenRouter 发送', () => {
  assert.equal(supportsPromptCacheKey('https://api.openai.com/v1'), true)
  assert.equal(supportsPromptCacheKey('https://openrouter.ai/api/v1'), true)
  assert.equal(supportsPromptCacheKey('https://api.deepseek.com/v1'), false)
  assert.equal(supportsPromptCacheKey('http://192.168.1.12:3000/v1'), false)
  assert.equal(supportsPromptCacheKey('not a url'), false)
})

test('prompt_cache_key 由会话与模型稳定派生，不暴露原始 scope', () => {
  const a = buildPromptCacheKey('scope-1', 'gpt-5')
  const b = buildPromptCacheKey('scope-1', 'gpt-5')
  const otherModel = buildPromptCacheKey('scope-1', 'gpt-5-mini')
  const otherScope = buildPromptCacheKey('scope-2', 'gpt-5')
  assert.equal(a, b)
  assert.notEqual(a, otherModel)
  assert.notEqual(a, otherScope)
  assert.match(a, /^pc_[0-9a-f]{32}$/)
  assert.equal(a.includes('scope-1'), false)
  assert.equal(buildPromptCacheKey('', 'gpt-5'), '')
  assert.equal(buildPromptCacheKey('scope-1', ''), '')
})

function chatFetch (bodies) {
  return async (url, options) => {
    bodies.push(JSON.parse(options.body))
    return Response.json({
      id: 'chatcmpl-fixture',
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 }
    })
  }
}

test('ChatGPTAPI：官方 host 带 prompt_cache_key，换模型或会话会变化；其它 host 不发', async () => {
  const bodies = []
  const client = new ChatGPTAPI({
    apiKey: 'fixture-key',
    apiBaseUrl: 'https://api.openai.com/v1',
    fetch: chatFetch(bodies),
    completionParams: { model: 'gpt-5' },
    maxModelTokens: 128000,
    maxResponseTokens: 1000
  })
  await client.sendMessage('hi', { conversationId: 'conv-a', promptCacheKey: buildPromptCacheKey('conv-a', 'gpt-5') })
  await client.sendMessage('hi again', { conversationId: 'conv-a', promptCacheKey: buildPromptCacheKey('conv-a', 'gpt-5') })
  await client.sendMessage('hi', { conversationId: 'conv-a', promptCacheKey: buildPromptCacheKey('conv-a', 'gpt-5-mini') })
  assert.equal(bodies[0].prompt_cache_key, bodies[1].prompt_cache_key)
  assert.notEqual(bodies[0].prompt_cache_key, bodies[2].prompt_cache_key)
  assert.match(bodies[0].prompt_cache_key, /^pc_/)

  const deepseekBodies = []
  const deepseek = new ChatGPTAPI({
    apiKey: 'fixture-key',
    apiBaseUrl: 'https://api.deepseek.com/v1',
    fetch: chatFetch(deepseekBodies),
    completionParams: { model: 'deepseek-chat' },
    maxModelTokens: 128000,
    maxResponseTokens: 1000
  })
  await deepseek.sendMessage('hi', { conversationId: 'conv-a', promptCacheKey: buildPromptCacheKey('conv-a', 'deepseek-chat') })
  assert.equal(deepseekBodies[0].prompt_cache_key, undefined)
})

test('ResponsesAPI：官方 host 带 prompt_cache_key，其它 host 不发', async () => {
  const bodies = []
  const fetchStub = async (url, options) => {
    bodies.push(JSON.parse(options.body))
    return Response.json({
      id: 'resp-fixture',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
      usage: { input_tokens: 10, output_tokens: 1 }
    })
  }
  const official = new ResponsesAPI({ apiKey: 'fixture-key', apiBaseUrl: 'https://api.openai.com/v1', fetch: fetchStub })
  await official.sendMessage('hi', { completionParams: { model: 'gpt-5' }, promptCacheKey: 'pc_fixture' })
  assert.equal(bodies[0].prompt_cache_key, 'pc_fixture')

  const deepseek = new ResponsesAPI({ apiKey: 'fixture-key', apiBaseUrl: 'https://api.deepseek.com/v1', fetch: fetchStub })
  await deepseek.sendMessage('hi', { completionParams: { model: 'deepseek-chat' }, promptCacheKey: 'pc_fixture' })
  assert.equal(bodies[1].prompt_cache_key, undefined)
})
