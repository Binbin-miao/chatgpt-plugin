// manual test: 待 B3-I 接入 test:* 脚本（B3-I）
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeBotAliases,
  isCalledByName,
  hasAtOtherMarker,
  shouldStrictBlockReply
} from '../utils/groupTrigger.js'

const SELF = '999'

test('G6 normalizeBotAliases：主名并入、去重保序、过滤空值、上限 10', () => {
  assert.deepEqual(normalizeBotAliases({ botName: '派蒙', aliases: ['小派', '派蒙', '  ', 'Paimon'] }), ['派蒙', '小派', 'Paimon'])
  // 大小写去重、保留首个写法
  assert.deepEqual(normalizeBotAliases({ botName: 'Bot', aliases: ['bot', 'BOT', '小B'] }), ['Bot', '小B'])
  // 空输入
  assert.deepEqual(normalizeBotAliases(), [])
  assert.deepEqual(normalizeBotAliases({ botName: '', aliases: ['', '   '] }), [])
  // 主名优先并入且总上限 10
  const many = Array.from({ length: 15 }, (_, i) => `别名${i}`)
  const list = normalizeBotAliases({ botName: '派蒙', aliases: many })
  assert.equal(list.length, 10)
  assert.equal(list[0], '派蒙')
  // 字符串别名
  assert.deepEqual(normalizeBotAliases({ aliases: '小派, 派蒙、PAIMON' }), ['小派', '派蒙', 'PAIMON'])
})

test('G6 isCalledByName：包含任一别名即命中，忽略大小写与前导 @', () => {
  assert.equal(isCalledByName('派蒙你好', ['派蒙']), true)
  assert.equal(isCalledByName('Paimon 在吗', ['paimon']), true)
  assert.equal(isCalledByName('@小派 帮我看看', ['@小派']), true)
  assert.equal(isCalledByName('@小派 帮我看看', ['小派']), true)
  assert.equal(isCalledByName('今天天气不错', ['派蒙', '小派']), false)
  assert.equal(isCalledByName('', ['派蒙']), false)
  assert.equal(isCalledByName('派蒙', []), false)
  assert.equal(isCalledByName('派蒙', ['', '@', '  ']), false)
  assert.equal(isCalledByName(null, ['派蒙']), false)
})

test('G6 hasAtOtherMarker：e.at / message 段 / CQ 码，排除 self 与 all', () => {
  // e.at
  assert.equal(hasAtOtherMarker({ at: '123' }, SELF), true)
  assert.equal(hasAtOtherMarker({ at: SELF }, SELF), false)
  assert.equal(hasAtOtherMarker({ at: 'all' }, SELF), false)
  assert.equal(hasAtOtherMarker({ at: 123 }, SELF), true)
  // e.message segments
  assert.equal(hasAtOtherMarker({ message: [{ type: 'at', qq: '123' }] }, SELF), true)
  assert.equal(hasAtOtherMarker({ message: [{ type: 'at', qq: SELF }] }, SELF), false)
  assert.equal(hasAtOtherMarker({ message: [{ type: 'at', qq: 'all' }] }, SELF), false)
  assert.equal(hasAtOtherMarker({ message: [{ type: 'text', text: 'hi' }] }, SELF), false)
  assert.equal(hasAtOtherMarker({ message: [{ type: 'at', id: '456' }] }, SELF), true)
  // CQ 码：raw_message / msg
  assert.equal(hasAtOtherMarker({ raw_message: 'hi [CQ:at,qq=123] there' }, SELF), true)
  assert.equal(hasAtOtherMarker({ raw_message: 'hi [CQ:at,qq=999] there' }, SELF), false)
  assert.equal(hasAtOtherMarker({ raw_message: 'hi [CQ:at,qq=all]' }, SELF), false)
  assert.equal(hasAtOtherMarker({ msg: '看下 [CQ:at,qq=123,name=某人]' }, SELF), true)
  // 缺省 selfId 回退 e.self_id
  assert.equal(hasAtOtherMarker({ self_id: SELF, message: [{ type: 'at', qq: SELF }] }), false)
  assert.equal(hasAtOtherMarker({ self_id: SELF, message: [{ type: 'at', qq: '123' }] }), true)
  // 空 / 无 at
  assert.equal(hasAtOtherMarker({ msg: '纯文字' }, SELF), false)
  assert.equal(hasAtOtherMarker(null, SELF), false)
})

test('G6 shouldStrictBlockReply：strict 关闭恒 false；只 @ 别人且未叫 bot 才收紧', () => {
  const other = { self_id: SELF, msg: '你看这个', message: [{ type: 'at', qq: '123' }] }
  assert.equal(shouldStrictBlockReply(other, { botName: '派蒙', aliases: ['小派'], strict: false }), false)
  assert.equal(shouldStrictBlockReply(other, { botName: '派蒙', aliases: ['小派'], strict: true }), true)
  // 正文喊到别名 / bot 名 → 不收紧
  assert.equal(shouldStrictBlockReply({ ...other, msg: '小派你看这个' }, { botName: '派蒙', aliases: ['小派'], strict: true }), false)
  assert.equal(shouldStrictBlockReply({ ...other, msg: '派蒙你看这个' }, { botName: '派蒙', aliases: [], strict: true }), false)
  // @bot（标志位 / message 段 / CQ 码）→ 不收紧
  assert.equal(shouldStrictBlockReply({ ...other, atme: true }, { botName: '派蒙', strict: true }), false)
  assert.equal(shouldStrictBlockReply({ ...other, atBot: true }, { botName: '派蒙', strict: true }), false)
  assert.equal(shouldStrictBlockReply({ ...other, at: SELF }, { botName: '派蒙', strict: true }), false)
  assert.equal(shouldStrictBlockReply({ ...other, raw_message: '[CQ:at,qq=999] 在吗' }, { botName: '派蒙', strict: true }), false)
  // 没有 @ 任何人 → 不收紧
  assert.equal(shouldStrictBlockReply({ self_id: SELF, msg: '随便聊聊' }, { botName: '派蒙', strict: true }), false)
  // 只 @all → 不收紧（不误伤 @全体）
  assert.equal(shouldStrictBlockReply({ self_id: SELF, msg: '通知', message: [{ type: 'at', qq: 'all' }] }, { botName: '派蒙', strict: true }), false)
  // 别名为空且 strict 开启：只 @ 别人仍收紧
  assert.equal(shouldStrictBlockReply(other, { strict: true }), true)
  // 异常输入
  assert.equal(shouldStrictBlockReply(null, { strict: true }), false)
})
