import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fetchWithConnectionRetry } from '../utils/network-retry.js'

// 超时常量锁：读源码而不是 import model/core.js（那份模块图很重，且用例要盯的正是「写了几处、写成什么」）。
const coreSource = readFileSync(new URL('../model/core.js', import.meta.url), 'utf8')
const timeoutDefinition = coreSource.match(/^export const MODEL_ATTEMPT_TIMEOUT_MS = (\d+)$/m)
const modelAttemptTimeoutMs = Number(timeoutDefinition?.[1])

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }
const { ChatGPTAPI } = await import('../utils/openai/chatgpt-api.js')
const { ResponsesAPI } = await import('../utils/openai/responses-api.js')
const { classifyError } = await import('../utils/providerHealth.js')

/** 空转若干轮微任务：mock 过的 setTimeout 不会自己推进，只能靠它把已就绪的 Promise 链跑完 */
async function flushMicrotasks() {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

test('单次模型尝试超时 120s，且 responses 与 api 两处都引用同一个常量', () => {
  assert.ok(timeoutDefinition, 'model/core.js 必须有一处 MODEL_ATTEMPT_TIMEOUT_MS 常量定义')
  assert.equal(modelAttemptTimeoutMs, 120000, '主通道挂起时最多让用户等 120 秒，不再是 600 秒')
  // 两处通道（responses / api）都引用常量，任一处改回硬编码 600000 都会在这里转红
  assert.equal((coreSource.match(/timeoutMs: MODEL_ATTEMPT_TIMEOUT_MS\b/g) || []).length, 2)
  assert.equal((coreSource.match(/\btimeoutMs:/g) || []).length, 2, '不允许再出现第三处硬编码的 timeoutMs')
  assert.doesNotMatch(coreSource, /timeoutMs:\s*600000\b/)
})

test('fetchWithConnectionRetry 连接错误后只等 5 秒就重试，不再叠加分钟级等待', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let calls = 0
  const fetchFn = async () => {
    calls++
    if (calls === 1) {
      const error = new Error('socket hang up')
      error.code = 'ECONNRESET'
      throw error
    }
    return new Response('ok', { status: 200 })
  }

  let settled = false
  const pending = fetchWithConnectionRetry(fetchFn, 'https://retry-timeout.example/v1/chat/completions', {})
  pending.then(() => { settled = true }, () => { settled = true })

  await flushMicrotasks()
  assert.equal(calls, 1, '第一次连接失败后应进入等待，而不是立刻重发')
  assert.equal(settled, false)

  t.mock.timers.tick(4999)
  await flushMicrotasks()
  assert.equal(calls, 1, '4.999 秒还没到点，不应该重试（默认等待不是毫秒级）')
  assert.equal(settled, false)

  t.mock.timers.tick(1)
  await flushMicrotasks()
  // 先断推进结果再 await：默认等待若退回 60 秒，这里直接红，而不是卡在 await 上等半天
  assert.equal(calls, 2, '等满 5 秒后应重试第二次')
  assert.equal(settled, true, '5 秒后应当已经拿到结果')
  const response = await pending
  assert.equal(response.ok, true)
})

test('ChatGPTAPI.sendMessage 在 MODEL_ATTEMPT_TIMEOUT_MS 到点后以超时错误收场', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let requests = 0
  const client = new ChatGPTAPI({
    apiKey: 'fixture-key',
    apiBaseUrl: 'https://hang-timeout.example/v1',
    providerName: 'hang',
    completionParams: { model: 'gpt-4o-mini' },
    maxModelTokens: 8192,
    maxResponseTokens: 1024,
    // 主通道挂起：请求发出去后既不返回也不报错（2026-12-18 事故的形态）
    fetch: () => { requests++; return new Promise(() => {}) }
  })

  assert.equal(modelAttemptTimeoutMs, 120000, '用例推进的时间必须就是线上生效的超时值')
  let settled = false
  const pending = client.sendMessage('问题', { timeoutMs: modelAttemptTimeoutMs }).then(
    value => { settled = true; return value },
    error => { settled = true; throw error }
  )
  const rejected = assert.rejects(pending, /OpenAI timed out waiting for response/)

  await flushMicrotasks()
  assert.equal(requests, 1, '请求应已发出并挂住')
  assert.equal(settled, false, '未到点不应收场')

  t.mock.timers.tick(modelAttemptTimeoutMs - 1)
  await flushMicrotasks()
  assert.equal(settled, false, '差 1 毫秒都不该超时')

  t.mock.timers.tick(1)
  await rejected
  assert.equal(settled, true, '到点必须抛超时，交给上层切备用通道')
})

test('ResponsesAPI.sendMessage 到点抛 TimeoutError 并归 network（触发冷却，不等第 2 次同主通道）', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let requests = 0
  const client = new ResponsesAPI({
    apiKey: 'fixture-key',
    apiBaseUrl: 'https://hang-responses.example/v1',
    providerName: 'hang',
    maxModelTokens: 8192,
    maxResponseTokens: 1024,
    // 主通道挂起：与真实 fetch 一致，只在 abort 信号到来时拒绝，否则永不返回
    fetch: (url, options) => {
      requests++
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
      })
    }
  })

  assert.equal(modelAttemptTimeoutMs, 120000, '用例推进的时间必须就是线上生效的超时值')
  let settled = false
  let caught
  const pending = client.sendMessage('问题', { timeoutMs: modelAttemptTimeoutMs }).then(
    value => { settled = true; return value },
    error => { settled = true; caught = error; throw error }
  )
  const rejected = assert.rejects(pending, /OpenAI responses timed out waiting for response/)

  await flushMicrotasks()
  assert.equal(requests, 1, '请求应已发出并挂住')
  assert.equal(settled, false, '未到点不应收场')

  t.mock.timers.tick(modelAttemptTimeoutMs - 1)
  await flushMicrotasks()
  assert.equal(settled, false, '差 1 毫秒都不该超时')

  t.mock.timers.tick(1)
  await rejected
  assert.equal(settled, true, '到点必须收场')
  assert.equal(caught.name, 'TimeoutError')
  // 漏出 AbortError 会被归成 'aborted'：不冷却也不跳过同主通道第 2 次，要等 240s 才切备用
  assert.equal(classifyError(caught), 'network', '必须归 network 才会冷却并跳过重复 main')
})
