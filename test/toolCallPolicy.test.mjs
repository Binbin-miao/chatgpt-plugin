import assert from 'node:assert/strict'
import test from 'node:test'
import {
  canonicalToolArgs,
  createToolCallGuard,
  limitToolResult,
  normalizeToolName,
  resolveToolName,
  stringifyToolResult,
  toolCallFingerprint
} from '../utils/toolCallPolicy.js'

test('参数规范化与键顺序无关，嵌套对象同样稳定', () => {
  const a = canonicalToolArgs({ b: 1, a: { y: 2, x: [3, { d: 4, c: 5 }] } })
  const b = canonicalToolArgs({ a: { x: [3, { c: 5, d: 4 }], y: 2 }, b: 1 })
  assert.equal(a, b)
  assert.equal(a, '{"a":{"x":[3,{"c":5,"d":4}],"y":2},"b":1}')
  assert.equal(toolCallFingerprint('lookup', { a: 1, b: 2 }), toolCallFingerprint('lookup', { b: 2, a: 1 }))
  assert.notEqual(toolCallFingerprint('lookup', { a: 1 }), toolCallFingerprint('lookup', { a: 2 }))
  assert.notEqual(toolCallFingerprint('lookup', { a: 1 }), toolCallFingerprint('search', { a: 1 }))
})

test('同参数重复调用：允许 2 次，第 3 次起熔断；换参数不受影响', () => {
  const guard = createToolCallGuard()
  assert.equal(guard.check('lookup', { q: 'x', page: 1 }).blocked, false)
  assert.equal(guard.check('lookup', { page: 1, q: 'x' }).blocked, false)
  const third = guard.check('lookup', { q: 'x', page: 1 })
  assert.equal(third.blocked, true)
  assert.equal(third.count, 3)
  assert.match(third.message, /已重复 2 次，已熔断/)
  assert.equal(guard.check('lookup', { q: 'x', page: 2 }).blocked, false, '换参数应重新计数')
  assert.equal(guard.size(), 2)
  guard.reset()
  assert.equal(guard.check('lookup', { q: 'x', page: 1 }).blocked, false)
})

test('maxRepeats 可配置，至少允许 1 次', () => {
  const guard = createToolCallGuard({ maxRepeats: 1 })
  assert.equal(guard.check('t', {}).blocked, false)
  assert.equal(guard.check('t', {}).blocked, true)
  const minimum = createToolCallGuard({ maxRepeats: 0 })
  assert.equal(minimum.check('t', {}).blocked, false)
  assert.equal(minimum.check('t', {}).blocked, true)
})

test('工具名模糊修复：精确优先，归一化唯一匹配才修，冲突不猜', () => {
  assert.equal(normalizeToolName('WebSearchTool'), 'websearch')
  assert.equal(normalizeToolName('web-search'), 'websearch')
  assert.equal(resolveToolName('web_search', ['web_search', 'lookup']), 'web_search')
  assert.equal(resolveToolName('WebSearchTool', ['web_search', 'lookup']), 'web_search')
  assert.equal(resolveToolName('lookup_tool', ['lookup']), 'lookup')
  assert.equal(resolveToolName('unknown', ['lookup']), 'unknown')
  assert.equal(resolveToolName('x_tool', ['XTool', 'x-tool']), 'x_tool', '两个候选归一化冲突时保持原名')
})

test('统一 stringify：对象走 JSON，bigint 转字符串，undefined 保持可读', () => {
  assert.equal(stringifyToolResult('abc'), 'abc')
  assert.equal(stringifyToolResult(undefined), 'undefined')
  assert.equal(stringifyToolResult(123n), '123')
  assert.equal(stringifyToolResult({ a: 1, b: 2n }), '{"a":1,"b":"2"}')
  assert.equal(stringifyToolResult(null), 'null')
  const circular = {}
  circular.self = circular
  assert.equal(typeof stringifyToolResult(circular), 'string')
})

test('结果预算：未超限原样返回（保留对象类型），超限保留头尾并写明截断信息', () => {
  const obj = { ok: true }
  assert.equal(limitToolResult(obj, 100), obj, '未超限必须原样返回对象')
  const long = 'A'.repeat(10000) + 'B'.repeat(5000)
  const cut = limitToolResult(long, 1200)
  assert.equal(typeof cut, 'string')
  assert.ok(cut.startsWith('A'.repeat(840)), '应保留头 70%')
  assert.ok(cut.endsWith('B'.repeat(360)), '应保留尾 30%')
  assert.match(cut, /工具结果过长，已截断：原始 15000 字符，保留前 840 \/ 后 360 字符/)
  assert.equal(limitToolResult(long, 0), long, '0 表示不限制')
  const shortObj = limitToolResult({ text: 'x'.repeat(50) }, 20)
  assert.equal(typeof shortObj, 'string')
  assert.match(shortObj, /原始 61 字符/)
})
