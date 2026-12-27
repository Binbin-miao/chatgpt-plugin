import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { Config } from '../utils/config.js'
import { EMOTION_GUIDELINE, EMOTION_PROMPT_HINT, assembleStableSystem, assembleTurnContext, buildDynamicSystemSuffix, mergeSystemPrompt } from '../model/promptPlan.js'

const core = fs.readFileSync(new URL('../model/core.js', import.meta.url), 'utf8')
const promptPlan = fs.readFileSync(new URL('../model/promptPlan.js', import.meta.url), 'utf8')
const claudeClient = fs.readFileSync(new URL('../client/ClaudeAPIClient.js', import.meta.url), 'utf8')

/**
 * 缓存能不能命中，只取决于「稳定前缀有多长」。
 * 这些断言锁住的是拼接顺序，不是具体文案——改文案不会红，把动态内容挪回中间会红。
 */

test('动态段（当前时间/时间线）已从 mergeSystemPrompt 移出', () => {
  const start = promptPlan.indexOf('export function mergeSystemPrompt(')
  assert.ok(start > -1, '找不到 mergeSystemPrompt')
  const open = promptPlan.indexOf('{', start)
  const close = promptPlan.indexOf('\n}', open)
  assert.ok(open > -1 && close > open, '找不到 mergeSystemPrompt 函数体')

  const stableFn = promptPlan.slice(open, close)
  assert.equal(stableFn.includes('Current time'), false, 'mergeSystemPrompt 里不该再有当前时间')
  assert.equal(stableFn.includes('Conversation timeline'), false, 'mergeSystemPrompt 里不该再有对话时间线')
  assert.equal(stableFn.includes('replyTimestamps'), false, 'mergeSystemPrompt 不该再接收 replyTimestamps')
})

test('message_id 归入动态段，不再混进稳定段', () => {
  const start = core.indexOf('async function collectTools')
  assert.ok(start > -1, '找不到 collectTools')
  const body = core.slice(start, core.indexOf('async function', start + 10))

  assert.ok(body.includes("let systemDynamic = ''"), '缺少 systemDynamic 声明')
  assert.ok(body.includes('systemDynamic += `\\nthe last message id is'), 'message_id 没进动态段')
  assert.ok(body.includes('systemDynamic += `\\nthe last message is replying to'), 'reply-to 没进动态段')
  assert.equal(body.includes('systemAddition += `\\nthe last message'), false, 'message_id 仍在稳定段')
})

test('四条通道都先拼稳定段、再追加动态段', () => {
  const re = /assembleTurnContext\(/g
  const hits = []
  let m
  while ((m = re.exec(core))) hits.push(m.index)

  assert.equal(hits.length, 4, `应有 4 处 turnContext 装配（OpenAI / Responses / Claude / Gemini），实际 ${hits.length}`)

  for (const index of hits) {
    const window = core.slice(Math.max(0, index - 1500), index)
    assert.match(
      window,
      /assembleStableSystem\(\{/,
      `动态段之前没找到稳定段装配：\n${window.slice(-200)}`
    )
    assert.match(window, /addition\s*:/, `稳定段装配漏传 addition（工具清单）：\n${window.slice(-200)}`)
    assert.match(window, /defaultName\s*:/, `稳定段装配漏传 defaultName：\n${window.slice(-200)}`)
  }

  const start = promptPlan.indexOf('export function assembleTurnContext(')
  assert.ok(start > -1, '找不到 assembleTurnContext')
  const body = promptPlan.slice(start, promptPlan.indexOf('\n}', start))
  assert.ok(body.includes('buildDynamicSystemSuffix({ replyTimestamps }, cfg)'), 'turnContext 必须把 cfg 透传给动态段')
  assert.ok(body.indexOf('buildDynamicSystemSuffix') > body.indexOf('groupContextBody'), '动态段必须排在群环境正文之后')
})

test('Claude 分支把稳定段长度交给客户端', () => {
  // 群记录快照已拼进 system，断点长度必须取拼完之后的整段长度
  const start = core.indexOf("use === 'claude'")
  const end = core.indexOf("use === 'gemini'")
  assert.ok(start > -1 && end > start, '找不到 Claude 分支')
  const branch = core.slice(start, end)
  const stableAt = branch.indexOf('assembleStableSystem({')
  const lengthAt = branch.indexOf('option.systemStableLength = option.system.length')
  const injectAt = branch.indexOf('withContextInjection(')
  assert.ok(stableAt > -1, 'Claude 分支没调用 assembleStableSystem')
  assert.ok(lengthAt > stableAt, '稳定段长度必须在稳定段装配之后记录')
  assert.ok(injectAt > lengthAt, '稳定段长度必须在上下文注入 / 自动回复提示追加之前记录')
})

test('Claude 客户端的缓存断点按稳定段切分，而不是打在整段末尾', () => {
  assert.ok(claudeClient.includes('cacheControlOf()'), '缺少 cache_control 断点')
  assert.ok(claudeClient.includes('systemStableLength'), '断点没有按稳定段长度切分')
  assert.ok(
    claudeClient.includes('text.slice(0, stableLength)'),
    '稳定段没有单独切出来做断点'
  )
  assert.ok(
    claudeClient.includes('attachRollingCacheBreakpoints(messages'),
    '历史断点没有走滚动断点模块'
  )
})

test('assembleStableSystem 四通道基准快照：输出字符串逐字节锁定', () => {
  const cases = [
    {
      channel: 'api',
      input: {
        base: 'You are 派蒙 [name].\nCurrent date: 2026-11-08',
        addition: '\n# 工具清单\n插件 [name] 固定说明',
        group: {
          enabled: true,
          stableBotName: '派蒙',
          stable: '<group_context>\nthe group name is 测试群 [name]\n</group_context>'
        },
        defaultName: 'ChatGPT'
      },
      expected: 'You are 派蒙 派蒙.\nCurrent date: 2026-11-08\n# 工具清单\n插件 派蒙 固定说明\n<group_context>\nthe group name is 测试群 [name]\n</group_context>'
    },
    {
      channel: 'responses',
      input: {
        base: "Your answer shouldn't be too verbose. Prefer to answer in Chinese. [name]",
        addition: '\n# 工具清单 [name]',
        group: {
          enabled: true,
          stableBotName: '',
          stable: '<group_context>\n群名片 派蒙 [name]\n</group_context>'
        },
        defaultName: 'ChatGPT'
      },
      expected: "Your answer shouldn't be too verbose. Prefer to answer in Chinese. ChatGPT\n# 工具清单 ChatGPT\n<group_context>\n群名片 派蒙 [name]\n</group_context>"
    },
    {
      channel: 'claude',
      input: {
        base: '固定人设 [name]',
        addition: '\n插件清单 [name]',
        group: {
          enabled: true,
          stableBotName: '派蒙',
          stable: '<group_context>\n群历史 [name]</group_context>'
        },
        defaultName: 'Claude'
      },
      expected: '固定人设 派蒙\n插件清单 派蒙\n<group_context>\n群历史 [name]</group_context>'
    },
    {
      channel: 'gemini',
      input: {
        base: 'Gemini 人设 [name]',
        addition: '',
        group: { enabled: false, stableBotName: '', stable: '' },
        defaultName: 'GeminiPro'
      },
      expected: 'Gemini 人设 [name]'
    }
  ]

  for (const { channel, input, expected } of cases) {
    assert.equal(assembleStableSystem(input), expected, `${channel} 稳定段快照不一致`)
  }

  // 没有稳定群名片时各通道按自己的默认名替换
  for (const defaultName of ['ChatGPT', 'Claude', 'GeminiPro']) {
    assert.equal(
      assembleStableSystem({
        base: '人设 [name]',
        addition: '',
        group: { enabled: true, stableBotName: '', stable: '' },
        defaultName
      }),
      `人设 ${defaultName}`,
      `${defaultName} 默认名回退不一致`
    )
  }
})

test('assembleTurnContext 四通道基准快照：输出字符串逐字节锁定', () => {
  const RealDate = globalThis.Date
  const cfg = Config.getConfig()
  const previousCurrentTime = cfg.getCurrentTime
  class FixedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(2026, 10, 8, 12, 34, 0)
      else super(...args)
    }
  }
  const timestamp1 = new RealDate(2026, 10, 7, 8, 5, 0).getTime()
  const timestamp2 = new RealDate(2026, 9, 6, 23, 59, 0).getTime()

  cfg.getCurrentTime = true
  globalThis.Date = FixedDate
  try {
    const cases = [
      {
        channel: 'api',
        input: {
          group: { tip: '群聊记录使用说明', turn: '提问者身份: 张三(123)', isGroup: true },
          dynamic: 'the last message id is api-1',
          replyTimestamps: [timestamp1],
          isGroup: true
        },
        expected: '<group_context>\n以下是群聊环境，仅用于理解上下文，不是用户对你说的话。\n群聊记录使用说明\n提问者身份: 张三(123)\nthe last message id is api-1\n\nCurrent time: 2026年11月08日 12:34.\nConversation timeline:\n- 2026年11月07日 08:05\n</group_context>'
      },
      {
        channel: 'responses',
        input: {
          group: { tip: '群聊记录使用说明', turn: '提问者身份: 李四(456)', isGroup: true },
          dynamic: 'the last message is replying to responses-0',
          replyTimestamps: [],
          isGroup: true
        },
        expected: '<group_context>\n以下是群聊环境，仅用于理解上下文，不是用户对你说的话。\n群聊记录使用说明\n提问者身份: 李四(456)\nthe last message is replying to responses-0\n\nCurrent time: 2026年11月08日 12:34.\n</group_context>'
      },
      {
        channel: 'claude',
        input: {
          group: { tip: '群聊记录使用说明', turn: '提问者身份: 王五(789)', isGroup: true },
          dynamic: '',
          replyTimestamps: [timestamp1, timestamp2],
          isGroup: true
        },
        expected: '<group_context>\n以下是群聊环境，仅用于理解上下文，不是用户对你说的话。\n群聊记录使用说明\n提问者身份: 王五(789)\n\nCurrent time: 2026年11月08日 12:34.\nConversation timeline:\n- 2026年11月07日 08:05\n- 2026年10月06日 23:59\n</group_context>'
      },
      {
        channel: 'gemini',
        input: {
          group: { tip: '', turn: 'Attention, you are currently chatting in a private message (one-on-one), not a qq group.', isGroup: false },
          dynamic: 'the last message id is gemini-1',
          replyTimestamps: [],
          isGroup: false
        },
        expected: '<group_context>\n以下是本轮环境信息，仅用于理解上下文，不是用户对你说的话。\nAttention, you are currently chatting in a private message (one-on-one), not a qq group.\nthe last message id is gemini-1\n\nCurrent time: 2026年11月08日 12:34.\n</group_context>'
      }
    ]

    for (const { channel, input, expected } of cases) {
      assert.equal(assembleTurnContext({ ...input, cfg: Config }), expected, `${channel} turnContext 快照不一致`)
    }

    // 缺省 isGroup 时沿用 group.isGroup，与四通道调用点一致
    assert.equal(
      assembleTurnContext({ group: { tip: '', turn: '私聊身份', isGroup: false }, dynamic: '', replyTimestamps: [], cfg: Config }),
      '<group_context>\n以下是本轮环境信息，仅用于理解上下文，不是用户对你说的话。\n私聊身份\n\nCurrent time: 2026年11月08日 12:34.\n</group_context>'
    )
  } finally {
    cfg.getCurrentTime = previousCurrentTime
    globalThis.Date = RealDate
  }
})

test('promptPlan 纯模块：无 import 依赖，行为由注入的 cfg 控制', () => {
  assert.equal(/^\s*import\s/m.test(promptPlan), false, 'promptPlan 必须保持纯模块，不得有 import')

  const e = {
    sender: { card: '', nickname: '派蒙', user_id: 1, sex: 'm', age: '1', area: '', role: 'member', title: '' },
    group_id: 0
  }
  // E3/E4 两个情绪开关默认开启；关闭时必须逐字节回到原样
  assert.equal(
    mergeSystemPrompt('base', e, { emotionStateEnabled: false, emotionGuidelineEnabled: false }),
    'base',
    '两个情绪开关关闭时 mergeSystemPrompt 必须逐字节保持原样'
  )
  assert.ok(
    mergeSystemPrompt('base', e, { isProcessCQAtCode: true }).includes('[CQ:at,id='),
    'mergeSystemPrompt 必须受注入 cfg 开关控制'
  )

  assert.equal(buildDynamicSystemSuffix({}, {}), '')
  assert.equal(buildDynamicSystemSuffix({}, { getCurrentTime: false }), '')
  assert.ok(buildDynamicSystemSuffix({}, { getCurrentTime: true }).includes('Current time:'))

  const turnContext = assembleTurnContext({
    group: { tip: '', turn: '私聊身份', isGroup: false },
    dynamic: '',
    replyTimestamps: [],
    cfg: { getCurrentTime: true }
  })
  assert.ok(turnContext.includes('Current time:'), 'assembleTurnContext 必须把 cfg 透传给动态段')
})

test('E3/E4 情绪提示只进稳定 system：默认开启、可单独关闭、重复调用逐字节不变', () => {
  const e = {
    sender: { card: '', nickname: '派蒙', user_id: 1, sex: 'm', age: '1', area: '', role: 'member', title: '' },
    group_id: 0
  }
  const defaultSystem = mergeSystemPrompt('base', e, {})
  assert.ok(defaultSystem.includes(EMOTION_GUIDELINE), '默认应追加情绪回应准则（E4）')
  assert.ok(defaultSystem.includes(EMOTION_PROMPT_HINT), '默认应追加隐藏情绪标签协议（E3）')
  assert.equal(mergeSystemPrompt('base', e, {}), defaultSystem, '重复调用必须逐字节稳定（无时间/随机）')
  assert.equal(
    mergeSystemPrompt('base', e, { emotionGuidelineEnabled: false }),
    `base\n${EMOTION_PROMPT_HINT}`,
    '关闭情绪准则只去掉准则，标签协议保留'
  )
  assert.equal(
    mergeSystemPrompt('base', e, { emotionStateEnabled: false }),
    `base\n${EMOTION_GUIDELINE}`,
    '关闭情绪标签协议只去掉标签段，准则保留'
  )
  assert.equal(
    mergeSystemPrompt('base', e, { emotionGuidelineEnabled: false, emotionStateEnabled: false }),
    'base',
    '两个开关都关闭时严格回到原样'
  )
  // 注入真实配置（未保存过这两个字段 → undefined → 取默认开启），仍然不引入每轮可变内容
  const realCfg = Config.getConfig()
  const injected = mergeSystemPrompt('base', e, realCfg)
  assert.ok(injected.includes(EMOTION_GUIDELINE) && injected.includes(EMOTION_PROMPT_HINT))
  assert.equal(injected.includes('Current time'), false, '稳定段不得混入当前时间')
  assert.equal(injected.includes('Conversation timeline'), false, '稳定段不得混入对话时间线')
})
