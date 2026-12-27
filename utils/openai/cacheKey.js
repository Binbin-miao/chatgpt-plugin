/**
 * OpenAI 提示词缓存的会话亲和键（纯函数，零外部依赖）。
 *
 * `prompt_cache_key` 只影响上游路由/缓存亲和，不改变回答内容。官方与 OpenRouter
 * 支持该字段；DeepSeek、new-api、自建网关不保证认它，发过去可能 400，因此只对
 * 明确支持的 host 发送。键值用「会话 scope + 模型」的 sha256 截断，不暴露原始会话 ID。
 */

import { createHash } from 'node:crypto'

const SUPPORTED_HOSTS = new Set(['api.openai.com', 'openrouter.ai'])

/**
 * @param {string} baseUrl
 * @returns {boolean}
 */
export function supportsPromptCacheKey (baseUrl) {
  try {
    const host = new URL(String(baseUrl || '')).hostname.toLowerCase()
    return SUPPORTED_HOSTS.has(host) || host.endsWith('.openrouter.ai')
  } catch {
    return false
  }
}

/**
 * @param {string} scope 会话级稳定 scope（conversationKey / conversationId）
 * @param {string} model 模型名
 * @returns {string} 空串表示没有可用 scope，调用方应跳过发送
 */
export function buildPromptCacheKey (scope, model) {
  const text = String(scope ?? '').trim()
  const modelName = String(model ?? '').trim()
  if (!text || !modelName) return ''
  const digest = createHash('sha256').update(`${text}\n${modelName}`).digest('hex').slice(0, 32)
  return `pc_${digest}`
}
