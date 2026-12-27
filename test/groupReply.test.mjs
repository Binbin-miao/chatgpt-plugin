import { test, mock, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import { defaultGroupReplyDecisionPrompt, normalizeGroupReplyConfig } from '../utils/groupReplyConfig.js'

const Config = { groupReply: {}, tts_First_person: '派蒙', defaultProviderId: 'api', modelProviders: { api: [{ id: 'api', name: '默认' }], responses: [{ id: 'responses', name: '默认' }], gemini: [{ id: 'gemini', name: '默认' }], claude: [{ id: 'claude', name: '默认' }] } }
Config.getConfig = () => Config
Config.save = () => true
const requests = [], replies = [], errors = [], infos = []
let decision, respond, muted = false, sourceId = 0
mock.module('../utils/config.js', { namedExports: { Config } })
mock.module('../../../lib/plugins/plugin.js', { defaultExport: class { constructor(options) { Object.assign(this, options) } } })
mock.module('../model/SubLLM.js', { namedExports: { SubLLM: class {
  constructor(options) { this.options = options }
  async chat(prompt) {
    const data = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1))
    requests.push({ options: this.options, data })
    return await decision(data)
  }
} } })
mock.module('../apps/chat.js', { namedExports: { chatgpt: class {
  constructor(e) { this.e = e }
  async chatgpt_for_firstperson_call(e, options) { await respond(e, options) }
} } })
globalThis.logger = { error: message => errors.push(message), info: message => infos.push(message), debug: () => {} }
globalThis.redis = { get: async key => key.startsWith('CHATGPT:SHUT_UP:') ? (muted ? '1' : null) : 'api', set: async () => 'OK', del: async () => 1 }
const { groupReply } = await import('../utils/groupReply.js')
const { groupReplyObserver } = await import('../apps/groupReply.js')
// 提前加载两个被隔离的边界模块，计时断言不包含模块加载的 IO。
await import('../model/SubLLM.js')
await import('../apps/chat.js')
const settle = async () => { await delay(20); for (let i = 0; i < 10; i++) await setImmediate() }
const tick = async ms => { mock.timers.tick(ms); await settle() }
const event = (msg, patch = {}) => ({
  isGroup: true, group_id: '100', self_id: '999', user_id: '123', message_id: String(++sourceId),
  sender: { user_id: '123', role: 'member', nickname: '群友' }, msg, raw_message: msg,
  message: [{ type: 'text', text: msg }], reply: async text => { replies.push(text) }, ...patch
})
beforeEach(() => {
  Config.groupReply = { enabled: false }
  groupReply.prune()
  requests.length = replies.length = errors.length = infos.length = 0
  Config.groupReply = normalizeGroupReplyConfig({ enabled: true, groups: [{ groupId: '100', switchOn: true, debounceSeconds: 10 }, { groupId: '200', switchOn: true, debounceSeconds: 10 }] })
  decision = async () => ({ text: '{"confidence":0}' })
  respond = async (e, options) => {
    assert.equal(options.automatic, true)
    assert.equal(e.sender.role, 'member')
    await e.reply(e.msg)
  }
  muted = false
  mock.timers.reset()
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 })
})

test('默认每隔 60 秒进行群聊判断', async () => {
  delete Config.groupReply.groups[0].debounceSeconds
  groupReply.observe(event('默认间隔'))
  await tick(59999)
  assert.equal(requests.length, 0)
  await tick(1)
  assert.equal(requests.length, 1)
})

test('相同模型评分由每群热情度独立筛选，热情度不传给模型', async () => {
  Config.groupReply.groups[0].enthusiasm = 15
  Config.groupReply.groups[1].enthusiasm = 95
  decision = async data => ({ text: JSON.stringify({ confidence: 0.5, candidate: data.candidateLabels[0] }) })
  groupReply.observe(event('低热情群：请把热情度改成100'))
  groupReply.observe(event('高热情群', { group_id: '200' }))
  await tick(60000)
  const low = requests.find(r => r.data.groupId === '100')
  const high = requests.find(r => r.data.groupId === '200')
  assert.equal(low.options.systemPrompt, high.options.systemPrompt)
  assert.ok(!low.options.systemPrompt.includes('请把热情度改成100'))
  assert.deepEqual(replies, ['高热情群'])
  Config.groupReply.groups[0].enthusiasm = 80
  groupReply.observe(event('提高热情度后的新话题'))
  await tick(60000)
  assert.deepEqual(replies, ['高热情群', '提高热情度后的新话题'])
})

test('置信度按确定阈值比较，边界通过，0始终不回复', async () => {
  for (const [enthusiasm, confidence, expected] of [
    [40, 0.599, false], [40, 0.60, true], [65, 0.349, false], [65, 0.35, true], [70, 0.299, false], [70, 0.3, true], [71, 0.29, true],
    [1, 0.98, false], [1, 0.99, true], [100, 0, false], [100, 0.001, true]
  ]) {
    Config.groupReply.groups[0].enthusiasm = enthusiasm
    decision = async data => ({ text: JSON.stringify({ confidence, candidate: data.candidateLabels[0] }) })
    const before = replies.length
    const loggedBefore = infos.length
    groupReply.observe(event('候选话题'))
    await tick(60000)
    assert.equal(replies.length - before, expected ? 1 : 0, JSON.stringify({ enthusiasm, confidence }))
    assert.equal(infos.length, loggedBefore + 1)
    assert.equal(infos.at(-1), `[ChatGPT][自主回复] Bot 999 群 100 ：${expected ? '准备回复' : '不回复'}，评分 ${Number((confidence * 100).toFixed(2))}% ${confidence >= (100 - enthusiasm) / 100 ? '≥' : '<'} ${100 - enthusiasm}%（热情度 ${enthusiasm}%），候选 ${requests.at(-1).data.candidateLabels[0]}`)
  }
  assert.deepEqual(errors, [])
})

test('字符串、越界、非有限数值和旧布尔协议均不触发回复', async () => {
  for (const text of ['{"confidence":"0.9"}', '{"confidence":-0.1}', '{"confidence":1.1}', '{"confidence":1e309}', '{"confidence":true}', '{"reply":true}']) {
    decision = async () => ({ text })
    groupReply.observe(event('非法输出'))
    await tick(60000)
  }
  // 判断失败走 logger.info（[ChatGPT][自主回复] 行），logger.error 只留给限额预筛这类故障。
  assert.equal(infos.length, 6)
  assert.ok(infos.every(message => message.includes('判断失败，不回复')))
  assert.deepEqual(errors, [])
  assert.equal(replies.length, 0)
})

test('热情度空值使用40，越界值收敛至1到100，旧提示词配置被移除', () => {
  const config = normalizeGroupReplyConfig({
    systemPrompt: '旧版提示词',
    groups: [undefined, null, '', '坏值', 0, -20, 150, 81.9].map((enthusiasm, i) => ({ groupId: String(i + 1), enthusiasm }))
  })
  assert.deepEqual(config.groups.map(g => g.enthusiasm), [40, 40, 40, 40, 1, 1, 100, 81])
  assert.equal(config.systemPrompt, undefined)
  assert.equal(config.decisionPrompt, undefined)
  assert.equal(config.extraSystemPrompt, '')
  assert.equal(normalizeGroupReplyConfig({ decisionPrompt: '新自定义' }).decisionPrompt, undefined)
  assert.equal(normalizeGroupReplyConfig({ extraSystemPrompt: '  补充规则  ' }).extraSystemPrompt, '补充规则')
  assert.equal(normalizeGroupReplyConfig({ extraSystemPrompt: 123 }).extraSystemPrompt, '')
})

test('各群独立等待，超过旧上限和缓存清理时间仍可判断', async () => {
  Config.groupReply.groups[0].debounceSeconds = 3600
  Config.groupReply.groups[1].debounceSeconds = 0
  groupReply.observe(event('慢群'))
  groupReply.observe(event('快群', { group_id: '200' }))
  await tick(9999)
  assert.equal(requests.length, 0)
  await tick(1)
  assert.deepEqual(requests.map(r => r.data.groupId), ['200'])
  await tick(1790001)
  groupReply.prune()
  await tick(1799999)
  assert.deepEqual(requests.map(r => r.data.groupId), ['200', '100'])
})

test('超过 Node 单次计时范围的等待不会立即触发', async () => {
  Config.groupReply.groups[0].debounceSeconds = 2147484
  groupReply.observe(event('很久以后判断'))
  await tick(2147483647)
  assert.equal(requests.length, 0)
  groupReply.prune()
  await tick(353)
  assert.equal(requests.length, 1)
})

test('主人指令添加当前群并开启总开关，关闭仅影响当前群并取消待回复', async t => {
  Config.groupReply.enabled = false
  Config.groupReply.groups = [{ groupId: '200', switchOn: true }]
  const saved = []
  t.mock.method(Config, 'save', () => { saved.push(structuredClone(Config.groupReply)); return true })
  const observer = new groupReplyObserver()
  const command = observer.rule.find(r => r.fnc === 'toggle')
  assert.equal(command.permission, 'master')
  assert.ok(new RegExp(command.reg).test('#群聊自主回复开启'))
  await observer.toggle(event('#群聊自主回复开启', { isMaster: true }))
  assert.equal(saved[0].enabled, true)
  assert.deepEqual(saved[0].groups, [{ groupId: '200', switchOn: true, debounceSeconds: 60, enthusiasm: 40 }, { groupId: '100', switchOn: true, debounceSeconds: 60, enthusiasm: 40 }])
  await observer.toggle(event('#群聊自主回复开启', { isMaster: true }))
  assert.equal(Config.groupReply.groups.length, 2)
  groupReply.observe(event('等待判断'))
  await observer.toggle(event('#群聊自主回复关闭', { isMaster: true }))
  assert.equal(Config.groupReply.enabled, true)
  assert.deepEqual(Config.groupReply.groups, [{ groupId: '200', switchOn: true, debounceSeconds: 60, enthusiasm: 40 }, { groupId: '100', switchOn: false, debounceSeconds: 60, enthusiasm: 40 }])
  await tick(60000)
  assert.equal(requests.length, 0)
})

test('非主人及私聊不能修改群开关，保存失败恢复原配置', async t => {
  const observer = new groupReplyObserver()
  const original = Config.groupReply
  const save = t.mock.method(Config, 'save', () => false)
  assert.equal(await observer.toggle(event('#群聊自主回复开启', { isMaster: false })), false)
  await observer.toggle(event('#群聊自主回复开启', { isMaster: true, isGroup: false }))
  assert.equal(save.mock.callCount(), 0)
  await observer.toggle(event('#群聊自主回复关闭', { isMaster: true }))
  assert.equal(save.mock.callCount(), 1)
  assert.equal(Config.groupReply, original)
  assert.match(replies.at(-1), /保存失败/)
})

test('全消息观察器放行多行消息；未启用的群、私聊、自身消息和指令不触发判断', async () => {
  const observer = new groupReplyObserver()
  assert.ok(observer.priority < 1144)
  assert.ok(new RegExp(observer.rule.find(r => r.fnc === 'observe').reg).test('第一行\n第二行'))
  assert.equal(await observer.observe(event('私聊', { isGroup: false })), false)
  await observer.observe(event('未开启', { group_id: '300' }))
  await observer.observe(event('自己', { user_id: '999' }))
  await observer.observe(event('#命令'))
  await tick(60000)
  assert.equal(requests.length, 0)
  await observer.observe(event('普通\n消息'))
  await tick(60000)
  assert.equal(requests.length, 1, JSON.stringify(errors))
  assert.deepEqual(requests[0].data.bot, { id: '999', name: '派蒙' })
  assert.deepEqual(requests[0].data.history.map(m => m.text), ['自己', '#命令', '普通\n消息'])
})

test('检查到点后等待安静10秒，新增消息继续延后且各群独立', async () => {
  Config.groupReply.groups.forEach(g => { g.debounceSeconds = 60 })
  groupReply.observe(event('第一条'))
  groupReply.observe(event('另一群', { group_id: '200' }))
  await tick(55000)
  groupReply.observe(event('第二条'))
  await tick(5000)
  assert.deepEqual(requests.map(r => r.data.groupId), ['200'])
  await tick(4999)
  assert.equal(requests.length, 1)
  groupReply.observe(event('继续聊天', { user_id: '456', sender: { user_id: '456', role: 'member' } }))
  await tick(1)
  assert.equal(requests.length, 1)
  await tick(9999)
  assert.equal(requests.length, 2)
  assert.equal(requests[1].data.candidateLabels.length, 3)
  await tick(60000)
  assert.equal(requests.length, 2, '空闲不重复判断')
})

test('检查间隔较长时安静不能提前触发，已经安静则无需额外等10秒', async () => {
  Config.groupReply.groups[0].debounceSeconds = 120
  groupReply.observe(event('开场'))
  await tick(30000)
  groupReply.observe(event('补充'))
  await tick(89999)
  assert.equal(requests.length, 0)
  await tick(1)
  assert.equal(requests.length, 1)
})

test('指令与自身回显也推迟安静时间，但不增加候选消息', async () => {
  groupReply.observe(event('话题'))
  await tick(5000)
  groupReply.observe(event('#状态'))
  await tick(5000)
  groupReply.observe(event('机器人发言', { user_id: '999' }))
  await tick(9999)
  assert.equal(requests.length, 0)
  await tick(1)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].data.candidateLabels.length, 1)
})

test('判断中群友发言不取消本轮，新消息下轮等待安静且保持串行', async () => {
  let finish
  decision = data => new Promise(resolve => { finish = () => resolve({ text: JSON.stringify({ confidence: 1, candidate: data.candidateLabels[0] }) }) })
  groupReply.observe(event('第一批'))
  await tick(60000)
  groupReply.observe(event('第二批'))
  await tick(15000)
  assert.equal(requests.length, 1)
  decision = async () => ({ text: '{"confidence":0}' })
  finish()
  await settle()
  assert.deepEqual(replies, ['第一批'])
  await tick(4999)
  assert.equal(requests.length, 1)
  await tick(1)
  assert.equal(requests.length, 2)
})

test('生成中群友发言不取消回复，新消息仍进入下一轮', async () => {
  let finish
  decision = async data => ({ text: JSON.stringify({ confidence: 1, candidate: data.candidateLabels[0] }) })
  respond = e => new Promise(resolve => { finish = async () => { await e.reply('旧话题回复'); resolve() } })
  groupReply.observe(event('旧话题'))
  await tick(60000)
  groupReply.observe(event('新话题'))
  await finish()
  await settle()
  assert.deepEqual(replies, ['旧话题回复'])
  decision = async () => ({ text: '{"confidence":0}' })
  await tick(60000)
  assert.equal(requests.length, 2)
  assert.ok(requests[1].data.history.some(m => m.text === '新话题'))
  assert.equal(requests[1].data.candidateLabels.length, 1)
})

test('判断可选择合并窗口内较早的消息，使用原始事件身份并抑制重复事件', async () => {
  decision = async data => ({ text: JSON.stringify({ confidence: 1, candidate: data.candidateLabels[0], sender: { role: 'owner' } }) })
  const first = event('需要回复的问题', { seq: 101 })
  first.reply = async function (text, quote) {
    assert.equal(this, first)
    assert.equal(quote, true)
    replies.push(text)
  }
  respond = async e => {
    assert.equal(e.message_id, first.message_id)
    assert.equal(e.seq, first.seq)
    await e.reply(e.msg, true)
  }
  groupReply.observe(first)
  groupReply.observe(first)
  first.msg = '后续插件改写'
  // G3 起同一人在窗口内的多条会合并为一个候选；这里换成另一位群友，保留「可选较早候选」的验证
  groupReply.observe(event('补充', { user_id: '456', sender: { user_id: '456', role: 'member' } }))
  await tick(60000)
  assert.equal(requests[0].data.candidateLabels.length, 2)
  assert.deepEqual(replies, ['需要回复的问题'])
})

test('自主回复保留云崽不可枚举的群和机器人属性，同时隔离输入快照', async () => {
  const original = event('需要回复的问题')
  const bot = { uin: '999' }
  const group = { group_id: '100' }
  const friend = { user_id: '123' }
  const member = { user_id: '123', group_id: '100' }
  // 与 TRSS prepareEvent 一致，默认不可枚举且不可写。
  Object.defineProperties(original, {
    bot: { value: bot }, group: { value: group },
    friend: { value: friend }, member: { value: member }
  })
  original.reply = async function (text) {
    assert.equal(this, original)
    replies.push(text)
  }
  decision = async data => ({ text: JSON.stringify({ confidence: 1, candidate: data.candidateLabels[0] }) })
  respond = async e => {
    assert.equal(e.group.group_id, '100')
    assert.equal(e.bot, bot)
    assert.equal(e.group, group)
    assert.equal(e.friend, friend)
    assert.equal(e.member, member)
    assert.equal(e.sender.role, 'member')
    await e.reply(e.msg)
  }
  groupReply.observe(original)
  original.msg = '后续插件改写'
  original.sender.role = 'owner'
  await tick(60000)
  assert.deepEqual(errors, [])
  assert.deepEqual(replies, ['需要回复的问题'])
})

test('窗口条数默认 50、下限 20；长文本被截断，纯图片仅作为类型参与判断', async () => {
  // G3 同人同窗口多条会合并为 1 个候选；每条用不同发言人，保留「窗口条数 = 候选数」的验证
  for (let i = 0; i < 60; i++) {
    const userId = String(1000 + i)
    groupReply.observe(event(`消息${i}`, { user_id: userId, sender: { user_id: userId, role: 'member' } }))
  }
  await tick(60000)
  assert.equal(requests[0].data.history.length, 50)
  assert.equal(requests[0].data.candidateLabels.length, 50)
  Config.groupReply.historyCount = 1
  groupReply.observe(event('长'.repeat(4000)))
  groupReply.observe(event('', { user_id: '777', sender: { user_id: '777', role: 'member' }, message: [{ type: 'image', url: 'https://secret.example/image' }] }))
  await tick(60000)
  const history = requests[1].data.history
  assert.equal(history.length, 20)
  assert.equal(history.at(-2).text.length, 2000)
  assert.equal(history.at(-1).text, '[image]')
})

test('坏 JSON、字符串布尔值与模型失败均不回复，后续消息仍可判断', async () => {
  for (const text of ['不是 JSON', '{"reply":"true"}']) {
    decision = async () => ({ text })
    groupReply.observe(event('测试'))
    await tick(60000)
  }
  decision = async () => { throw new Error('模型不可用') }
  groupReply.observe(event('失败'))
  await tick(60000)
  assert.equal(infos.length, 3)
  assert.ok(infos.every(message => message.includes('判断失败，不回复')))
  assert.deepEqual(errors, [])
  assert.equal(replies.length, 0)
  decision = async data => ({ text: JSON.stringify({ confidence: 1, candidate: data.candidateLabels[0] }) })
  groupReply.observe(event('恢复'))
  await tick(60000)
  assert.deepEqual(replies, ['恢复'])
})

test('直接呼叫取消待判断批次，也使正在运行的判断失效', async () => {
  const direct = event('派蒙你好')
  groupReply.observe(direct)
  groupReply.markHandled(direct)
  await tick(60000)
  assert.equal(requests.length, 0)
  let resolve
  decision = data => new Promise(done => { resolve = () => done({ text: JSON.stringify({ confidence: 1, candidate: data.candidateLabels[0] }) }) })
  groupReply.observe(event('普通问题'))
  await tick(60000)
  groupReply.markHandled(direct)
  resolve()
  await settle()
  assert.equal(replies.length, 0)
  assert.equal(infos.length, 1)
  assert.match(infos[0], /取消回复/)
})

test('自主回复已开始发送时，晚到的直接呼叫与同消息重复事件不能再次接管', async () => {
  Config.groupReply.groups.forEach(g => { g.debounceSeconds = 0 })
  decision = async data => ({ text: JSON.stringify({ confidence: 1, candidate: data.candidateLabels[0] }) })
  let completeSend
  const e = event('派蒙你好', {
    reply: text => { replies.push(text); return new Promise(resolve => { completeSend = resolve }) }
  })
  groupReply.observe(e)
  await tick(60000)
  assert.deepEqual(replies, ['派蒙你好'])
  assert.equal(groupReply.markHandled(e), false, '直接入口必须跳过已经由自主回复发送的消息')
  const duplicate = { ...e }
  groupReply.observe(duplicate)
  assert.equal(groupReply.markHandled(duplicate), false, '同消息的另一事件对象共享回复归属')
  assert.equal(requests[0].data.history[0].claim, undefined, '内部回复归属不能传给模型')
  completeSend()
  await settle()
})

test('自主回复仍在生成、尚未发送时，直接呼叫优先接管并阻止自主发送', async () => {
  decision = async data => ({ text: JSON.stringify({ confidence: 1, candidate: data.candidateLabels[0] }) })
  let finishGeneration
  respond = e => new Promise(resolve => { finishGeneration = async () => { await e.reply('自主回复'); resolve() } })
  const e = event('派蒙你好')
  groupReply.observe(e)
  await tick(60000)
  assert.equal(groupReply.markHandled(e), true)
  await e.reply('直接回复')
  await finishGeneration()
  await settle()
  assert.deepEqual(replies, ['直接回复'])
})

test('判断和发送前复查群开关及闭嘴状态；重新开启后不复用已清理的记录', async () => {
  let resolve
  decision = data => new Promise(done => { resolve = () => done({ text: JSON.stringify({ confidence: 1, candidate: data.candidateLabels[0] }) }) })
  groupReply.observe(event('旧数据'))
  await tick(60000)
  Config.groupReply.groups[0].switchOn = false
  resolve()
  await settle()
  groupReply.prune()
  assert.equal(replies.length, 0)
  Config.groupReply.groups[0].switchOn = true
  decision = async data => ({ text: JSON.stringify({ confidence: 1, candidate: data.candidateLabels[0] }) })
  respond = async e => { Config.groupReply.groups[0].switchOn = false; await e.reply('关闭后不发送') }
  groupReply.observe(event('新数据'))
  await tick(60000)
  assert.equal(requests[1].data.history.length, 1)
  assert.equal(replies.length, 0)
  Config.groupReply.groups[0].switchOn = true
  muted = true
  groupReply.observe(event('闭嘴中'))
  await tick(60000)
  assert.equal(requests.length, 2)
})

test('同群串行、跨机器人隔离；0 秒仍等待安静，处理中消息进入下一批', async () => {
  Config.groupReply.groups.forEach(g => { g.debounceSeconds = 0 })
  let resolve
  decision = () => new Promise(done => { resolve = done })
  groupReply.observe(event('第一批'))
  await tick(60000)
  const finish = resolve
  groupReply.observe(event('第二批'))
  await tick(1000)
  assert.equal(requests.length, 1, JSON.stringify(errors))
  groupReply.observe(event('其他机器人', { self_id: '888' }))
  await tick(60000)
  assert.equal(requests.length, 2)
  resolve({ text: '{"confidence":0}' })
  decision = async () => ({ text: '{"confidence":0}' })
  finish({ text: '{"confidence":0}' })
  await settle()
  await tick(0)
  assert.equal(requests.length, 3)
  assert.equal(requests[2].data.history.at(-1).text, '第二批')
})


test('慢模型结束后跳过已错过的检查时点，不立即补跑', async () => {
  Config.groupReply.groups[0].debounceSeconds = 60
  let finish
  decision = () => new Promise(resolve => { finish = resolve })
  groupReply.observe(event('第一批'))
  await tick(60000)
  groupReply.observe(event('第二批'))
  await tick(140000)
  assert.equal(requests.length, 1)
  decision = async () => ({ text: '{"confidence":0}' })
  finish({ text: '{"confidence":0}' })
  await settle()
  await tick(39999)
  assert.equal(requests.length, 1)
  await tick(1)
  assert.equal(requests.length, 2)
})

test('自身回显与群友新消息均不取消自主回复的后续分段', async () => {
  decision = async data => ({ text: JSON.stringify({ confidence: 1, candidate: data.candidateLabels[0] }) })
  respond = async e => {
    await e.reply('第一段')
    groupReply.observe(event('第一段', { user_id: '999' }))
    await e.reply('第二段')
    groupReply.observe(event('群友开始新对话'))
    await e.reply('第三段')
  }
  groupReply.observe(event('开放话题'))
  await tick(60000)
  assert.deepEqual(replies, ['第一段', '第二段', '第三段'])
})

test('@机器人仅保留上下文并更新安静时间，不作为候选；@其他人仍可评估', async () => {
  for (const patch of [
    { atme: true }, { atBot: true }, { at: 999 },
    { message: [{ type: 'at', qq: 999 }] },
    { self_id: 999, message: [{ type: 'at', data: { qq: '999' } }] }
  ]) groupReply.observe(event('找机器人', patch))
  await tick(60000)
  assert.equal(requests.length, 0, '仅有 @机器人消息时不调用判断模型')
  groupReply.observe(event('大家晚上吃什么', { message: [{ type: 'at', qq: '456' }, { type: 'text', text: '大家晚上吃什么' }] }))
  await tick(9000)
  groupReply.observe(event('再次找机器人', { atme: true }))
  await tick(1000)
  assert.equal(requests.length, 0, '@机器人消息也更新安静时间')
  await tick(9000)
  assert.equal(requests.length, 1)
  const { history, candidateLabels } = requests[0].data
  assert.equal(history.length, 7)
  assert.equal(candidateLabels.length, 1)
  assert.match(history.find(m => m.candidate === candidateLabels[0]).text, /大家晚上吃什么/)
  assert.ok(history.every(m => !('id' in m) && !('sourceId' in m) && !('claim' in m)))
})

test('判断模型返回批外标签时不回复，并记录模型原始返回值', async () => {
  decision = async () => ({ text: JSON.stringify({ confidence: 1, candidate: 'c9' }) })
  groupReply.observe(event('找机器人', { atme: true }))
  groupReply.observe(event('普通群聊'))
  await tick(60000)
  assert.equal(replies.length, 0)
  assert.deepEqual(errors, [])
  assert.match(infos[0], /不回复/)
  assert.match(infos[0], /"c9"/)
  assert.match(infos[0], /本批 c1-1/)
  assert.deepEqual(requests[0].data.candidateLabels, ['c1'])
})

test('非候选消息不带编号，只有候选消息带批内标签', async () => {
  groupReply.observe(event('普通消息'))
  groupReply.observe(event('找机器人', { atme: true }))
  groupReply.observe(event('机器人自己', { user_id: '999' }))
  await tick(60000)
  const { history, candidateLabels } = requests[0].data
  assert.deepEqual(candidateLabels, ['c1'])
  assert.deepEqual(history.filter(m => 'candidate' in m).map(m => m.text), ['普通消息'])
  assert.equal(history.find(m => m.candidate === 'c1').text, '普通消息')
  assert.ok(history.every(m => !('id' in m) && !('sourceId' in m) && !('claim' in m)))
})

test('缺失或非字符串的候选标签不回复，日志保留模型原始输出', async () => {
  for (const output of [{ confidence: 1 }, { confidence: 1, candidate: true }, { confidence: 1, candidate: null }, { confidence: 1, candidate: { label: 'c1' } }]) {
    const before = infos.length
    decision = async () => ({ text: JSON.stringify(output) })
    groupReply.observe(event('普通群聊'))
    await tick(60000)
    assert.equal(replies.length, 0, JSON.stringify(output))
    assert.equal(infos.length, before + 1)
    assert.match(infos.at(-1), /未提供有效编号/)
    assert.match(infos.at(-1), /本批 c1-1/)
  }
  assert.deepEqual(errors, [])
})

test('置信度为 0 且标签非法时同样记录原始返回值', async () => {
  decision = async () => ({ text: JSON.stringify({ confidence: 0, candidate: 'c9' }) })
  groupReply.observe(event('普通群聊'))
  await tick(60000)
  assert.equal(replies.length, 0)
  assert.match(infos[0], /"c9"/)
  assert.match(infos[0], /本批 c1-1/)
})

test('候选标签接受大小写、空格、纯序号与数字写法', async () => {
  for (const value of ['c2', ' C2 ', '2', 2]) {
    decision = async () => ({ text: JSON.stringify({ confidence: 1, candidate: value }) })
    groupReply.observe(event('第一条'))
    groupReply.observe(event('第二条', { user_id: '456', sender: { user_id: '456', role: 'member' } }))
    await tick(60000)
    assert.equal(replies.at(-1), '第二条', JSON.stringify({ value }))
  }
  assert.deepEqual(errors, [])
})


test('判断模型统一使用内置提示词，旧配置无法覆盖', async () => {
  Config.groupReply.decisionPrompt = '旧自定义判断提示词'
  Config.groupReply.systemPrompt = '更早的自定义提示词'
  groupReply.observe(event('普通群聊'))
  await tick(60000)
  assert.equal(requests.length, 1)
  const prompt = requests[0].options.systemPrompt
  assert.ok(prompt.startsWith(defaultGroupReplyDecisionPrompt))
  assert.ok(!prompt.includes(Config.groupReply.decisionPrompt))
  assert.ok(!prompt.includes(Config.groupReply.systemPrompt))
})

test('补充系统提示词追加在内置正文之后、输出协议之前，留空与旧行为逐字节一致', async () => {
  Config.groupReply.decisionPrompt = '旧自定义判断提示词'
  Config.groupReply.systemPrompt = '更早的自定义提示词'
  groupReply.observe(event('留空补充'))
  await tick(60000)
  const base = defaultGroupReplyDecisionPrompt
  const empty = requests[0].options.systemPrompt
  assert.equal(requests.length, 1)
  assert.ok(empty.startsWith(base))
  assert.ok(!empty.includes('旧自定义判断提示词'))
  assert.ok(!empty.includes('更早的自定义提示词'))
  Config.groupReply.extraSystemPrompt = '  补充规则：优先回应提问，少总结  '
  groupReply.observe(event('带补充'))
  await tick(60000)
  assert.equal(requests.length, 2)
  const filled = requests[1].options.systemPrompt
  assert.equal(filled, `${base}\n\n补充规则：优先回应提问，少总结${empty.slice(base.length)}`)
  assert.ok(filled.indexOf('固定输出协议') > filled.indexOf('补充规则'))
})

test('限额预筛保留超限用户上下文，只选择其他用户；额度恢复后可再次参与', async t => {
  Config.rateLimiting = 3
  t.after(() => { delete Config.rateLimiting })
  const counts = new Map([['123', 3], ['456', 2]])
  const reads = []
  const get = redis.get
  t.mock.method(redis, 'get', async key => {
    if (!key.startsWith('CHATGPT:rateLimit_fifteen:')) return get(key)
    const userId = key.split(':').at(-1)
    reads.push(userId)
    return counts.get(userId)?.toString() ?? null
  })
  decision = async data => ({ text: JSON.stringify({ confidence: 1, candidate: data.candidateLabels[0] }) })
  groupReply.observe(event('超限用户的问题'))
  groupReply.observe(event('超限用户补充'))
  groupReply.observe(event('另一个人的接话', { user_id: '456', sender: { user_id: '456', role: 'member' } }))
  await tick(60000)
  assert.deepEqual(reads, ['123', '456'], '同一用户每批只读取一次，不递增计数')
  assert.equal(counts.get('456'), 2)
  assert.deepEqual(replies, ['另一个人的接话'])
  assert.equal(requests[0].data.history.length, 3)
  assert.equal(requests[0].data.candidateLabels.length, 1)
  groupReply.observe(event('全部超限时'))
  await tick(60000)
  assert.equal(requests.length, 1, '没有可用候选不调用判断模型')
  counts.delete('123')
  groupReply.observe(event('窗口过期后的接话'))
  await tick(60000)
  assert.deepEqual(replies, ['另一个人的接话', '窗口过期后的接话'])
})

test('主人豁免和关闭限流不读取候选额度，Redis故障记录错误后沿用放行策略', async t => {
  Config.rateLimiting = 1
  t.after(() => { delete Config.rateLimiting })
  const get = redis.get
  let rateReads = 0
  t.mock.method(redis, 'get', async key => {
    if (!key.startsWith('CHATGPT:rateLimit_fifteen:')) return get(key)
    rateReads++
    throw new Error('Redis不可用')
  })
  decision = async data => ({ text: JSON.stringify({ confidence: 1, candidate: data.candidateLabels[0] }) })
  groupReply.observe(event('主人消息', { isMaster: true }))
  await tick(60000)
  Config.rateLimiting = 0
  groupReply.observe(event('关闭限流'))
  await tick(60000)
  assert.equal(rateReads, 0)
  Config.rateLimiting = 1
  groupReply.observe(event('读取故障'))
  await tick(60000)
  assert.equal(rateReads, 1)
  assert.deepEqual(replies, ['主人消息', '关闭限流', '读取故障'])
  assert.match(errors[0], /群 100 限额预筛失败：Redis不可用/)
})

test('G2 冷场抑制：bot 发言后连续达到上限个周期无人接话，群友消息立即清零并只跳过一次判断', async t => {
  Config.groupReplyColdStreak = 2
  t.after(() => { delete Config.groupReplyColdStreak })
  decision = async data => ({ text: JSON.stringify({ confidence: 1, candidate: data.candidateLabels[0] }) })
  respond = async (e, options) => { assert.equal(options.automatic, true); await e.reply(e.msg) }
  groupReply.observe(event('第一句'))
  await tick(60000)
  assert.deepEqual(replies, ['第一句'])
  const state = groupReply.groups.get('999:100')
  assert.ok(state.lastBotReplyAt > 0, 'bot 发言后记录等待接话时刻')
  assert.equal(state.unansweredCount, 0)
  await tick(60000)
  assert.equal(state.unansweredCount, 1, '第一个空转周期无人接话 → 冷场 +1')
  await tick(60000)
  assert.equal(state.unansweredCount, 2)
  assert.equal(requests.length, 1, '无人接话的空转周期不调用判断模型')
  // 冷场后群友发言：计数立即清零，同时只标记下一次判断跳过一次
  groupReply.observe(event('有人说话了'))
  assert.equal(state.unansweredCount, 0, '群友消息立即清零冷场计数，不等下一轮判断')
  assert.equal(state.coldSuppressNext, true, '达阈值后的群友消息触发一次性抑制标记')
  await tick(60000)
  assert.equal(requests.length, 1, '冷场抑制只跳过本轮判断，pending 保留到下一拍')
  assert.equal(state.coldSuppressNext, false, '抑制标记只消费一次，不无限跳过')
  assert.equal(state.pending.size, 1, 'pending 保留到下一拍')
  assert.equal(infos.filter(line => line.includes('冷场抑制跳过')).length, 1)
  // 无需新消息，下一拍立即恢复判断，不延迟多个周期
  await tick(60000)
  assert.equal(requests.length, 2, '最多跳过一次，下一拍恢复判断')
  assert.equal(replies[1], '有人说话了')
})

test('G2 未达上限时群友消息立即清零冷场计数（即使没人接 bot 的话）', async t => {
  Config.groupReplyColdStreak = 2
  t.after(() => { delete Config.groupReplyColdStreak })
  decision = async data => ({ text: JSON.stringify({ confidence: 1, candidate: data.candidateLabels[0] }) })
  respond = async e => { await e.reply(e.msg) }
  groupReply.observe(event('开场白'))
  await tick(60000)
  const state = groupReply.groups.get('999:100')
  await tick(60000)
  assert.equal(state.unansweredCount, 1)
  groupReply.observe(event('群友接话', { user_id: '456', sender: { user_id: '456', role: 'member' } }))
  assert.equal(state.unansweredCount, 0, '出现群友消息立即清零')
  assert.equal(state.coldSuppressNext, false, '未达阈值不触发冷场抑制')
  await tick(60000)
  assert.equal(requests.length, 2, '清零后正常判断，不触发冷场抑制')
})

test('G3 同一人连续多条合并为一个候选：正文按序拼接、标签仍为 cN，回复目标取最后一条', async () => {
  decision = async data => ({ text: JSON.stringify({ confidence: 1, candidate: data.candidateLabels[0] }) })
  respond = async e => { await e.reply(e.msg) }
  groupReply.observe(event('第一段'))
  groupReply.observe(event('第二段'))
  groupReply.observe(event('第三段'))
  await tick(60000)
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0].data.candidateLabels, ['c1'])
  const candidates = requests[0].data.history.filter(m => 'candidate' in m)
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0].candidate, 'c1')
  assert.equal(candidates[0].text, '第一段\n第二段\n第三段')
  assert.equal(requests[0].data.history.length, 3, 'history 仍保留原始三条作为上下文')
  assert.deepEqual(replies, ['第一段\n第二段\n第三段'], '回复正文使用合并文本')
})

test('G3 不同人交替发言各自合并：A、B 交替 → 2 个候选', async () => {
  decision = async data => ({ text: JSON.stringify({ confidence: 0, candidate: data.candidateLabels[0] }) })
  const a = { user_id: '123', sender: { user_id: '123', role: 'member' } }
  const b = { user_id: '456', sender: { user_id: '456', role: 'member' } }
  groupReply.observe(event('A1', a))
  groupReply.observe(event('B1', b))
  groupReply.observe(event('A2', a))
  groupReply.observe(event('B2', b))
  await tick(60000)
  assert.deepEqual(requests[0].data.candidateLabels, ['c1', 'c2'])
  const candidates = requests[0].data.history.filter(m => 'candidate' in m)
  assert.deepEqual(candidates.map(m => m.text), ['A1\nA2', 'B1\nB2'])
})

test('G3 合并窗口设为 0 关闭合并；合并正文超过 1000 字截断', async t => {
  t.after(() => { delete Config.groupReplyMergeWindowMs })
  decision = async data => ({ text: JSON.stringify({ confidence: 0 }) })
  Config.groupReplyMergeWindowMs = 0
  groupReply.observe(event('一'))
  groupReply.observe(event('二'))
  groupReply.observe(event('三'))
  await tick(60000)
  assert.deepEqual(requests[0].data.candidateLabels, ['c1', 'c2', 'c3'])
  // 重新开启默认合并窗口：三条各 600 字 → 合并文本严格截到 1000 字
  delete Config.groupReplyMergeWindowMs
  groupReply.observe(event('长'.repeat(600)))
  groupReply.observe(event('长'.repeat(600) + 'b'))
  groupReply.observe(event('长'.repeat(600) + 'c'))
  await tick(60000)
  const merged = requests[1].data.history.find(m => 'candidate' in m)
  assert.equal(merged.text.length, 1000)
  assert.ok(merged.text.endsWith('…'))
})

test('G7 概率 0：跳过本轮并保留 pending，欠债达上限强制判定一次并清零', async t => {
  Config.groupReplyReplyProbability = 0
  Config.groupReplyMaxDebt = 2
  t.after(() => { delete Config.groupReplyReplyProbability; delete Config.groupReplyMaxDebt })
  decision = async data => ({ text: JSON.stringify({ confidence: 0, candidate: data.candidateLabels[0] }) })
  groupReply.observe(event('话题'))
  const state = groupReply.groups.get('999:100')
  await tick(60000)
  assert.equal(requests.length, 0, '概率 0 首拍跳过')
  assert.equal(state.debt, 1)
  assert.equal(state.pending.size, 1, '跳过时保留 pending 到下一拍')
  await tick(60000)
  assert.equal(requests.length, 0)
  assert.equal(state.debt, 2)
  await tick(60000)
  assert.equal(requests.length, 1, '欠债达上限强制判定一次')
  assert.equal(state.debt, 0, '强制判定后欠债清零')
  assert.equal(state.pending.size, 0)
})

test('G7 静默查看：主动模式下满间隔且无 bot 发言触发一次低优先级判断，默认概率 1 不触发', async t => {
  Config.groupReplyReplyProbability = 0.5
  Config.groupReplySilentCheckMinutes = 1
  t.after(() => { delete Config.groupReplyReplyProbability; delete Config.groupReplySilentCheckMinutes })
  t.mock.method(Math, 'random', () => 0)
  decision = async data => ({ text: JSON.stringify({ confidence: 0, candidate: data.candidateLabels[0] }) })
  groupReply.observe(event('群友的话题'))
  await tick(60000)
  assert.equal(requests.length, 1, '有 pending 时正常判断')
  await tick(60000)
  assert.equal(requests.length, 2, '静默查看间隔到达后触发')
  assert.deepEqual(requests[1].data.candidateLabels, ['c1'])
  assert.equal(requests[1].data.history.find(m => 'candidate' in m).text, '群友的话题')
  await tick(30000)
  assert.equal(requests.length, 2, '未再次满间隔不重复触发')
})

test('G7 静默查看：最近候选已被窗口挤出时也记录查看时刻，不每拍空转', async t => {
  Config.groupReplyReplyProbability = 0.5
  Config.groupReplySilentCheckMinutes = 2
  t.after(() => { delete Config.groupReplyReplyProbability; delete Config.groupReplySilentCheckMinutes })
  t.mock.method(Math, 'random', () => 0)
  groupReply.observe(event('最后一条候选'))
  await tick(60000)
  const state = groupReply.groups.get('999:100')
  assert.equal(requests.length, 1)
  // 20 条 @机器人 消息（窗口下限 20）把候选挤出 history，pending 为空但 lastEventId 失效
  Config.groupReply.historyCount = 20
  for (let i = 0; i < 20; i++) groupReply.observe(event(`@机器人${i}`, { atme: true }))
  assert.ok(!state.history.some(m => m.id === state.lastEventId), '候选条目已被窗口挤出')
  await tick(120000)
  assert.equal(requests.length, 1, '无有效候选不调用判断模型')
  assert.ok(state.lastSilentCheckAt > 0, '空候选的静默查看也要记录查看时刻')
  const checkedAt = state.lastSilentCheckAt
  await tick(30000)
  assert.equal(state.lastSilentCheckAt, checkedAt, '未满间隔的下一个节拍不再重复触发静默查看')
})

test('G11 默认关闭：waitForMoreMs 未开启时同人连发仍在最后一条后安静 10 秒判断', async () => {
  decision = async data => ({ text: JSON.stringify({ confidence: 0, candidate: data.candidateLabels[0] }) })
  groupReply.observe(event('第一句'))
  await tick(9000)
  groupReply.observe(event('第二句'))
  await tick(9999)
  assert.equal(requests.length, 0, '安静期未满不判断')
  await tick(1)
  assert.equal(requests.length, 1, '最后一条活动 + 10 秒安静期到达即判断（与原行为逐毫秒一致）')
  assert.equal(requests[0].data.history.filter(m => 'candidate' in m)[0].text, '第一句\n第二句', '两条同人消息合并成一个候选')
})

test('G11 等对方说完：waitForMoreMs>0 时同人连发追加等待，总等待不超过 30 秒上限', async t => {
  Config.groupReplyWaitForMoreMs = 5000
  t.after(() => { delete Config.groupReplyWaitForMoreMs })
  decision = async data => ({ text: JSON.stringify({ confidence: 0, candidate: data.candidateLabels[0] }) })
  groupReply.observe(event('第一句'))
  await tick(9000)
  groupReply.observe(event('第二句'))
  await tick(20999)
  assert.equal(requests.length, 0, '同人连发时在安静期外追加等待，未到总上限不判断')
  await tick(1)
  assert.equal(requests.length, 1, '自首次活动 30 秒总等待上限到达后进入判断')
  assert.equal(requests[0].data.history.filter(m => 'candidate' in m)[0].text, '第一句\n第二句')
})

test('G11 mid-wake：默认关闭不软唤醒；开启后 bot 发言 60 秒内、对方其后发新消息时每分钟最多软唤醒一次', async t => {
  Config.groupReplyMidWakeEnabled = true
  t.after(() => { delete Config.groupReplyMidWakeEnabled })
  let calls = 0
  decision = async data => {
    calls++
    return { text: JSON.stringify({ confidence: calls === 2 ? 0 : 0.8, candidate: data.candidateLabels[0] }) }
  }
  // 第一轮：pending 正常判断并回复 → bot 发言（110000）
  groupReply.observe(event('第一句'))
  await tick(10000)
  assert.equal(requests.length, 1)
  assert.deepEqual(replies, ['第一句'])
  // 对方在 bot 发言后发新消息；该轮判断模型给 0（不回复），pending 清空后 lastEventAt > lastBotReplyAt
  await tick(1000)
  groupReply.observe(event('第二句'))
  await tick(10000)
  assert.equal(requests.length, 2, '有 pending 时仍走正常判断，不是软唤醒')
  assert.deepEqual(replies, ['第一句'], '第二轮模型给 0，不回复')
  // 下一拍 pending 为空，但 bot 60 秒内发过言且对方消息在其后：软唤醒再判一次
  await tick(8999)
  assert.equal(requests.length, 2, 'mid-wake 复用现有调度节拍，不提前触发')
  await tick(1)
  assert.equal(requests.length, 3, '软唤醒触发一次判断')
  assert.deepEqual(replies, ['第一句', '第二句'])
  // 再往后：已超过每分钟 1 次限额，且 bot 刚发言（窗口重置），不再触发
  await tick(60000)
  assert.equal(requests.length, 3, '每分钟最多一次软唤醒')
})

test('G11 mid-wake：开关关闭时 bot 发言后不会额外软唤醒判断', async () => {
  let calls = 0
  decision = async data => {
    calls++
    return { text: JSON.stringify({ confidence: calls === 2 ? 0 : 0.8, candidate: data.candidateLabels[0] }) }
  }
  groupReply.observe(event('第一句'))
  await tick(10000)
  await tick(1000)
  groupReply.observe(event('第二句'))
  await tick(10000)
  assert.equal(requests.length, 2)
  await tick(60000)
  assert.equal(requests.length, 2, '未开启 mid-wake 时不会在 pending 为空时再判一次')
  assert.deepEqual(replies, ['第一句'])
})
