import test from 'node:test'
import assert from 'node:assert/strict'

const {
  findCrossGroupPromotionCandidates,
  formatPromotionPreview,
  applyCrossGroupPromotions,
} = await import('../utils/memory/crossGroupPromotion.js')

function row(groupId, factKey, factValue, extra = {}) {
  return {
    groupId,
    scope: 'user_group',
    userId: '10001',
    factKey,
    factValue,
    text: `${factKey}：${factValue}`,
    kind: 'preference',
    confidence: 0.8,
    importance: 0.6,
    ...extra,
  }
}

test('M7 findCrossGroupPromotionCandidates：≥2 个不同群才产生，同群重复不算', () => {
  const sameGroup = [
    row('g1', 'preference.food', '火锅', { text: '喜欢吃火锅' }),
    row('g1', 'preference.food', '火锅', { text: '喜欢吃火锅' }),
    row('g1', 'preference.food', '火锅', { confidence: 0.99 }),
  ]
  assert.deepEqual(findCrossGroupPromotionCandidates(sameGroup), [])

  const crossGroup = [
    row('g1', 'preference.food', '火锅', { text: '喜欢吃火锅', confidence: 0.7, importance: 0.5 }),
    row('g2', 'preference.food', '火锅', { text: '喜欢吃火锅', confidence: 0.95, importance: 0.9 }),
  ]
  const candidates = findCrossGroupPromotionCandidates(crossGroup)
  assert.equal(candidates.length, 1)
  assert.deepEqual(candidates[0], {
    factKey: 'preference.food',
    factValue: '火锅',
    text: '喜欢吃火锅',
    kind: 'preference',
    evidenceGroups: ['g1', 'g2'],
    confidence: 0.95,
    importance: 0.9,
    suggestedScope: 'user',
  })
})

test('M7 只接受 scope=user_group，minGroups 可调，不修改原数组', () => {
  const rows = [
    row('g1', 'identity.city', '上海'),
    row('g2', 'identity.city', '上海', { scope: 'group' }),
    row('g3', 'identity.city', '上海', { scope: 'user' }),
    row('', 'identity.city', '上海'),
    row('g4', 'preference.music', '爵士'),
  ]
  const snapshot = JSON.stringify(rows)
  const strict = findCrossGroupPromotionCandidates(rows)
  assert.deepEqual(strict, [])

  const mixed = [
    row('g1', 'identity.city', '上海'),
    row('g2', 'identity.city', '上海'),
    row('g3', 'identity.city', '上海'),
    row('g1', 'identity.city', '上海'),
  ]
  assert.equal(findCrossGroupPromotionCandidates(mixed).length, 1)
  assert.equal(findCrossGroupPromotionCandidates(mixed, { minGroups: 3 }).length, 1)
  assert.equal(findCrossGroupPromotionCandidates(mixed, { minGroups: 4 }).length, 0)
  // minGroups 低于 2 仍按 2 处理（跨群语义）
  assert.equal(findCrossGroupPromotionCandidates([row('g1', 'a.b', 'x')], { minGroups: 1 }).length, 0)
  assert.equal(JSON.stringify(rows), snapshot)
})

test('M7 归一化去重：大小写/空白/标点差异合并为一组，evidenceGroups 不重复', () => {
  const rows = [
    row('g1', ' Preference.Food ', ' Hot Pot! ', { text: '喜欢吃火锅' }),
    row('g2', 'preference.food', 'hotpot', { text: '' }),
    row('g2', 'preference.food', 'hot-pot', { text: '重复群不计入证据' }),
    row('g3', 'preference.food', 'HOT POT', { text: '另一个群也提到' }),
  ]
  const candidates = findCrossGroupPromotionCandidates(rows)
  assert.equal(candidates.length, 1)
  assert.deepEqual(candidates[0].evidenceGroups, ['g1', 'g2', 'g3'])
  assert.equal(candidates[0].text, '喜欢吃火锅')
  assert.equal(candidates[0].kind, 'preference')
})

test('M7 formatPromotionPreview：空返回空串，≤5 条且 ≤400 字', () => {
  assert.equal(formatPromotionPreview([]), '')
  assert.equal(formatPromotionPreview(null), '')

  const many = Array.from({ length: 8 }, (_, i) => ({
    factKey: `preference.k${i}`,
    factValue: `值${i}`,
    text: `这是第 ${i} 条很长的偏好描述${'啊'.repeat(60)}`,
    evidenceGroups: ['g1', 'g2', 'g3'],
  }))
  const preview = formatPromotionPreview(many)
  assert.ok(preview.length <= 400, `预览过长: ${preview.length}`)
  const itemLines = preview.split('\n').filter(line => line.startsWith('- '))
  assert.ok(itemLines.length <= 5)
  assert.ok(itemLines.length >= 1)
  assert.match(itemLines[0], /3 个群/)
  assert.equal(formatPromotionPreview([{}]), '')
})

test('M7 applyCrossGroupPromotions：默认 dry-run 不写；apply:true 才逐条写一次并统计失败', async () => {
  const candidates = [
    { factKey: 'identity.city', factValue: '上海' },
    { factKey: ' identity.city ', factValue: ' 上海 ' },
    { factKey: 'preference.food', factValue: '火锅' },
    { factKey: 'preference.music', factValue: '爵士' },
  ]

  const calls = []
  const write = async (candidate, ctx) => {
    calls.push([candidate.factKey, candidate.factValue, ctx])
    if (candidate.factKey === 'preference.music') throw new Error('store down')
    if (candidate.factKey === 'preference.food') return { ok: false, reason: 'dup' }
    return { ok: true }
  }

  const dry = await applyCrossGroupPromotions(candidates, { write, store: { add() {} } })
  assert.equal(dry.written, 0)
  assert.equal(dry.failed, 0)
  assert.equal(dry.candidates.length, 4)
  assert.equal(calls.length, 0, 'dry-run 不得调用 write')

  const noWrite = await applyCrossGroupPromotions(candidates, { apply: true })
  assert.equal(noWrite.written, 0)
  assert.equal(calls.length, 0)

  const applied = await applyCrossGroupPromotions(candidates, { apply: true, write, store: { name: 's' } })
  assert.equal(applied.written, 1)
  assert.equal(applied.failed, 2)
  // 去重后：上海、火锅、爵士各写一次
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.map(item => item[0]), ['identity.city', 'preference.food', 'preference.music'])
  assert.deepEqual(calls[0][2], { store: { name: 's' } })
})

test('M7 applyCrossGroupPromotions：空/非法输入不抛', async () => {
  const result = await applyCrossGroupPromotions(null, { apply: true, write: async () => ({ ok: true }) })
  assert.deepEqual(result, { written: 0, failed: 0, candidates: [] })
  const mixed = await applyCrossGroupPromotions([null, 'bad', { factKey: 'a.b', factValue: 'c' }], {
    apply: true,
    write: async () => ({ ok: true }),
  })
  assert.equal(mixed.written, 1)
  assert.equal(mixed.failed, 0)
})
