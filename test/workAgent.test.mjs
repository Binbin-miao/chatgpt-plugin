/**
 * 通用工作代理循环（utils/workAgent/workAgent.js）单测。
 * 只隔离 SubLLM 外部模型调用；循环、JSON 解析、步数上限、拒绝条件走真实实现。
 */
import { test, mock, after } from 'node:test'
import assert from 'node:assert/strict'

const subCalls = []
let scripted = []
mock.module('../model/SubLLM.js', { namedExports: { SubLLM: class {
  constructor(options) {
    this.options = options || {}
    this.providerName = 'fake-provider'
    this.model = 'fake-model'
  }

  async chat(prompt, options = {}) {
    subCalls.push({ options: this.options, systemPrompt: options.systemPrompt, prompt })
    const next = scripted.shift()
    if (next instanceof Error) throw next
    if (typeof next === 'function') return { text: next(prompt) }
    return { text: next ?? '' }
  }
} } })

const { runWorkAgent, extractJsonObject, parseAgentDecision, WORK_AGENT_MAIN_PROMPT } = await import('../utils/workAgent/workAgent.js')
const { Config } = await import('../utils/config.js')

// 工作代理前置条件：总开关 + 智能模式 + 仅私聊；测试结束恢复
const rawConfig = Config.getConfig()
const savedConfig = {
  enableServerOps: rawConfig.enableServerOps,
  smartMode: rawConfig.smartMode,
  serverOpsAllowGroup: rawConfig.serverOpsAllowGroup
}
rawConfig.enableServerOps = true
rawConfig.smartMode = true
rawConfig.serverOpsAllowGroup = false
after(() => { Object.assign(rawConfig, savedConfig) })

function reset(script = []) {
  subCalls.length = 0
  scripted = script.slice()
}

test('WORK_AGENT_MAIN_PROMPT：固定静态文本，要求通过 work_agent 转交', () => {
  assert.match(WORK_AGENT_MAIN_PROMPT, /work_agent/)
  assert.match(WORK_AGENT_MAIN_PROMPT, /工作代理/)
  assert.match(WORK_AGENT_MAIN_PROMPT, /reachedMaxSteps=true/, '步数上限时要求如实转述进度')
  assert.ok(!WORK_AGENT_MAIN_PROMPT.includes('undefined'))
})

test('extractJsonObject：原始 JSON / 代码块 / 前后废话 / 非法输入', () => {
  assert.deepEqual(extractJsonObject('{"tool":"shell","args":{"command":"ls"}}'), { tool: 'shell', args: { command: 'ls' } })
  assert.deepEqual(extractJsonObject('```json\n{"final":"完成"}\n```'), { final: '完成' })
  assert.deepEqual(extractJsonObject('思考一下：\n{"final":"好的"}'), { final: '好的' })
  assert.equal(extractJsonObject('not json'), null)
  assert.equal(extractJsonObject(''), null)
  assert.equal(extractJsonObject(null), null)
})

test('parseAgentDecision：tool / final / 非法', () => {
  assert.deepEqual(parseAgentDecision('{"tool":"shell","args":{"command":"ls"}}'), { type: 'tool', tool: 'shell', args: { command: 'ls' } })
  assert.deepEqual(parseAgentDecision('{"tool":"shell"}'), { type: 'tool', tool: 'shell', args: {} })
  assert.deepEqual(parseAgentDecision('{"final":"做完了"}'), { type: 'final', final: '做完了' })
  assert.equal(parseAgentDecision('{"foo":1}').type, 'invalid')
  assert.equal(parseAgentDecision('瞎说').type, 'invalid')
})

test('runWorkAgent：非主人 / 缺任务直接拒绝，且不调用模型', async () => {
  reset([])
  const denied = await runWorkAgent({ request: '重启 docker', e: { isMaster: false } })
  assert.equal(denied.ok, false)
  assert.match(denied.reply, /仅主人/)
  const empty = await runWorkAgent({ request: '   ', e: { isMaster: true } })
  assert.equal(empty.ok, false)
  assert.equal(subCalls.length, 0)
})

test('runWorkAgent：工具调用 → 结果回填 → final 汇总（注入 llm 与 executeTool）', async () => {
  reset()
  const executed = []
  const prompts = []
  const fakeLlm = {
    providerName: 'fake',
    model: 'fake-1',
    async chat(prompt) {
      prompts.push(prompt)
      if (prompts.length === 1) return { text: '{"tool":"shell","args":{"command":"df -h"}}' }
      return { text: '{"final":"磁盘使用率 42%，健康。"}' }
    }
  }
  const result = await runWorkAgent({
    request: '看看磁盘',
    e: { isMaster: true },
    llm: fakeLlm,
    maxSteps: 5,
    executeTool: async ({ tool, args, e }) => {
      executed.push({ tool, args, isMaster: e.isMaster })
      return { ok: true, stdout: '/dev/sda1 42%' }
    }
  })
  assert.equal(result.ok, true)
  assert.equal(result.reply, '磁盘使用率 42%，健康。')
  assert.equal(result.steps, 1)
  assert.equal(result.reachedMaxSteps, false)
  assert.equal(executed.length, 1)
  assert.equal(executed[0].tool, 'shell')
  assert.equal(executed[0].isMaster, true)
  assert.equal(prompts.length, 2)
  assert.match(prompts[1], /工具结果/)
  assert.match(prompts[1], /不可信数据/)
  assert.match(prompts[1], /\/dev\/sda1 42%/)
})

test('runWorkAgent：连续 3 次输出非法 JSON 后停止并说明格式错误', async () => {
  reset()
  let calls = 0
  const fakeLlm = { async chat() { calls++; return { text: '我不知道怎么输出' } }, providerName: 'f', model: 'm' }
  const result = await runWorkAgent({ request: '做事', e: { isMaster: true }, llm: fakeLlm, executeTool: async () => ({}) })
  assert.equal(result.ok, false)
  assert.match(result.reply, /格式错误/)
  assert.equal(calls, 3)
})

test('runWorkAgent：未知工具提示后继续，达到最大步数请求 final', async () => {
  reset()
  const fakeLlm = {
    providerName: 'f',
    model: 'm',
    async chat(prompt) {
      if (prompt.includes('已达到最大步数')) return { text: '{"final":"到步数上限了，已完成前半段。"}' }
      return { text: '{"tool":"不存在的工具","args":{}}' }
    }
  }
  const result = await runWorkAgent({ request: '做事', e: { isMaster: true }, llm: fakeLlm, maxSteps: 2, executeTool: async () => ({}) })
  assert.equal(result.ok, true)
  assert.match(result.reply, /步数上限/)
  assert.equal(result.steps, 2)
  assert.equal(result.reachedMaxSteps, true, '达到步数上限收尾时必须标记 reachedMaxSteps')
})

test('runWorkAgent：模型异常被脱敏并返回失败，不向外抛', async () => {
  reset()
  const fakeLlm = { async chat() { throw new Error('401 api_key=sk-abcdefghijklmnop') }, providerName: 'f', model: 'm' }
  const result = await runWorkAgent({ request: '做事', e: { isMaster: true }, llm: fakeLlm, executeTool: async () => ({}) })
  assert.equal(result.ok, false)
  assert.match(result.reply, /工作代理调用模型失败|模型失败/)
  assert.ok(!result.reply.includes('sk-abcdefghijklmnop'))
})

test('runWorkAgent：未注入 llm 时走 SubLLM，系统提示含工具说明与时间', async () => {
  reset(['{"final":"收到"}'])
  const result = await runWorkAgent({ request: '你好', e: { isMaster: true }, executeTool: async () => ({}) })
  assert.equal(result.ok, true)
  assert.equal(result.reply, '收到')
  assert.equal(subCalls.length, 1)
  const sys = subCalls[0].systemPrompt
  assert.match(sys, /可用工具/)
  assert.match(sys, /- shell\{command/)
  assert.match(sys, /"final"/)
  assert.match(sys, /硬拒/)
})
