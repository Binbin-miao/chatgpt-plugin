import test from 'node:test'
import assert from 'node:assert/strict'
import { createScopeQueue, mergeQueuedMessages } from '../utils/scopeQueue.js'

function setup (options = {}) {
  let clock = 1000000
  const queue = createScopeQueue({ ...options, now: () => clock })
  return {
    queue,
    advance: ms => { clock += ms },
    setClock: value => { clock = value },
    now: () => clock
  }
}

test('G9 enqueue / drain：按到达顺序（时间序）取出并清空该 scope', () => {
  const { queue, advance, now } = setup()
  const base = now()
  assert.deepEqual(queue.enqueue('g1', { text: '第一条', userId: '1', nickname: '小明' }), { accepted: true, dropped: false })
  advance(5)
  assert.deepEqual(queue.enqueue('g1', { text: '第二条', userId: '2', nickname: '小红' }), { accepted: true, dropped: false })
  advance(5)
  queue.enqueue('g2', { text: '另一个群', userId: '3', nickname: '小刚' })
  assert.equal(queue.size(), 3)

  const drained = queue.drain('g1')
  assert.deepEqual(drained, [
    { text: '第一条', userId: '1', nickname: '小明', at: base },
    { text: '第二条', userId: '2', nickname: '小红', at: base + 5 }
  ])
  assert.deepEqual(queue.drain('g1'), [])
  assert.equal(queue.size(), 1)
  assert.equal(queue.drain('g2')[0].text, '另一个群')
  assert.equal(queue.size(), 0)
})

test('G9 每 scope 上限：满则丢弃最旧并标记 dropped，高压不无限增长', () => {
  const { queue } = setup({ maxPerScope: 3 })
  queue.enqueue('s', { text: 'a', nickname: 'A' })
  queue.enqueue('s', { text: 'b', nickname: 'B' })
  queue.enqueue('s', { text: 'c', nickname: 'C' })
  const result = queue.enqueue('s', { text: 'd', nickname: 'D' })
  assert.deepEqual(result, { accepted: true, dropped: true })
  assert.deepEqual(queue.drain('s').map(item => item.text), ['b', 'c', 'd'])

  // 高压：500 个 scope × 每条 scope 20 条，全局仍受 maxScopes / maxPerScope 约束
  const { queue: stressed } = setup({ maxScopes: 10, maxPerScope: 5 })
  for (let i = 0; i < 500; i++) {
    for (let j = 0; j < 20; j++) stressed.enqueue(`scope-${i}`, { text: `消息-${j}`, nickname: 'n' })
  }
  assert.equal(stressed.size(), 50)
})

test('G9 TTL：过期条目不参与 drain / size 清理，且过期 scope 会被回收', () => {
  const { queue, advance } = setup({ ttlMs: 1000, maxScopes: 2 })
  queue.enqueue('t1', { text: '新鲜的', nickname: 'A' })
  advance(500)
  queue.enqueue('t1', { text: '更新的', nickname: 'B' })
  const partial = queue.drain('t1')
  assert.deepEqual(partial.map(i => i.text), ['新鲜的', '更新的'])

  queue.enqueue('t2', { text: '会过期', nickname: 'C' })
  advance(1000) // 恰好到 ttl
  assert.deepEqual(queue.drain('t2'), [])
  assert.equal(queue.size(), 0)

  // 过期 scope 在新建时被清理，不占用 maxScopes 名额
  queue.enqueue('old', { text: 'old', nickname: 'A' })
  advance(2000)
  queue.enqueue('keep', { text: 'keep', nickname: 'B' })
  queue.enqueue('newer', { text: 'newer', nickname: 'C' })
  assert.deepEqual(queue.drain('old'), [])
  assert.equal(queue.drain('keep').length, 1)
  assert.equal(queue.drain('newer').length, 1)
})

test('G9 scope 上限：淘汰最旧 scope；clear 清空', () => {
  const { queue, advance } = setup({ maxScopes: 2 })
  queue.enqueue('s1', { text: '一', nickname: 'A' })
  advance(10)
  queue.enqueue('s2', { text: '二', nickname: 'B' })
  advance(10)
  queue.enqueue('s3', { text: '三', nickname: 'C' })
  assert.deepEqual(queue.drain('s1'), [])
  assert.equal(queue.drain('s2').length, 1)
  assert.equal(queue.drain('s3').length, 1)

  queue.enqueue('x', { text: 'x', nickname: 'X' })
  queue.clear('x')
  assert.equal(queue.size(), 0)
  queue.enqueue('y', { text: 'y' })
  queue.clear()
  assert.equal(queue.size(), 0)
})

test('G9 文本清洗与截断：单行、≤ maxTextLen，空文本拒收', () => {
  const { queue } = setup({ maxTextLen: 5 })
  assert.deepEqual(queue.enqueue('s', { text: '   \n\t  ' }), { accepted: false, dropped: false })
  assert.equal(queue.size(), 0)
  queue.enqueue('s', { text: '你好\n世界啊' })
  const [item] = queue.drain('s')
  assert.equal(item.text, '你好 世界')
  assert.equal(item.text.length, 5)
  assert.ok(!item.text.includes('\n'))
})

test('G9 排队条目保留 messageId 与主人标记；无值时不写字段（保持旧 drain 结构）', () => {
  const { queue } = setup()
  queue.enqueue('s', { text: '主人消息', userId: '1', nickname: '主人', messageId: 12345, isMaster: true })
  queue.enqueue('s', { text: '群友消息', userId: '2', nickname: '群友', isMaster: false })
  queue.enqueue('s', { text: '无附加字段', userId: '3', nickname: '路人' })
  const items = queue.drain('s')
  assert.equal(items[0].messageId, '12345')
  assert.equal(items[0].isMaster, true)
  assert.equal('isMaster' in items[1], false, 'false 不写入，避免误判')
  assert.equal('messageId' in items[2], false)
  assert.equal('isMaster' in items[2], false)
})

test('G9 mergeQueuedMessages：按行 昵称：正文，同文本去重，总长 ≤ maxChars', () => {
  const items = [
    { text: '第一条', userId: '1', nickname: '小明' },
    { text: '第二条', userId: '2', nickname: '小红' },
    { text: '第一条', userId: '3', nickname: '小刚' }, // 同文本去重
    { text: '没有昵称但有 userId', userId: '4', nickname: '' },
    { text: '   ' },
    null
  ]
  assert.equal(
    mergeQueuedMessages(items),
    '小明：第一条\n小红：第二条\n4：没有昵称但有 userId'
  )

  // 长度上限（含省略号，不超上限）
  const longItems = Array.from({ length: 10 }, (_, i) => ({ text: `很长的内容${i}`.repeat(5), nickname: `人${i}` }))
  const merged = mergeQueuedMessages(longItems, { maxChars: 40 })
  assert.ok(merged.length <= 40)
  assert.ok(merged.endsWith('…'))
  // 边界：空输入、0 上限、极小上限
  assert.equal(mergeQueuedMessages([]), '')
  assert.equal(mergeQueuedMessages(null), '')
  assert.equal(mergeQueuedMessages(items, { maxChars: 0 }), '')
  assert.equal(mergeQueuedMessages([{ text: 'abc', nickname: 'a' }], { maxChars: 1 }), '')
})
