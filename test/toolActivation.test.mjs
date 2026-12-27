/**
 * G10 工具按需激活：分组、目录、激活判定、TTL / 上限淘汰（纯函数，不加载 Yunzai 运行时）。
 *
 * 契约（与 utils/toolActivation.js 一一对应，期望值写死在本文件，不从实现反推）：
 * - 常驻组 memory / ops 永远不参与激活；
 * - 未知组名、常驻组名、空值一律拒绝（不抛错、不占状态）；
 * - 条目上限 500、TTL 30 分钟，超限淘汰最久未访问的会话；
 * - `'off'` 是默认模式（`Config.toolActivationMode ?? 'off'`），由 model/core.js 负责。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  TOOL_GROUPS,
  ALWAYS_ON_GROUPS,
  GROUP_LABELS,
  groupOfTool,
  isAlwaysOnTool,
  isActivatableGroup,
  catalogOf,
  toolActivationKey,
  ToolActivationStore,
  TOOL_ACTIVATION_MAX_SESSIONS,
  TOOL_ACTIVATION_TTL_MS,
  ToolActivateTool,
  clearToolActivation,
} from '../utils/toolActivation.js'

test('分组：按工具类名归类，漏登记的落到 other（不会被静默藏起来）', () => {
  assert.equal(groupOfTool('MemoryTool'), 'memory')
  assert.equal(groupOfTool('UserProfileTool'), 'memory')
  assert.equal(groupOfTool('DrawImageTool'), 'media')
  assert.equal(groupOfTool('AtOtherUserTool'), 'group')
  assert.equal(groupOfTool('WorkAgentTool'), 'ops')
  assert.equal(groupOfTool('SandboxJSTool'), 'sandbox')
  assert.equal(groupOfTool('GenerateMathRenderTool'), 'other')
  assert.equal(groupOfTool('某个未来才出现的新工具'), 'other')
  assert.equal(groupOfTool(''), 'other')
  assert.equal(groupOfTool(undefined), 'other')
})

test('常驻组：memory 与 ops 不参与激活，其余组都可激活', () => {
  assert.deepEqual([...ALWAYS_ON_GROUPS].sort(), ['memory', 'ops'])
  assert.equal(isAlwaysOnTool('MemoryTool'), true)
  assert.equal(isAlwaysOnTool('WorkAgentTool'), true)
  assert.equal(isAlwaysOnTool('DrawImageTool'), false)
  for (const group of TOOL_GROUPS) {
    assert.equal(isActivatableGroup(group), !ALWAYS_ON_GROUPS.includes(group), group)
  }
  assert.equal(isActivatableGroup('不存在的组'), false)
  assert.equal(isActivatableGroup(''), false)
  // 可激活组必须都有说明，否则稳定段里的目录会写出「group — undefined」
  for (const group of TOOL_GROUPS.filter(name => !ALWAYS_ON_GROUPS.includes(name))) {
    assert.match(GROUP_LABELS[group], /\S/)
  }
})

test('目录：只列「当前条件下有工具」的可激活组，顺序固定（稳定段逐字节不变）', () => {
  // 常驻组不该出现在目录里
  assert.deepEqual(catalogOf(['MemoryTool', 'UserProfileTool']), [])
  // 输入顺序不影响输出顺序：永远按 TOOL_GROUPS 排
  assert.deepEqual(catalogOf(['GenerateHtmlTool', 'DrawImageTool', 'WorkAgentTool']), ['media', 'other'])
  assert.deepEqual(catalogOf(['GenerateHtmlTool', 'DrawImageTool']), ['media', 'other'])
  assert.deepEqual(catalogOf(['DrawImageTool', 'SendGroupPokeTool']), ['group', 'media'])
  // 未登记的工具也能出现在目录里（落到 other）
  assert.deepEqual(catalogOf(['未知工具']), ['other'])
  assert.deepEqual(catalogOf([]), [])
  assert.deepEqual(catalogOf(undefined), [])
})

test('会话键：群按群隔离、私聊按用户隔离，都带机器人 id', () => {
  assert.equal(toolActivationKey({ self_id: '999', group_id: '100', user_id: '123' }), '999:g100')
  assert.equal(toolActivationKey({ self_id: '999', user_id: '123' }), '999:u123')
  assert.equal(toolActivationKey({ self_id: '999', sender: { user_id: '123' } }), '999:u123')
  assert.equal(toolActivationKey({ bot: { uin: '888' }, group_id: 200 }), '888:g200')
  // 同群不同机器人、不同群互不串台
  assert.notEqual(toolActivationKey({ self_id: '999', group_id: '100' }), toolActivationKey({ self_id: '888', group_id: '100' }))
  assert.notEqual(toolActivationKey({ self_id: '999', group_id: '100' }), toolActivationKey({ self_id: '999', group_id: '200' }))
})

test('激活判定：只在可达组里生效，重复激活不涨状态', () => {
  const store = new ToolActivationStore()
  const key = '999:g100'
  assert.deepEqual(store.active(key, 1000), [], '未激活时为空，不抛错')

  assert.deepEqual(store.activate(key, 'media', 1000), { ok: true, group: 'media' })
  assert.deepEqual(store.active(key, 1000), ['media'])
  // 重复激活同一组：仍然只有一个组
  assert.deepEqual(store.activate(key, ' MEDIA ', 1100), { ok: true, group: 'media' })
  assert.deepEqual(store.active(key, 1100), ['media'])

  // 常驻组、未知组、空值、非字符串一律拒绝
  for (const bad of ['memory', 'ops', '不存在', '', null, undefined, {}, 123, ['media']]) {
    assert.equal(store.activate(key, bad, 1200).ok, false, `不该接受 ${JSON.stringify(bad)}`)
  }
  assert.deepEqual(store.active(key, 1200), ['media'], '被拒绝的入参不许留下状态')

  store.activate(key, 'sandbox', 1300)
  store.activate(key, 'group', 1300)
  assert.deepEqual(store.active(key, 1300), ['group', 'media', 'sandbox'], '输出永远按 TOOL_GROUPS 顺序')
  // 会话之间隔离
  assert.deepEqual(store.active('999:g200', 1300), [])
})

test('TTL：30 分钟不访问即过期；读取续期，过期的会话不再返回任何组', () => {
  assert.equal(TOOL_ACTIVATION_TTL_MS, 30 * 60 * 1000)
  const store = new ToolActivationStore()
  const key = '999:g100'
  store.activate(key, 'media', 1_000_000)

  // 差 1 毫秒到 TTL：仍在
  assert.deepEqual(store.active(key, 1_000_000 + TOOL_ACTIVATION_TTL_MS - 1), ['media'])
  // 上一次读取把它续期到了 t=1_000_000+TTL-1
  const renewedAt = 1_000_000 + TOOL_ACTIVATION_TTL_MS - 1
  assert.deepEqual(store.active(key, renewedAt + TOOL_ACTIVATION_TTL_MS - 1), ['media'], '读也算访问，不能只读不续期')
  // 满 TTL 未访问：过期并释放
  const expiredAt = renewedAt + TOOL_ACTIVATION_TTL_MS
  assert.deepEqual(store.active(key, expiredAt + TOOL_ACTIVATION_TTL_MS), [])
  assert.equal(store.sessions.size, 0, '过期条目必须在读取时被删掉，不能只过滤不清理')
})

test('上限：超过 500 条淘汰最久未访问的会话，最多只留上限条', () => {
  assert.equal(TOOL_ACTIVATION_MAX_SESSIONS, 500)
  const store = new ToolActivationStore()
  for (let i = 0; i < TOOL_ACTIVATION_MAX_SESSIONS; i++) {
    store.activate(`999:g${i}`, 'media', 1000)
  }
  assert.equal(store.sessions.size, TOOL_ACTIVATION_MAX_SESSIONS)

  // 访问第 0 个（续期 + 移到队尾），它不再是「最久未访问」；只读 active 也生效，不依赖随后的 activate
  assert.deepEqual(store.active('999:g0', 2000), ['media'])
  assert.equal([...store.sessions.keys()].at(-1), '999:g0', 'active 读命中即按 LRU 移到队尾')

  // 再多一个会话：被淘汰的必须是 g1（最久未访问），g0 必须还在
  store.activate('999:g-new', 'media', 3000)
  assert.equal(store.sessions.size, TOOL_ACTIVATION_MAX_SESSIONS, '条目数有硬上限')
  assert.deepEqual(store.active('999:g0', 3000), ['media'], '刚读过的会话不许被淘汰')
  assert.deepEqual(store.active('999:g1', 3000), [], '最久未访问的会话先被淘汰')
  assert.deepEqual(store.active('999:g-new', 3000), ['media'])
})

test('清理只在访问时发生，不建定时器；状态可整表清空', () => {
  const store = new ToolActivationStore()
  store.activate('a', 'media', 1000)
  store.activate('b', 'group', 1000)
  store.clear()
  assert.equal(store.sessions.size, 0)
  assert.deepEqual(store.active('a', 1000), [])
})

test('ToolActivateTool：激活后明确告知「本轮清单固定、下一轮才可用」，避免模型谎称已执行', async () => {
  const tool = new ToolActivateTool()
  assert.match(tool.description, /下一轮/)
  assert.match(tool.description, /本轮无法变更清单/)

  const okText = await tool.func({ group: 'media' }, { self_id: '999', group_id: '100' })
  assert.match(okText, /已激活工具组 media/)
  assert.match(okText, /本轮无法调用该组工具/)
  assert.match(okText, /下一轮/)
  assert.match(okText, /不要声称正在执行/)

  const badText = await tool.func({ group: 'ops' }, { self_id: '999', group_id: '100' })
  assert.match(badText, /未激活/)
  clearToolActivation()
})
