import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { connectionVersion } from '../utils/providerProfiles.js'
import { createToolForwardMock } from './fixtures/toolForwardMock.mjs'

// 执行真实 Core 和四种协议客户端，只隔离宿主、网络及工具的外部操作。
let toolExecutions = 0, respond
const requests = []
const headers = []
// 可选闸门：用于让第一个请求保持挂起，验证并发占位（X3 负载均衡）
let requestGate = null
class FixtureTool {
  name = 'lookup'
  function() { return { name: this.name, description: '查询测试数据', parameters: { type: 'object', properties: {} } } }
  async func() { toolExecutions++; return '查询完成' }
}
const source = fs.readFileSync(new URL('../model/core.js', import.meta.url), 'utf8')
for (const [, name, path] of source.matchAll(/import \{ (\w+) \} from '(\.\.\/utils\/(?:tools|anythingllm)\/[^']+)'/g)) {
  // G12/G14 两个工具保留真实实现：本文件要断言它们按配置开关进入工具清单，stub 成 FixtureTool 后名字不可区分
  if (['mergeTrustedToolArgs', 'GroupNoteTool', 'GroupTopicSearchTool'].includes(name)) continue
  mock.module(path, { namedExports: { [name]: FixtureTool } })
}
mock.module('../utils/common.js', { namedExports: {
  extractContentFromFile() {}, formatDate: () => '现在', parseSourceImg() {}, getMasterQQ: async () => [],
  getUin: e => e.self_id, getUserData: async () => ({}), normalizeChatMode: mode => mode, makeForwardMsg() {}
} })
mock.module('../../../lib/common/common.js', { defaultExport: { sleep: async () => {} } })
mock.module('../utils/mcp.js', { defaultExport: {} })
mock.module('../utils/paimonFuction.js', { namedExports: { splitString_Enter() {} } })
mock.module('../utils/face.js', { namedExports: { convertFacesAndCQCode: text => [text] } })
// toolForward 统一测试桩（fixtures/toolForwardMock.mjs）：该模块新增导出只需改工厂一处
const toolForwardMock = createToolForwardMock()
mock.module('../utils/toolForward.js', { namedExports: toolForwardMock.namedExports })
mock.module('../utils/hostedTools.js', { namedExports: { getEnabledHostedBuiltinTools: () => [] } })
mock.module('../utils/proxy.js', { namedExports: { newFetch: async (url, options) => {
  const body = JSON.parse(options.body)
  requests.push(body)
  headers.push(options.headers)
  if (requestGate) await requestGate
  return Response.json(respond(body, requests.length))
} } })
// 引用图下载与转码是外部边界：只桩掉 loadQuotedImages，其余导出（含 resolveTurnSystem）保留真实实现。
// stub 保留「没有 e.img 就没有图」的真实语义，否则会影响本文件其它用例的请求形状。
const quotedImageModule = await import('../utils/quotedImage.js')
const QUOTED_IMAGE_BYTES = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
mock.module('../utils/quotedImage.js', { namedExports: {
  ...quotedImageModule,
  loadQuotedImages: async e => (Array.isArray(e?.img) && e.img.length
    ? { medias: [{ mimeType: 'image/png', data: QUOTED_IMAGE_BYTES }], failed: 0 }
    : { medias: [], failed: 0 })
} })
globalThis.logger = { info() {}, debug() {}, warn() {}, error() {}, mark() {} }
globalThis.redis = { get: async () => null }
const { Config, providerDefaults } = await import('../utils/config.js')
Object.assign(Config.getConfig(), {
  smartMode: true, debug: false, enableGroupContext: false, enableMcp: false, enableDefaultMessageTriggerTool: false,
  chatgptBlockCount: 50, llm_maxToolRounds: 3, enableForceToolKeywords: false,
  modelProviders: Object.fromEntries(Object.entries(providerDefaults).map(([type, fields]) => [type, [{
    ...fields, id: type, name: type, claudeApiKey: 'fixture-key', geminiKey: 'fixture-key', apiKey: 'fixture-key', responsesApiKey: 'fixture-key',
    apiStream: false, model: 'gpt-4o-mini', geminiEnableGoogleSearch: false, geminiEnableCodeExecution: false
  }]])), defaultProviderId: 'api'
})
const { default: core } = await import('../model/core.js')
const event = { isGroup: false, self_id: '999', user_id: '123', sender: { user_id: '123', role: 'member' }, reply: async () => {} }
core.reply = event.reply
const messages = Array.from({ length: 48 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `历史消息${i}` }))
const call = { id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{}' } }
const responses = {
  api: (text, tool) => ({ id: 'api-result', choices: [{ finish_reason: tool ? 'tool_calls' : 'stop', message: { role: 'assistant', content: text, ...(tool ? { tool_calls: [call] } : {}) } }] }),
  responses: (text, tool) => ({ id: tool ? 'response-tool' : 'response-final', output: tool
    ? [{ type: 'reasoning', id: 'reason', summary: [], encrypted_content: 'opaque' }, { type: 'function_call', call_id: call.id, name: 'lookup', arguments: '{}' }]
    : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] }),
  claude: (text, tool) => ({ role: 'assistant', stop_reason: tool ? 'tool_use' : 'end_turn', content: tool ? [{ type: 'tool_use', id: call.id, name: 'lookup', input: {} }] : [{ type: 'text', text }] }),
  gemini: (text, tool) => ({ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: tool ? [{ functionCall: { name: 'lookup', args: {} }, thoughtSignature: 'opaque' }] : [{ text }] } }] })
}
function requestMessages(type, body) {
  // 本轮群聊环境是请求级内容（system 保持稳定），不属于会话历史。
  // 注入位置本身由 providerClients.test.mjs 的专项用例覆盖，这里先剥掉再断言历史。
  const stripLeadingContext = blocks => {
    const list = Array.isArray(blocks) ? blocks : [blocks]
    const isContext = typeof list[0]?.text === 'string' && list[0].text.startsWith('<group_context>')
    return isContext ? list.slice(1) : blocks
  }
  const isContextItem = item => typeof item.content === 'string' && item.content.startsWith('<group_context>')

  if (type === 'gemini') {
    return body.contents.map(item => ({ ...item, parts: stripLeadingContext(item.parts || []) }))
  }
  if (type === 'claude') {
    return body.messages.filter(m => m.role !== 'system')
      .map(item => ({ ...item, content: stripLeadingContext(item.content) }))
  }
  const items = type === 'responses' ? body.input : body.messages.filter(m => m.role !== 'system')
  return items.filter(item => !isContextItem(item))
}
function textOf(message) {
  if (message.parts) return message.parts.map(p => p.text || '').join('')
  return typeof message.content === 'string' ? message.content : message.content.map(p => p.text || '').join('')
}

for (const type of Object.keys(responses)) {
  test(`${type} 连续问答及工具回填完整保留用户历史，下一轮使用成功正文重建`, async () => {
    requests.length = 0; toolExecutions = 0
    respond = (body, n) => responses[type](n === 2 ? '工具后的回答' : '下一轮回答', n === 1)
    const original = structuredClone(messages)
    const first = await core.sendMessage('请查询', { messages }, type, event, { enableSmart: true })
    assert.equal(first.text, '工具后的回答')
    assert.equal(toolExecutions, 1)
    assert.equal(requests.length, 2)
    for (const request of requests) {
      const history = requestMessages(type, request)
      assert.deepEqual(history.slice(0, 48).map(textOf), messages.map(m => m.content))
      assert.equal(textOf(history[48]), '请查询')
    }
    const followup = requestMessages(type, requests[1])
    if (type === 'api') {
      assert.equal(followup[49].tool_calls[0].id, call.id)
      assert.equal(followup[50].tool_call_id, call.id)
      assert.equal(followup[50].content, '查询完成')
    } else if (type === 'claude') {
      assert.equal(followup[49].content[0].id, call.id)
      assert.equal(followup[50].content[0].tool_use_id, call.id)
      assert.equal(followup[50].content[0].content, '查询完成')
    } else if (type === 'gemini') {
      assert.equal(followup[49].parts[0].thoughtSignature, 'opaque')
      assert.equal(followup[50].parts[0].functionResponse.name, 'lookup')
      assert.match(JSON.stringify(followup[50]), /查询完成/)
      assert.ok(followup.every(m => Object.keys(m).every(key => ['role', 'parts'].includes(key))))
    } else {
      assert.equal(followup[49].encrypted_content, 'opaque')
      assert.equal(followup[50].call_id, call.id)
      assert.equal(followup[51].call_id, call.id)
      assert.equal(followup[51].output, '查询完成')
      assert.equal(requests[1].previous_response_id, undefined)
    }
    const nextHistory = [...messages, { role: 'user', content: '请查询' }, { role: 'assistant', content: first.text }]
    const next = await core.sendMessage('继续', { messages: nextHistory }, type, event, { enableSmart: false })
    assert.equal(next.text, '下一轮回答')
    assert.deepEqual(requestMessages(type, requests[2]).slice(0, 50).map(textOf), nextHistory.map(m => m.content))
    assert.deepEqual(messages, original)
  })
}

test('API 工具轮附带文本以合并转发立即单独外发，不再裸发群消息', async () => {
  requests.length = 0; toolExecutions = 0
  toolForwardMock.forwardCalls.length = 0
  const replies = []
  const originalReply = core.reply
  core.reply = async (m) => { replies.push(m) }
  try {
    respond = (body, n) => responses.api(n === 2 ? '工具后的回答' : '下一轮回答', n === 1)
    const result = await core.sendMessage('请查询', { messages }, 'api', event, { enableSmart: true })
    assert.equal(result.text, '工具后的回答')
    assert.deepEqual(toolForwardMock.forwardCalls.flat(), [{ text: '下一轮回答', provider: 'OpenAI API', round: 1 }])
    assert.deepEqual(replies, [])
  } finally {
    core.reply = originalReply
  }
})

test('Responses 官网续聊只发送增量，工具回填使用本轮 ID；账号或版本变化时重建本地历史', async () => {
  const row = Config.getConfig().modelProviders.responses[0]
  row.responsesStore = true
  try {
    requests.length = 0; toolExecutions = 0
    respond = (body, n) => responses.responses('回答', n === 1)
    const conversation = { messages, previousResponseId: 'previous-turn', actualProviderId: row.id, actualProviderVersion: connectionVersion({ ...row, type: 'responses' }) }
    await core.sendMessage('继续', conversation, row.id, event, { enableSmart: true })
    // 增量轮仍然是单条 input（字符串），上下文并进本轮内容，不新增会话项
    assert.equal(typeof requests[0].input, 'string')
    assert.match(requests[0].input, /^<group_context>/)
    assert.ok(requests[0].input.endsWith('继续'))
    assert.equal(requests[0].previous_response_id, 'previous-turn')
    assert.equal(requests[1].previous_response_id, 'response-tool')
    assert.deepEqual(requests[1].input, [{ type: 'function_call_output', call_id: call.id, output: '查询完成' }])
    for (const changes of [{ actualProviderId: 'different-account' }, { actualProviderVersion: 'old-version' }]) {
      await core.sendMessage('继续', { ...conversation, ...changes }, row.id, event, { enableSmart: false })
      assert.equal(requests.at(-1).previous_response_id, undefined)
      assert.deepEqual(requests.at(-1).input.slice(0, 48), messages)
    }
  } finally { row.responsesStore = false }
})

test('引用图在工具轮仍随用户轮发送：api 与 gemini 都只带一次、位置不变', async () => {
  event.img = ['https://example.invalid/quoted.png']
  try {
    for (const type of ['api', 'gemini']) {
      requests.length = 0; toolExecutions = 0
      respond = (body, n) => responses[type](n === 2 ? '工具后的回答' : '下一轮回答', n === 1)
      const result = await core.sendMessage('这图里是什么', { messages: [] }, type, event, { enableSmart: true })
      assert.equal(result.text, '工具后的回答')
      assert.equal(requests.length, 2)
      assert.equal(JSON.stringify(requests[1]).split(QUOTED_IMAGE_BYTES).length - 1, 1, `${type} 第二次请求只带一次图`)
      const userTurn = requestMessages(type, requests[1])[0]
      if (type === 'gemini') {
        assert.deepEqual(userTurn.parts[1], { inline_data: { mime_type: 'image/png', data: QUOTED_IMAGE_BYTES } })
        assert.ok(requestMessages(type, requests[1]).at(-1).parts.every(part => !part.inline_data))
      } else {
        assert.deepEqual(userTurn.content[1], { type: 'image_url', image_url: { url: `data:image/png;base64,${QUOTED_IMAGE_BYTES}` } })
      }
    }
  } finally {
    delete event.img
  }
})

test('G12/G14 工具注册条件：开关默认关闭不注册；开启后私聊也注册（由工具内 resolveGroupToolContext 拒绝私聊调用）', async () => {
  const config = Config.getConfig()
  const previous = { groupNotesEnabled: config.groupNotesEnabled, groupTopicSearchEnabled: config.groupTopicSearchEnabled }
  try {
    requests.length = 0; toolExecutions = 0
    respond = () => responses.api('无工具回答', false)
    await core.sendMessage('看看工具清单', { messages: [] }, 'api', event, { enableSmart: true })
    const toolNames = (requests[0].tools || []).map(t => t.function.name)
    assert.ok(!toolNames.includes('groupNotes'), '默认关闭时不得注册 groupNotes')
    assert.ok(!toolNames.includes('searchGroupTopics'), '默认关闭时不得注册 searchGroupTopics')

    requests.length = 0
    config.groupNotesEnabled = true
    config.groupTopicSearchEnabled = true
    await core.sendMessage('看看工具清单', { messages: [] }, 'api', event, { enableSmart: true })
    const enabledNames = (requests[0].tools || []).map(t => t.function.name)
    assert.ok(enabledNames.includes('groupNotes'), '开启后注册 groupNotes')
    assert.ok(enabledNames.includes('searchGroupTopics'), '开启后注册 searchGroupTopics')
  } finally {
    config.groupNotesEnabled = previous.groupNotesEnabled
    config.groupTopicSearchEnabled = previous.groupTopicSearchEnabled
  }
})

test('X3 负载均衡：默认关闭保持默认 provider；开启后同模型多条目按占用选路，同分优先默认条目', async () => {
  const config = Config.getConfig()
  const originalRows = config.modelProviders.api
  const rowA = originalRows[0]
  const rowB = { ...structuredClone(rowA), id: 'api-b', name: 'api-b', apiKey: 'fixture-key-b' }
  try {
    config.modelProviders.api = [rowA, rowB]
    respond = () => responses.api('回答', false)

    // 默认关闭：即使存在同模型的第二个条目，仍走用户显式选的默认 provider
    requests.length = 0; headers.length = 0
    await core.sendMessage('你好', { messages: [] }, 'api', event, { enableSmart: false })
    assert.equal(headers[0].Authorization, 'Bearer fixture-key')

    // 开启但两个候选都空闲（同分）：同分优先基准条目，不无故切到别的账号
    requests.length = 0; headers.length = 0
    config.providerLoadBalanceEnabled = true
    await core.sendMessage('你好', { messages: [] }, 'api', event, { enableSmart: false })
    assert.equal(headers[0].Authorization, 'Bearer fixture-key')

    // 开启且默认条目正在处理中（inflight=1）：并发请求选到空闲的同模型条目
    requests.length = 0; headers.length = 0
    let release
    requestGate = new Promise(resolve => { release = resolve })
    const first = core.sendMessage('第一条', { messages: [] }, 'api', event, { enableSmart: false })
    while (headers.length < 1) await new Promise(resolve => setImmediate(resolve))
    const second = core.sendMessage('第二条', { messages: [] }, 'api', event, { enableSmart: false })
    while (headers.length < 2) await new Promise(resolve => setImmediate(resolve))
    requestGate = null
    release()
    await Promise.all([first, second])
    assert.equal(headers[0].Authorization, 'Bearer fixture-key')
    assert.equal(headers[1].Authorization, 'Bearer fixture-key-b', '占用高的条目让位给空闲的同模型条目')

    // 占位在请求结束后释放：再发一轮回到基准条目
    requests.length = 0; headers.length = 0
    await core.sendMessage('你好', { messages: [] }, 'api', event, { enableSmart: false })
    assert.equal(headers[0].Authorization, 'Bearer fixture-key', '租约占位必须释放，不得残留')
  } finally {
    requestGate = null
    config.providerLoadBalanceEnabled = false
    config.modelProviders.api = originalRows
  }
})

test('X3 异常释放：负载均衡已占位但回退配置不匹配同步抛错时，租约立即释放不等 TTL', async () => {
  const config = Config.getConfig()
  const originalRows = config.modelProviders.api
  const originalFallback = config.fallbackProviderId
  const originalBalance = config.providerLoadBalanceEnabled
  const rowA = originalRows[0]
  const rowB = { ...structuredClone(rowA), id: 'api-b', name: 'api-b', apiKey: 'fixture-key-b' }
  try {
    config.modelProviders.api = [rowA, rowB]
    config.providerLoadBalanceEnabled = true
    // 回退条目选了不同协议：pickBalancedProvider 先占位，随后同步校验抛错（早于 finally 建立）
    config.fallbackProviderId = 'gemini'
    respond = () => responses.api('回答', false)
    await assert.rejects(
      () => core.sendMessage('你好', { messages: [] }, 'api', event, { enableSmart: false, allowFallback: true }),
      /失败回退配置与主模型不匹配/
    )
    // 若租约未释放，rowA 仍 inflight=1，下一轮会改选空闲的 rowB
    config.fallbackProviderId = ''
    requests.length = 0; headers.length = 0
    await core.sendMessage('你好', { messages: [] }, 'api', event, { enableSmart: false })
    assert.equal(headers[0].Authorization, 'Bearer fixture-key', '异常路径也必须立即释放 X3 租约')
  } finally {
    config.fallbackProviderId = originalFallback
    config.providerLoadBalanceEnabled = originalBalance
    config.modelProviders.api = originalRows
  }
})
