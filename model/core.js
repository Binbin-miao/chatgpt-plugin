import { resolveProvider, providerConfig } from '../utils/providers.js'
import { conversationScopeOfKey } from '../utils/conversationKey.js'
import { clearScopeHistory } from '../utils/conversationMigration.js'
import { PROMPT_FIELDS, KEY_FIELDS, MODEL_FIELDS, providerLabel, connectionVersion } from '../utils/providerProfiles.js'
import { createAttemptHistory, runProviderFallback, isContextOverflowError, trimForOverflow } from '../utils/providerFallback.js'
import { classifyError, cooldownKeyOf, isCooling, markKeyFailure, noteKeySuccess, retryAfterSecondsOf, selectStickyKey, splitProviderKeys } from '../utils/providerHealth.js'
import { createLeaseTracker, pickProvider } from '../utils/providerLoadBalancer.js'
import {
  Config
} from '../utils/config.js'
import { mergeSystemPrompt, assembleStableSystem, assembleTurnContext } from './promptPlan.js'
import { createToolCallGuard, limitToolResult, stringifyToolResult, resolveToolName } from '../utils/toolCallPolicy.js'
import { buildPromptCacheKey } from '../utils/openai/cacheKey.js'
import McpManager from '../utils/mcp.js'
import {
  extractContentFromFile,
  parseSourceImg,
  getUin,
  getUserData,
  normalizeChatMode,
  // isCN
} from '../utils/common.js'
// import { getChatHistoryGroup } from '../utils/chat.js'
import { msgHistoryMgr } from '../model/Onebot11_MessageHistoryManager.js'
import { APTool } from '../utils/tools/APTool.js'
import { mergeTrustedToolArgs } from '../utils/tools/AbstractTool.js'
import { ClaudeAPIClient } from '../client/ClaudeAPIClient.js'
import { getMessageById, upsertMessage } from '../utils/history.js'
import { withContextInjection } from '../utils/contextInjection.js'
import { shouldRebuildSnapshot, GROUP_SNAPSHOT_MIN_INTERVAL, REBUILD_MAX_AGE_MS } from '../utils/groupSnapshot.js'
import { sanitizeContextText, formatGroupSnapshotText } from '../utils/groupSnapshotText.js'
import { v4 as uuid } from 'uuid'
import fetch from 'node-fetch'
import { CustomGoogleGeminiClient } from '../client/CustomGoogleGeminiClient.js'
import { QueryStarRailTool } from '../utils/tools/QueryStarRailTool.js'
import { WebsiteTool } from '../utils/tools/WebsiteTool.js'
import { SendPictureTool } from '../utils/tools/SendPictureTool.js'
import { SendVideoTool } from '../utils/tools/SendBilibiliTool.js'
import { BilibiliSearchVideoTool } from '../utils/tools/SearchBilibiliTool.js'
import { SendAvatarTool } from '../utils/tools/SendAvatarTool.js'
import { DrawImageTool } from '../utils/tools/DrawImageTool.js'
import { SerpImageTool } from '../utils/tools/SearchImageTool.js'
import { SendNetEaseMusicTool } from '../utils/tools/SendNetEaseMusicTool.js'
import { SendMessageToSpecificGroupOrUserTool } from '../utils/tools/SendMessageToSpecificGroupOrUserTool.js'
import { QueryGenshinTool } from '../utils/tools/QueryGenshinTool.js'
import { WeatherTool } from '../utils/tools/WeatherTool.js'
import { QueryUserinfoTool } from '../utils/tools/QueryUserinfoTool.js'
import { EditCardTool } from '../utils/tools/EditCardTool.js'
import { JinyanTool } from '../utils/tools/JinyanTool.js'
import { KickOutTool } from '../utils/tools/KickOutTool.js'
import { SetTitleTool } from '../utils/tools/SetTitleTool.js'
import { GetGroupNoticeTool } from '../utils/tools/GetGroupNoticeTool.js'
import { GroupNoteTool } from '../utils/tools/GroupNoteTool.js'
import { GroupTopicSearchTool } from '../utils/tools/GroupTopicSearchTool.js'
// import { GroupTodoTool } from '../utils/tools/GroupTodoTool.js' // 群待办暂停注册：协议端暂未实现读取接口，等支持后恢复（见 groupAdminToolMap 处注释）
import { SerpIkechan8370Tool } from '../utils/tools/SerpIkechan8370Tool.js'
import { azureSerpTool } from '../utils/tools/SerpTool.js'
import common from '../../../lib/common/common.js'
import { SendDiceTool } from '../utils/tools/SendDiceTool.js'
import { EliMovieTool } from '../utils/tools/EliMovieTool.js'
import { EliMusicTool } from '../utils/tools/EliMusicTool.js'
import { HandleMessageMsgTool } from '../utils/tools/HandleMessageMsgTool.js'
import { ProcessPictureTool } from '../utils/tools/ProcessPictureTool.js'
import { ImageCaptionTool } from '../utils/tools/ImageCaptionTool.js'
import { ChatGPTAPI } from '../utils/openai/chatgpt-api.js'
import { ResponsesAPI } from '../utils/openai/responses-api.js'
import { getEnabledHostedBuiltinTools } from '../utils/hostedTools.js'
import { newFetch } from '../utils/proxy.js'
import crypto from 'crypto'
import { loadQuotedImages, resolveTurnSystem } from '../utils/quotedImage.js'
import { buildOpenAIContent, buildResponsesInput } from '../utils/visionPayload.js'
import { sendToolCallForwardMsg, sendToolRoundTextForwardMsg } from '../utils/toolForward.js'
import { normalizeModelText } from '../utils/thinking.js'
import { redactArgsForLog, maskSecret } from '../utils/toolArgRedaction.js'
import { GithubAPITool } from '../utils/tools/GithubTool.js'
import { Misaka_WebSearchTool } from '../utils/tools/Misaka_WebSearchTool.js'
import { TavilySearchAndExtractTool } from '../utils/tools/TavilySearchAndExtractTool.js'
import { TavilyTool } from '../utils/tools/TavilyTool.js'
import { TavilyExtractTool } from '../utils/tools/TavilyExtractTool.js'
import { Sf_image_edit } from '../utils/tools/Sf_image_edit.js'
import { GeminiSearchTool } from '../utils/tools/GeminiSearchTool.js'
import { SerpImageTool_by_baidu } from '../utils/tools/SearchImageTool_by_baidu.js'
import { SerpImageTool_by_bing } from '../utils/tools/SerpImageTool_by_bing.js'
import { BlockUserTool } from '../utils/tools/Block_User.js'
import { AtOtherUserTool } from '../utils/tools/At_otherUser.js'
import { SendGroupPokeTool } from '../utils/tools/SendGroupPoke.js'
import { SandboxJSTool } from '../utils/tools/Sandbox_JS.js'
import { LocalSandboxTool } from '../utils/tools/LocalSandboxTool.js'
import { RemoteSandboxTool } from '../utils/tools/RemoteSandboxTool.js'
import { VercelSandboxTool } from '../utils/tools/VercelSandboxTool.js'
import { GetPixivApiLoliconTool } from '../utils/tools/GetPixivApiLoliconTool.js'
import { RecognitionResultsByGeminiTool } from '../utils/tools/RecognitionResultsByGeminiTool.js'
import { ViewForwardMsgTool } from '../utils/tools/ViewForwardMsgTool.js'
import { EmojiTool } from '../utils/tools/EmojiTool.js'
import { StickerSendTool } from '../utils/tools/StickerSendTool.js'
import { MemoryTool } from '../utils/tools/MemoryTool.js'
import { EmojiLikeTool } from '../utils/tools/EmojiLikeTool.js'
import { CommandLookupTool } from '../utils/tools/CommandLookupTool.js'
import { CommandRunTool } from '../utils/tools/CommandRunTool.js'
import { syncEnabled, delegateEnabled } from '../utils/capability/switches.js'
import { loadEntries, buildPromptAddon, readMapState } from '../utils/capability/map.js'
import { AnythingLLMQueryTool } from '../utils/anythingllm/AnythingLLMQueryTool.js'
import { AnythingLLMWorkspaceTool } from '../utils/anythingllm/AnythingLLMWorkspaceTool.js'
import { ScheduleTaskTool } from '../utils/tools/ScheduleTaskTool.js'
import { TTSAudioTool } from '../utils/tools/TTSAudioTool.js'
import { SendQQMusicTool } from '../utils/tools/SendQQMusicTool.js'
import { BaiduAISearchTool } from '../utils/tools/BaiduAiSearchTool.js'
import { OpenCodeWebSearchTool } from '../utils/tools/OpenCodeWebSearchTool.js'
import { ExaWebFetchTool } from '../utils/tools/ExaWebFetchTool.js'
import { ParallelWebFetchTool } from '../utils/tools/ParallelWebFetchTool.js'
import { GenerateMarkmapTool } from '../utils/tools/GenerateMarkmapTool.js'
import { UserProfileTool } from '../utils/tools/UserProfileTool.js'
import { GenerateMathRenderTool } from '../utils/tools/GenerateMathRenderTool.js'
import { GenerateGraphCalculatorTool } from '../utils/tools/GenerateGraphCalculatorTool.js'
import { GenerateHtmlTool } from '../utils/tools/GenerateHtmlTool.js'
import { DefaultMessageTriggerTool } from '../utils/tools/DefaultMessageTriggerTool.js'
import { isServerOpsActive } from '../utils/ops/opsPolicy.js'
import { WorkAgentTool } from '../utils/tools/WorkAgentTool.js'
import { WORK_AGENT_MAIN_PROMPT } from '../utils/workAgent/workAgent.js'
import {
  ToolActivateTool,
  toolActivation,
  toolActivationKey,
  catalogOf,
  groupOfTool,
  isAlwaysOnTool,
  GROUP_LABELS
} from '../utils/toolActivation.js'

export const roleMap = {
  owner: 'group owner',
  admin: 'group administrator'
}

const defaultPropmtPrefix = ', a large language model trained by OpenAI. You answer as concisely as possible for each response (e.g. don’t be verbose). It is very important that you answer as concisely as possible, so please remember this. If you are generating a list, do not have too many items. Keep the number of items short.'

// 单次模型尝试的兜底超时（毫秒）。原值 600000 让主通道请求发出去后一直挂着不报错时，
// 用户要干等 10 分钟才轮到备用通道（2026-12-18 事故：15–17 点 33 次 600s 超时，备用 10–20s 就成功）。
// 近 7 天 deepseek-v4.1-flash 3452 次请求：P90=41s、P99=159s，>120s 仅 60 次（1.7%），
// 120s 后切备用比原地继续等划算。responses 与 api 两条通道共用这一处。
export const MODEL_ATTEMPT_TIMEOUT_MS = 120000

/**
 * 收集群聊环境：稳定的提示语留在 system，每轮都变的快照交给 turnContext。
 *
 * 四条通道（OpenAI Chat / Responses / Claude / Gemini）共用这一份，避免各写一遍
 * 之后字段与转义逐渐跑偏。
 *
 * @param {object} e 云崽事件
 * @param {{enableGroupContext?: boolean, groupContextLength?: number}} [settings]
 * @returns {Promise<{enabled: boolean, isGroup: boolean, botName: string, stableBotName: string, stable: string, tip: string, turn: string}>}
 *   `stable` 是群名/群号/群名片/群记录这段可按条数冻结的内容，由调用方拼进 system；
 *   `turn` 是提问者身份一行，private 段仍逐轮变化，留在 turnContext。
 */
// 群上下文快照：「群信息 + 群记录」是 system 里最占 token 的一段，也是唯一看起来每轮
// 都变、实际可以被冻结的「伪动态」段。冻结期间同群所有人的这段逐字节一致。
// 重建条件按「新消息条数」而非时间：往 system 末尾追加内容会把缓存断点前移到末尾，
// 命中率从 98% 掉到 62%（2026-11-08 定论），宁可多冻结一轮也不动一个字节。
const GROUP_SNAPSHOT_LIMIT = 500
const groupSnapshotCache = new Map()

/** 仅测试用：清空群上下文快照，避免用例之间互相污染 */
export function clearGroupSnapshotCache() {
  groupSnapshotCache.clear()
}

/**
 * 拉一轮群记录；失败返回 null，调用方据此沿用旧快照。
 *
 * 绝不能把异常抛给上层去清空缓存：system 一旦变短会立刻跌破缓存门槛，比多带一轮旧记录亏得多。
 */
async function fetchGroupHistory(e, groupContextLength) {
  const __tGH = Date.now()
  try {
    const __r = await msgHistoryMgr.getGroupHistoryContext(e, groupContextLength, { fromLatest: true })
    const __d = Date.now() - __tGH
    if (Config.debug && __d > 2000) logger.mark(`[PERF-GH] 群历史拉取=${__d}ms 条数=${Array.isArray(__r) ? __r.length : '?'}`)
    return __r
  } catch (err) {
    logger.warn('获取群聊聊天记录失败，沿用已有群记录快照', err)
    return null
  }
}

// 依赖 adapter 提供 message_id。缺失时 newestMessageId 恒为空串，
// countNewerMessages 会把每轮拉到的记录都判成「全部新增」，退化成每 30 秒重建一次 system。
// 只掉缓存命中率，不损回答正确性；接入新 adapter 前先确认它带 message_id。
// 群记录快照的渲染格式在 utils/groupSnapshotText.js（G1 紧凑格式，纯函数、可单测）：
// 这里只负责冻结与拼装，格式改动不再动本文件的缓存逻辑。

/**
 * G4：读取本群公共规则记忆并拼成常驻块（懒加载，最多 3 条 ≤300 字）。
 * 只在快照重建时调用；失败向上抛，由调用方决定不缓存半成品。
 *
 * @param {string} groupId
 * @returns {Promise<string>}
 */
async function loadGroupRulesBlock(groupId) {
  const [{ MemoryStore }, { formatGroupRulesBlock }] = await Promise.all([
    import('../utils/memory/store.js'),
    import('../utils/memory/groupRulesBlock.js'),
  ])
  const store = new MemoryStore()
  const memories = await store.listByScope({ scope: 'group', ownerId: groupId, groupId })
  return formatGroupRulesBlock(memories)
}

/**
 * 写入快照并维持 map 上限，超限时淘汰最久未更新的那条。fetchedAt 只用于拉取频率保护。
 */
function cacheGroupSnapshot(snapshotKey, { text, newestMessageId }) {
  // rebuiltAt 只在真正换文本时写：180 秒那条时间阈值必须锚在「上次重建」，
  // 用 fetchedAt（每 30 秒拉取就刷新）算年龄会让它永远触发不了
  groupSnapshotCache.set(snapshotKey, { text, newestMessageId, fetchedAt: Date.now(), rebuiltAt: Date.now() })
  if (groupSnapshotCache.size <= GROUP_SNAPSHOT_LIMIT) return
  let oldestKey = null
  let oldestAt = Infinity
  for (const [key, entry] of groupSnapshotCache) {
    if (entry.fetchedAt < oldestAt) {
      oldestAt = entry.fetchedAt
      oldestKey = key
    }
  }
  if (oldestKey) groupSnapshotCache.delete(oldestKey)
}

export async function collectGroupContext(e, settings = {}) {
  const result = { enabled: false, isGroup: false, botName: '', stableBotName: '', stable: '', tip: '', turn: '' }
  if (!settings.enableGroupContext) return result

  try {
    const groupId = e.group_id
    const member = e.isGroup ? e.group?.pickMember?.(getUin(e)) : null
    const botName = e.isGroup ? (member?.card || member?.nickname) : e.bot?.nickname
    result.enabled = true
    // 只有真的构建了群环境才算群聊：群上下文关闭时即便带着 group_id，
    // 也没有群名群历史可讲，标题必须回落到中性措辞。
    result.isGroup = Boolean(groupId)
    result.botName = botName || ''
    // 人设里的 [name] 只能用场景无关的机器人昵称：群名片（botName）在群聊和私聊是两个值，
    // 拿它替换会让 system 结尾重新分叉，私聊↔群聊的缓存前缀又从第 0 字节断掉。
    // 群名片的信息量由 turnContext 的「Your nickname is X in the group」承载，不丢。
    result.stableBotName = e.bot?.nickname || ''
    // 私聊没有群可看：不注入「你在 QQ 群里」这类错误描述，但必须说清「这是私聊」——
    // 否则模型只能从「没有群名、没有群历史」反推，容易拿群聊口吻（At 人、说「群里」）答话。
    // 这段进 turnContext 不进 system，私聊与群聊的 system 才能逐字一致、共享缓存前缀。
    if (!groupId) {
      const senderName = sanitizeContextText(e.sender?.card || e.sender?.nickname)
      const senderId = e.sender?.user_id
      result.turn = 'Attention, you are currently chatting in a private message (one-on-one), not a qq group.'
      if (senderName || senderId) {
        result.turn += ` The one who asks you now is ${senderName}(${senderId})。`
      }
      return result
    }

    result.tip = Config.groupContextTip
    const senderName = sanitizeContextText(e.sender.card || e.sender.nickname)
    const groupName = sanitizeContextText(e.group?.name || e.group_name)
    const groupContextLength = settings.groupContextLength ?? Config.groupContextLength

    // 公共段（群信息 + 群记录）走快照；提问者身份放到最末尾。
    // 群里 A、B、C 交替提问时，公共段完全一致，前缀能一路吃到群记录末尾；
    // 身份一旦排在前面，从第 300 个 token 就分叉，后面 14k 群记录全白搭。
    //
    // 窗口固定取「群内最新 N 条」。以本条消息为起点向前取的话，每个提问者的窗口都不一样
    // （引用旧消息时更甚），快照按人分叉，等于没做快照。固定的代价是引用旧消息时模型看到
    // 的是最新群记录而非旧消息之前的记录——记录只用来理解「群里在聊什么」，旧消息本身
    // 仍在 prompt 里随引用带入，信息不缺。
    const snapshotKey = `${e.self_id}:${groupId}:${groupContextLength}:${botName}:${groupName}`
    const cachedSnapshot = groupSnapshotCache.get(snapshotKey)
    // fetchedAt 是「上次实际拉取时刻」：频率保护看它，内容新旧看 newestMessageId。
    // dueFetch 区分「没到时间没拉」和「拉了但失败」：成功失败都续期，
    // 否则 adapter 一抛错就变成每轮都卡在一次超时上。
    // 到了 180 秒重建线就绕过 30 秒拉取保护：否则冷群每 30 秒刷新一次 fetchedAt、
    // rebuiltAt 却不动，时间阈值那一路会被频率保护永久挡住
    const snapshotStale = Boolean(cachedSnapshot) && Date.now() - Number(cachedSnapshot.rebuiltAt || 0) >= REBUILD_MAX_AGE_MS
    const dueFetch = !cachedSnapshot || snapshotStale || Date.now() - cachedSnapshot.fetchedAt >= GROUP_SNAPSHOT_MIN_INTERVAL
    const chats = dueFetch ? await fetchGroupHistory(e, groupContextLength) : null
    if (dueFetch && cachedSnapshot) {
      cachedSnapshot.fetchedAt = Date.now()
    }
    // 拉取失败或返回空时 newer 恒为 0，直接落到「沿用旧快照」：缓存既不清空也不缩短。
    const shouldRebuild = shouldRebuildSnapshot(cachedSnapshot, chats)
    let publicText
    if (shouldRebuild) {
      // 拉取失败或返回空也照样写一份「只有群名群号」的快照：这三样本机就有，丢了只会让
      // system 变短、更容易跌破上游门槛。从无到有只会让 system 变一次，代价可接受。
      const reached = Array.isArray(chats) ? chats : []
      const baseText = formatGroupSnapshotText({ groupName, groupId, botName, chats: reached })
      publicText = baseText
      let rulesFailed = false
      // G4：群规则记忆拼进快照末尾，随快照一起冻结/缓存；仅在重建时查一次，不在每轮请求里查。
      // 记忆总开关关闭时不会有群公共记忆，跳过查询避免无谓 Redis 读取。
      if (Config.enableMemory && Config.groupRulesResident !== false) {
        try {
          const rulesBlock = await loadGroupRulesBlock(String(groupId))
          if (rulesBlock) publicText = `${baseText}\n${rulesBlock}`
        } catch (err) {
          // 查询失败静默（只 debug），且不把缺规则的半成品写进缓存
          rulesFailed = true
          logger.debug?.(`[Chatgpt][G4] 群 ${groupId} 群规则记忆读取失败，本轮不更新快照：${err?.message || err}`)
        }
      }
      if (rulesFailed) {
        // 有旧快照就沿用旧快照（缓存内容不缩短）；没有旧快照时本轮先用底稿，不写缓存以便下轮重试
        if (cachedSnapshot?.text) publicText = cachedSnapshot.text
      } else {
        cacheGroupSnapshot(snapshotKey, {
          text: publicText,
          newestMessageId: reached.length > 0 ? String(reached[reached.length - 1]?.message_id ?? '') : ''
        })
      }
    } else {
      // 冻结期内逐字节取缓存，不重新拼一遍（重拼会引入时区、名片变更等噪声）
      publicText = cachedSnapshot.text
    }

    // 群记录快照是「伪动态」段：冻结期内逐字节不变，前移进 system 才能吃到缓存断点。
    // 提问者身份仍留在 turnContext，每轮不同也不会污染前缀。
    // 标签只在出口加：缓存里存的是不带标签的 publicText，逐字节比较不受影响。
    // 少了这层边界，system 里一大段「群友说：…」会被模型当成人设的一部分去模仿。
    result.stable = publicText ? `<group_context>\n${publicText.trimStart()}\n</group_context>` : ''
    result.turn = 'Attention, you are currently chatting in a qq group.' +
      `\nThe one who asks you now is ${senderName}(${e.sender.user_id})。`
  } catch (err) {
    // 私聊也要留下痕：静默吞掉会让「为什么这轮没带上下文」无从查起
    logger.warn(`获取${e.isGroup ? '群聊聊天记录' : '私聊环境信息'}失败，本次对话不携带该段上下文`, err)
  }
  return result
}

/**
 * 取本轮引用图
 *
 * 四家 provider 分支共用：非 Orignal 模式直接空结果，否则统一走 quotedImage
 * （10MB 上限、代理、CQ 还原、格式探测与 2MB 转码）。
 *
 * @param {object} e 云崽事件
 * @param {object} [prepared] 本轮共享的准备态（主备 provider 复用）
 * @returns {Promise<{medias: Array<{mimeType: string, data: string}>, failed: number}>}
 */
async function collectQuotedImages(e, prepared) {
  if (Config.mediaRecognitionSource !== 'Orignal') return { medias: [], failed: 0 }
  // 一轮只取一次：prepared 在主备 provider 之间共享，切换时不重复下载
  return await loadQuotedImages(e, prepared)
}

/**
 * 把引用图挂到本次请求选项上；没有图时保持原样，避免给客户端传空数组
 *
 * @param {object} option 客户端 sendMessage 的选项
 * @param {Array<object>} medias
 */
function applyQuotedMedias(option, medias) {
  if (medias.length) option.medias = medias
}

/**
 * 溢出兜底：清空本会话的历史键。
 *
 * 键**只认** `opt.conversationKey`（`apps/chat.js` 按 scope 算一次传下来）——在这个位置
 * 自己推导键，进到备用通道那次尝试时就会删到另一个命名空间：主会话原封不动，下一轮继续撞墙。
 * 拿不到键时**什么都不删**：猜一个键删掉别人的历史，比不删坏得多。
 *
 * @param {{e: object, opt: object, conversation: object}} ctx
 * @returns {Promise<boolean>} 是否真的删了
 */
async function clearOverflowConversation({ e, opt, conversation }) {
  const key = String(opt?.conversationKey ?? '').trim()
  if (!key) {
    logger.warn('[ChatGPT] 上下文超限但调用方没传 conversationKey，跳过清空（绝不猜键）')
    return false
  }
  try {
    // 连旧 V2 桶一起删：只删新键的话，下一轮读取会懒迁移把刚清掉的历史搬回来，再撞一次上限
    const scope = conversationScopeOfKey(key)
    if (scope) await clearScopeHistory({ client: redis, scope })
    else await redis.del(key)
    await redis.del(`CHATGPT:WRONG_EMOTION:${e.sender.user_id}`)
  } catch (err) {
    // 删不掉也要把提示照发出去，但问题必须留痕
    logger.error('[ChatGPT] 清空超限会话失败', err)
  }
  // 服务端那条链还指着裁剪前的上下文：不清掉，下一轮会拿着旧 id 接着聊，等于没清
  if (conversation) {
    delete conversation.previousResponseId
    delete conversation.parentMessageId
  }
  return true
}

/**
 * X3 模型负载均衡（默认关闭）的租约表：进程内 Map，上限 500 条 / TTL 2 分钟（见 utils/providerLoadBalancer.js），
 * 懒创建、无定时器。只有开关开启且存在多个健康候选时才会被碰到。
 */
let providerLeases = null

/**
 * X3：按健康与当前占用挑选本轮主提供商；不满足条件时返回 null（保持原 provider 不变）。
 *
 * 仓库里没有「provider 候选池」配置——用户显式选的是 defaultProviderId / fallbackProviderId。
 * 最小安全口径：同协议 **且同模型** 的其它条目（换的只是账号/端点，不换语义模型，避免把对话悄悄切到
 * 图像识别等不同模型条目上），必须配置了密钥、未处于失败冷却，且排除失败回退条目（否则回退校验会拒绝同一条目）。
 * 健康候选不足 2 个时返回 null；选中即由 pickProvider 在租约表占位，调用方在请求结束（finally）释放。
 *
 * @param {Object} source 请求级配置快照
 * @param {Object} base resolveProvider 得到的基准条目（含 type）
 * @param {string} [excludeId] 失败回退条目 id（不能同时作为本轮主条目）
 * @returns {{ row: Object, providerId: string, reserved: boolean } | null}
 */
function pickBalancedProvider(source, base, excludeId) {
  const type = base?.type
  const modelField = MODEL_FIELDS[type]
  if (!type || !modelField) return null
  const model = String(base?.[modelField] || '')
  if (!model || typeof base?.[KEY_FIELDS[type]] !== 'string') return null
  const pool = (source?.modelProviders?.[type] || [])
    .filter(row => row && row.id && String(row[modelField] || '') === model)
    .map(row => ({ ...row, type }))
    .filter(row => splitProviderKeys(row[KEY_FIELDS[type]]).length > 0)
    .filter(row => row.id !== excludeId && !isCooling(cooldownKeyOf(row)))
  // 基准条目排最前：分数打平时保持用户显式选的默认 provider（同分同序的 tie-break 是稳定的）
  const baseRow = pool.find(row => row.id === base.id)
  if (!baseRow || pool.length < 2) return null
  const candidates = [baseRow, ...pool.filter(row => row.id !== base.id)]
  if (!providerLeases) providerLeases = createLeaseTracker()
  const statsByProvider = Object.fromEntries(candidates.map(row => [row.id, { inflight: providerLeases.inflight(row.id) }]))
  const picked = pickProvider({ providers: candidates.map(row => row.id), statsByProvider, leases: providerLeases })
  if (!picked) return null
  const row = candidates.find(item => item.id === picked.provider)
  if (!row) return null
  logger.debug(`[ChatGPT][X3] 负载均衡选中 ${row.name || row.id}（score=${picked.score}, reserved=${picked.reserved}）`)
  return { row, providerId: row.id, reserved: picked.reserved }
}

class Core {
  async sendMessage(prompt, conversation = {}, use, e, opt = {}) {
    opt.__s0 = Date.now()
    const source = opt.providerSource || structuredClone(Config.getConfig())
    const base = resolveProvider(use || source.defaultProviderId, source)
    const backup = opt.allowFallback && source.fallbackProviderId ? resolveProvider(source.fallbackProviderId, source) : null
    // X3 负载均衡（默认关闭）：开启且同协议同模型有 ≥2 个健康条目时才改选主提供商并占位；
    // 关闭或单候选时 main 仍是原 provider，下方路径与原先完全一致。
    const balanced = Config.providerLoadBalanceEnabled === true ? pickBalancedProvider(source, base, backup?.id) : null
    const main = balanced?.row || base
    if (backup && (backup.type !== main.type || backup.id === main.id)) {
      // 此时尚未建立下方 runProviderFallback 的 finally：throw 前必须立刻释放已占用的租约，避免占用挂到 TTL
      if (balanced?.reserved) providerLeases?.release(balanced.providerId)
      throw new Error('失败回退配置与主模型不匹配，请在锅巴重新选择')
    }
    const prepared = {}
    const owner = this
    // 裁剪后的历史要对后续尝试（含备用通道）同样生效，否则回退链会拿回原始超大 payload 再撞一次
    let attemptConversation = conversation
    return runProviderFallback(main, backup, async (row, state) => {
      opt.__t0 = Date.now()
      if (!String(row[KEY_FIELDS[row.type]] || '').split(/[,，;]/).some(key => key.trim())) throw new Error(`${providerLabel(row)} 尚未配置密钥`)
      const cfg = providerConfig(row, source)
      cfg[PROMPT_FIELDS[row.type]] = main[PROMPT_FIELDS[main.type]]
      const attempt = async conv => {
        const history = createAttemptHistory(row.type, conv.messages)
        const nextConversation = { ...conv, parentMessageId: history.parentMessageId,
          previousResponseId: conv.actualProviderId === row.id && conv.actualProviderVersion === connectionVersion(row) ? conv.previousResponseId : undefined }
        const context = Object.create(owner)
        context.reply = async (...args) => { state.irreversible = true; return owner.reply(...args) }
        const event = Object.create(e)
        event.modelProviderId = row.id
        event.reply = async (...args) => { state.irreversible = true; return e.reply(...args) }
        const request = async (...args) => {
          const url = new URL(args[0])
          if (!['http:', 'https:'].includes(url.protocol)) throw new Error('模型提供商地址需要使用 http 或 https')
          state.requested = true
          if (opt.__req0 === undefined) {
            opt.__req0 = Date.now()
            if (Config.debug) logger.mark(`[PERF-REQ] use=${use} 准备=${opt.__t0 - opt.__s0}ms 分支前置=${opt.__req0 - opt.__t0}ms`)
          }
          return newFetch(...args)
        }
        return Core.prototype.sendWithProvider.call(context, prompt, nextConversation, row.type, event,
          { ...opt, prepared, history, request, providerName: row.name, onToolStart: () => { state.irreversible = true } }, cfg)
      }
      /**
       * 溢出恢复的最后一手：清空本会话 + **恰一句**提示 + 本轮无回复。
       *
       * 先回再 return null 不是风格问题：`runProviderFallback` 拿到 null 会判「模型未返回有效回复」
       * 再打一轮，唯一的豁免是 `state.irreversible`——所以必须先置位、先回复。
       */
      const clearConversationAfterOverflow = async () => {
        state.irreversible = true
        await clearOverflowConversation({ e, opt, conversation })
        // 非插件上下文（例如被复用的 Core 单例）可能没有 reply：提示发不出去也不能把恢复流程炸掉
        await owner.reply?.('字数超限啦，将为您自动结束本次对话。')
      }
      /**
       * 溢出恢复：**先裁剪重试，裁不动才清空**。
       *
       * 用户口径是「尽量不要清空会话，会导致 AI 失去记忆」，所以清空是最后手段。裁剪只做一次，
       * 且不做进回退链：一次超限最多多打一次请求，不会主→主→备 × 裁剪变成请求数爆炸。
       */
      const runAttempt = async () => {
        try {
          return await attempt(attemptConversation)
        } catch (err) {
          if (!isContextOverflowError(err)) throw err
          const trimmed = opt.__overflowRetried ? null : trimForOverflow(attemptConversation.messages, cfg, row)
          if (!trimmed) {
            await clearConversationAfterOverflow()
            return null
          }
          opt.__overflowRetried = true
          logger.warn(`[ChatGPT] 上下文超限，裁到 ${trimmed.length} 条后重试一次`)
          attemptConversation = { ...attemptConversation, messages: trimmed, previousResponseId: undefined, parentMessageId: undefined }
          try {
            const retried = await attempt(attemptConversation)
            // 裁剪重试已经多打过一次：就算拿回空结果，也不许回退链再接手——
            // 否则「原始 1 + 裁剪 1」会立刻变成 4 次，验收的「请求次数 = 2」就不成立了
            if (!retried?.text?.trim() && !retried?.noMsg && !retried?.refused) state.irreversible = true
            return retried
          } catch (retryErr) {
            if (!isContextOverflowError(retryErr)) throw retryErr
            await clearConversationAfterOverflow()
            return null
          }
        }
      }
      const result = await runAttempt()
      if (result?.refused && !result.text) result.text = '模型拒绝回答'
      if (result) { result.actualProviderId = row.id; result.actualProviderVersion = connectionVersion(row); result.actualStore = cfg.responsesStore === true }
      return result
    }, { enabled: opt.allowFallback === true, onRetry: (row, n) => logger.warn(`[ChatGPT] 模型请求失败，开始第 ${n + 1} 次尝试：${row.name}`) })
      // X3 占位必须在本轮请求结束（成功/失败/取消）时释放：异常路径同样释放，否则占用会挂到 TTL 过期
      .finally(() => {
        if (balanced?.reserved) providerLeases?.release(balanced.providerId)
      })
  }

  async sendWithProvider(prompt, conversation, use, e, opt, Config) {
    const { getMessageById, upsertMessage } = opt.history

    opt = {
      enableSmart: Config.smartMode,
      ...opt,
      system: {
        api: Config.promptPrefixOverride,
        responses: Config.responsesSystemPrompt,
        claude: Config.claudeSystemPrompt,
        gemini: Config.geminiPrompt,
        ...opt.system
      },
      settings: {
        replyPureTextCallback: undefined,
        enableGroupContext: Config.enableGroupContext,
        forceTool: false,
        ...opt.settings
      }
    }
    // 调用方可按次禁用工具，不能临时修改全局配置而影响并发普通对话。
    if (opt.disableTools) opt.enableSmart = false
    use = normalizeChatMode(use)
    // 兜底 null：调用方总是传对象，超时由下面各分支自行决定
    conversation = conversation || {}
    if (Config.debug) {
      logger.mark(`using ${use} mode`)
    }
    const userData = await getUserData(e.user_id)
    const useCast = userData.cast || {}
    if (use === 'claude') { // 使用接口 ##############################
      // slack已经不可用，移除
      const keyScope = cooldownKeyOf(Config)
      const key = selectStickyKey(Config.claudeApiKey, opt.conversationKey, keyScope)
      logger.info(`使用API Key：${maskSecret(key)}`)
      {
        let errorMessage = ''
        const client = new ClaudeAPIClient({
          config: Config, fetch: opt.request, onToolStart: opt.onToolStart, ...opt.history,
          key,
          model: Config.claudeApiModel || 'claude-3-sonnet-20240229',
          debug: Config.debug,
          baseUrl: Config.claudeApiBaseUrl,
          providerName: opt.providerName,
          e
          // temperature: Config.claudeApiTemperature || 0.5
        })
        let promptForClaude = prompt
        // 稳定段在前，动态段（群上下文 / message_id / 时间）统一排到最后，
        // 否则每轮都变的内容会把后面的稳定内容挡在缓存前缀之外。
        let claudeBaseSystem = mergeSystemPrompt(opt.system.claude || '', e, Config)
        let claudeSystemAddition = ''
        let claudeSystemDynamic = ''
        let option = {
          stream: false,
          parentMessageId: conversation.parentMessageId,
          conversationId: conversation.conversationId,
          max_tokens: Config.claudeApiMaxToken,
          temperature: Config.claudeApiTemperature,
          cacheTtl: Config.claudePromptCacheTtl
        }
        let claudeTools = []
        if (opt.enableSmart) {
          const {
            funcMap,
            promptAddition,
            systemAddition,
            systemDynamic
          } = await collectTools(e)
          claudeTools = Object.keys(funcMap).map(k => funcMap[k].tool)
          promptAddition && (promptForClaude += promptAddition)
          claudeSystemAddition = systemAddition || ''
          claudeSystemDynamic = systemDynamic || ''

          const forceToolByKeyword = Config.enableForceToolKeywords !== false &&
            Config.geminiForceToolKeywords?.find(k => promptForClaude?.includes(k) || e.msg?.includes(k))
          option.toolMode = (opt.settings.forceTool || forceToolByKeyword) ? 'ANY' : 'AUTO'
        }

        // 托管内置工具（服务商云端执行），不依赖智能模式
        const hostedClaudeTools = opt.disableTools ? [] : getEnabledHostedBuiltinTools('claude', Config)
        if (hostedClaudeTools.length > 0) {
          // 避免与本地搜索工具重名（如 misaka_WebSearchTool 的 name 也是 web_search）
          claudeTools = claudeTools.filter(tool => tool.name !== 'web_search')
          claudeTools.push(...hostedClaudeTools.map(tool => tool.requestTool))
        }
        if (claudeTools.length > 0) {
          client.addTools(claudeTools)
        }
        // 群聊记录、message_id、当前时间、群聊自检提示每轮/每场景都可能变，一律不进 system
        // ——Anthropic 的缓存断点打在 system 末尾，混进会变的内容整段就缓存不了。
        const group = await collectGroupContext(e, opt.settings)
        let system = assembleStableSystem({
          base: claudeBaseSystem,
          addition: claudeSystemAddition,
          group,
          defaultName: 'Claude'
        })
        option.system = system
        // 断点打在整段 system 末尾：群记录快照已拼进稳定段，缓存必须一路覆盖到它末尾
        option.systemStableLength = option.system.length
        option.turnContext = assembleTurnContext({
          group,
          dynamic: claudeSystemDynamic,
          replyTimestamps: conversation.replyTimestamps,
          isGroup: group.isGroup,
          autoReply: opt.groupAutoReply,
          cfg: Config
        })
        const quoted = await collectQuotedImages(e, opt.prepared)
        applyQuotedMedias(option, quoted.medias)
        // 上下文注入：文本记忆在 prepared 上，一轮只拉取一次（docs/adr/0016）
        option.system = await withContextInjection(opt.prepared, Config, option.system, conversation)
        // 缓存存基础 system（含上下文注入文本）；提示按本次尝试单独追加（prepared 跨主备复用）
        option.system = resolveTurnSystem(opt.prepared, option.system, quoted.failed > 0)
        try {
          const result = await client.sendMessage(promptForClaude, option)
          noteKeySuccess(keyScope, key)
          return result
        } catch (err) {
          markKeyFailure(keyScope, key, classifyError(err), retryAfterSecondsOf(err))
          throw err
        }
      }
    } else if (use === 'gemini') { // 使用接口 ##############################
      const __gp = { t0: Date.now() }
      const keyScope = cooldownKeyOf(Config)
      const geminiKey = selectStickyKey(Config.geminiKey, opt.conversationKey, keyScope)
      let client = new CustomGoogleGeminiClient({
        config: Config, fetch: opt.request, onToolStart: opt.onToolStart, ...opt.history,
        e,
        userId: e.sender.user_id,
        key: geminiKey,
        model: Config.geminiModel,
        baseUrl: Config.geminiBaseUrl,
        providerName: opt.providerName,
        debug: Config.debug
      })
      let option = {
        stream: false,
        onProgress: (data) => {
          if (Config.debug) {
            logger.info(JSON.stringify(data, null, 2))
          }
        },
        parentMessageId: conversation.parentMessageId,
        conversationId: conversation.conversationId,
        search: !opt.disableTools && Config.geminiEnableGoogleSearch, // Gemini 原生搜索，开启后无法使用智能模式，默认关闭
        codeExecution: !opt.disableTools && Config.geminiEnableCodeExecution, // Gemini 原生代码执行，开启后无法使用智能模式，默认关闭
        paimon_globalInnerOs: Config.paimon_globalInnerOs,
        thinkingLevel: Config.geminiThinkingLevel || ''
      }

      // 记录点: opt.medias —— 引用图统一走 quotedImage
      const quoted = await collectQuotedImages(e, opt.prepared)
      __gp.quoted = Date.now()
      applyQuotedMedias(option, quoted.medias)
      const quotedFailed = quoted.failed > 0

      /**
       * 工具收集顺带产出的 systemAddition（地图清单、群管要用的 message_id）此前在这一支被整块丢掉：
       * 只解构了 funcMap。Gemini 用户因此既看不到插件清单，也拿不到「最近一条消息 id」。
       * 先接住，等下面 system 拼完再追加——与 OpenAI / Claude 两支口径一致。
       */
      let geminiSystemAddition = ''
      let geminiSystemDynamic = ''
      if (opt.enableSmart) {
        const {
          funcMap,
          systemAddition,
          systemDynamic
        } = await collectTools(e)
      __gp.tools = Date.now()
        let tools = Object.keys(funcMap).map(k => funcMap[k].tool)
        client.addTools(tools)
        geminiSystemAddition = systemAddition || ''
        geminiSystemDynamic = systemDynamic || ''
      }

      // system 只放稳定段：人设 → 插件清单 → 常量提示；
      // 群聊记录、message_id、当前时间走 turnContext，不参与 system。
      const geminiBaseSystem = mergeSystemPrompt(opt.system.gemini, e, Config)

      const group = await collectGroupContext(e, opt.settings)
      __gp.group = Date.now()
      const system = assembleStableSystem({
        base: geminiBaseSystem,
        addition: geminiSystemAddition,
        group,
        defaultName: 'GeminiPro'
      })
      option.system = system
      option.turnContext = assembleTurnContext({
        group,
        dynamic: geminiSystemDynamic,
        replyTimestamps: conversation.replyTimestamps,
        isGroup: group.isGroup,
        autoReply: opt.groupAutoReply,
        cfg: Config
      })
      option.replyPureTextCallback = opt.settings.replyPureTextCallback || (async (msg) => {
        if (msg) {
          await e.reply(msg, true)
        }
      })
      const forceToolByKeyword = Config.enableForceToolKeywords !== false &&
        Config.geminiForceToolKeywords?.find(k => prompt?.includes(k))
      option.toolMode = (opt.settings.forceTool || forceToolByKeyword) ? 'ANY' : 'AUTO'

      // 导入更多 gemini config
      option.temperature = Config.gemini_temperature
      option.sf_markdownPic = Config.sf_markdownPic
      option.auto_makeForwardMsg = Config.auto_makeForwardMsg

      option.system = await withContextInjection(opt.prepared, Config, option.system, conversation)
      __gp.inject = Date.now()
      option.system = resolveTurnSystem(opt.prepared, option.system, quotedFailed)
      let __gr
      try {
        __gr = await client.sendMessage(prompt, option)
        noteKeySuccess(keyScope, geminiKey)
      } catch (err) {
        markKeyFailure(keyScope, geminiKey, classifyError(err), retryAfterSecondsOf(err))
        throw err
      }
      __gp.api = Date.now()
      if (Config.debug) logger.mark(`[PERF-G] 引用图=${__gp.quoted - __gp.t0}ms 工具=${(__gp.tools || __gp.quoted) - __gp.quoted}ms 群上下文=${__gp.group - (__gp.tools || __gp.quoted)}ms 拼装=${__gp.inject - __gp.group}ms API=${__gp.api - __gp.inject}ms`)
      return __gr
    } else if (use === 'responses') { // OpenAI Responses API ##############################
      const completionParams = {}
      if (Config.responsesModel) completionParams.model = Config.responsesModel
      if (Config.responsesReasoningEffort) completionParams.reasoning_effort = Config.responsesReasoningEffort
      if (typeof Config.responsesTemperature === 'number') completionParams.temperature = Config.responsesTemperature

      let extraSystemMessage = '' // 稳定段：插件清单
      let extraSystemDynamic = '' // 动态段：message_id
      let quotedFailed = false
      const buildResponsesInstructions = async (groupContextLength = Config.groupContextLength) => {
        // 稳定段只放人设、插件清单与常量提示；群聊记录、message_id、当前时间走 turnContext。
        const group = await collectGroupContext(e, {
          ...opt.settings,
          groupContextLength
        })
        let instructions = assembleStableSystem({
          base: mergeSystemPrompt(opt.system.responses || Config.responsesSystemPrompt, e, Config),
          addition: extraSystemMessage,
          group,
          defaultName: 'ChatGPT'
        })
        // 上下文注入来自外部端点、每轮可能变，放在稳定段之后
        instructions = await withContextInjection(opt.prepared, Config, instructions, conversation)
        const turnContext = assembleTurnContext({
          group,
          dynamic: extraSystemDynamic,
          replyTimestamps: conversation.replyTimestamps,
          isGroup: group.isGroup,
          autoReply: opt.groupAutoReply,
          cfg: Config
        })
        return { instructions, turnContext }
      }

      const client = new ResponsesAPI({
        apiBaseUrl: Config.responsesApiBaseUrl,
        apiKey: Config.responsesApiKey,
        debug: false,
        fetch: opt.request,
        maxResponseTokens: Config.responsesApiMaxToken,
        maxModelTokens: Config.responsesMaxModelTokens,
        providerName: opt.providerName
      })
      const builtInstructions = await buildResponsesInstructions()
      let instructions = builtInstructions.instructions
      let responsesTurnContext = builtInstructions.turnContext

      const quoted = await collectQuotedImages(e, opt.prepared)
      const quotedMedias = quoted.medias
      quotedFailed = quoted.failed > 0

      let isAdmin
      let sender
      let funcMap = {}
      if (opt.enableSmart) {
        isAdmin = ['admin', 'owner'].includes(e.sender.role)
        sender = e.sender.user_id
        const { funcMap: collectedFuncMap, promptAddition, systemAddition, systemDynamic } = await collectTools(e)
        funcMap = collectedFuncMap
        promptAddition && (prompt += promptAddition)
        extraSystemMessage = systemAddition || ''
        extraSystemDynamic = systemDynamic || ''
        const rebuiltForTools = await buildResponsesInstructions()
        instructions = rebuiltForTools.instructions
        responsesTurnContext = rebuiltForTools.turnContext
        completionParams.tools = Object.values(funcMap).map(({ function: definition }) => ({
          type: 'function',
          name: definition.name,
          description: definition.description,
          parameters: definition.parameters,
          // 现有工具 schema 并不全部满足 strict 模式约束，保留 Chat API 的最佳努力行为。
          strict: false
        }))
        if (Config.enableForceToolKeywords !== false && Array.isArray(Config.geminiForceToolKeywords)) {
          const inputText = prompt || e.msg || ''
          if (Config.geminiForceToolKeywords.some(keyword => inputText.includes(keyword))) {
            completionParams.tool_choice = 'required'
          }
        }
      }

      // 托管内置工具（服务商云端执行），不依赖智能模式
      const hostedResponsesTools = opt.disableTools ? [] : getEnabledHostedBuiltinTools('responses', Config)
      if (hostedResponsesTools.length > 0) {
        completionParams.tools = [
          ...(Array.isArray(completionParams.tools) ? completionParams.tools : []),
          ...hostedResponsesTools.map(tool => tool.requestTool)
        ]
      }

      let initialInput = quotedMedias.length
        ? buildResponsesInput(prompt || '请描述这张图片', quotedMedias)
        : prompt
      const currentInput = Array.isArray(initialInput) ? initialInput : [{ role: 'user', content: initialInput }]
      if (!Config.responsesStore || !conversation.previousResponseId) initialInput = [...(conversation.messages || []).filter(m => ['user', 'assistant'].includes(m.role)), ...currentInput]
      instructions = resolveTurnSystem(opt.prepared, instructions, quotedFailed)
      const statelessToolInput = Array.isArray(initialInput)
        ? [...initialInput]
        : [{ role: 'user', content: initialInput }]

      const sendResponses = async (input, sendOptions) => {
        const result = await client.sendMessage(input, sendOptions)
        // 官网已执行的内置工具要提前记账，否则外层会当成「本轮没调工具」再跑一遍。
        if (result.responseOutput?.some(item => item.type !== 'function_call' && item.type?.endsWith('_call'))) opt.onToolStart()
        return result
      }

      const sendOptions = {
        timeoutMs: MODEL_ATTEMPT_TIMEOUT_MS,
        instructions,
        turnContext: responsesTurnContext,
        completionParams,
        store: Config.responsesStore === true,
        previousResponseId: Config.responsesStore ? conversation.previousResponseId : undefined,
        promptCacheKey: buildPromptCacheKey(opt.conversationKey, completionParams.model || Config.responsesModel)
      }

      try {
        let msg = await sendResponses(initialInput, sendOptions)
        let toolRoundCount = 0
        /** 工具轮思考（含被重归类的独白），跨轮累积后并入最终 thinking_text */
        let toolRoundThinking = ''
        const maxToolRounds = Config.llm_maxToolRounds
        const toolGuard = createToolCallGuard()

        while (msg.toolCalls?.length > 0 && toolRoundCount < maxToolRounds) {
          opt.onToolStart()
          toolRoundCount++
          // 工具轮附带文本：归一化后以合并转发立即单独外发，不再裸发群消息
          if (msg.text) {
            const normalized = normalizeModelText(msg.text.replace(/\n{2,}/g, '\n').trim(), {
              toolNames: msg.toolCalls.map(toolCall => toolCall.function?.name),
              inToolRound: true
            })
            if (normalized.thinking) {
              toolRoundThinking += normalized.thinking
            }
            if (normalized.text) {
              await sendToolRoundTextForwardMsg(e, [{
                text: normalized.text,
                provider: 'OpenAI Responses API',
                round: toolRoundCount
              }])
            }
          }

          const toolResults = await executeResponsesToolCalls(this, e, msg.toolCalls, funcMap, isAdmin, sender, toolRoundCount, toolGuard)
          if (completionParams.tool_choice === 'required') delete completionParams.tool_choice

          if (Config.responsesStore) {
            sendOptions.previousResponseId = msg.id
            msg = await sendResponses(toolResults, sendOptions)
          } else {
            statelessToolInput.push(...msg.responseOutput, ...toolResults)
            msg = await sendResponses(statelessToolInput, sendOptions)
          }
        }

        if (msg.toolCalls?.length > 0 && toolRoundCount >= maxToolRounds) {
          logger.warn(`Responses API 工具调用已达最大轮次上限 ${maxToolRounds} 轮，强制终止工具循环`)
          msg.toolCalls = undefined
          msg.functionCall = undefined
        }
        if (toolRoundThinking) {
          msg.thinking_text = toolRoundThinking + (msg.thinking_text || '')
        }
        return msg
      } catch (err) {
        // 溢出不再在这里收拾：`sendMessage` 统一做「先裁后清」，三个分支共用一份恢复逻辑
        logger.error(err)
        throw err
      }
    } else { // 使用接口 ##############################
      // openai api
      let completionParams = {}
      if (typeof Config.temperature === 'number') completionParams.temperature = Config.temperature
      if (Config.model) {
        completionParams.model = Config.model
      }
      if (Config.reasoningEffort) {
        completionParams.reasoning_effort = Config.reasoningEffort
      }
      const currentDate = new Date().toISOString().split('T')[0]
      let promptPrefix = `You are ${Config.tts_First_person} ${useCast?.api || opt.system.api || defaultPropmtPrefix}
        Current date: ${currentDate}`
      // let maxModelTokens = getMaxModelTokens(completionParams.model)
      // let system = promptPrefix
      let extraSystemMessage = '' // 稳定段：插件清单
      let extraSystemDynamic = '' // 动态段：message_id
      let quotedFailed = false
      const buildOpenAIRequest = async (groupContextLength = Config.groupContextLength) => {
        // 稳定段只放人设、插件清单与常量提示；群聊记录、message_id、当前时间走 turnContext。
        const group = await collectGroupContext(e, {
          ...opt.settings,
          groupContextLength
        })
        let system = assembleStableSystem({
          base: mergeSystemPrompt(promptPrefix, e, Config),
          addition: extraSystemMessage,
          group,
          defaultName: 'ChatGPT'
        })
        // 上下文注入来自外部端点、每轮可能变，放在稳定段之后
        system = await withContextInjection(opt.prepared, Config, system, conversation)
        const turnContext = assembleTurnContext({
          group,
          dynamic: extraSystemDynamic,
          replyTimestamps: conversation.replyTimestamps,
          isGroup: group.isGroup,
          autoReply: opt.groupAutoReply,
          cfg: Config
        })
        return { system, turnContext }
      }
      // 引用图先取：失败提示按每次尝试单独追加（缓存存基础 system，含上下文注入文本）
      const quoted = await collectQuotedImages(e, opt.prepared)
      const quotedMedias = quoted.medias
      quotedFailed = quoted.failed > 0
      const builtRequest = await buildOpenAIRequest()
      const system = builtRequest.system

      logger.debug(system)
      let opts = {
        apiBaseUrl: Config.openAiBaseUrl,
        apiKey: Config.apiKey,
        debug: false,
        upsertMessage,
        getMessageById,
        systemMessage: system,
        completionParams,
        fetch: opt.request,
        maxModelTokens: Config.maxModelTokens,
        maxResponseTokens: Config.apiMaxToken,
        chatgptBlockCount: Config.chatgptBlockCount,
        promptCacheRetention: Config.promptCacheRetention,
        providerName: opt.providerName,
      }

      this.chatGPTApi = new ChatGPTAPI(opts)
      let option = {
        timeoutMs: MODEL_ATTEMPT_TIMEOUT_MS,
        completionParams,
        stream: Config.apiStream,
        onProgress: (data) => {
          if (Config.debug) {
            logger.info(JSON.stringify((data?.text || data.functionCall || data), null, 2))
          }
        }
        // systemMessage: promptPrefix
      }
      option.systemMessage = system
      option.turnContext = builtRequest.turnContext
      option.promptCacheKey = buildPromptCacheKey(opt.conversationKey, completionParams.model || Config.model)
      option.paimon_globalInnerOs = Config.paimon_globalInnerOs
      if (conversation) {
        if (!conversation.conversationId) {
          conversation.conversationId = uuid()
        }
        option = Object.assign(option, conversation)
      }
      // Chat Completions 的图片走 messageContent（buildOpenAIContent），option 上没有 medias 字段

      /** 定义OpenAI格式请求 */
      const sendOpenAI = async (messageContent, sendOption) => {
        sendOption.systemMessage = resolveTurnSystem(opt.prepared, sendOption.systemMessage, quotedFailed, { useCache: true })
        return await this.chatGPTApi.sendMessage(messageContent, sendOption)
      }

      if (opt.enableSmart) {
        let isAdmin = ['admin', 'owner'].includes(e.sender.role)
        let sender = e.sender.user_id
        const {
          funcMap,
          promptAddition,
          systemAddition,
          systemDynamic
        } = await collectTools(e)
        if (!option.completionParams) {
          option.completionParams = {}
        }
        promptAddition && (prompt += promptAddition)
        systemAddition && (option.systemMessage += systemAddition)
        extraSystemDynamic = systemDynamic || ''
        option.completionParams.tools = Object.keys(funcMap).map(k => ({
          type: "function",
          function: funcMap[k].function
        }))
        extraSystemMessage = systemAddition || ''
        const rebuiltForTools = await buildOpenAIRequest()
        option.systemMessage = rebuiltForTools.system
        option.turnContext = rebuiltForTools.turnContext

        let msg
        /** 工具轮思考（含被重归类的独白），跨轮累积后并入最终 thinking_text */
        let toolRoundThinking = ''
        try {
          // 强制调用工具 // 可能有用吧
          if (Config.enableForceToolKeywords !== false && Config.geminiForceToolKeywords && Array.isArray(Config.geminiForceToolKeywords)) {
            let inputText = prompt || e.msg || "";
            if (Config.geminiForceToolKeywords.some(keyword => inputText.includes(keyword))) {
              // "required" 是 OpenAI 官方参数，意为强制模型必须调用 tools 里的至少一个工具
              option.completionParams.tool_choice = "required";
            }
          }

          // 有引用图时重组为多模态数组；无图保持纯字符串
          let messageContent = quotedMedias.length
            ? buildOpenAIContent(prompt || '请描述这张图片', quotedMedias)
            : prompt;

          msg = await sendOpenAI(messageContent, option)

          // 本轮用户消息的 id 只在这里可靠：进入工具轮后 msg.parentMessageId 已经是 tool 消息。
          // 只在本轮真的带了引用图时才记录，普通路径不带这个字段。
          const userTurnId = quotedMedias.length ? msg.parentMessageId : undefined

          if (Config.debug) // 避免控制台刷屏
            logger.info(JSON.stringify(msg, null, 2))

          /** 工具调用轮次计数器 */
          let toolRoundCount = 0
          /** 工具调用最大轮次数 */
          const maxToolRounds = Config.llm_maxToolRounds
          /** 同参数重复调用守卫：跨工具轮共享计数，第 3 次起不再执行 */
          const toolGuard = createToolCallGuard()
          // 只要模型返回了需要调用工具，且没有超过最大轮次，就继续循环
          while ((msg.functionCall || (msg.toolCalls && msg.toolCalls.length > 0)) && toolRoundCount < maxToolRounds) {
            opt.onToolStart()
            toolRoundCount++

            if (msg.text) {
              // 工具轮附带文本：归一化后以合并转发立即单独外发，不再裸发群消息
              const normalized = normalizeModelText(msg.text.replace(/\n{2,}/g, '\n').trim(), {
                toolNames: msg.toolCalls?.length
                  ? msg.toolCalls.map(toolCall => toolCall.function?.name)
                  : (msg.functionCall?.name ? [msg.functionCall.name] : []),
                inToolRound: true
              })
              if (normalized.thinking) {
                toolRoundThinking += normalized.thinking
              }
              if (normalized.text) {
                await sendToolRoundTextForwardMsg(e, [{
                  text: normalized.text,
                  provider: 'OpenAI API',
                  round: toolRoundCount
                }])
              }
            }

            const pendingToolCalls = msg.toolCalls?.length
              ? msg.toolCalls
              : (msg.functionCall
                ? [{
                  id: `legacy_${crypto.randomUUID()}`,
                  type: 'function',
                  function: msg.functionCall
                }]
                : [])

            if (pendingToolCalls.length === 0) {
              break
            }

            const toolMessages = [{
              id: msg.id,
              role: 'assistant',
              text: msg.text || '',
              originalContent: msg.originalContent ?? (msg.text || null),
              parentMessageId: msg.parentMessageId,
              conversationId: msg.conversationId,
              functionCall: msg.functionCall,
              toolCalls: pendingToolCalls
            }]
            let previousMessageId = msg.id
            const toolForwardRecords = []

            // 只读检索类工具（多路搜索/抓取）同一轮内可并发；其余工具仍严格串行，避免发消息/写文件乱序
            const runToolCall = async (toolCall) => {
              let name = toolCall.function.name
              let args
              try {
                args = JSON.parse(toolCall.function.arguments)
              } catch (e) {
                args = {}
              }

              // 控制台日志保持明文（docs/adr/0002-tool-log-channel-and-redaction.md）；redactArgsForLog 仅用于会发送到会话的合并转发
              logger.info(`[Chatgpt][API][工具调用][${name}]: ${JSON.stringify(args)}`)
              const resolvedName = resolveToolName(name, Object.keys(funcMap))
              if (resolvedName !== name) logger.info(`[Chatgpt][API][工具名修复] ${name} -> ${resolvedName}`)
              const toolArgsForForward = redactArgsForLog(resolvedName, args)

              let functionResult = ''
              const guard = toolGuard.check(resolvedName, args)
              if (guard.blocked) {
                functionResult = guard.message
                logger.warn(`[Chatgpt][API][工具熔断][${resolvedName}]: ${guard.message}`)
              } else {
                try {
                  const entry = funcMap[resolvedName]
                  if (entry) {
                    let execArgs
                    if (entry.tool?.isMcpTool) {
                      execArgs = Object.assign({}, args)
                    } else {
                      if (!args.groupId) {
                        args.groupId = e.group_id + '' || e.sender.user_id + ''
                      }
                      try {
                        parseInt(args.groupId)
                      } catch (err) {
                        args.groupId = e.group_id + '' || e.sender.user_id + ''
                      }
                      execArgs = mergeTrustedToolArgs(args, {
                        isAdmin,
                        sender
                      })
                    }
                    functionResult = await entry.exec.bind(this)(execArgs, e)
                    logger.info(`[Chatgpt][API][工具返回][${resolvedName}]: ${JSON.stringify(functionResult)}`)
                  } else {
                    functionResult = `Function ${name} not found.`
                    logger.warn(functionResult)
                  }
                } catch (err) {
                  functionResult = `Error executing function ${name}: ${err.message}`
                  logger.error(functionResult)
                }
              }

              return {
                platform: 'OpenAI API',
                round: toolRoundCount,
                name: resolvedName,
                args: toolArgsForForward,
                result: functionResult,
                toolCallId: toolCall.id
              }
            }
            const canParallel = pendingToolCalls.length > 1
              && pendingToolCalls.every(toolCall => PARALLEL_SAFE_TOOLS.has(resolveToolName(toolCall.function?.name || '', Object.keys(funcMap))))
            let executed
            if (canParallel) {
              executed = await mapWithConcurrency(pendingToolCalls, TOOL_PARALLEL_LIMIT, runToolCall)
            } else {
              executed = []
              for (const toolCall of pendingToolCalls) executed.push(await runToolCall(toolCall))
            }

            for (const record of executed) {
              toolForwardRecords.push({
                platform: record.platform,
                round: record.round,
                name: record.name,
                args: record.args,
                result: record.result
              })

              const toolMessageId = crypto.randomUUID()
              const modelResult = stringifyToolResult(limitToolResult(record.result, Config.toolResultMaxChars))
              toolMessages.push({
                id: toolMessageId,
                role: 'tool',
                text: modelResult,
                originalContent: modelResult,
                parentMessageId: previousMessageId,
                conversationId: msg.conversationId,
                toolCallId: record.toolCallId
              })
              previousMessageId = toolMessageId
            }

            sendToolCallForwardMsg(e, toolForwardRecords, 'OpenAI API工具调用与返回')

            option.parentMessageId = msg.id
            option.appendMessages = toolMessages
            if (userTurnId) {
              // 库里的用户消息已被 _stripImages 换成媒体占位；这里把「本轮原始内容」显式交给
              // 客户端，让工具轮请求仍能带上原图（只作用于请求，不改变存储内容）
              option.turnContent = { id: userTurnId, content: messageContent }
            }

            // 拿到工具结果后重置 tool_choice 参数，允许大模型输出自然语言回答，防止死循环无限调用工具
            if (option.completionParams && option.completionParams.tool_choice === "required") {
              delete option.completionParams.tool_choice
            }

            // 不然普通用户可能会被openai限速
            await common.sleep(300)

            // 将所有并行工具的结果一次性POST回给API，进入下一轮
            msg = await sendOpenAI(null, option)

            if (Config.debug)
              logger.info(JSON.stringify(msg, null, 2))
          }

          // 判断退出原因，如果是达到最大轮次强制退出的，打印警告
          if ((msg.functionCall || (msg.toolCalls && msg.toolCalls.length > 0)) && toolRoundCount >= maxToolRounds) {
            logger.warn(`工具调用已达最大轮次上限 ${maxToolRounds} 轮，强制终止工具循环`)
            // 清除残留的 tool_calls，防止返回含 tool_calls 但无对应 tool response 的消息破坏对话历史
            msg.functionCall = undefined
            msg.toolCalls = undefined
            // 同步更新 Redis 中已存储的消息副本，防止下一轮加载历史时仍携带 tool_calls
            upsertMessage(msg).catch(err => logger.warn('[chatgpt] 清理存储中的工具调用记录失败', err))
          }
        } catch (err) {
          // 溢出统一由 sendMessage 做「先裁后清」，这里只留非溢出的日志与上抛
          logger.error(err)
          throw err
        }
        if (toolRoundThinking) {
          msg.thinking_text = toolRoundThinking + (msg.thinking_text || '')
        }
        return msg
      } else {
        let msg
        try {
          let messageContent = quotedMedias.length
            ? buildOpenAIContent(prompt || '请描述这张图片', quotedMedias)
            : prompt;
          msg = await sendOpenAI(messageContent, option)
        } catch (err) {
          // 溢出统一由 sendMessage 做「先裁后清」，这里只留非溢出的日志与上抛
          logger.error(err)
          throw err
        }
        return msg
      }
    }
  }
}

/**
 * 同轮可并发的只读检索工具白名单：只返回数据，不发消息、不写存储、不改运行状态。
 * 其余工具（发图/发消息/写文件/工作代理/沙箱等）仍严格串行，避免副作用乱序或互相踩状态。
 */
const PARALLEL_SAFE_TOOLS = new Set([
  'web_search_by_gemini', 'web_search', 'opencode_websearch', 'search', 'serp',
  'tavily_search', 'tavily_website_extract', 'tavily_search_and_extract',
  'exa_webfetch', 'parallel_webfetch', 'baidu_AI_Search_Tool',
  'searchGroupTopics', 'weather', 'queryUserinfo',
  'recognize_media', 'imageCaption', 'view_forward_msg', 'getGroupNotice',
  'searchImage', 'searchImage_by_bing', 'searchImage_by_baidu', 'searchVideo', 'get_pixiv_images'
])
const TOOL_PARALLEL_LIMIT = 4

/** 有界并发映射：按输入顺序返回结果，单个任务抛错由调用方自己处理 */
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await fn(items[index], index)
    }
  }
  const size = Math.min(Math.max(1, limit), items.length)
  await Promise.all(Array.from({ length: size }, () => worker()))
  return results
}

/** 执行 Responses API 请求的本地工具，并转换成 function_call_output items。 */
async function executeResponsesToolCalls(core, e, toolCalls, funcMap, isAdmin, sender, round, toolGuard) {
  const toolForwardRecords = []
  const toolResults = []

  const runOne = async (toolCall) => {
    const name = toolCall.function?.name || ''
    let args
    try {
      args = JSON.parse(toolCall.function?.arguments || '{}')
    } catch {
      args = {}
    }

    logger.info(`[Chatgpt][Responses][工具调用][${name}]: ${JSON.stringify(args)}`)
    const resolvedName = resolveToolName(name, Object.keys(funcMap))
    if (resolvedName !== name) logger.info(`[Chatgpt][Responses][工具名修复] ${name} -> ${resolvedName}`)
    const toolArgsForForward = redactArgsForLog(resolvedName, args)
    let functionResult = ''
    const guard = toolGuard.check(resolvedName, args)
    if (guard.blocked) {
      functionResult = guard.message
      logger.warn(`[Chatgpt][Responses][工具熔断][${resolvedName}]: ${guard.message}`)
    } else {
      try {
        const entry = funcMap[resolvedName]
        if (entry) {
          let execArgs
          if (entry.tool?.isMcpTool) {
            execArgs = Object.assign({}, args)
          } else {
            if (!args.groupId) args.groupId = e.group_id + '' || e.sender.user_id + ''
            try {
              parseInt(args.groupId)
            } catch {
              args.groupId = e.group_id + '' || e.sender.user_id + ''
            }
            execArgs = mergeTrustedToolArgs(args, { isAdmin, sender })
          }
          functionResult = await entry.exec.bind(core)(execArgs, e)
          logger.info(`[Chatgpt][Responses][工具返回][${resolvedName}]: ${JSON.stringify(functionResult)}`)
        } else {
          functionResult = `Function ${name} not found.`
          logger.warn(functionResult)
        }
      } catch (err) {
        functionResult = `Error executing function ${name}: ${err.message}`
        logger.error(functionResult)
      }
    }

    return { resolvedName, toolArgsForForward, functionResult, callId: toolCall.callId || toolCall.id }
  }

  const canParallel = toolCalls.length > 1
    && toolCalls.every(toolCall => PARALLEL_SAFE_TOOLS.has(resolveToolName(toolCall.function?.name || '', Object.keys(funcMap))))
  const executed = []
  if (canParallel) {
    executed.push(...await mapWithConcurrency(toolCalls, TOOL_PARALLEL_LIMIT, runOne))
  } else {
    for (const toolCall of toolCalls) executed.push(await runOne(toolCall))
  }

  for (const record of executed) {
    toolForwardRecords.push({
      platform: 'OpenAI Responses API',
      round,
      name: record.resolvedName,
      args: record.toolArgsForForward,
      result: record.functionResult
    })
    toolResults.push({
      type: 'function_call_output',
      call_id: record.callId,
      output: stringifyToolResult(limitToolResult(record.functionResult, Config.toolResultMaxChars))
    })
  }

  sendToolCallForwardMsg(e, toolForwardRecords, 'OpenAI Responses API工具调用与返回')
  return toolResults
}

/**
 * 收集tools
 * @param e
 * @return {Promise<{systemAddition, funcMap: {}, promptAddition: string}>}
 */
async function collectTools(e) {
  /** 搜索/网络来源 总工具 */
  const serpToolMap = {
    'geminiSearchTool': GeminiSearchTool,
    'tavily_search': TavilyTool,
    'misaka_WebSearchTool': Misaka_WebSearchTool,
    'ikechan8370': SerpIkechan8370Tool, // 该工具使用的 url 不再提供服务
    'azure': azureSerpTool,
    'local_WebsiteTool': WebsiteTool,
    'tavily_WebsiteTool': TavilyExtractTool,
    'Weather_Tool': WeatherTool,
    'Send163_MusicTool': SendNetEaseMusicTool,
    'SendQQ_MusicTool': SendQQMusicTool,
    'BaiduAI_SearchTool': BaiduAISearchTool,
    'opencode_WebSearchTool': OpenCodeWebSearchTool,
    'exa_WebFetchTool': ExaWebFetchTool,
    'parallel_WebFetchTool': ParallelWebFetchTool,
    'GithubAPI': GithubAPITool,
  }
  /** 搜索/网络来源 */
  let serpTools = Object.entries(serpToolMap)
    .filter(([key]) => Config.serpSourceArr.includes(key))
    .map(([_, ToolClass]) => new ToolClass());

  /** 默认工具 */
  const defaultToolMap = {
    'SendPicture': SendPictureTool,
    'SendVideo': SendVideoTool,
    'QueryUserinfo': QueryUserinfoTool,
    'BlockUser': BlockUserTool,
  }
  let defaultTools = Object.entries(defaultToolMap)
    .filter(([key]) => Config.toolDefaultArr.includes(key))
    .map(([_, ToolClass]) => new ToolClass());

  /** 游戏查询工具 */
  const gameQueryToolMap = {
    'QueryStarRail': QueryStarRailTool,
    'QueryGenshin': QueryGenshinTool,
  }
  let gameQueryTools = Object.entries(gameQueryToolMap)
    .filter(([key]) => Config.toolGameQueryArr.includes(key))
    .map(([_, ToolClass]) => new ToolClass());

  /** 群管理工具 */
  const groupAdminToolMap = {
    'EditCard': EditCardTool,
    'Jinyan': JinyanTool,
    'KickOut': KickOutTool,
    'SetTitle': SetTitleTool,
    'HandleMsg': HandleMessageMsgTool,
    // 'GroupTodo': GroupTodoTool, // 群待办暂停注册：协议端（如 NapCat）暂未实现 get_group_todo_list，读取不可用；等支持后恢复注册，见 .scratch/group-notice-todo/napcat-group-todo.md
  }

  /** 图片/视频搜索工具（由搜索/网络来源配置控制） */
  const serpExtraToolMap = {
    'SerpImageTool_Baidu': SerpImageTool_by_baidu,
    'SerpImageTool_Bing': SerpImageTool_by_bing,
    'Bilibili_SearchVideoTool': BilibiliSearchVideoTool,
  }
  let serpExtraTools = Object.entries(serpExtraToolMap)
    .filter(([key]) => Config.serpSourceArr.includes(key))
    .map(([_, ToolClass]) => new ToolClass());

  /**
   * 本轮真正可用的工具集：按上下文（群聊/私聊、Bot 是否为群管）与配置过滤后组装。
   * 它既是广告给模型的 schema 来源，也是唯一的执行查找表——模型点名不在其中的工具时，
   * 四个 provider 分支都拒绝执行、不会进入工具内部（错误措辞各异：OpenAI 两分支与 Claude 回
   * `Function <name> not found.`，Gemini 回 `Function <name> doesn't exist`）。
   */
  let /** @type{AbstractTool[]} **/ tools = [
    new APTool(),
    ...defaultTools,
    ...gameQueryTools,
    ...serpExtraTools,
    ...serpTools,
  ]

  /** 服务器运维（仅主人）：总开关 + 主人身份 + 场景（群聊需放开）+ 智能模式全部满足才注册 */
  const opsActive = isServerOpsActive(Config, e)

  /** 可选工具 */
  const optionalTools = [
    { condition: !Config.disable_sendMessage_tool, ToolClass: SendMessageToSpecificGroupOrUserTool },
    { condition: !Config.disable_SendAvatarTool, ToolClass: SendAvatarTool },
    // 绘图工具与「仅主人可用」开关都在注册层拦一道：关掉开关时模型根本看不到这个工具
    { condition: Config.imageDrawEnable && (!Config.imageDrawOnlyMaster || e.isMaster), ToolClass: DrawImageTool },
    { condition: Config.switch_atOtherUserTool, ToolClass: AtOtherUserTool },
    { condition: Config.poke_userIDs, ToolClass: SendGroupPokeTool },
    { condition: Config.agent_MarkmapToolSwitch, ToolClass: GenerateMarkmapTool },
    { condition: Config.agent_SandboxSwitch, ToolClass: SandboxJSTool },
    { condition: Config.agent_LocalSandboxSwitch && (!Config.localSandboxMasterOnly || e.isMaster), ToolClass: LocalSandboxTool },
    { condition: Config.agent_RemoteSandboxSwitch && (!Config.remoteSandboxMasterOnly || e.isMaster), ToolClass: RemoteSandboxTool },
    { condition: Config.agent_VercelSandboxSwitch && (!Config.vercelSandboxMasterOnly || e.isMaster), ToolClass: VercelSandboxTool },
    { condition: Config.getPixivTool, ToolClass: GetPixivApiLoliconTool },
    { condition: Config.switch_EmojiTool, ToolClass: EmojiTool },
    // E6 表情池：仅显式开启自动收集时才注册，默认关闭时工具清单与缓存前缀不变
    { condition: Config.stickerAutoCollectEnabled === true, ToolClass: StickerSendTool },
    { condition: Config.enableMemory, ToolClass: MemoryTool },
    { condition: Config.enableMemory, ToolClass: UserProfileTool },
    { condition: Config.enableEmojiLikeTool, ToolClass: EmojiLikeTool },
    { condition: Config.mediaRecognitionGeminiTool, ToolClass: RecognitionResultsByGeminiTool },
    { condition: Config.viewForwardMsgTool, ToolClass: ViewForwardMsgTool },
    { condition: Config.ScheduleTask_Tool, ToolClass: ScheduleTaskTool },
    { condition: Config.TTSAudio_Tool, ToolClass: TTSAudioTool },
    /** 群公告是群内公开的只读信息：工具清单必须与场景无关，否则私聊↔群聊的缓存前缀
     *  从 tools 处就分叉（tools 排在 system 之前）。私聊调用由 resolveGroupToolContext
     *  返回「该工具只能在群聊中使用」，不会崩。 */
    { condition: Config.toolGroupAdminArr.includes('GroupNotice'), ToolClass: GetGroupNoticeTool },
    /**
     * G12 群观察笔记 / G14 群话题检索：默认关闭（条件为 false 时零注册，工具清单与缓存前缀不变）。
     * 两者都和群公告一样**不按 e.isGroup 分叉注册条件**：tools 排在 system 之前，私聊↔群聊的
     * tools 前缀一分叉整段缓存就失效；非群聊调用由工具内部的 resolveGroupToolContext 返回
     * 「该工具只能在群聊中使用」，与 GroupNoticeTool 同一惯例。
     */
    { condition: Config.groupNotesEnabled === true, ToolClass: GroupNoteTool },
    { condition: Config.groupTopicSearchEnabled === true, ToolClass: GroupTopicSearchTool },
    { condition: Config.generateMathRender_ToolSwitch, ToolClass: GenerateMathRenderTool },
    { condition: Config.generateHtml_ToolSwitch, ToolClass: GenerateHtmlTool },
    { condition: Config.generateGraphCalculator_ToolSwitch, ToolClass: GenerateGraphCalculatorTool },
    { condition: Config.anythingllm_enable, ToolClass: AnythingLLMQueryTool },
    { condition: Config.anythingllm_enable, ToolClass: AnythingLLMWorkspaceTool },
    /**
     * 指令地图：查询由地图开关控制，代执行是叠在它上面的第二道闸。
     * 没有地图时查询只回一句「还没拉取」，有地图时是唯一准确写法的来源；不联网、不执行。
     * 关掉地图开关就连查询一起收起来——半开着只会让模型拿到一份不再更新的清单。
     */
    { condition: syncEnabled(Config), ToolClass: CommandLookupTool },
    /**
     * 代执行：默认关，主人显式打开才给。`__commandMapNested` 是代执行派发出去的事件打上的标记，
     * 带着它的回合不再注册本工具——否则「让 AI 执行一条会唤起 AI 的指令」会自己套自己。
     */
    { condition: syncEnabled(Config) && delegateEnabled(Config) && !e?.__commandMapNested, ToolClass: CommandRunTool },
    // 工作代理（仅主人）：主 bot 只看到一个 work_agent 工具，真正的执行交给子代理；条件为 false 时不注册
    { condition: opsActive, ToolClass: WorkAgentTool },
  ];

  /**
   * G10 工具按需激活：`Config.toolActivationMode ?? 'off'`。
   * - `'off'`（默认）：与历史行为逐字节一致——不注册激活工具、不改 tools/system；
   * - `'on'`：常驻组（memory/ops）照旧注册，其余组要等会话内 `tool_activate` 激活后**下一轮**才注册；
   *   开关条件仍逐条生效，激活只能加回「本来条件为真」的工具（ops 仍仅主人+开关+场景）。
   * 激活状态只在内存（上限 500 会话 / TTL 30 分钟，最坏约 150 KB，见 utils/toolActivation.js）。
   */
  const activationMode = Config.toolActivationMode ?? 'off'
  const activatedGroups = activationMode === 'on'
    ? new Set(toolActivation.active(toolActivationKey(e)))
    : null
  optionalTools.forEach(({ condition, ToolClass }) => {
    if (!condition) return
    if (activatedGroups && !isAlwaysOnTool(ToolClass.name) && !activatedGroups.has(groupOfTool(ToolClass.name))) return
    tools.push(new ToolClass())
  });
  // 激活入口本身必须始终在场，否则第一次就没法解锁任何组
  if (activatedGroups) {
    const activateTool = new ToolActivateTool()
    tools.push(activateTool)
  }


  if (Config.enableDefaultMessageTriggerTool) {
    const defaultMessageTool = new DefaultMessageTriggerTool(e)
    if (defaultMessageTool.allowedKeywords.size > 0) {
      tools.push(defaultMessageTool)
    }
  }

  // 加载已启用的通用 MCP 工具
  if (Config.enableMcp) {
    try {
      const mcpTools = McpManager.getTools()
      mcpTools.forEach(mcpTool => {
        tools.push(mcpTool)
      })
    } catch (err) {
      logger.error(`[Chatgpt][mcp] 加载 MCP 工具到对话失败: ${err.message}`)
    }
  }

  let systemAddition = '' // 稳定段：插件清单，同一份地图下内容不变
  let systemDynamic = '' // 动态段：每条消息都变的 message_id，只能排在稳定段之后
  if (e.isGroup) {
    let botInfo = await e.bot?.pickMember?.(e.group_id, getUin(e)) || await e.bot?.getGroupMemberInfo?.(e.group_id, getUin(e))
    if (['admin', 'owner'].includes(botInfo.role)) {
      /** 当Bot是管理员才给这些工具（不用担心误伤，普通群成员只能对自己禁言>_<） */
      const allowedAdminKeys = ['EditCard', 'Jinyan', 'SetTitle']
      /** 当Bot是管理员+当用户是管理员才给这些工具 */
      const masterOnlyKeys = ['KickOut', 'HandleMsg'] // 'GroupTodo'（群待办）暂停注册期间一并移除，恢复时加回
      Object.entries(groupAdminToolMap)
        .filter(([key]) => Config.toolGroupAdminArr.includes(key))
        .filter(([key]) => {
          if (masterOnlyKeys.includes(key)) {
            return e.isMaster || ['admin', 'owner'].includes(e.sender.role)
          }
          return allowedAdminKeys.includes(key)
        })
        .forEach(([_, ToolClass]) => tools.push(new ToolClass()))
      // 用于撤回和加精的id
      if (e.source?.seq) {
        let source = (await e.group.getChatHistory(e.source?.seq, 1)).pop()
        systemDynamic += `\nthe last message is replying to ${source.message_id}"\n`
      } else {
        systemDynamic += `\nthe last message id is ${e.message_id}. `
      }
    }
  }

  let promptAddition = ''
  // let img = await parseSourceImg(e)
  if (e.img?.length > 0) {
    // tools.push(new ImageCaptionTool())
    // tools.push(new ProcessPictureTool())

    // 检查 e.img 的大小，如果太大可能是 base64 那么就不附加上了
    const isImgUrlValid = Array.isArray(e?.img) && !e.img.some(item => typeof item === 'string' && item.length > 1000);
    if (isImgUrlValid) {
      promptAddition += `\nthe url of the picture(s) above: ${e.img.join(', ')}`;
    }
  }

  /**
   * 本机插件清单进系统提示词，只到「插件 + 一句话 + 条数」这一级——固定成本跟插件数量走，
   * 不跟指令总数走。没有地图时 addon 是空串，静默降级，不是错误；此时也不必去读状态文件。
   */
  if (syncEnabled(Config)) {
    const { entries } = loadEntries()
    if (entries.length) {
      systemAddition += buildPromptAddon({
        entries,
        // 嵌套回合没注册代执行工具，提示词就不能叫模型去用它
        delegated: delegateEnabled(Config) && !e?.__commandMapNested,
        missing: readMapState().missing
      })
    }
  }

  /**
   * 工作代理：主 bot 稳定段只追加固定的转交说明（逐字节不变，不随模式/目录变化）；
   * 运行模式已固定全权、模式与工作目录由工作代理自己掌握，主 bot 不再需要动态行。
   */
  if (opsActive) {
    systemAddition += `\n\n${WORK_AGENT_MAIN_PROMPT}`
  }

  /**
   * G10：可按需激活的工具组目录。目录只跟配置/场景走，放稳定段；本轮已激活的组每会话不同，
   * 只能进 systemDynamic（排在稳定段之后），否则会把缓存前缀从 tools 之后整段打断。
   */
  if (activatedGroups) {
    const available = catalogOf(
      optionalTools.filter(({ condition }) => condition).map(({ ToolClass }) => ToolClass.name)
    )
    if (available.length) {
      const catalogText = `\n\n可按需激活的工具组：${available.map(group => `${group} — ${GROUP_LABELS[group]}`).join('；')}。需要时调用 tool_activate（参数 group），激活后从下一轮起可用。`
      systemAddition += catalogText
      const active = available.filter(group => activatedGroups.has(group))
      systemDynamic += `\n已激活工具组：${active.length ? active.join('、') : '无'}`
    }
  }

  const buildFuncMap = (toolArray) => {
    return Object.fromEntries(
      toolArray.map(tool => [
        tool.name,
        { exec: tool.func, function: tool.function(), tool }
      ])
    )
  }

  return {
    funcMap: buildFuncMap(tools),
    systemAddition,
    systemDynamic,
    promptAddition
  }
}

export default new Core()
