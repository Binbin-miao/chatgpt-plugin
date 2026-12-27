/**
 * 工具执行策略（纯函数，零外部依赖）。
 *
 * 四条通道各自执行工具，但下面三件事必须同一口径：
 * 1. 同参数重复调用熔断：模型偶尔会拿着完全相同参数反复调同一个工具，直到 maxToolRounds
 *    耗尽。这里按「工具名 + 规范化参数」计数，允许执行 N 次，第 N+1 次不再执行，直接把
 *    熔断提示回填给模型（MaiBot / nonebot-plugin-llmchat 同款思路）。
 * 2. 结果体积预算：网页、文件、日志类工具可能返回几十万字符，原样回填会让下一轮输入
 *    暴涨。超过上限时保留头 70% + 尾 30%，中间写清截断信息（MaiBot tool_result_condense
 *    的轻量版，不额外调用模型）。
 * 3. 统一 stringify：API / Responses 以前直接 String(object) 会得到 [object Object]，
 *    这里与 Claude 客户端一样走 JSON.stringify，bigint 转字符串。
 */

import { createHash } from 'node:crypto'

export const DEFAULT_TOOL_RESULT_MAX_CHARS = 12000
export const DEFAULT_MAX_REPEATED_TOOL_CALLS = 2

function sortForCanonical (value, seen) {
  if (value === null || typeof value !== 'object') {
    return typeof value === 'bigint' ? value.toString() : value
  }
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  let out
  if (Array.isArray(value)) {
    out = value.map(item => sortForCanonical(item, seen))
  } else {
    out = {}
    for (const key of Object.keys(value).sort()) {
      const item = value[key]
      if (item === undefined) continue
      out[key] = sortForCanonical(item, seen)
    }
  }
  seen.delete(value)
  return out
}

/** 参数规范化：对象键排序、数组保序、bigint 转字符串；循环引用不抛错 */
export function canonicalToolArgs (args) {
  try {
    return JSON.stringify(sortForCanonical(args ?? {}, new Set()))
  } catch {
    return String(args)
  }
}

/** 工具名 + 规范化参数的稳定指纹（sha256 前 32 位十六进制） */
export function toolCallFingerprint (name, args) {
  const text = `${String(name ?? '').trim()}\n${canonicalToolArgs(args)}`
  return createHash('sha256').update(text).digest('hex').slice(0, 32)
}

/**
 * 单轮对话内的重复调用守卫。每次 sendMessage 新建一个，跨工具轮共享计数。
 *
 * @param {{maxRepeats?: number}} [options] 允许执行的同参调用次数；默认 2，第 3 次熔断
 */
export function createToolCallGuard ({ maxRepeats = DEFAULT_MAX_REPEATED_TOOL_CALLS } = {}) {
  const raw = Number(maxRepeats)
  const limit = Number.isFinite(raw) ? Math.max(1, Math.floor(raw)) : DEFAULT_MAX_REPEATED_TOOL_CALLS
  const counts = new Map()
  return {
    /**
     * @returns {{blocked: boolean, count: number, message?: string}}
     */
    check (name, args) {
      const fingerprint = toolCallFingerprint(name, args)
      const count = (counts.get(fingerprint) || 0) + 1
      counts.set(fingerprint, count)
      if (count > limit) {
        return {
          blocked: true,
          count,
          message: `Error: 相同参数的工具调用已重复 ${limit} 次，已熔断；请基于已有结果继续作答，或更换参数后再调用。`
        }
      }
      return { blocked: false, count }
    },
    reset () {
      counts.clear()
    },
    size () {
      return counts.size
    }
  }
}

/** 工具名归一化：小写、去掉空格/连字符/下划线、去掉末尾的 tool 后缀 */
export function normalizeToolName (name) {
  return String(name ?? '').trim().toLowerCase()
    .replace(/[\s_-]+/g, '')
    .replace(/tool$/, '')
}

/**
 * 模型偶尔会写 `web-search` / `WebSearchTool` 这类变体。精确匹配优先；
 * 归一化后只有唯一候选时才修复，多个候选冲突时保持原名（交给后续报错，不猜）。
 *
 * @param {string} name 模型给出的工具名
 * @param {string[]} candidates 实际注册的工具名
 * @returns {string}
 */
export function resolveToolName (name, candidates) {
  const list = Array.isArray(candidates) ? candidates.filter(item => typeof item === 'string') : []
  if (list.includes(name)) return name
  const target = normalizeToolName(name)
  if (!target) return name
  const matches = list.filter(candidate => normalizeToolName(candidate) === target)
  return matches.length === 1 ? matches[0] : name
}

/** 统一工具结果字符串化：对象走 JSON，bigint 转字符串，序列化失败退回 String() */
export function stringifyToolResult (result) {
  if (result === undefined) return 'undefined'
  if (typeof result === 'string') return result
  if (typeof result === 'bigint') return result.toString()
  if (result === null || typeof result !== 'object') return String(result)
  try {
    return JSON.stringify(result, (_, value) => (typeof value === 'bigint' ? value.toString() : value))
  } catch {
    return String(result)
  }
}

/**
 * 工具结果体积预算。未超限时原样返回（保留对象类型，避免改变 Gemini 等通道的
 * functionResponse 结构）；超限时返回截断后的字符串。
 *
 * @param {*} value 工具返回值
 * @param {number} [maxChars] 上限；<=0 / 非数字表示不限制
 * @returns {*}
 */
export function limitToolResult (value, maxChars = DEFAULT_TOOL_RESULT_MAX_CHARS) {
  const limit = Number(maxChars)
  if (!Number.isFinite(limit) || limit <= 0) return value
  const text = stringifyToolResult(value)
  if (text.length <= limit) return value
  const head = Math.ceil(limit * 0.7)
  const tail = Math.max(0, limit - head)
  const marker = `\n…[工具结果过长，已截断：原始 ${text.length} 字符，保留前 ${head} / 后 ${tail} 字符。请基于已有信息作答，或缩小查询范围。]\n`
  return `${text.slice(0, head)}${marker}${tail > 0 ? text.slice(-tail) : ''}`
}
