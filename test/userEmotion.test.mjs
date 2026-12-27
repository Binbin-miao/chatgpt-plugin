import assert from 'node:assert/strict'
import test from 'node:test'
import {
  USER_EMOTION_HINT_THRESHOLD,
  USER_EMOTION_LABELS,
  USER_EMOTION_LEXICON,
  USER_EMOTION_MAX_TEXT_LENGTH,
  detectUserEmotion,
  formatUserEmotionHint
} from '../utils/userEmotion.js'

test('E7 典型句子：生气/难过/焦虑/开心方向正确且强度合理', () => {
  const angry = detectUserEmotion('气死我了！！！')
  assert.equal(angry.emotion, 'angry')
  assert.ok(angry.intensity >= 0.6 && angry.intensity <= 1, `生气强度应偏高，实际 ${angry.intensity}`)

  const sad = detectUserEmotion('呜呜呜……好难过')
  assert.equal(sad.emotion, 'sad')
  assert.ok(sad.intensity >= 0.5 && sad.intensity <= 1, `难过强度应偏高，实际 ${sad.intensity}`)

  const anxious = detectUserEmotion('怎么办啊？？？')
  assert.equal(anxious.emotion, 'anxious')
  assert.ok(anxious.intensity >= 0.5 && anxious.intensity <= 1, `焦虑强度应偏高，实际 ${anxious.intensity}`)

  const happy = detectUserEmotion('哈哈哈太好了')
  assert.equal(happy.emotion, 'happy')
  assert.ok(happy.intensity >= 0.5 && happy.intensity <= 1, `开心强度应偏高，实际 ${happy.intensity}`)

  const thanks = detectUserEmotion('谢谢你')
  assert.equal(thanks.emotion, 'happy')

  const annoyed = detectUserEmotion('烦死了，别烦我')
  assert.equal(annoyed.emotion, 'angry')
})

test('E7 标点只调强度：同样的词加感叹号/问号后强度上升', () => {
  const plain = detectUserEmotion('生气')
  const shouted = detectUserEmotion('生气！！')
  assert.equal(plain.emotion, 'angry')
  assert.equal(shouted.emotion, 'angry')
  assert.ok(shouted.intensity > plain.intensity, `标点应推高强度：${plain.intensity} → ${shouted.intensity}`)

  const plainWorry = detectUserEmotion('担心')
  const askedWorry = detectUserEmotion('担心？？？')
  assert.equal(askedWorry.emotion, 'anxious')
  assert.ok(askedWorry.intensity > plainWorry.intensity)
})

test('E7 中性/空输入：无命中返回 neutral + 0，不误伤正常词', () => {
  const neutrals = [
    '今天中午吃了面条',
    '请把操作说明发我', // 不能因「操」被误判为生气
    '这个方案很可靠', // 不能因「靠」被误判
    '明天上午十点开会',
    '   ',
    '',
    null,
    undefined
  ]
  for (const sample of neutrals) {
    assert.deepEqual(detectUserEmotion(sample), { emotion: 'neutral', intensity: 0 }, `不应命中：${sample}`)
  }
  assert.deepEqual(detectUserEmotion({ toString: () => '气死我了' }).emotion, 'angry', '非字符串输入按字符串处理')
})

test('E7 长文本先截断 1000 字：截断外的情绪词不参与判定', () => {
  assert.equal(USER_EMOTION_MAX_TEXT_LENGTH, 1000)
  const tailHidden = '嗯'.repeat(1100) + '气死我了！！！'
  assert.deepEqual(detectUserEmotion(tailHidden), { emotion: 'neutral', intensity: 0 })

  const headVisible = '气死我了！！！' + '嗯'.repeat(1100)
  assert.equal(detectUserEmotion(headVisible).emotion, 'angry')

  // 1000 字边界上的词要算进去
  const atEdge = '嗯'.repeat(998) + '生气'
  assert.equal(detectUserEmotion(atEdge).emotion, 'angry')
  const pastEdge = '嗯'.repeat(999) + '生气'
  assert.equal(detectUserEmotion(pastEdge).emotion, 'neutral')
})

test('E7 判定结果始终在合法范围：emotion 有标签、intensity ∈ [0, 1]', () => {
  const samples = ['气死我了！！！', '呜呜', '急死我了？？？', '哈哈', '随便聊聊', '***']
  for (const sample of samples) {
    const result = detectUserEmotion(sample)
    assert.ok(Object.hasOwn(USER_EMOTION_LABELS, result.emotion), `未知情绪：${result.emotion}`)
    assert.ok(result.intensity >= 0 && result.intensity <= 1, `强度越界：${result.intensity}`)
  }
})

test('E7 词表约束：≤ 100 词、按类冻结、类别齐全，全部可读', () => {
  const categories = Object.keys(USER_EMOTION_LEXICON)
  assert.deepEqual(categories.sort(), ['angry', 'anxious', 'happy', 'sad'])
  let total = 0
  for (const category of categories) {
    const words = USER_EMOTION_LEXICON[category]
    assert.ok(words.length > 0, `${category} 词表不能为空`)
    total += words.length
    for (const word of words) {
      assert.equal(typeof word, 'string')
      assert.ok(word.length >= 1 && word.length <= 4, `词条过长：${word}`)
      assert.ok(detectUserEmotion(word).intensity > 0, `词条自身应能命中：${word}`)
    }
  }
  assert.ok(total <= 100, `词表总量必须 ≤ 100 词，实际 ${total}`)
})

test('E7 提示文案：非中性且强度 ≥ 0.35 才生成，≤ 40 字', () => {
  assert.equal(USER_EMOTION_HINT_THRESHOLD, 0.35)
  assert.equal(
    formatUserEmotionHint({ emotion: 'angry', intensity: 0.8 }),
    '对方当前可能有些生气（规则判断，仅供参考）。'
  )
  assert.equal(
    formatUserEmotionHint({ emotion: 'sad', intensity: 0.5 }),
    '对方当前可能有些难过（规则判断，仅供参考）。'
  )
  assert.equal(formatUserEmotionHint({ emotion: 'anxious', intensity: 0.35 }), '对方当前可能有些焦虑（规则判断，仅供参考）。')
  assert.equal(formatUserEmotionHint({ emotion: 'happy', intensity: 1 }), '对方当前可能有些开心（规则判断，仅供参考）。')

  for (const label of Object.values(USER_EMOTION_LABELS)) {
    const text = formatUserEmotionHint({ emotion: Object.keys(USER_EMOTION_LABELS).find(key => USER_EMOTION_LABELS[key] === label), intensity: 0.8 })
    if (label === '中性') {
      assert.equal(text, '', '中性不生成提示')
      continue
    }
    assert.ok([...text].length <= 40, `提示必须 ≤ 40 字：${[...text].length}`)
  }

  // 门槛以下 / 中性 / 脏输入都不生成
  assert.equal(formatUserEmotionHint({ emotion: 'angry', intensity: 0.34 }), '')
  assert.equal(formatUserEmotionHint({ emotion: 'neutral', intensity: 1 }), '')
  assert.equal(formatUserEmotionHint({ emotion: 'unknown', intensity: 1 }), '')
  assert.equal(formatUserEmotionHint({ emotion: 'angry', intensity: Number.NaN }), '')
  assert.equal(formatUserEmotionHint(null), '')
  assert.equal(formatUserEmotionHint(undefined), '')
})

test('E7 端到端：检测结果直接拼提示', () => {
  const hint = formatUserEmotionHint(detectUserEmotion('气死我了！！！'))
  assert.equal(hint, '对方当前可能有些生气（规则判断，仅供参考）。')
  assert.equal(formatUserEmotionHint(detectUserEmotion('今天吃了面条')), '')
})
