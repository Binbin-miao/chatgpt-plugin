import test from 'node:test'
import assert from 'node:assert/strict'

const {
  scoreProvider,
  createLeaseTracker,
  pickProvider,
} = await import('../utils/providerLoadBalancer.js')

test('X3 scoreProvider：默认满分，失败/延迟/占位各自降分且方向单调', () => {
  assert.equal(scoreProvider(), 1)
  assert.equal(scoreProvider(null), 1)
  assert.equal(scoreProvider({}), 1)

  assert.equal(scoreProvider({ rollingSuccessRate: 1 }), 1)
  assert.equal(scoreProvider({ rollingSuccessRate: 0.5 }), 0.75)
  assert.equal(scoreProvider({ rollingSuccessRate: 0 }), 0.5)

  assert.equal(scoreProvider({ recentFailures: 1 }), 0.9)
  assert.equal(scoreProvider({ avgLatencyMs: 2000 }), 0.9)
  assert.equal(scoreProvider({ inflight: 1 }), 0.95)

  // 越差越低
  assert.ok(scoreProvider({ recentFailures: 3 }) < scoreProvider({ recentFailures: 1 }))
  assert.ok(scoreProvider({ avgLatencyMs: 5000 }) < scoreProvider({ avgLatencyMs: 500 }))
  assert.ok(scoreProvider({ inflight: 3 }) < scoreProvider({ inflight: 1 }))
  assert.ok(scoreProvider({ rollingSuccessRate: 0.2 }) < scoreProvider({ rollingSuccessRate: 0.8 }))

  // 非法/越界输入归一，结果始终在 0..1
  assert.equal(scoreProvider({ rollingSuccessRate: 'abc' }), 1)
  assert.equal(scoreProvider({ rollingSuccessRate: 5 }), 1)
  assert.equal(scoreProvider({ rollingSuccessRate: -1 }), 0.5)
  assert.equal(scoreProvider({ recentFailures: -2, avgLatencyMs: -1, inflight: 'x' }), 1)
  const worst = scoreProvider({ rollingSuccessRate: 0, recentFailures: 1e9, avgLatencyMs: 1e9, inflight: 1e9 })
  assert.ok(worst >= 0 && worst < 0.001, `最差分应贴近 0: ${worst}`)
  // 确定性
  assert.equal(scoreProvider({ rollingSuccessRate: 0.7, recentFailures: 2, avgLatencyMs: 800, inflight: 2 }),
    scoreProvider({ rollingSuccessRate: 0.7, recentFailures: 2, avgLatencyMs: 800, inflight: 2 }))
})

test('X3 createLeaseTracker：占位/释放/幂等/空 key', () => {
  const leases = createLeaseTracker()
  assert.equal(leases.inflight('a'), 0)
  assert.equal(leases.size(), 0)

  assert.equal(leases.acquire('a'), true)
  assert.equal(leases.inflight('a'), 1)
  assert.equal(leases.acquire('a'), true)
  assert.equal(leases.inflight('a'), 2)
  assert.equal(leases.size(), 1)

  assert.equal(leases.release('a'), false)
  assert.equal(leases.inflight('a'), 1)
  assert.equal(leases.release('a'), true)
  assert.equal(leases.inflight('a'), 0)
  assert.equal(leases.size(), 0)
  // 幂等：重复 release 不抛、不产生负数
  assert.equal(leases.release('a'), false)
  assert.equal(leases.inflight('a'), 0)

  // 空 key 被忽略
  assert.equal(leases.acquire(''), false)
  assert.equal(leases.acquire(null), false)
  assert.equal(leases.release(''), false)
  assert.equal(leases.inflight(''), 0)
  assert.equal(leases.size(), 0)
})

test('X3 createLeaseTracker：TTL 懒清理', () => {
  let clock = 1000
  const leases = createLeaseTracker({ ttlMs: 500, now: () => clock })
  leases.acquire('a')
  assert.equal(leases.inflight('a'), 1)

  clock = 1500
  assert.equal(leases.inflight('a'), 1, '恰好等于 ttl 不算过期')

  clock = 1501
  assert.equal(leases.inflight('a'), 0)
  assert.equal(leases.size(), 0)
  assert.equal(leases.cleanup(), 0)

  // 再次 acquire 刷新时间戳
  leases.acquire('b') // at 1501
  clock = 1800
  leases.acquire('b') // 299ms 未过期 → 刷新到 1800，count=2
  clock = 2299
  assert.equal(leases.inflight('b'), 2, '刷新后应仍在有效期内')
  clock = 2301
  assert.equal(leases.inflight('b'), 0)
})

test('X3 createLeaseTracker：Map 上限淘汰最旧（LRU 刷新）', () => {
  const leases = createLeaseTracker({ maxEntries: 3, ttlMs: 60000 })
  assert.equal(leases.acquire('a'), true)
  leases.acquire('b')
  leases.acquire('c')
  assert.equal(leases.size(), 3)

  leases.acquire('d')
  assert.equal(leases.size(), 3, '不得超过 maxEntries')
  assert.equal(leases.inflight('a'), 0, '最旧的 a 被淘汰')
  assert.equal(leases.inflight('b'), 1)
  assert.equal(leases.inflight('d'), 1)

  // 重新 acquire 会刷新为最近使用
  leases.acquire('b')
  leases.acquire('e')
  assert.equal(leases.size(), 3)
  assert.equal(leases.inflight('c'), 0, 'c 成为最旧被淘汰')
  assert.equal(leases.inflight('b'), 2)
  assert.equal(leases.inflight('d'), 1)
  assert.equal(leases.inflight('e'), 1)
})

test('X3 pickProvider：按分数降序，排除空名/exclude，稳定 tie-break，不修改入参', () => {
  assert.equal(pickProvider(), null)
  assert.equal(pickProvider({ providers: [] }), null)
  assert.equal(pickProvider({ providers: [null, 123, '  '] }), null)
  assert.equal(pickProvider({ providers: ['a'], exclude: ['a'] }), null)

  const stats = {
    a: { rollingSuccessRate: 0.5 },
    b: { rollingSuccessRate: 1 },
    c: { rollingSuccessRate: 0.8, recentFailures: 3 },
  }
  const providers = ['a', 'b', 'c']
  const snapshot = JSON.stringify({ providers, stats })
  const picked = pickProvider({ providers, statsByProvider: stats })
  assert.equal(picked.provider, 'b')
  assert.equal(picked.score, 1)
  assert.equal(picked.reserved, false, '未传 leases 时 reserved=false')
  assert.equal(JSON.stringify({ providers, stats }), snapshot, '不得修改入参')

  assert.equal(pickProvider({ providers, statsByProvider: stats, exclude: ['b'] }).provider, 'a')
  assert.equal(pickProvider({ providers: ['a', 'b'], statsByProvider: { a: {}, b: {} } }).provider, 'a')
  assert.equal(pickProvider({ providers: ['b', 'a'], statsByProvider: { a: {}, b: {} } }).provider, 'b')
  // Map 形态的 statsByProvider
  const statsMap = new Map([
    ['a', { rollingSuccessRate: 0 }],
    ['b', {}],
  ])
  assert.equal(pickProvider({ providers: ['a', 'b'], statsByProvider: statsMap }).provider, 'b')
  // 未知 stats 视为默认（满分）
  assert.equal(pickProvider({ providers: ['a', 'b'], statsByProvider: { a: { rollingSuccessRate: 0.2 } } }).provider, 'b')
})

test('X3 pickProvider：选中即 leases.acquire 占位；acquire 异常时降级 reserved=false', () => {
  let clock = 0
  const leases = createLeaseTracker({ ttlMs: 60000, now: () => clock })
  const picked = pickProvider({
    providers: ['p1', 'p2'],
    statsByProvider: { p1: { rollingSuccessRate: 0.3 }, p2: { rollingSuccessRate: 0.9 } },
    leases,
  })
  assert.equal(picked.provider, 'p2')
  assert.equal(picked.reserved, true)
  assert.equal(leases.inflight('p2'), 1)
  assert.equal(leases.inflight('p1'), 0)

  leases.release('p2')
  assert.equal(leases.inflight('p2'), 0)

  const broken = { acquire: () => { throw new Error('lease down') } }
  const degraded = pickProvider({
    providers: ['p1'],
    statsByProvider: { p1: {} },
    leases: broken,
  })
  assert.equal(degraded.provider, 'p1')
  assert.equal(degraded.reserved, false)

  // acquire 返回 false 也按未占位处理
  const refused = pickProvider({ providers: ['p1'], leases: { acquire: () => false } })
  assert.equal(refused.provider, 'p1')
  assert.equal(refused.reserved, false)
})
