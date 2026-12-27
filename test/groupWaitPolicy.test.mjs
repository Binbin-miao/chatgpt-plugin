import test from 'node:test'
import assert from 'node:assert/strict'

const {
  computeReplyWait,
  shouldMidWake,
  MID_WAKE_WINDOW_MS,
} = await import('../utils/groupWaitPolicy.js')

test('G11 computeReplyWait：waitForMoreMs≤0 时与原逻辑逐值等价', () => {
  // 最后活动 5000 + 静默 10000 - 当前 1000 = 14000
  assert.deepEqual(
    computeReplyWait({ now: 1000, lastActivity: 5000, lastSenderId: 'u1', recentSenderId: 'u1' }),
    { waitMs: 14000, reason: 'quiet' }
  )
  assert.deepEqual(
    computeReplyWait({ now: 1000, lastActivity: 5000, waitForMoreMs: 0, quietMs: 10000 }),
    { waitMs: 14000, reason: 'quiet' }
  )
  // 已超过静默窗口 → 0
  assert.deepEqual(
    computeReplyWait({ now: 20000, lastActivity: 5000 }),
    { waitMs: 0, reason: 'quiet' }
  )
  // 自定义 quietMs
  assert.deepEqual(
    computeReplyWait({ now: 1000, lastActivity: 5000, quietMs: 2000 }),
    { waitMs: 6000, reason: 'quiet' }
  )
})

test('G11 computeReplyWait：开启后同人连续发言追加等待，不同人维持静默', () => {
  const base = { now: 1000, lastActivity: 5000, quietMs: 10000, waitForMoreMs: 3000, maxWaitMs: 30000, firstActivityAt: 5000 }
  assert.deepEqual(
    computeReplyWait({ ...base, lastSenderId: 'u1', recentSenderId: 'u1' }),
    { waitMs: 17000, reason: 'same-sender' }
  )
  assert.deepEqual(
    computeReplyWait({ ...base, lastSenderId: 'u2', recentSenderId: 'u1' }),
    { waitMs: 14000, reason: 'quiet' }
  )
  // 缺少发送者信息不视为同人
  assert.deepEqual(
    computeReplyWait({ ...base, lastSenderId: 'u1' }),
    { waitMs: 14000, reason: 'quiet' }
  )
  assert.deepEqual(
    computeReplyWait({ ...base, lastSenderId: '', recentSenderId: '' }),
    { waitMs: 14000, reason: 'quiet' }
  )
})

test('G11 computeReplyWait：总等待不超过 maxWaitMs（自首次活动起）', () => {
  // 首次活动 0、当前 1000、maxWait 5000 → 最多再等 4000
  assert.deepEqual(
    computeReplyWait({
      now: 1000, lastActivity: 5000, firstActivityAt: 0, maxWaitMs: 5000,
      quietMs: 10000, waitForMoreMs: 3000, lastSenderId: 'u1', recentSenderId: 'u1',
    }),
    { waitMs: 4000, reason: 'max-wait' }
  )
  // 追加等待刚好超过上限：same 期望 13000 > maxRemaining 11500
  assert.deepEqual(
    computeReplyWait({
      now: 1000, lastActivity: 1000, firstActivityAt: 500, maxWaitMs: 12000,
      quietMs: 10000, waitForMoreMs: 3000, lastSenderId: 'u1', recentSenderId: 'u1',
    }),
    { waitMs: 11500, reason: 'max-wait' }
  )
  // 非同一人但基础静默已超过 maxWait 上限也封顶
  assert.deepEqual(
    computeReplyWait({
      now: 1000, lastActivity: 5000, firstActivityAt: 0, maxWaitMs: 5000,
      quietMs: 10000, waitForMoreMs: 3000, lastSenderId: 'u2', recentSenderId: 'u1',
    }),
    { waitMs: 4000, reason: 'max-wait' }
  )
  // 追加等待正好等于上限 → 不算超限，保持 same-sender
  assert.deepEqual(
    computeReplyWait({
      now: 1000, lastActivity: 1000, firstActivityAt: 0, maxWaitMs: 14000,
      quietMs: 10000, waitForMoreMs: 3000, lastSenderId: 'u1', recentSenderId: 'u1',
    }),
    { waitMs: 13000, reason: 'same-sender' }
  )
  // 上限已用完 → 0 且原因 max-wait
  assert.deepEqual(
    computeReplyWait({
      now: 20000, lastActivity: 5000, firstActivityAt: 0, maxWaitMs: 5000,
      quietMs: 10000, waitForMoreMs: 3000, lastSenderId: 'u1', recentSenderId: 'u1',
    }),
    { waitMs: 0, reason: 'max-wait' }
  )
})

test('G11 computeReplyWait：非法数字按 0/默认处理，不抛', () => {
  assert.deepEqual(
    computeReplyWait({ now: 'abc', lastActivity: null, quietMs: 'bad', waitForMoreMs: 'bad', maxWaitMs: 'bad' }),
    { waitMs: 10000, reason: 'quiet' }
  )
  assert.deepEqual(computeReplyWait(), { waitMs: 10000, reason: 'quiet' })
  const negative = computeReplyWait({ now: 5000, lastActivity: 1000, quietMs: -100, waitForMoreMs: -1 })
  assert.equal(negative.reason, 'quiet')
  assert.ok(negative.waitMs >= 0)
  // firstActivityAt 缺失时以 lastActivity 为锚点
  const noFirst = computeReplyWait({
    now: 1000, lastActivity: 2000, quietMs: 10000, waitForMoreMs: 3000, maxWaitMs: 5000,
    lastSenderId: 'u1', recentSenderId: 'u1',
  })
  // base = 11000, desired = 14000, maxRemaining = 2000 + 5000 - 1000 = 6000 → 6000 max-wait
  assert.deepEqual(noFirst, { waitMs: 6000, reason: 'max-wait' })
})

test('G11 shouldMidWake：Bot 发言后对方新消息、非 @、限额内才唤醒', () => {
  const base = { botLastReplyAt: 100000, now: 110000, memberMessageAt: 105000 }
  assert.equal(MID_WAKE_WINDOW_MS, 60000)
  assert.equal(shouldMidWake(base), true)

  // 被 @ 不走软唤醒
  assert.equal(shouldMidWake({ ...base, mentionedBot: true }), false)
  // 对方消息在 Bot 发言之前/同一时刻 → 不唤醒
  assert.equal(shouldMidWake({ ...base, memberMessageAt: 99999 }), false)
  assert.equal(shouldMidWake({ ...base, memberMessageAt: 100000 }), false)
  // 对方消息晚于当前时间 → 不唤醒
  assert.equal(shouldMidWake({ ...base, memberMessageAt: 120000 }), false)
  // Bot 发言超过 60s → 不唤醒
  assert.equal(shouldMidWake({ botLastReplyAt: 100000, now: 160001, memberMessageAt: 150000 }), false)
  // 边界 60000 仍算 60s 内
  assert.equal(shouldMidWake({ botLastReplyAt: 100000, now: 160000, memberMessageAt: 150000 }), true)
  // Bot 发言时间在未来或非法 → 不唤醒
  assert.equal(shouldMidWake({ botLastReplyAt: 200000, now: 100000, memberMessageAt: 150000 }), false)
  assert.equal(shouldMidWake({ botLastReplyAt: 0, now: 110000, memberMessageAt: 105000 }), false)
  assert.equal(shouldMidWake({ botLastReplyAt: 'abc', now: 110000, memberMessageAt: 105000 }), false)
  // 正在处理中 → 不唤醒
  assert.equal(shouldMidWake({ ...base, busy: true }), false)
})

test('G11 shouldMidWake：每分钟限额与时间窗过滤', () => {
  const base = { botLastReplyAt: 100000, now: 110000, memberMessageAt: 105000 }

  // 默认每分钟 1 次：已有一次窗口内唤醒 → 拒绝
  assert.equal(shouldMidWake({ ...base, recentMidWake: [108000] }), false)
  // 窗口外的旧记录不计入
  assert.equal(shouldMidWake({ ...base, recentMidWake: [1000, 49999] }), true)
  // 刚好 60s 前的记录不计入（窗口为 <60s）
  assert.equal(shouldMidWake({ ...base, recentMidWake: [50000] }), true)
  // 限额 2 时可再唤醒一次
  assert.equal(shouldMidWake({ ...base, recentMidWake: [108000], limitPerMinute: 2 }), true)
  assert.equal(shouldMidWake({ ...base, recentMidWake: [108000, 109000], limitPerMinute: 2 }), false)
  // 非法/未来时间戳忽略
  assert.equal(shouldMidWake({ ...base, recentMidWake: ['bad', null, 200000] }), true)
  // limitPerMinute ≤ 0 禁用
  assert.equal(shouldMidWake({ ...base, limitPerMinute: 0 }), false)
  assert.equal(shouldMidWake({ ...base, limitPerMinute: -3 }), false)
  // 非数组 recentMidWake 容错
  assert.equal(shouldMidWake({ ...base, recentMidWake: 'bad' }), true)
})
