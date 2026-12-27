/**
 * M7「#跨群记忆提升」指令入口契约测试
 *
 * 运行：node --experimental-test-module-mocks --test test/memoryMaintenance.test.mjs
 *
 * 覆盖点：
 * 1. 规则只主人可用（permission master；非主人调用不回复、不写）
 * 2. 预览（dry-run）只回复候选、不调用任何写入接口
 * 3. 确认（需明确二次词「确认」）才调用 store 写入：scope='user'、source='cross-group-promoted'、
 *    沿用源记忆原始证据（不通用的证据不伪造）
 * 4. 同 canonical factKey + 规范化 factValue 已存在于 user 作用域时不重复写
 *
 * mock 原则：只 mock 边界（TRSS 插件基类、store 工厂）；指令解析、候选分组、写入编排全部执行真实生产代码。
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }

class PluginStub {
  constructor(options = {}) {
    Object.assign(this, options)
  }
}

mock.module('../../../lib/plugins/plugin.js', { defaultExport: PluginStub })

/** 假 store：按群吐 user_group 记忆；写入走 applyFact 并记录参数 */
const state = {
  groupMemories: {},
  userMemories: [],
  evidence: {},
  applyCalls: [],
  listCalls: [],
  failApply: false,
}

const fakeStore = {
  redis: {
    async sMembers(key) {
      return state.evidence[key] || []
    },
  },
  async listByScope(q = {}) {
    state.listCalls.push(q)
    if (q.scope === 'user_group') return state.groupMemories[q.groupId] || []
    if (q.scope === 'user') return state.userMemories
    return []
  },
  async applyFact(candidate, ctx) {
    state.applyCalls.push({ candidate, ctx })
    if (state.failApply) return { ok: false, action: 'error', reason: 'boom' }
    state.userMemories.push({
      id: `m_${state.applyCalls.length}`,
      scope: 'user',
      ownerId: candidate.subjectId,
      factKey: candidate.factKey,
      factValue: candidate.factValue,
      status: 'active',
    })
    return { ok: true, action: 'added', memoryId: `m_${state.applyCalls.length}` }
  },
}

mock.module('../utils/memory/v2.js', { namedExports: { getStore: () => fakeStore } })

const { Config } = await import('../utils/config.js')
const { memoryMaintenance, runCrossGroupPromotion } = await import('../apps/memoryMaintenance.js')

const USER_ID = '10001'
const FACT = { factKey: 'preference.food', factValue: 'mala_tang', text: '喜欢吃麻辣烫', kind: 'preference', confidence: 0.8, importance: 0.5 }

function memoryRow(groupId, extra = {}) {
  return {
    id: `mem_${groupId}`,
    scope: 'user_group',
    ownerId: USER_ID,
    groupId,
    status: 'active',
    factKey: FACT.factKey,
    factValue: FACT.factValue,
    text: FACT.text,
    kind: FACT.kind,
    confidence: FACT.confidence,
    importance: FACT.importance,
    ...extra,
  }
}

function evidenceFor(memoryId, groupId = '100', extra = []) {
  return [
    JSON.stringify({ g: groupId, m: `${memoryId}_msg`, s: USER_ID, t: 1700000000, r: 'member' }),
    ...extra,
  ]
}

/** 证据集合键与 store.js 的数据模型一致：CHATGPT:MEMORY:V2:evd:{memoryId} */
function evidenceKey(memoryId) {
  return `CHATGPT:MEMORY:V2:evd:${memoryId}`
}

function resetState() {
  state.groupMemories = { '100': [memoryRow('100')], '200': [memoryRow('200')] }
  state.userMemories = []
  state.evidence = { [evidenceKey('mem_100')]: evidenceFor('mem_100', '100'), [evidenceKey('mem_200')]: evidenceFor('mem_200', '200') }
  state.applyCalls = []
  state.listCalls = []
  state.failApply = false
}

function makeEvent(overrides = {}) {
  const replies = []
  return Object.assign({
    isMaster: true,
    isGroup: false,
    user_id: USER_ID,
    sender: { user_id: USER_ID, role: 'member' },
    reply: async (text, quote) => { replies.push({ text, quote }); return true },
    replies,
  }, overrides)
}

function setupConfig() {
  const config = Config.getConfig()
  config.memoryGroupCapture = { ...(config.memoryGroupCapture || {}), groups: [{ groupId: '100', switchOn: true }, { groupId: '200', switchOn: true }] }
  config.crossGroupPromotionMinGroups = 2
  config.maxMemoriesPerUser = 100
}

test('B4 配置默认值：12 个字段都在 defaultConfig 里（否则 removeExtraKeys 会剥离）且默认保守关闭', () => {
  assert.equal(Config.crossGroupPromotionMinGroups, 2)
  assert.equal(Config.relationshipProfileEnabled, false)
  assert.equal(Config.sttEnabled, false)
  assert.equal(Config.sttBaseUrl, '')
  assert.equal(Config.sttApiKey, '')
  assert.equal(Config.sttModel, 'whisper-1')
  assert.equal(Config.sttTimeoutMs, 20000)
  assert.equal(Config.groupReplyWaitForMoreMs, 0)
  assert.equal(Config.groupReplyMidWakeEnabled, false)
  assert.equal(Config.groupNotesEnabled, false)
  assert.equal(Config.groupTopicSearchEnabled, false)
  assert.equal(Config.providerLoadBalanceEnabled, false)
})

test('规则：两条主人才可用的跨群提升指令，优先级 10，确认指令要求明确二次词', () => {
  const app = new memoryMaintenance()
  assert.equal(app.priority, 10)
  assert.equal(app.rule.length, 2)
  for (const rule of app.rule) assert.equal(rule.permission, 'master')
  const preview = new RegExp(app.rule[0].reg)
  const confirm = new RegExp(app.rule[1].reg)
  assert.ok(preview.test('#跨群记忆提升'))
  assert.ok(preview.test('#跨群记忆提升  '))
  assert.ok(!preview.test('#跨群记忆提升 确认'))
  assert.ok(confirm.test('#跨群记忆提升 确认'))
  assert.ok(confirm.test('#跨群记忆提升确认') === false, '确认必须与指令词之间有空白分隔，避免误触')
  assert.ok(!confirm.test('#跨群记忆提升'))
  assert.equal(app.rule[0].fnc, 'previewPromotion')
  assert.equal(app.rule[1].fnc, 'applyPromotion')
})

test('非主人调用直接返回 false：不回复也不写入', async () => {
  setupConfig()
  resetState()
  const app = new memoryMaintenance()
  const previewEvent = makeEvent({ isMaster: false })
  const confirmEvent = makeEvent({ isMaster: false })
  assert.equal(await app.previewPromotion(previewEvent), false)
  assert.equal(await app.applyPromotion(confirmEvent), false)
  assert.equal(previewEvent.replies.length, 0)
  assert.equal(confirmEvent.replies.length, 0)
  assert.equal(state.applyCalls.length, 0)
})

test('预览（dry-run）：回复跨群候选，不碰任何写入接口', async () => {
  setupConfig()
  resetState()
  const app = new memoryMaintenance()
  const e = makeEvent()
  await app.previewPromotion(e)
  assert.equal(state.applyCalls.length, 0, '预览绝不能写入')
  assert.equal(e.replies.length, 1)
  const text = e.replies[0].text
  assert.match(text, /跨群复现候选/)
  assert.match(text, /喜欢吃麻辣烫/)
  assert.match(text, /共 1 条候选（只读预览，未写入）/)
  assert.match(text, /#跨群记忆提升 确认/)
})

test('确认：写入 scope=user、带 source 标记与源记忆证据；再次确认不重复写', async () => {
  setupConfig()
  resetState()
  const app = new memoryMaintenance()
  const e = makeEvent()
  await app.applyPromotion(e)
  assert.equal(state.applyCalls.length, 1)
  const { candidate, ctx } = state.applyCalls[0]
  assert.equal(candidate.scope, 'user')
  assert.equal(candidate.operation, 'add')
  assert.equal(candidate.subjectId, USER_ID)
  assert.equal(candidate.factKey, FACT.factKey)
  assert.equal(candidate.factValue, FACT.factValue)
  assert.equal(candidate.kind, 'preference')
  assert.equal(candidate.confidence, 0.8)
  assert.deepEqual(candidate.evidenceMessageIds, ['mem_100_msg', 'mem_200_msg'])
  assert.equal(ctx.source, 'cross-group-promoted')
  assert.equal(ctx.groupId, '')
  assert.equal(ctx.evidenceMap.mem_100_msg.senderId, USER_ID)
  assert.equal(ctx.evidenceMap.mem_100_msg.groupId, '100')
  assert.equal(ctx.evidenceMap.mem_200_msg.groupId, '200', '证据按原证据条目保留各自的群号')
  assert.match(e.replies[0].text, /写入 1 条/)

  // 第二次确认：user 作用域已有同一事实 → 跳过，不再调用 applyFact
  const again = makeEvent()
  await app.applyPromotion(again)
  assert.equal(state.applyCalls.length, 1, '已存在的跨群事实不得重复写入')
  assert.match(again.replies[0].text, /已存在跳过 1 条/)
})

test('没有跨群事实 / 缺证据 / 写入失败分别给出明确结果', async () => {
  setupConfig()
  resetState()
  // 只有一个群有该事实：不构成跨群
  state.groupMemories = { '100': [memoryRow('100')], '200': [] }
  let text = await runCrossGroupPromotion(makeEvent(), { apply: false })
  assert.match(text, /没有发现跨群复现的记忆/)

  // 缺原始证据：计入失败且不写入
  resetState()
  state.evidence = {}
  text = await runCrossGroupPromotion(makeEvent(), { apply: true })
  assert.equal(state.applyCalls.length, 0, '没有证据不能伪造消息 ID')
  assert.match(text, /失败 1 条/)

  // store 写入失败：计入失败
  resetState()
  state.failApply = true
  text = await runCrossGroupPromotion(makeEvent(), { apply: true })
  assert.equal(state.applyCalls.length, 1)
  assert.match(text, /失败 1 条/)
})

test('store 抛错时指令回复短句错误，不向外抛', async () => {
  setupConfig()
  resetState()
  const app = new memoryMaintenance()
  const original = fakeStore.listByScope
  fakeStore.listByScope = async () => { throw new Error('redis down') }
  try {
    const e = makeEvent()
    const result = await app.previewPromotion(e)
    assert.equal(result, true)
    assert.equal(e.replies.length, 1)
    assert.match(e.replies[0].text, /跨群记忆提升预览失败/)
  } finally {
    fakeStore.listByScope = original
  }
})
