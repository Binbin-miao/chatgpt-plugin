import test from 'node:test'
import assert from 'node:assert/strict'
import { createConcurrencyLimiter, normalizeMaxConcurrent } from '../utils/concurrencyLimiter.js'

test('normalizeMaxConcurrent：非法值回退，1–32 夹取', () => {
  assert.equal(normalizeMaxConcurrent(undefined, 4), 4)
  assert.equal(normalizeMaxConcurrent('abc', 4), 4)
  assert.equal(normalizeMaxConcurrent(0, 4), 4)
  assert.equal(normalizeMaxConcurrent(-2, 4), 4)
  assert.equal(normalizeMaxConcurrent(2.9), 2)
  assert.equal(normalizeMaxConcurrent(999), 32)
})

test('并发上限：达到上限后排队，release 后按 FIFO 放行，release 幂等', async () => {
  const limiter = createConcurrencyLimiter({ maxConcurrent: 2, maxQueue: 8, defaultWaitMs: 1000 })
  const r1 = await limiter.acquire()
  const r2 = await limiter.acquire()
  assert.equal(typeof r1, 'function')
  assert.equal(typeof r2, 'function')
  assert.deepEqual(limiter.stats(), { limit: 2, active: 2, queued: 0, peakActive: 2 })

  const order = []
  let rel3
  let rel4
  const p3 = limiter.acquire().then(release => { order.push(3); rel3 = release })
  const p4 = limiter.acquire().then(release => { order.push(4); rel4 = release })
  assert.equal(limiter.stats().queued, 2)

  r1()
  r1() // 幂等：不能多释放一个名额
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(order, [3], 'r1 释放后只放行队首 p3')
  assert.equal(limiter.stats().active, 2, 'r2 与 p3 各占一个名额，幂等调用没多扣')
  assert.equal(limiter.stats().queued, 1)

  rel3()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(order, [3, 4], 'p3 释放后再放行 p4（FIFO）')
  assert.equal(limiter.stats().active, 2)

  r2()
  rel4()
  await p3
  await p4
  assert.equal(limiter.stats().active, 0)
  assert.equal(limiter.stats().queued, 0)
})

test('waitMs=0：满了立即返回 null，不进入等待队列', async () => {
  const limiter = createConcurrencyLimiter({ maxConcurrent: 1, maxQueue: 4 })
  const release = await limiter.acquire({ waitMs: 0 })
  assert.equal(await limiter.acquire({ waitMs: 0 }), null)
  assert.equal(limiter.stats().queued, 0)
  release()
  const again = await limiter.acquire({ waitMs: 0 })
  assert.equal(typeof again, 'function')
  again()
})

test('等待队列有界：队列满时立即返回 null，不堆积等待者', async () => {
  const limiter = createConcurrencyLimiter({ maxConcurrent: 1, maxQueue: 2, defaultWaitMs: 1000 })
  const release = await limiter.acquire()
  const w1 = limiter.acquire()
  const w2 = limiter.acquire()
  const rejected = await limiter.acquire()
  assert.equal(rejected, null, '超过 maxQueue 的请求直接拒绝')
  assert.equal(limiter.stats().queued, 2)
  limiter.clear()
  assert.equal(await w1, null)
  assert.equal(await w2, null)
  release()
})

test('等待超时：到期返回 null 并移出队列，不泄漏名额', async () => {
  // 限流器等待定时器 unref 过（生产里不阻止进程退出），单测需自己留一个 ref 定时器撑住事件循环
  const keepAlive = setTimeout(() => {}, 200)
  try {
    const limiter = createConcurrencyLimiter({ maxConcurrent: 1, maxQueue: 4, defaultWaitMs: 20 })
    const release = await limiter.acquire()
    const started = Date.now()
    const result = await limiter.acquire({ waitMs: 15 })
    assert.equal(result, null)
    assert.ok(Date.now() - started >= 10)
    assert.equal(limiter.stats().queued, 0)
    assert.equal(limiter.stats().active, 1, '超时不占用名额')
    release()
    const after = await limiter.acquire({ waitMs: 0 })
    assert.equal(typeof after, 'function')
    after()
  } finally {
    clearTimeout(keepAlive)
  }
})

test('setLimit 动态调整：调大可立即放行等待者', async () => {
  const limiter = createConcurrencyLimiter({ maxConcurrent: 1, maxQueue: 4, defaultWaitMs: 1000 })
  const release = await limiter.acquire()
  const waiter = limiter.acquire()
  assert.equal(limiter.stats().active, 1)
  limiter.setLimit(2)
  const release2 = await waiter
  assert.equal(typeof release2, 'function')
  assert.equal(limiter.stats().active, 2)
  assert.equal(limiter.stats().peakActive, 2)
  limiter.setLimit(1)
  assert.equal(limiter.stats().limit, 1)
  release()
  release2()
  assert.equal(limiter.stats().active, 0)
})
