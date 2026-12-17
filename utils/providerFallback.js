import { randomUUID } from 'node:crypto'
import { estimateMessageTokens } from './tokenBudget.js'
import {
  classifyError, cooldownKeyOf, isCooling, isContextOverflowError,
  markFailure, noteSuccess, retryAfterSecondsOf
} from './providerHealth.js'

export { CONTEXT_OVERFLOW_KEYWORDS, isContextOverflowError } from './providerHealth.js'

/** 每次尝试独占历史缓冲，失败尝试不会污染已完成会话。 */
export function createAttemptHistory(type, messages = []) {
  const store = new Map()
  let parentMessageId
  for (const message of messages) {
    if (!['user', 'assistant'].includes(message.role) || typeof message.content !== 'string') continue
    const id = randomUUID()
    store.set(id, {
      id, parentMessageId, role: type === 'gemini' && message.role === 'assistant' ? 'model' : message.role,
      text: message.content, content: message.content, parts: [{ text: message.content }]
    })
    parentMessageId = id
  }
  return {
    parentMessageId,
    getMessageById: async id => store.get(id),
    upsertMessage: async message => { store.set(message.id, message) }
  }
}

function nextEligible(planned, from) {
  for (let j = from; j < planned.length; j += 1) {
    if (!isCooling(cooldownKeyOf(planned[j]))) return j
  }
  return -1
}

export async function runProviderFallback(main, backup, execute, { enabled = true, onRetry = () => {} } = {}) {
  const state = { irreversible: false, requested: false }
  const planned = enabled ? [main, main, ...(backup ? [backup] : [])] : [main]
  let lastErr
  let i = 0
  while (i < planned.length) {
    const row = planned[i]
    const key = cooldownKeyOf(row)
    if (isCooling(key)) {
      const next = nextEligible(planned, i + 1)
      if (next >= 0) {
        onRetry(planned[next], next)
        i = next
        continue
      }
      // 所有候选都在冷却：本轮还没发过请求时至少试最后一个候选一次，不能直接断流
      if (lastErr) throw lastErr
      const last = planned.length - 1
      if (i !== last) {
        onRetry(planned[last], last)
        i = last
        continue
      }
    }
    state.requested = false
    try {
      const result = await execute(row, state)
      if (result?.refused) {
        noteSuccess(key)
        return result
      }
      if (!result?.text?.trim() && !result?.noMsg && !state.irreversible) {
        throw new Error('模型未返回有效回复')
      }
      noteSuccess(key)
      return result
    } catch (err) {
      lastErr = err
      // 超限不可回退：换一条同协议通道不会让 payload 变小，重试一次就是再烧一次满额请求
      if (isContextOverflowError(err)) throw err
      if (state.irreversible || !state.requested || err.noRetry || (err.name === 'AbortError' && err.userCancelled)) throw err
      const kind = classifyError(err)
      // 鉴权 / 请求格式错误重试也不会变，直接抛给上层（不再原样打 3 次）
      if (kind === 'auth' || kind === 'bad_request') throw err
      if (kind === 'rate_limit' || kind === 'server' || kind === 'network') {
        markFailure(key, kind, retryAfterSecondsOf(err))
      }
      // 冷却中的候选（含刚失败的主候选）跳过，直接换下一个；全都不可用则抛出本次错误
      const next = nextEligible(planned, i + 1)
      if (next < 0) throw err
      onRetry(planned[next], next)
      i = next
    }
  }
  throw lastErr
}

/** 裁剪时保留的比例：一次裁到 70%，下次裁之前能稳定几十轮 */
const TRIM_RATIO = 0.7
/** 与 `ChatGPTAPI._buildMessages` 相同的 20% 安全余量：估算终究是估算，边界上宁可早裁 */
const TOKEN_SAFETY_RATIO = 1.2
/**
 * 请求期才出现、落库历史里没有的内容要预留预算：
 * - `turnContext`（群快照、时间等）每轮都变化，体量至少按 promptBudget 的 10% 留；
 * - `system` 与本轮提问（含图片/工具字段）再加 512 token 的固定开销。
 * 不预留的话，历史刚好卡在预算线时，下一轮 `_buildMessages` 会从头部丢消息，前缀每轮前移，
 * 提示词缓存整段失效——不是把预算压得越保守越好，而是留出请求期的真实开销。
 */
const TURN_CONTEXT_RESERVE_RATIO = 0.1
const MESSAGE_OVERHEAD_RESERVE = 512

/** 向下取偶：Gemini 的 contents 必须 user/model 交替，奇数会从错误角色开始 */
function evenFloor(n) {
  const v = Math.floor(Number(n) || 0)
  return v - (v % 2)
}

/** 通道行没显式配窗口时，按通道类型给的默认上下文窗口（token） */
const DEFAULT_CONTEXT_WINDOW = { api: 128000, responses: 128000, claude: 200000, gemini: 1000000 }

export function trimConversation(messages, config, provider = null) {
  let result = messages.filter(m => ['user', 'assistant'].includes(m.role) && typeof m.content === 'string')
  const rawCount = Number(config.chatgptBlockCount) || 0
  // 0 表示交给 token 控制；正整数按「至少一对」处理并取偶
  const count = rawCount > 0 ? Math.max(2, evenFloor(rawCount)) : 0
  // 只有涨过上界才裁，且一次裁到 70%：每轮从头部挤掉一两条的写法会让请求前缀
  // 整体前移，提示词缓存整段失效（实测命中率从 85%~90% 掉到个位数）。
  if (count > 0 && result.length > count) {
    // 用整数运算算 70%：`count * 0.7` 在部分 N 上会因浮点误差少留 2 条
    result = result.slice(-Math.max(2, evenFloor(count * 7 / 10)))
  }
  // 无条数限制时仍按所选模型上下文预算裁剪完整轮次，避免 Redis 无限增长。
  //
  // 窗口必须优先取「通道行自己」的配置：claude / gemini 的通道行没有
  // maxModelTokens 字段，若退回全局默认的 128000，会把 200k / 1M 的模型当成
  // 12.8 万来裁，白白丢掉大半可用的历史。
  const type = provider?.type || config.type || 'api'
  const rowWindow = Number(provider?.maxModelTokens || provider?.responsesMaxModelTokens) || 0
  const windowTokens = provider
    ? (rowWindow || DEFAULT_CONTEXT_WINDOW[type] || 128000)
    : (Number(config.maxModelTokens) || 128000)
  const outField = type === 'gemini' ? 'geminiMaxOutputTokens' : type === 'claude' ? 'claudeApiMaxToken' : 'apiMaxToken'
  const rowOut = Number(provider?.[outField]) || 0
  const outTokens = provider ? (rowOut || 65536) : (Number(config.apiMaxToken) || 65536)
  // 输出预留吃掉整个窗口时预算会变成 1，历史被砍到只剩 2 条；照客户端守卫的写法兜住
  const budget = Math.max(1, windowTokens > outTokens ? windowTokens - outTokens : windowTokens - 1)
  // 与 `_buildMessages` 共用同一套估算（CJK 1.2/字、其余 4 字符/token、每条 4 token 开销），
  // 并留出请求期 turnContext / system / 本轮提问的余量，避免历史存下来后组包时再被从头部丢。
  const reserve = Math.ceil(budget * TURN_CONTEXT_RESERVE_RATIO) + MESSAGE_OVERHEAD_RESERVE
  const tokenCap = Math.max(1, budget - reserve)
  let tokens = result.reduce((sum, m) => sum + estimateMessageTokens(m), 0)
  // 与条数分支同构：涨过上界才裁，一次裁到 70%。触发线与目标线必须分开，
  // 否则裁完刚好等于目标线，下一轮加一对又超，等于每轮丢一对——正是要消灭的滑窗。
  if (tokens * TOKEN_SAFETY_RATIO > tokenCap) {
    const tokenTarget = tokenCap * TRIM_RATIO
    while (result.length > 2 && tokens * TOKEN_SAFETY_RATIO > tokenTarget) {
      tokens -= estimateMessageTokens(result[0]) + estimateMessageTokens(result[1])
      result = result.slice(2)
    }
  }
  // 最后兜一道，仅 Gemini：它要求 contents 严格 user/model 交替，从 assistant 起头会
  // 直接被上游 400。从旧版本迁移过来的历史可能是奇数条或以 assistant 开头，这里收敛成
  // 「首条是 user 且长度为偶数」——正常数据本来就满足，不会被动到。
  // 其他通道容忍任意起始角色，不做这层约束，免得白白少一条历史。
  if (type === 'gemini' && result.length > 2) {
    let start = result.findIndex(m => m.role === 'user')
    if (start < 0) start = 0
    let end = result.length
    if ((end - start) % 2 !== 0) end -= 1
    if (end - start >= 2) result = result.slice(start, end)
  }
  return result
}

/**
 * 超限后要重试的那份历史；**裁不动就返回 null**。
 *
 * 「裁动了」的判据必须只看 `user` / `assistant`：新会话的 `messages` 都带一条 system 种子
 * （`apps/chat.js` 首轮写入），拿原始数组长度比会恒判「裁成功」，于是白花一次满额请求、
 * 最后还是得清空。条数或字符数任一变小才算裁动；裁完不足一轮（< 2 条）同样算没得裁。
 *
 * @param {Array<object>} messages 当前会话历史（可含 system 种子）
 * @param {object} config `providerConfig(row)` 的产物
 * @param {object|null} provider 本次实际尝试的通道行（窗口口径按它算）
 * @returns {Array<object>|null}
 */
export function trimForOverflow(messages, config, provider = null) {
  const list = Array.isArray(messages) ? messages : []
  const chattable = list.filter(m => ['user', 'assistant'].includes(m.role) && typeof m.content === 'string')
  const trimmed = trimConversation(list, config, provider)
  if (trimmed.length < 2) return null
  const charsOf = items => items.reduce((total, m) => total + m.content.length, 0)
  const shrank = trimmed.length < chattable.length || charsOf(trimmed) < charsOf(chattable)
  return shrank ? trimmed : null
}
