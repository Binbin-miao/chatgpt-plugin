import assert from 'node:assert/strict'
import test from 'node:test'
import {
  EMOTION_AMBIANCE_MAX_AGE_MS,
  EMOTION_PROMPT_HINT,
  EMOTION_STATE_PREFIX,
  EMOTION_STATE_TTL_SECONDS,
  buildAmbianceLine,
  emotionStateScope,
  extractEmotionTag,
  formatEmotionStateKey,
  loadEmotionState,
  saveEmotionState
} from '../utils/emotionState.js'
import { EMOTION_PROMPT_HINT as PROMPT_PLAN_HINT } from '../model/promptPlan.js'

/** 最小假 Redis：只实现 get/set，记录 set 的选项；可按键注入失败 */
function fakeRedis () {
  const store = new Map()
  const calls = []
  return {
    store,
    calls,
    async get (key) {
      return store.has(key) ? store.get(key) : null
    },
    async set (key, value, options) {
      calls.push({ key, value, options })
      store.set(key, value)
      return 'OK'
    }
  }
}

test('E3 新协议标签：结尾/开头/中间/带程度/全角冒号都能剥离', () => {
  assert.deepEqual(extractEmotionTag('今天真好[emotion:开心]'), {
    text: '今天真好', emotion: '开心', degree: 1, found: true
  })
  assert.deepEqual(extractEmotionTag('[emotion:开心:0.8]你来了'), {
    text: '你来了', emotion: '开心', degree: 0.8, found: true
  })
  assert.deepEqual(extractEmotionTag('好的 [emotion:生气：1.5] 我知道了').text, '好的 我知道了')
  assert.deepEqual(extractEmotionTag('好的[emotion:难过:0.6]').degree, 0.6)
  // 全角冒号同样识别
  assert.deepEqual(extractEmotionTag('嗯[emotion：害羞：0.4]').emotion, '害羞')
  assert.deepEqual(extractEmotionTag('  [emotion:开心]  '), {
    text: '', emotion: '开心', degree: 1, found: true
  })
})

test('E3 旧 TTS 标签：引号/空格/全角逗号/顿号都兼容', () => {
  assert.deepEqual(extractEmotionTag("这是回复['happy',1.5]"), {
    text: '这是回复', emotion: 'happy', degree: 1.5, found: true
  })
  assert.deepEqual(extractEmotionTag('[happy, 1.5]你好'), {
    text: '你好', emotion: 'happy', degree: 1.5, found: true
  })
  assert.deepEqual(extractEmotionTag('哎[‘sad’，0.6]').emotion, 'sad')
  assert.deepEqual(extractEmotionTag('哎[sad、0.6]').degree, 0.6)
  assert.deepEqual(extractEmotionTag('“嗯”[`angry`,2]').emotion, 'angry')
})

test('E3 多标签全部移除，情绪取位置最靠后的那个', () => {
  const result = extractEmotionTag("前面[emotion:开心:0.3]中间['happy',1.5]结尾[emotion:难过:0.9]")
  assert.equal(result.found, true)
  assert.equal(result.emotion, '难过')
  assert.equal(result.degree, 0.9)
  assert.equal(result.text, '前面中间结尾')
  assert.doesNotMatch(result.text, /emotion|happy|难过|\[|\]/)
})

test('E3 畸形标签与普通方括号内容原样保留，不误删', () => {
  const cases = [
    '[emotion:]',
    '[emotion:开心:abc]',
    '[emotion:开心:0.8.1]',
    '[emotion:abcdefghijklm]', // 13 个字母，超过 12 字符上限
    '[emotion:开心',
    '[开心]',
    '[开心, 1.5]', // 旧协议只认英文词? 见实现：中文也可，本用例改用普通方括号
    '[1, 2]',
    '[a, b]',
    '[注意:这里有3点]',
    '[]',
    '[链接](https://example.com)'
  ]
  for (const sample of cases) {
    const result = extractEmotionTag(sample)
    if (sample === '[开心, 1.5]') continue // 该形状与旧协议语义重合，另行断言
    assert.equal(result.found, false, `不应识别为标签：${sample}`)
    assert.equal(result.text, sample, `原文必须原样保留：${sample}`)
    assert.equal(result.emotion, undefined)
    assert.equal(result.degree, undefined)
  }
  // 中文 + 数字程度的旧格式属于合法旧协议，会被剥离
  assert.deepEqual(extractEmotionTag('[开心, 1.5]'), { text: '', emotion: '开心', degree: 1.5, found: true })
  // 畸形标签与合法标签混合：只剥合法的，畸形的留在正文里
  const mixed = extractEmotionTag('保留[emotion:]这一段[emotion:开心:0.5]')
  assert.equal(mixed.found, true)
  assert.equal(mixed.emotion, '开心')
  assert.equal(mixed.text, '保留[emotion:]这一段')
})

test('E3 无标签与异常输入：found=false、文本 trim、不抛错', () => {
  assert.deepEqual(extractEmotionTag('  普通回复  '), {
    text: '普通回复', emotion: undefined, degree: undefined, found: false
  })
  assert.deepEqual(extractEmotionTag(''), { text: '', emotion: undefined, degree: undefined, found: false })
  assert.deepEqual(extractEmotionTag(undefined), { text: '', emotion: undefined, degree: undefined, found: false })
  assert.deepEqual(extractEmotionTag(null), { text: '', emotion: undefined, degree: undefined, found: false })
  assert.equal(extractEmotionTag(123).text, '123')
})

test('E3 氛围行：≤60 字、含情绪与程度、过期/空状态返回空串', () => {
  const now = 1767225600000
  const line = buildAmbianceLine({ emotion: '开心', degree: 0.8, at: now }, now)
  assert.equal(line, '上一轮氛围：你当时情绪为「开心」（程度 0.8），回复时可自然延续但不要生硬提及。')
  assert.ok([...line].length <= 60, `氛围行必须 ≤ 60 字，实际 ${[...line].length}`)
  // 最长情绪词（12 字）+ 最大程度仍不超 60 字
  const longest = buildAmbianceLine({ emotion: '一二三四五六七八九十十一', degree: 2, at: now }, now)
  assert.ok([...longest].length <= 60, `最长词氛围行超长：${[...longest].length}`)
  // 缺程度就不写括号
  assert.equal(
    buildAmbianceLine({ emotion: '难过', at: now }, now),
    '上一轮氛围：你当时情绪为「难过」，回复时可自然延续但不要生硬提及。'
  )
  // 刚好 30 分钟仍有效，超过 1 毫秒即过期
  assert.notEqual(buildAmbianceLine({ emotion: '开心', degree: 1, at: now - EMOTION_AMBIANCE_MAX_AGE_MS }, now), '')
  assert.equal(buildAmbianceLine({ emotion: '开心', degree: 1, at: now - EMOTION_AMBIANCE_MAX_AGE_MS - 1 }, now), '')
  // 空 / 缺失 / 无时间戳
  assert.equal(buildAmbianceLine(null, now), '')
  assert.equal(buildAmbianceLine(undefined, now), '')
  assert.equal(buildAmbianceLine({}, now), '')
  assert.equal(buildAmbianceLine({ emotion: '开心', degree: 1 }, now), '')
  assert.equal(buildAmbianceLine({ emotion: '   ', degree: 1, at: now }, now), '')
})

test('E3 scope 与键：群聊带群号、私聊只带用户、重复前缀不叠加', () => {
  const groupEvent = { isGroup: true, group_id: '100', user_id: '123', sender: { user_id: '123' } }
  const privateEvent = { isGroup: false, user_id: '123', sender: { user_id: '123' } }
  assert.equal(emotionStateScope(groupEvent), 'group:100:123')
  assert.equal(emotionStateScope(privateEvent), 'user:123')
  assert.equal(emotionStateScope({}), '')
  assert.equal(emotionStateScope(null), '')
  assert.equal(formatEmotionStateKey(groupEvent), `${EMOTION_STATE_PREFIX}:group:100:123`)
  assert.equal(formatEmotionStateKey(privateEvent), `${EMOTION_STATE_PREFIX}:user:123`)
  assert.equal(formatEmotionStateKey('user:123'), `${EMOTION_STATE_PREFIX}:user:123`)
  assert.equal(formatEmotionStateKey(`${EMOTION_STATE_PREFIX}:user:123`), `${EMOTION_STATE_PREFIX}:user:123`)
  assert.equal(formatEmotionStateKey(''), '')
  assert.equal(formatEmotionStateKey({}), '')
})

test('E3 save/load：写带 TTL、值是小 JSON、读写可往返', async () => {
  const redis = fakeRedis()
  const key = formatEmotionStateKey({ isGroup: true, group_id: '100', user_id: '123', sender: { user_id: '123' } })
  const at = 1767225600000
  assert.equal(await saveEmotionState(redis, key, { emotion: '开心', degree: 0.8, at }), true)
  assert.equal(redis.calls.length, 1)
  assert.equal(redis.calls[0].key, 'CHATGPT:EMOTION_STATE:group:100:123')
  assert.deepEqual(redis.calls[0].options, { EX: EMOTION_STATE_TTL_SECONDS })
  assert.ok(redis.calls[0].value.length <= 80, `状态值应是很小的 JSON，实际 ${redis.calls[0].value.length} 字节`)

  assert.deepEqual(await loadEmotionState(redis, key), { emotion: '开心', degree: 0.8, at })
  // 也接受裸 scope 与事件对象
  assert.deepEqual(await loadEmotionState(redis, 'group:100:123'), { emotion: '开心', degree: 0.8, at })
  assert.deepEqual(await loadEmotionState(redis, { isGroup: true, group_id: '100', user_id: '123' }), { emotion: '开心', degree: 0.8, at })
})

test('E3 save/load：自定义 TTL、非法状态不写、缺键返回 null', async () => {
  const redis = fakeRedis()
  assert.equal(await saveEmotionState(redis, 'user:9', { emotion: '难过', degree: 0.5, at: 1 }, 60), true)
  assert.deepEqual(redis.calls[0].options, { EX: 60 })
  assert.equal(redis.calls[0].key, 'CHATGPT:EMOTION_STATE:user:9')
  // 非法 TTL 回退默认
  await saveEmotionState(redis, 'user:9', { emotion: '开心', degree: 1, at: 1 }, 0)
  assert.deepEqual(redis.calls[1].options, { EX: EMOTION_STATE_TTL_SECONDS })
  // 缺情绪或空键：不写
  const before = redis.calls.length
  assert.equal(await saveEmotionState(redis, 'user:9', { emotion: '' }, 60), false)
  assert.equal(await saveEmotionState(redis, '', { emotion: '开心' }, 60), false)
  assert.equal(await saveEmotionState(redis, 'user:9', null, 60), false)
  assert.equal(redis.calls.length, before)
  // 缺键
  assert.equal(await loadEmotionState(redis, 'user:404'), null)
})

test('E3 save/load：Redis 异常与脏数据静默降级', async () => {
  const throwing = {
    async get () { throw new Error('connect ECONNREFUSED') },
    async set () { throw new Error('connect ECONNREFUSED') }
  }
  assert.equal(await saveEmotionState(throwing, 'user:1', { emotion: '开心' }, 60), false)
  assert.equal(await loadEmotionState(throwing, 'user:1'), null)
  // 客户端缺失/方法不全
  assert.equal(await saveEmotionState(null, 'user:1', { emotion: '开心' }), false)
  assert.equal(await loadEmotionState({}, 'user:1'), null)
  // 脏数据：非 JSON / JSON 但不是情绪对象 / 缺 at
  const dirty = fakeRedis()
  dirty.store.set(`${EMOTION_STATE_PREFIX}:user:1`, 'not-json')
  dirty.store.set(`${EMOTION_STATE_PREFIX}:user:2`, JSON.stringify({ degree: 1, at: 1 }))
  dirty.store.set(`${EMOTION_STATE_PREFIX}:user:3`, JSON.stringify({ emotion: '开心', degree: 1 }))
  dirty.store.set(`${EMOTION_STATE_PREFIX}:user:4`, JSON.stringify('text'))
  assert.equal(await loadEmotionState(dirty, 'user:1'), null)
  assert.equal(await loadEmotionState(dirty, 'user:2'), null)
  assert.equal(await loadEmotionState(dirty, 'user:3'), null)
  assert.equal(await loadEmotionState(dirty, 'user:4'), null)
  // 缺 degree 补 1；越界 degree 夹到 [0, 2]
  dirty.store.set(`${EMOTION_STATE_PREFIX}:user:5`, JSON.stringify({ emotion: '开心', at: 1 }))
  dirty.store.set(`${EMOTION_STATE_PREFIX}:user:6`, JSON.stringify({ emotion: '开心', degree: 99, at: 1 }))
  assert.deepEqual(await loadEmotionState(dirty, 'user:5'), { emotion: '开心', degree: 1, at: 1 })
  assert.deepEqual(await loadEmotionState(dirty, 'user:6'), { emotion: '开心', degree: 2, at: 1 })
})

test('E3 提示常量与 promptPlan 共用同一份文案', () => {
  assert.equal(EMOTION_PROMPT_HINT, PROMPT_PLAN_HINT, '两处必须逐字节一致，不能各写一份')
  assert.ok(EMOTION_PROMPT_HINT.includes('[emotion:情绪词]'))
  assert.ok(EMOTION_PROMPT_HINT.includes('[emotion:开心]'))
  assert.ok(EMOTION_PROMPT_HINT.length <= 100, '一句指令不宜过长，避免挤占稳定段缓存预算')
})
