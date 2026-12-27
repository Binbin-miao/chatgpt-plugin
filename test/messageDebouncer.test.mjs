// manual test: 待 B3-I 接入 test:* 脚本（B3-I）
import test from 'node:test'
import assert from 'node:assert/strict'
import { createMessageDebouncer } from '../utils/messageDebouncer.js'

/** 极简 fake timer：只支持 setTimeout/clearTimeout/advance，并统计 unref 调用次数 */
function createFakeTimers () {
  let nowMs = 0
  let seq = 0
  const pending = new Map()
  const unrefCalls = { count: 0 }
  const setTimeoutFn = (fn, ms) => {
    const id = ++seq
    pending.set(id, { at: nowMs + Math.max(0, Number(ms) || 0), fn })
    return { id, unref () { unrefCalls.count++ } }
  }
  const clearTimeoutFn = handle => {
    if (handle && typeof handle === 'object') pending.delete(handle.id)
  }
  const advance = ms => {
    const target = nowMs + ms
    while (true) {
      let nextId = null
      let next = null
      for (const [id, timer] of pending) {
        if (timer.at <= target && (!next || timer.at < next.at || (timer.at === next.at && id < nextId))) {
          next = timer
          nextId = id
        }
      }
      if (!next) break
      pending.delete(nextId)
      nowMs = next.at
      next.fn()
    }
    nowMs = target
  }
  return { setTimeoutFn, clearTimeoutFn, advance, now: () => nowMs, pending, unrefCalls }
}

function setup (overrides = {}) {
  const timers = createFakeTimers()
  const flushes = []
  const debouncer = createMessageDebouncer({
    debounceMs: 800,
    maxWaitMs: 2500,
    maxBatchMessages: 10,
    maxKeys: 10,
    onFlush: (key, items) => flushes.push({ key, items }),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    now: timers.now,
    ...overrides
  })
  return { timers, flushes, debouncer }
}

test('G8 防抖重置：持续有新消息时 debounce 窗口重新计时，合并为同 key 数组', () => {
  const { timers, flushes, debouncer } = setup()
  debouncer.push('A', 'm1')
  timers.advance(500)
  debouncer.push('A', 'm2')
  timers.advance(500) // 若未重置，首个定时器已在 800 触发
  assert.equal(flushes.length, 0)
  assert.equal(debouncer.size(), 1)
  timers.advance(300) // 最后一次 push 后 800ms
  assert.equal(flushes.length, 1)
  assert.deepEqual(flushes[0], { key: 'A', items: ['m1', 'm2'] })
  assert.equal(debouncer.size(), 0)
  assert.ok(timers.unrefCalls.count >= 2, '每个定时器都应调用 unref')
})

test('G8 maxWait 硬上限：刷屏持续重置 debounce 也会在首条后 maxWait 强制 flush', () => {
  const { timers, flushes, debouncer } = setup()
  debouncer.push('G', 'm0')
  for (let i = 1; i <= 4; i++) {
    timers.advance(500)
    debouncer.push('G', `m${i}`)
  }
  assert.equal(flushes.length, 0)
  timers.advance(400) // t=2400 < 2500
  assert.equal(flushes.length, 0)
  timers.advance(100) // t=2500：maxWait 到
  assert.equal(flushes.length, 1)
  assert.deepEqual(flushes[0].items, ['m0', 'm1', 'm2', 'm3', 'm4'])
  assert.equal(debouncer.size(), 0)

  // flush 后重新计时，新窗口首条从 t=2500 起算
  debouncer.push('G', 'next')
  timers.advance(799)
  assert.equal(flushes.length, 1)
  timers.advance(1)
  assert.equal(flushes.length, 2)
  assert.deepEqual(flushes[1].items, ['next'])
})

test('G8 条数上限：达到 maxBatchMessages 立即同步 flush 并清理定时器', () => {
  const { timers, flushes, debouncer } = setup({ maxBatchMessages: 3 })
  debouncer.push('B', 1)
  debouncer.push('B', 2)
  assert.equal(flushes.length, 0)
  debouncer.push('B', 3)
  assert.equal(flushes.length, 1)
  assert.deepEqual(flushes[0], { key: 'B', items: [1, 2, 3] })
  assert.equal(debouncer.size(), 0)
  assert.equal(timers.pending.size, 0, 'flush 后不残留定时器')
  timers.advance(10000)
  assert.equal(flushes.length, 1, '已 flush 的 key 不应再触发')
})

test('G8 key 上限淘汰：超 maxKeys 立即 flush 最旧 key（不丢消息），缓冲状态释放', () => {
  let clock = 100
  const { timers, flushes, debouncer } = setup({ maxKeys: 2, now: () => clock })
  debouncer.push('k1', 'a')
  clock = 200
  timers.advance(10)
  debouncer.push('k2', 'b')
  clock = 300
  timers.advance(10)
  debouncer.push('k3', 'c')
  assert.equal(flushes.length, 1)
  assert.deepEqual(flushes[0], { key: 'k1', items: ['a'] })
  assert.equal(debouncer.size(), 2)
  debouncer.flushAll()
  assert.deepEqual(flushes.slice(1).map(f => f.key), ['k2', 'k3'])
  assert.equal(debouncer.size(), 0)
})

test('G8 cancel / flushAll：取消不触发；flushAll 按序清空', () => {
  const { timers, flushes, debouncer } = setup()
  debouncer.push('A', 'a1')
  debouncer.push('B', 'b1')
  debouncer.cancel('A')
  assert.equal(debouncer.size(), 1)
  timers.advance(3000)
  assert.equal(flushes.length, 1)
  assert.deepEqual(flushes[0], { key: 'B', items: ['b1'] })
  assert.equal(debouncer.size(), 0)

  debouncer.push('C', 'c1')
  debouncer.push('D', 'd1')
  debouncer.flushAll()
  assert.deepEqual(flushes.slice(1), [
    { key: 'C', items: ['c1'] },
    { key: 'D', items: ['d1'] }
  ])
  assert.equal(debouncer.size(), 0)
  debouncer.cancel('不存在')
  timers.advance(10000)
  assert.equal(flushes.length, 3)
})

test('G8 onFlush 同步抛错被吞掉且状态已释放；缺少 onFlush 抛 TypeError', () => {
  const timers = createFakeTimers()
  const debouncer = createMessageDebouncer({
    debounceMs: 100,
    maxWaitMs: 500,
    maxBatchMessages: 2,
    onFlush: () => { throw new Error('boom') },
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    now: timers.now
  })
  assert.doesNotThrow(() => {
    debouncer.push('X', 1)
    debouncer.push('X', 2) // 触发同步 flush，onFlush 抛错
  })
  assert.equal(debouncer.size(), 0)
  assert.equal(timers.pending.size, 0)
  assert.throws(() => createMessageDebouncer(), TypeError)
})
