/**
 * 第一人称呼叫（喊名字）的呼叫判定
 *
 * 回归背景：这条规则的 `reg` 曾经直接取 `Config.tts_First_person`，而框架只在插件加载时把
 * 字符串编译成 RegExp 一次。于是运行期通过 `#gpt语音换源` 改掉名字后规则仍是旧名字的
 * 快照，喊新名字完全没反应；名字里带 `(`、`[` 这类元字符时还会在加载期抛错。
 * 现在规则退化成「全量匹配 + 排在最后」，由本用例钉住的运行期判定决定是否接管消息。
 *
 * 只 mock 边界（宿主插件基类、重依赖、模型调用），被测的判定与入口流程执行真实代码。
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'

globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {} }

class PluginStub {
  constructor(options = {}) {
    Object.assign(this, options)
  }

  async reply() {}
}
mock.module('../../../lib/plugins/plugin.js', { defaultExport: PluginStub })
mock.module('../../../lib/common/common.js', { defaultExport: {} })
mock.module('../utils/tts/microsoft-azure.js', { defaultExport: {} })
mock.module('../utils/common.js', { namedExports: {
  completeJSON() {}, formatDate() {}, formatDate2() {}, generateAudio() {}, getDefaultReplySetting() {},
  getImageOcrText() {}, parseSourceImg: async () => false, getUin: e => e.self_id,
  getUserData: async () => ({}), getUserReplySetting: async () => ({}),
  isImage() {}, makeForwardMsg() {}, normalizeChatMode: mode => mode, randomString() {}, render() {}, renderUrl() {}
} })
mock.module('../utils/conversation.js', { namedExports: { deleteConversation() {}, getConversations() {}, getLatestMessageIdByConversationId() {} } })
mock.module('../utils/tts.js', { namedExports: { convertSpeaker() {}, speakers: [] } })
mock.module('../utils/face.js', { namedExports: { convertFacesAndCQCode: text => [text] } })
mock.module('../model/conversation.js', { namedExports: { ConversationManager: class {}, originalValues: [] } })
mock.module('../utils/proxy.js', { namedExports: { getProxy() {} } })
mock.module('../utils/chat.js', { namedExports: { generateSuggestedResponse() {} } })
mock.module('../utils/postprocessors/BasicProcessor.js', { namedExports: { collectProcessors: () => [] } })
mock.module('../utils/paimonFuction.js', { namedExports: {
  hidePrivacyInfo: text => text, removeCQCode: text => text, recognitionResultsByGemini() {},
  convertSentenceToArray() {}, extractCharacterName() {}, splitString_Enter() {}
} })
mock.module('../utils/chatCooldown.js', { defaultExport: { check: async () => ({ canChat: true }), end() {} } })
const requests = []
mock.module('../model/core.js', { defaultExport: {
  async sendMessage(...args) {
    requests.push(args)
    return { noMsg: true }
  }
} })
/** 名字里刻意带正则元字符：旧实现把它直接当正则编译，既是错的也会抛错 */
const Config = {
  tts_First_person: '小猫(改)',
  chat_for_First_person: true,
  toggleMode: 'at',
  defaultProviderId: 'api-main',
  modelProviders: { api: [{ id: 'api-main', name: '默认' }], responses: [], claude: [], gemini: [] },
  whitelist: [], blacklist: [], blockWords: [], promptBlockWords: [],
  rateLimiting: 0, enablePrivateChat: true, enableGroupContext: false,
  groupTriggerAliases: [], groupStrictTrigger: false, messageDebounceMs: 0
}
Config.getConfig = () => Object.fromEntries(Object.entries(Config).filter(([, value]) => typeof value !== 'function'))
mock.module('../utils/config.js', { namedExports: { Config, providerDefaults: {} } })
globalThis.Bot = { uin: [] }
globalThis.redis = { get: async () => null, set: async () => 'OK', del: async () => 1 }

const { chatgpt, isFirstPersonCall, mergeDebouncedTexts } = await import('../apps/chat.js')

/** 直接调入口，只关心「是否走到模型请求」这一条可观察结果 */
async function callEntry(fields, options) {
  const e = {
    isGroup: false, user_id: '123', self_id: '999', sender: { user_id: '123' },
    message: [], reply: async () => {}, message_id: 'm1',
    ...fields
  }
  const chat = Object.create(chatgpt.prototype)
  chat.e = e
  requests.length = 0
  const result = await chat.chatgpt_for_firstperson_call(e, options)
  return { result, requested: requests.length }
}

test('规则不再内嵌名字快照：全量匹配且排在最后，名字含元字符也不会编译失败', () => {
  const instance = new chatgpt({})
  const rules = instance.rule || []
  const holders = rules.filter(rule => rule.fnc === 'chatgpt_for_firstperson_call')
  assert.equal(holders.length, 1, '第一人称呼叫只能有一条规则')
  assert.equal(rules.at(-1).fnc, 'chatgpt_for_firstperson_call', '它必须排在最后，让命令与 @ 先匹配')
  const reg = new RegExp(holders[0].reg)
  // 旧实现这里等价于 /小猫(改)/，不带名字的消息就匹配不上，规则根本不会执行
  assert.ok(reg.test('今天天气不错'), '不带名字的消息也要能进入运行期判定')
  assert.ok(reg.test(''), '只 @ 不打字时 e.msg 为空，规则也必须有机会接管')
  assert.ok(reg.test('第一行\n第二行'), '多行消息不能被漏掉')
})

test('喊到名字才算呼叫，没喊到就放行给后续规则', () => {
  assert.equal(isFirstPersonCall({ msg: '小猫(改)在吗' }, '小猫(改)'), true)
  assert.equal(isFirstPersonCall({ msg: '今天天气不错' }, '小猫(改)'), false)
  assert.equal(isFirstPersonCall({ msg: '喵喵喵' }, '  小猫(改)  '), false, '配置里的首尾空格不参与匹配')
})

test('只 @ 不打字也算呼叫（框架不把 at 段写进 e.msg）', () => {
  assert.equal(isFirstPersonCall({ msg: '', atme: true }, '小猫(改)'), true)
  assert.equal(isFirstPersonCall({ msg: '', at: '999', self_id: '999' }, '小猫(改)'), true)
  assert.equal(isFirstPersonCall({ msg: '', at: '888', self_id: '999', atme: false, atBot: false }, '小猫(改)'), false)
})

test('名字为空时不做文字匹配，否则 includes(空串) 会把所有消息都吃掉', () => {
  for (const name of ['', '   ', undefined, null]) {
    assert.equal(isFirstPersonCall({ msg: '随便说点什么' }, name), false)
  }
  assert.equal(isFirstPersonCall({ msg: '随便说点什么', atme: true }, ''), true, '@ 仍然是呼叫')
})

test('入口：不喊名字提前退出，不触碰模型', async () => {
  const { result, requested } = await callEntry({ msg: '今天天气不错', raw_message: '今天天气不错' })
  assert.equal(result, false)
  assert.equal(requested, 0)
})

test('入口：喊到名字就继续，自主回复不受名字判定影响', async () => {
  const named = await callEntry({ msg: '小猫(改)在吗', raw_message: '小猫(改)在吗' })
  assert.equal(named.result, undefined)
  assert.equal(named.requested, 1)

  const automatic = await callEntry({ msg: '今天天气不错', raw_message: '今天天气不错' }, { automatic: true })
  assert.equal(automatic.result, undefined)
  assert.equal(automatic.requested, 1)
})

test('G6 别名表：非空时按别名表匹配（忽略大小写与前导 @），默认空表行为不变', () => {
  assert.equal(isFirstPersonCall({ msg: 'Paimon 在吗' }, '小猫(改)'), false, '默认无别名时不认别名')
  const withAliases = (raw, msg) => {
    const previous = Config.groupTriggerAliases
    Config.groupTriggerAliases = raw
    try { return isFirstPersonCall({ msg }, '小猫(改)') } finally { Config.groupTriggerAliases = previous }
  }
  assert.equal(withAliases(['Paimon'], 'paimon 在吗'), true, '别名忽略大小写')
  assert.equal(withAliases('小派, Paimon', '@小派 帮我看看'), true, '兼容字符串别名与前导 @')
  assert.equal(withAliases(['小派'], '小猫(改) 在吗'), true, '主名仍包含在别名表内')
  assert.equal(withAliases(['小派'], '今天天气不错'), false)
})

test('G6 收紧模式：@别人且未叫 bot 名/别名不触发；@bot 或叫到名字/别名仍触发', () => {
  const previousStrict = Config.groupStrictTrigger
  const previousAliases = Config.groupTriggerAliases
  Config.groupStrictTrigger = true
  Config.groupTriggerAliases = []
  try {
    const atOther = { msg: '你好', at: '888', self_id: '999', message: [{ type: 'at', qq: '888' }] }
    assert.equal(isFirstPersonCall(atOther, '小猫(改)'), false, '@别人且没叫 bot 不触发')
    const atOtherNamed = { msg: '小猫(改) 你好', at: '888', self_id: '999', message: [{ type: 'at', qq: '888' }] }
    assert.equal(isFirstPersonCall(atOtherNamed, '小猫(改)'), true, '叫到 bot 名字仍触发')
    const atBot = { msg: '你好', atme: true, self_id: '999' }
    assert.equal(isFirstPersonCall(atBot, '小猫(改)'), true, '@bot 立即触发')
    // 别名表 + 收紧：叫到别名不被收紧拦截
    Config.groupTriggerAliases = ['Paimon']
    const aliasNamed = { msg: 'paimon 在吗', at: '888', self_id: '999', message: [{ type: 'at', qq: '888' }] }
    assert.equal(isFirstPersonCall(aliasNamed, '小猫(改)'), true, '叫到别名仍触发')
    assert.equal(isFirstPersonCall({ msg: '只有别人', at: '888', self_id: '999' }, '小猫(改)'), false)
  } finally {
    Config.groupStrictTrigger = previousStrict
    Config.groupTriggerAliases = previousAliases
  }
  // 收紧关闭时恢复旧行为：@别人但正文含名字仍按原逻辑触发
  const namedWithAtOther = { msg: '小猫(改) 你好', at: '888', self_id: '999' }
  assert.equal(isFirstPersonCall(namedWithAtOther, '小猫(改)'), true)
})

test('G8 mergeDebouncedTexts：每条 ≤400、总 ≤1000，空行丢弃', () => {
  assert.equal(mergeDebouncedTexts(['a', 'b']), 'a\nb')
  assert.equal(mergeDebouncedTexts(['', '  ', 'c']), 'c')
  const long = 'x'.repeat(500)
  assert.equal(mergeDebouncedTexts([long]).length, 400)
  const many = Array.from({ length: 10 }, (_, i) => String(i).repeat(300))
  assert.equal(mergeDebouncedTexts(many).length, 1000)
})

test('G8 群聊防抖：开启时同人连发合并后只请求一次；默认 0 立即处理不缓冲', async t => {
  const previousMs = Config.messageDebounceMs
  t.after(() => { Config.messageDebounceMs = previousMs; requests.length = 0 })
  const makeGroupEvent = msg => ({
    isGroup: true, group_id: '100', group: { group_id: '100' }, self_id: '999', user_id: '123',
    sender: { user_id: '123' }, msg, raw_message: msg, message: [], reply: async () => {}, message_id: 'm1'
  })
  const chat = Object.create(chatgpt.prototype)

  // 默认关闭：一条消息立即到达模型
  Config.messageDebounceMs = 0
  requests.length = 0
  const fast = makeGroupEvent('小猫(改) 在吗')
  chat.e = fast
  await chat.chatgpt_for_firstperson_call(fast)
  assert.equal(requests.length, 1, '关闭时走原路径，立即请求')
  assert.equal(requests[0][0], '小猫(改) 在吗')

  // 开启：同人两条在窗口内合并成一条请求
  Config.messageDebounceMs = 20
  requests.length = 0
  const first = makeGroupEvent('小猫(改) 在吗')
  const second = makeGroupEvent('小猫(改) 帮我看看')
  chat.e = second
  assert.equal(await chat.chatgpt_for_firstperson_call(first), false)
  assert.equal(await chat.chatgpt_for_firstperson_call(second), false)
  assert.equal(requests.length, 0, '窗口内先不发请求')
  for (let i = 0; i < 100 && requests.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(requests.length, 1, '合并后只触发一次')
  assert.ok(requests[0][0].includes('小猫(改) 在吗'), '合并正文含第一条')
  assert.ok(requests[0][0].includes('小猫(改) 帮我看看'), '合并正文含第二条')
  assert.ok(requests[0][0].indexOf('小猫(改) 在吗') < requests[0][0].indexOf('小猫(改) 帮我看看'), '正文按顺序拼接')

  // @bot 不合并：立即各走各的
  requests.length = 0
  const at1 = { ...makeGroupEvent('小猫(改) 第一句'), atme: true }
  const at2 = { ...makeGroupEvent('小猫(改) 第二句'), atme: true }
  chat.e = at1
  await chat.chatgpt_for_firstperson_call(at1)
  chat.e = at2
  await chat.chatgpt_for_firstperson_call(at2)
  assert.equal(requests.length, 2, '@bot 消息不进入防抖缓冲')
})
