// manual test: 待 B3-I 接入 test:* 脚本（B3-I）
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  formatQuoteTime,
  formatQuotedMessage,
  formatPreviousMessage,
  formatQuoteContext
} from '../utils/quoteContext.js'

function localMs (hh, mm) {
  return new Date(2026, 4, 6, hh, mm, 30).getTime()
}

test('G5 formatQuoteTime：合法时间戳输出 [HH:mm]，非法/缺失返回空串', () => {
  assert.equal(formatQuoteTime(localMs(9, 5)), '[09:05]')
  assert.equal(formatQuoteTime(localMs(23, 59)), '[23:59]')
  assert.equal(formatQuoteTime(localMs(0, 0)), '[00:00]')
  for (const bad of [null, undefined, 0, -1, NaN, 'abc', Infinity, {}]) {
    assert.equal(formatQuoteTime(bad), '')
  }
  assert.equal(formatQuoteTime(String(localMs(7, 8))), '[07:08]')
})

test('G5 formatQuotedMessage：与 common.js 对应的 markdown 引用块', () => {
  const block = formatQuotedMessage({
    senderNickname: '小明',
    sourceTimeMs: localMs(9, 5),
    lines: ['第一行', '第二行']
  })
  assert.equal(block, '> ##### [09:05] 小明：\n> ---\n> 第一行\n> 第二行')

  // 无时间：只有昵称
  assert.equal(
    formatQuotedMessage({ senderNickname: '小红', lines: ['你好'] }),
    '> ##### 小红：\n> ---\n> 你好'
  )
  // 无昵称：纯引用行（与 common.js 一致）
  assert.equal(
    formatQuotedMessage({ lines: '第一行\n第二行' }),
    '> 第一行\n> 第二行'
  )
  // 空输入
  assert.equal(formatQuotedMessage(), '')
  assert.equal(formatQuotedMessage({ senderNickname: '小明', lines: [] }), '')
  assert.equal(formatQuotedMessage({ senderNickname: '小明', lines: ['   ', ''] }), '')
})

test('G5 formatQuotedMessage：总长 ≤ 1200 且自定义上限生效', () => {
  const manyLines = Array.from({ length: 100 }, (_, i) => `这是第${i}行引用内容`.repeat(3))
  const block = formatQuotedMessage({ senderNickname: '小明', sourceTimeMs: localMs(9, 5), lines: manyLines })
  assert.ok(block.length <= 1200)
  assert.ok(block.endsWith('…'))
  const tiny = formatQuotedMessage({ senderNickname: '小明', lines: ['一条很长的引用内容哈哈哈'] }, { maxChars: 18 })
  assert.ok(tiny.length <= 18)
  assert.ok(tiny.startsWith('> '))
  // 预算放不下任何一行 → 空串
  assert.equal(formatQuotedMessage({ senderNickname: '小明', lines: ['内容'] }, { maxChars: 2 }), '')
})

test('G5 formatPreviousMessage：格式、截断 120 字、空返回空串', () => {
  assert.equal(
    formatPreviousMessage({ senderNickname: '小明', text: '你好呀', atMs: localMs(9, 5) }),
    '（紧接的上一条：[09:05] 小明：你好呀）'
  )
  assert.equal(
    formatPreviousMessage({ senderNickname: '小明', text: '你好呀' }),
    '（紧接的上一条：小明：你好呀）'
  )
  assert.equal(
    formatPreviousMessage({ text: '没有昵称' }),
    '（紧接的上一条：没有昵称）'
  )
  // 正文换行压成一行并截断到 120 字
  const longText = '字'.repeat(200)
  const previous = formatPreviousMessage({ senderNickname: '小明', text: longText, atMs: localMs(9, 5) })
  const body = previous.slice('（紧接的上一条：[09:05] 小明：'.length, -1)
  assert.equal(body.length, 120)
  assert.ok(body.endsWith('…'))
  assert.ok(!previous.includes('\n'))
  // 空值
  assert.equal(formatPreviousMessage({ senderNickname: '小明', text: '' }), '')
  assert.equal(formatPreviousMessage({ senderNickname: '小明', text: '  \n ' }), '')
  assert.equal(formatPreviousMessage(), '')
})

test('G5 formatQuoteContext：无前文只输出引用块，有前文才拼接', () => {
  const quote = { senderNickname: '小明', sourceTimeMs: localMs(9, 5), lines: ['旧消息'] }
  const quoteBlock = formatQuotedMessage(quote)
  assert.equal(formatQuoteContext({ quote }), quoteBlock)
  assert.equal(formatQuoteContext({ quote, previous: null }), quoteBlock)

  const previous = { senderNickname: '小红', text: '紧接的消息', atMs: localMs(9, 6) }
  const prevLine = formatPreviousMessage(previous)
  assert.equal(formatQuoteContext({ quote, previous }), `${quoteBlock}\n${prevLine}`)

  // 平铺 quote 字段也兼容；两者都空返回空串
  assert.equal(formatQuoteContext({ ...quote }), quoteBlock)
  assert.equal(formatQuoteContext(), '')
  assert.equal(formatQuoteContext({ previous }), prevLine)
})
