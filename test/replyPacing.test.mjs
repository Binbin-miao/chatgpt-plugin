import assert from 'node:assert/strict'
import test from 'node:test'
import { EMOTION_PACE_FACTOR, planReplyPacing, planGroupDelays, groupPlainText } from '../utils/replyPacing.js'

/** 固定抖动：rng 返回 0.5 → 抖动系数正好 1.0，结果完全确定 */
const steady = () => 0.5
const sum = list => list.reduce((total, value) => total + value, 0)

test('E5 空输入与单段：不造段、不等待', () => {
  assert.deepEqual(planReplyPacing([]), { segments: [], delays: [] })
  assert.deepEqual(planReplyPacing(null), { segments: [], delays: [] })
  assert.deepEqual(planReplyPacing(undefined), { segments: [], delays: [] })
  assert.deepEqual(planReplyPacing(['', '   ']), { segments: [], delays: [] })
  assert.deepEqual(planReplyPacing('单条文本'), { segments: ['单条文本'], delays: [0] })
  // 过滤非字符串与空段
  assert.deepEqual(
    planReplyPacing(['第一段', '', 123, '  第二段  '], { rng: steady, minDelayMs: 100, maxDelayMs: 100 }),
    { segments: ['第一段', '第二段'], delays: [100, 0] }
  )
})

test('E5 超过 maxSegments 合并到最后一段，文字一个不丢', () => {
  const input = ['一', '二', '三', '四', '五', '六', '七', '八']
  const { segments, delays } = planReplyPacing(input, { maxSegments: 4, rng: steady })
  assert.equal(segments.length, 4)
  assert.deepEqual(segments.slice(0, 3), ['一', '二', '三'])
  assert.equal(segments[3], ['四', '五', '六', '七', '八'].join('\n'))
  assert.equal(delays.length, 4)
  assert.equal(delays.at(-1), 0)
  // 全部原文都在
  for (const piece of input) assert.ok(segments.join('\n').includes(piece), `丢了文字：${piece}`)
  // 默认上限 6
  const six = planReplyPacing(input)
  assert.equal(six.segments.length, 6)
  assert.equal(six.segments.at(-1), ['六', '七', '八'].join('\n'))
  // maxSegments 非法/小于 1 时按 1 处理
  const one = planReplyPacing(['甲', '乙'], { maxSegments: 0 })
  assert.deepEqual(one.segments, [['甲', '乙'].join('\n')])
  assert.deepEqual(one.delays, [0])
})

test('E5 短段快、长段慢：基准延迟随段长线性增长并被 clamp 到 [min, max]', () => {
  const opts = { minDelayMs: 800, maxDelayMs: 3500, rng: steady }
  const short = planReplyPacing(['短', '尾'], opts).delays[0]
  const medium = planReplyPacing(['十'.repeat(21), '尾'], opts).delays[0]
  const long = planReplyPacing(['长'.repeat(36), '尾'], opts).delays[0]
  assert.equal(short, 800, '≤6 字取下限')
  assert.equal(medium, 800 + (3500 - 800) * 0.5, '21 字取中点')
  assert.equal(long, 3500, '≥36 字取上限')
  // 超长段仍被上限夹住
  assert.equal(planReplyPacing(['超'.repeat(200), '尾'], opts).delays[0], 3500)
})

test('E5 情绪方向：excited/happy/angry 加速，sad/tired/shy 放慢，中英文等价', () => {
  const segments = ['十'.repeat(21), '尾'] // 基准 3000（min 1000 / max 5000）
  const opts = { minDelayMs: 1000, maxDelayMs: 5000, rng: steady, intensity: 1 }
  const delayOf = extra => planReplyPacing(segments, { ...opts, ...extra }).delays[0]

  const neutral = delayOf({})
  assert.equal(neutral, 3000)
  assert.equal(delayOf({ emotion: 'excited' }), 2100)
  assert.equal(delayOf({ emotion: 'happy' }), 2400)
  assert.equal(delayOf({ emotion: 'angry' }), 2550)
  assert.equal(delayOf({ emotion: 'shy' }), 3450)
  assert.equal(delayOf({ emotion: 'tired' }), 3750)
  assert.equal(delayOf({ emotion: 'sad' }), 3900)
  // 中文情绪词（E3 标签里就是中文）与英文同系数
  assert.equal(delayOf({ emotion: '开心' }), delayOf({ emotion: 'happy' }))
  assert.equal(delayOf({ emotion: '难过' }), delayOf({ emotion: 'sad' }))
  assert.equal(delayOf({ emotion: '兴奋' }), delayOf({ emotion: 'excited' }))
  assert.equal(delayOf({ emotion: '生气' }), delayOf({ emotion: 'angry' }))
  assert.equal(delayOf({ emotion: '疲惫' }), delayOf({ emotion: 'tired' }))
  assert.equal(delayOf({ emotion: '害羞' }), delayOf({ emotion: 'shy' }))
  // 未收录情绪 / 非字符串按无情绪处理
  assert.equal(delayOf({ emotion: 'curious' }), neutral)
  assert.equal(delayOf({ emotion: null }), neutral)
  // 方向：加速组 < 中性 < 放慢组
  for (const fast of ['excited', 'happy', 'angry']) {
    assert.ok(delayOf({ emotion: fast }) < neutral, `${fast} 应加速`)
  }
  for (const slow of ['sad', 'tired', 'shy']) {
    assert.ok(delayOf({ emotion: slow }) > neutral, `${slow} 应放慢`)
  }
})

test('E5 intensity 0..1 线性放大情绪系数，缺省仍保留半个系数', () => {
  const segments = ['十'.repeat(21), '尾']
  const opts = { minDelayMs: 1000, maxDelayMs: 5000, rng: steady }
  const delayOf = extra => planReplyPacing(segments, { ...opts, ...extra }).delays[0]

  const neutral = delayOf({})
  const excited0 = delayOf({ emotion: 'excited', intensity: 0 })
  const excitedHalf = delayOf({ emotion: 'excited', intensity: 0.5 })
  const excitedFull = delayOf({ emotion: 'excited', intensity: 1 })
  const excitedOver = delayOf({ emotion: 'excited', intensity: 9 }) // 越界夹到 1
  assert.ok(excitedFull < excitedHalf && excitedHalf < excited0 && excited0 < neutral,
    `强度应单调放大：${excitedFull} < ${excitedHalf} < ${excited0} < ${neutral}`)
  assert.equal(excitedOver, excitedFull, 'intensity 越界按 1 处理')
  // intensity 0 → 半个系数：excited 0.7 → 0.85
  assert.equal(excited0, Math.round(3000 * 0.85))
  // 无情绪时 intensity 不改变结果
  assert.equal(delayOf({ intensity: 1 }), neutral)
})

test('E5 抖动仅 ±10%，rng 注入后完全确定', () => {
  const segments = ['十'.repeat(21), '尾']
  const opts = { minDelayMs: 1000, maxDelayMs: 9000 }
  const middle = planReplyPacing(segments, { ...opts, rng: () => 0.5 }).delays[0]
  const low = planReplyPacing(segments, { ...opts, rng: () => 0 }).delays[0]
  const high = planReplyPacing(segments, { ...opts, rng: () => 1 }).delays[0]
  // 21 字基准 1000 + 8000*0.5 = 5000
  assert.equal(middle, 5000)
  assert.equal(low, 4500)
  assert.equal(high, 5500)
  // 同一 rng 重放结果一致
  const rng = () => 0.25
  const once = planReplyPacing(['甲'.repeat(16), '乙'.repeat(24), '尾'], { ...opts, rng })
  const twice = planReplyPacing(['甲'.repeat(16), '乙'.repeat(24), '尾'], { ...opts, rng })
  assert.deepEqual(once, twice)
  // 不给 rng 也能跑，且仍在 [min, max] 内
  const random = planReplyPacing(['甲'.repeat(16), '乙'.repeat(24), '尾'], { minDelayMs: 800, maxDelayMs: 3500 })
  for (const delay of random.delays.slice(0, -1)) {
    assert.ok(delay >= 800 && delay <= 3500 && Number.isInteger(delay), `延迟越界或非整数：${delay}`)
  }
  assert.equal(random.delays.at(-1), 0)
})

test('E5 总等待上限：优先保住每段下限再压缩，总和不超 maxTotalMs', () => {
  const longSegments = Array.from({ length: 5 }, () => '长'.repeat(40))
  // 每段 3500 → 总 17500，超 9000
  const fitted = planReplyPacing(longSegments, { minDelayMs: 800, maxDelayMs: 3500, maxTotalMs: 9000, rng: steady })
  assert.equal(fitted.delays.length, 5)
  assert.equal(fitted.delays.at(-1), 0)
  assert.ok(sum(fitted.delays) <= 9000, `总等待超上限：${sum(fitted.delays)}`)
  assert.ok(sum(fitted.delays) >= 9000 - 4, `压缩后应基本用满上限：${sum(fitted.delays)}`)
  for (const delay of fitted.delays.slice(0, -1)) {
    assert.ok(delay >= 800 && delay <= 3500, `压缩后仍应在 [min, max] 内：${delay}`)
  }
})

test('E5 总上限连每段下限都容不下时，总上限优先（允许低于 minDelayMs）', () => {
  const segments = Array.from({ length: 5 }, () => '长'.repeat(40))
  const fitted = planReplyPacing(segments, { minDelayMs: 800, maxDelayMs: 3500, maxTotalMs: 2000, rng: steady })
  assert.ok(sum(fitted.delays) <= 2000, `总等待超上限：${sum(fitted.delays)}`)
  assert.ok(fitted.delays.some(delay => delay < 800), '此分支允许低于下限')
  assert.equal(fitted.delays.at(-1), 0)

  // maxTotalMs=0 → 全部 0
  assert.deepEqual(
    planReplyPacing(segments, { maxTotalMs: 0, rng: steady }).delays,
    [0, 0, 0, 0, 0]
  )

  // 未超上限时原样返回，不做任何缩放
  const relaxed = planReplyPacing(['短', '短'], { minDelayMs: 800, maxDelayMs: 3500, maxTotalMs: 9000, rng: steady })
  assert.deepEqual(relaxed.delays, [800, 0])
})

test('E5 参数容错：非法/倒挂的阈值不产生 NaN 或负数', () => {
  const segments = ['甲'.repeat(20), '乙'.repeat(20), '尾']
  const weird = planReplyPacing(segments, { minDelayMs: -100, maxDelayMs: 50, maxTotalMs: 1000, maxSegments: 'x', rng: steady })
  assert.equal(weird.segments.length, 3)
  for (const delay of weird.delays) {
    assert.ok(Number.isFinite(delay) && delay >= 0, `非法延迟：${delay}`)
  }
  assert.equal(weird.delays.at(-1), 0)
  // maxDelayMs < minDelayMs 时按 minDelayMs 兜底
  const inverted = planReplyPacing(['甲'.repeat(40), '尾'], { minDelayMs: 500, maxDelayMs: 100, rng: steady })
  assert.equal(inverted.delays[0], 500)
  // 乱传 rng 不炸
  const badRng = planReplyPacing(['甲', '尾'], { minDelayMs: 100, maxDelayMs: 200, rng: () => Number.NaN })
  assert.ok(Number.isFinite(badRng.delays[0]))
})

test('E5 EMOTION_PACE_FACTOR 表：方向与区间固定', () => {
  assert.equal(Object.isFrozen(EMOTION_PACE_FACTOR), true)
  for (const key of ['excited', 'happy', 'angry']) {
    const factor = EMOTION_PACE_FACTOR[key]
    assert.ok(factor >= 0.7 && factor <= 0.85, `${key} 应在 0.7~0.85：${factor}`)
  }
  for (const key of ['sad', 'tired', 'shy']) {
    const factor = EMOTION_PACE_FACTOR[key]
    assert.ok(factor >= 1.15 && factor <= 1.3, `${key} 应在 1.15~1.3：${factor}`)
  }
})

test('E5 planGroupDelays：真实分组含 segment 对象时不丢组，延迟只按纯文本计算', () => {
  const at = qq => ({ type: 'at', qq })
  const groups = [
    ['你好', at('1')],
    [at('2')],
    ['这是一段明显更长的第二组回复文本', at('3')],
    ['尾巴', at('4')],
  ]
  assert.equal(groupPlainText(groups[0]), '你好')
  assert.equal(groupPlainText(groups[1]), '')
  assert.equal(groupPlainText(groups[2]), '这是一段明显更长的第二组回复文本')
  assert.equal(groupPlainText(undefined), '')

  const delays = planGroupDelays(groups, { minDelayMs: 100, maxDelayMs: 400, rng: steady })
  assert.equal(delays.length, groups.length, '延迟数组与原始分组等长，不能因 segment 被滤空')
  assert.deepEqual(delays.map(d => d > 0), [true, false, true, false], '纯 segment 组延迟为 0，末组为 0')
  assert.ok(delays[2] > delays[0], '长文本组延迟应大于短文本组')
  assert.ok(delays.every(delay => Number.isFinite(delay) && delay >= 0))

  // 超过默认 maxSegments(6) 的分组也不能被合并/丢失：每段仍各自获得延迟
  const many = Array.from({ length: 8 }, (_, i) => [`分段${i}${'字'.repeat(i * 3)}`])
  const manyDelays = planGroupDelays(many, { minDelayMs: 100, maxDelayMs: 400, rng: steady })
  assert.equal(manyDelays.length, 8)
  assert.equal(manyDelays.at(-1), 0)
  assert.ok(manyDelays.slice(0, -1).every(delay => delay > 0))

  // 空输入 / 纯 segment 输入都不产生等待
  assert.deepEqual(planGroupDelays([]), [])
  assert.deepEqual(planGroupDelays([[at('1')], [at('2')]]), [0, 0])
  assert.deepEqual(
    planGroupDelays([['短'], ['长'.repeat(40)]], { minDelayMs: 100, maxDelayMs: 100, rng: steady }),
    [100, 0]
  )
})
