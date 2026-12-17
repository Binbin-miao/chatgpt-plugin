/**
 * 裁剪（`trimConversation`）与组包（`ChatGPTAPI._buildMessages`）共用的 token 估算口径。
 *
 * 两边必须用同一套算法：裁剪按字符放宽、组包按 token 收紧时，存进历史的内容会在下一轮
 * 被组包阶段从头部丢掉，请求前缀整体前移，提示词缓存整段失效。
 */

/**
 * 预算守卫用的保守估算：宁可高估，不能低估。
 * 实测 cl100k_base：中文 49 字 = 56 token（约 1.14 token/字）、英文 109 字符 = 22 token（约 4.95 字符/token）。
 * 这里按中文 1.2 token/字、其余 4 字符/token 起算，两边都留余量。
 * 刻意不复用 utils/tokenEstimate.js（那份按 1.2 字/token，偏乐观，用于分块而非硬闸）。
 * 这里的值只决定「本轮带多少历史」，精确计费以上游返回的 usage 为准。
 */
export function estimatePromptTokens(text) {
  if (!text) return 0
  const cjk = (text.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length
  return Math.ceil(cjk * 1.2 + (text.length - cjk) / 4)
}

/**
 * 单条消息的保守 token 估算。
 *
 * content 里的图片/音频按上游折算后的固定额度计，绝不能按 base64 长度算：一张 230KB 图
 * 的 base64 有 30 万字符，按字符估会虚高到 7.6 万 token，把识图轮的历史直接砍到 0。
 * tool_calls / function_call / tool_call_id 在 content 之外，必须单独累加——一条工具调用
 * 实测 81 token，漏算就会放行超预算请求，撞上上游 context_length_exceeded 后清空会话。
 */
export function estimateMessageTokens(message) {
  if (!message) return 0
  let tokens = 4 // 每条消息的角色标签与分隔符开销
  const content = message.content
  if (typeof content === 'string') {
    tokens += estimatePromptTokens(content)
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') {
        tokens += estimatePromptTokens(part)
      } else if (part?.type === 'text' || part?.type === 'input_text') {
        tokens += estimatePromptTokens(part.text ?? '')
      } else if (part?.type === 'image_url' || part?.type === 'input_image') {
        tokens += 1500 // 高清图约 765~1500，低清固定 85；取上限保证不低估
      } else if (part?.type === 'input_audio') {
        tokens += 1000
      } else if (part) {
        tokens += estimatePromptTokens(JSON.stringify(part))
      }
    }
  } else if (content != null) {
    tokens += estimatePromptTokens(JSON.stringify(content))
  }
  for (const field of ['function_call', 'tool_calls', 'tool_call_id', 'name']) {
    if (message[field] != null) tokens += estimatePromptTokens(JSON.stringify(message[field]))
  }
  return tokens
}
