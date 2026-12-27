/**
 * Claude 提示词缓存的请求副本构造（纯函数，零外部依赖）。
 *
 * Anthropic 的缓存按「tools → system → messages」前缀匹配，断点只能落在内容块上，
 * 单次请求最多 4 个。插件的 system 已经用 1 个断点覆盖稳定段，这里负责 messages：
 *
 * - 只给「本轮之前的最近 3 条历史消息」各放 1 个断点，本轮消息（最后一条）不放——
 *   turnContext 并进本轮、下一轮会消失，打在它上面只写不读；
 * - 优先落在最后一段可缓存块上：有 text 用 text，纯 tool_use / tool_result 轮就落在
 *   对应的工具块上（Anthropic 允许在这两类块上挂 cache_control，不会破坏工具配对）；
 * - 所有字符串 content 统一规范化为 `[{ type: 'text', text }]`，同一条历史在不同请求里
 *   形状一致，前缀字节才不会抖动；
 * - 全程只改请求副本，不原地修改调用方的消息对象或 content 数组。
 */

/** 单次请求最多 4 个断点；system 占 1 个，历史最多 3 个 */
export const MAX_HISTORY_CACHE_BREAKPOINTS = 3

const CACHEABLE_BLOCK_TYPES = new Set(['text', 'image', 'tool_use', 'tool_result', 'document'])

/**
 * 生成 cache_control 对象。ttl 只认 '1h'，其余一律回落到默认 5 分钟（不发送 ttl 字段，
 * 兼容不接受 ttl 的第三方 Anthropic 端点）。
 *
 * @param {'5m'|'1h'} [ttl]
 * @returns {{type: 'ephemeral', ttl?: '1h'}}
 */
export function cacheControl (ttl) {
  return ttl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' }
}

function isCacheableBlock (block) {
  if (!block || typeof block !== 'object') return false
  if (!CACHEABLE_BLOCK_TYPES.has(block.type)) return false
  if (block.type === 'text') return typeof block.text === 'string' && block.text.length > 0
  if (block.type === 'tool_use') return typeof block.id === 'string' && typeof block.name === 'string'
  if (block.type === 'tool_result') return typeof block.tool_use_id === 'string'
  return true
}

/**
 * 把消息的字符串 content 规范化为单 text 块；数组 content 逐块浅拷贝。
 * 空字符串保持原样（空 text 块会被 Anthropic 拒绝）。
 *
 * @param {Array<object>} messages
 * @returns {Array<object>}
 */
export function normalizeClaudeMessages (messages) {
  if (!Array.isArray(messages)) return messages
  return messages.map(message => {
    if (!message || typeof message !== 'object') return message
    if (typeof message.content === 'string') {
      if (!message.content) return { ...message }
      return { ...message, content: [{ type: 'text', text: message.content }] }
    }
    if (Array.isArray(message.content)) {
      return {
        ...message,
        content: message.content.map(part => (part && typeof part === 'object' ? { ...part } : part))
      }
    }
    return { ...message }
  })
}

/**
 * 给本轮之前的最近 N 条历史消息挂滚动缓存断点。
 *
 * @param {Array<object>} messages 完整请求消息（最后一条视为本轮消息，不挂断点）
 * @param {{ttl?: '5m'|'1h', maxBreakpoints?: number}} [options]
 * @returns {Array<object>} 新的消息数组；输入对象与 content 数组均不被修改
 */
export function attachRollingCacheBreakpoints (messages, { ttl = '5m', maxBreakpoints = MAX_HISTORY_CACHE_BREAKPOINTS } = {}) {
  const normalized = normalizeClaudeMessages(messages)
  if (!Array.isArray(normalized) || normalized.length < 2) return normalized

  const limit = Math.max(0, Math.min(MAX_HISTORY_CACHE_BREAKPOINTS, Number(maxBreakpoints) || 0))
  if (limit === 0) return normalized

  const control = cacheControl(ttl)
  const result = normalized.slice()
  let placed = 0

  for (let index = result.length - 2; index >= 0 && placed < limit; index -= 1) {
    const message = result[index]
    if (!message || !['user', 'assistant'].includes(message.role) || !Array.isArray(message.content)) continue

    let blockIndex = -1
    for (let i = message.content.length - 1; i >= 0; i -= 1) {
      if (isCacheableBlock(message.content[i])) {
        blockIndex = i
        break
      }
    }
    if (blockIndex < 0) continue

    const content = message.content.slice()
    content[blockIndex] = { ...content[blockIndex], cache_control: { ...control } }
    result[index] = { ...message, content }
    placed += 1
  }

  return result
}

/**
 * 把请求体里所有 cache_control 的 ttl 去掉（降级为默认 5 分钟）。
 * 用于 1h TTL 被上游 400/422 拒绝后的重试；只改请求体，不触碰调用方数据。
 *
 * @param {object} body
 * @returns {object}
 */
export function downgradeCacheTtl (body) {
  const strip = block => (block && typeof block === 'object' && block.cache_control
    ? { ...block, cache_control: { type: 'ephemeral' } }
    : block)
  const system = Array.isArray(body.system) ? body.system.map(strip) : body.system
  const messages = Array.isArray(body.messages)
    ? body.messages.map(message => (message && Array.isArray(message.content)
      ? { ...message, content: message.content.map(strip) }
      : message))
    : body.messages
  return { ...body, system, messages }
}
