import { resolveProvider, providerConfig } from '../utils/providers.js'
import { conversationKeyFor, conversationKeyOf, conversationScope, conversationScanPattern } from '../utils/conversationKey.js'
import { clearScopeHistory, loadConversation, migrateAllScopes } from '../utils/conversationMigration.js'
import { connectionVersion, findProvider } from '../utils/providerProfiles.js'
import { trimConversation } from '../utils/providerFallback.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import plugin from '../../../lib/plugins/plugin.js'
import common from '../../../lib/common/common.js'
import _ from 'lodash'
import { Config } from '../utils/config.js'
import AzureTTS from '../utils/tts/microsoft-azure.js'
import {
  completeJSON,
  formatDate,
  formatDate2,
  generateAudio,
  getDefaultReplySetting,
  getImageOcrText,
  parseSourceImg,
  getUin,
  getUserReplySetting,
  isImage,
  makeForwardMsg,
  randomString,
  renderUrl
} from '../utils/common.js'

import fetch from 'node-fetch'
import { getConversations } from '../utils/conversation.js'
import { convertSpeaker, speakers } from '../utils/tts.js'
import { convertFacesAndCQCode } from '../utils/face.js'
import { ConversationManager, originalValues } from '../model/conversation.js'
import { getProxy } from '../utils/proxy.js'
import { generateSuggestedResponse } from '../utils/chat.js'
import Core from '../model/core.js'
import { collectProcessors } from '../utils/postprocessors/BasicProcessor.js'
import {
  hidePrivacyInfo,
  removeCQCode,
} from '../utils/paimonFuction.js'
import { INNER_OS_BEGIN, INNER_OS_END } from '../utils/innerOs.js'
import ChatCooldown from '../utils/chatCooldown.js'
import { acquireScopeLock, releaseScopeLock } from '../utils/scopeLock.js'
import { groupReply } from '../utils/groupReply.js'
import { avatarReply } from '../utils/avatarReply.js'
import { expandQuotedForwards } from '../utils/forwardMessage.js'
import { isBotReplyAllowed } from '../utils/botReplyWhitelist.js'
import { pickSessionProfile, sessionProfile, allowFallbackFor } from '../utils/sessionProvider.js'
import {
  extractEmotionTag,
  formatEmotionStateKey,
  loadEmotionState,
  saveEmotionState,
  buildAmbianceLine,
} from '../utils/emotionState.js'
import { detectUserEmotion, formatUserEmotionHint } from '../utils/userEmotion.js'
import { planGroupDelays } from '../utils/replyPacing.js'
import {
  needsHistorySummary,
  summarizeMessages,
  selectMessagesToSummarize,
  formatSummaryBlock,
  DEFAULT_HISTORY_SUMMARY_MAX_CHARS,
} from '../utils/historySummary.js'
import { getGroupJargon, saveGroupJargon, learnGroupJargon, formatJargonBlock } from '../utils/groupJargon.js'
import { getGroupStyle, saveGroupStyle, loadGroupStyles, formatGroupStyleBlock } from '../utils/groupStyleRuntime.js'
import { normalizeBotAliases, isCalledByName, shouldStrictBlockReply } from '../utils/groupTrigger.js'
import { createMessageDebouncer } from '../utils/messageDebouncer.js'
import { createScopeQueue, mergeQueuedMessages } from '../utils/scopeQueue.js'
import { createConcurrencyLimiter, normalizeMaxConcurrent } from '../utils/concurrencyLimiter.js'

let version = Config.version

/* ================= Batch 2（P1-A）接线辅助：动态块与后台任务 ================= */

/** M4：从会话历史取最近 2 轮（≤4 条）纯文本 user/assistant，各截 ≤200 字，总长 ≤800 字 */
function buildRecentDialogue(messages) {
  const list = Array.isArray(messages) ? messages : []
  const picked = []
  for (let i = list.length - 1; i >= 0 && picked.length < 4; i--) {
    const message = list[i]
    if (!message || (message.role !== 'user' && message.role !== 'assistant')) continue
    if (typeof message.content !== 'string') continue
    const text = message.content.trim()
    if (!text) continue
    picked.push(`${message.role === 'user' ? '用户' : '助手'}: ${text.slice(0, 200)}`)
  }
  if (picked.length === 0) return ''
  const joined = picked.reverse().join('\n')
  return joined.length > 800 ? joined.slice(-800) : joined
}

/** 子任务 LLM 调用器：provider 口径与记忆召回一致（空/current/all 跟随全局，其余为提供商条目 ID） */
async function createSubLlmInvoker(providerRaw) {
  const provider = typeof providerRaw === 'string' && providerRaw && providerRaw !== 'current' && providerRaw !== 'all'
    ? providerRaw
    : undefined
  const { SubLLM } = await import('../model/SubLLM.js')
  const client = new SubLLM({ provider, temperature: 0, timeoutMs: 60000 })
  return (prompt, opts = {}) => client.chat(prompt, opts)
}

/** Redis 键值适配器：满足 groupJargon / groupStyleRuntime 需要的 { get, set, expire } */
function redisKvStore() {
  const client = globalThis.redis
  if (!client) return undefined
  return {
    get: key => client.get(key),
    set: (key, value) => client.set(key, value),
    expire: typeof client.expire === 'function' ? (key, seconds) => client.expire(key, seconds) : undefined,
  }
}

/* M10 群黑话学习计数与防重入（内存 Set 上限 200，完成即删；不阻塞主对话） */
const JARGON_COUNTER_PREFIX = 'CHATGPT:JARGON_COUNT:'
const JARGON_COUNTER_TTL_SECONDS = 7 * 24 * 3600
const JARGON_LEARNING_MAX_INFLIGHT = 200
const JARGON_LEARN_WINDOW_SECONDS = 6 * 3600
const jargonLearningInFlight = new Set()

/** 后台学习某群黑话：有界读取最近 ≤60 条原文（先取倒序 id/行，再按 id 取正文），LLM 提炼后写回（失败由调用方 warn） */
async function learnGroupJargonForGroup(groupId, config) {
  const store = redisKvStore()
  const existing = await getGroupJargon(store, groupId)
  const nowSec = Math.floor(Date.now() / 1000)
  const sinceSec = nowSec - JARGON_LEARN_WINDOW_SECONDS
  const { MemoryStore } = await import('../utils/memory/store.js')
  // 有界：ZREVRANGEBYSCORE ... LIMIT 0 60（文件后端为 readRecent 60 条），不加载整个 6 小时窗口
  const { rows } = await new MemoryStore().getRecentRawMessagesPage(groupId, nowSec, 0, 60)
  const recent = (Array.isArray(rows) ? rows : [])
    .filter(row => row && !row.isCommand && row.text && (Number(row.time) || 0) >= sinceSec)
    .sort((a, b) => (Number(a.time) || 0) - (Number(b.time) || 0))
    .slice(-60)
  if (recent.length === 0) return
  const llm = await createSubLlmInvoker(config.memoryRecallProvider)
  const learned = await learnGroupJargon({ rows: recent, existing, llm, groupId })
  if (learned && learned.length > 0) await saveGroupJargon(store, groupId, learned)
}

/** 每次群消息计数 +1（Redis 带 7 天 TTL）；达到阈值清零并在后台触发一次学习 */
async function countGroupJargonMessage(groupId, config) {
  const client = globalThis.redis
  if (!client || typeof client.get !== 'function' || typeof client.set !== 'function') return
  const key = `${JARGON_COUNTER_PREFIX}${groupId}`
  const rawInterval = Number(config.groupJargonLearnIntervalMessages ?? 100)
  const interval = Number.isFinite(rawInterval) && rawInterval > 0 ? Math.trunc(rawInterval) : 100
  const count = (Number(await client.get(key)) || 0) + 1
  if (count < interval) {
    await client.set(key, String(count), { EX: JARGON_COUNTER_TTL_SECONDS })
    return
  }
  await client.set(key, '0', { EX: JARGON_COUNTER_TTL_SECONDS })
  if (jargonLearningInFlight.has(groupId) || jargonLearningInFlight.size >= JARGON_LEARNING_MAX_INFLIGHT) return
  jargonLearningInFlight.add(groupId)
  Promise.resolve()
    .then(() => learnGroupJargonForGroup(groupId, config))
    .catch(err => logger?.warn?.(`[Chatgpt][jargon] 群 ${groupId} 黑话学习失败：${err?.message || err}`))
    .finally(() => jargonLearningInFlight.delete(groupId))
}

/* 同一事件只计一次（同一消息可能先后进入 chatgpt 与第一人称呼叫规则）；WeakSet 随事件 GC */
const jargonCountedEvents = new WeakSet()

/** M10 消息计数入口：群聊开启黑话学习时对每个群友消息 +1，不阻塞消息处理 */
function observeGroupJargonMessage(e) {
  if (Config.groupJargonEnabled !== true || !e?.isGroup || typeof e !== 'object') return
  if (jargonCountedEvents.has(e)) return
  jargonCountedEvents.add(e)
  const groupId = String(e.group_id ?? e.group?.group_id ?? '')
  if (!groupId) return
  countGroupJargonMessage(groupId, Config).catch(err => {
    logger?.warn?.(`[Chatgpt][jargon] 群 ${groupId} 黑话计数失败：${err?.message || err}`)
  })
}

/* E6 表情池自动收集：同一事件只触发一次（WeakSet 随事件 GC，无常驻增长） */
const stickerCollectedEvents = new WeakSet()

function hasStickerImageEvent(e) {
  if (!e || typeof e !== 'object') return false
  if (Array.isArray(e.img)) {
    if (e.img.length > 0) return true
  } else if (typeof e.img === 'string' && e.img.trim()) {
    return true
  }
  const message = e.message
  if (Array.isArray(message)) return message.some(seg => seg && seg.type === 'image')
  return typeof message === 'string' && message.includes('[CQ:image')
}

/**
 * 收到群图片消息时后台收集到表情池：不阻塞本轮、失败 warn。
 * 视觉模型打标当前未接入（不注入 llm），图片按文件名/目录情绪归类；高资源 VLM 保持关闭语义。
 */
function scheduleStickerCollect(e) {
  if (!e || stickerCollectedEvents.has(e) || !hasStickerImageEvent(e)) return
  stickerCollectedEvents.add(e)
  Promise.resolve()
    .then(() => import('../utils/stickerLibrary.js'))
    .then(({ collectStickerFromEvent }) => collectStickerFromEvent(e))
    .then(result => {
      if (result && result.added === false && result.error) {
        logger?.warn?.(`[Chatgpt][sticker] 表情收集跳过：${String(result.error).slice(0, 120)}`)
      }
    })
    .catch(err => logger?.warn?.(`[Chatgpt][sticker] 表情收集失败：${err?.message || err}`))
}

/**
 * E6 收集入口：每条群消息（含被直接呼叫与被动观察路径）都调用，不依赖 Bot 是否回复。
 * 仅在开关开启、群聊且消息含图时触发；WeakSet 保证同一事件只收集一次。
 */
function observeStickerCollect(e) {
  if (Config.stickerAutoCollectEnabled !== true || !e?.isGroup || typeof e !== 'object') return
  if (!hasStickerImageEvent(e)) return
  scheduleStickerCollect(e)
}

/* ================= Batch 4（P2）接线辅助：语音转写（E9）与动态块上限 ================= */

/** M12 关系画像：每轮最多读取的 user 事实条数（模块内部再按 8 条提取） */
const RELATIONSHIP_MAX_FACTS = 20

/** E9：本地语音文件只允许位于系统临时目录或 data/chatgpt 下（与表情池本地来源同一边界，防任意文件读取） */
function sttAllowedLocalRoots() {
  return [os.tmpdir(), path.join(process.cwd(), 'data', 'chatgpt')].map(dir => path.resolve(dir))
}

/** E9：本地语音文件扩展名白名单（realpath 之后校验，避免 .json/.ndjson 等任意文件被送进转写接口） */
const STT_AUDIO_EXTENSIONS = new Set([
  '.amr', '.silk', '.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac', '.opus', '.webm',
])

function sttPathInside(root, target) {
  const rel = path.relative(root, target)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

/** 事件里是否带语音段（record / voice / audio）；纯形式判断，不加载 STT 模块 */
function hasAudioSegment(e) {
  const isAudio = type => ['record', 'voice', 'audio'].includes(String(type ?? '').toLowerCase())
  if (Array.isArray(e?.message)) return e.message.some(segment => segment && isAudio(segment.type))
  if (e?.message && typeof e.message === 'object' && isAudio(e.message.type)) return true
  const raw = typeof e?.raw_message === 'string' ? e.raw_message : typeof e?.message === 'string' ? e.message : ''
  return /\[CQ:(?:record|voice|audio)[,\]]/i.test(raw)
}

/**
 * E9：语音转写是否真正可用（开关 + 服务地址 + 密钥都齐，与 speechToText.isSttEnabled 同口径）。
 * 只用于入口放行判断，避免「开了开关却没配服务」时把空正文的语音消息送进模型；不 import STT 模块。
 */
function voiceSttActive() {
  return Config.sttEnabled === true &&
    Boolean(String(Config.sttBaseUrl || '').trim()) &&
    Boolean(String(Config.sttApiKey || '').trim())
}

/** 从语音来源里取一个带后缀的短文件名给转写接口（不暴露完整路径） */
function sttFilenameOf(source) {
  const clean = String(source ?? '').split(/[?#]/)[0]
  const base = path.basename(clean)
  return /^[\w.-]{1,64}$/.test(base) && path.extname(base) ? base : 'audio.amr'
}

/**
 * 读取本地语音文件（≤ maxBytes）：本地路径只允许落在 os.tmpdir() / data/chatgpt 下，
 * 解析符号链接真实路径后复核边界与音频扩展名白名单；
 * 越界/非音频/不存在/超限一律返回 null（调用方只 debug，不阻断对话）。
 */
async function readLocalAudioForStt(source, maxBytes) {
  let raw = String(source ?? '').trim()
  if (!raw) return null
  if (/^file:\/\//i.test(raw)) {
    try { raw = fileURLToPath(raw) } catch { return null }
  }
  const resolved = path.resolve(raw)
  const allowed = target => sttAllowedLocalRoots().some(root => {
    if (sttPathInside(root, target)) return true
    try { return sttPathInside(fs.realpathSync(root), target) } catch { return false }
  })
  if (!allowed(resolved)) return null
  const real = await fs.promises.realpath(resolved).catch(() => '')
  if (!real || !allowed(real)) return null
  const ext = path.extname(real).toLowerCase()
  if (!STT_AUDIO_EXTENSIONS.has(ext)) {
    logger.debug(`[Chatgpt][STT] 本地语音扩展名不在白名单，本轮跳过：${ext || '(无扩展名)'}`)
    return null
  }
  const stat = await fs.promises.stat(real).catch(() => null)
  if (!stat?.isFile() || stat.size <= 0 || stat.size > maxBytes) return null
  return await fs.promises.readFile(real).catch(() => null)
}

/**
 * E9 语音转写（默认关闭）：开关开启且事件含语音段时调用外部 ASR，成功返回转写文本，否则空串。
 * - `cfg.sttEnabled !== true`（默认）时零 import 零调用；
 * - 仅 http(s) 交给模块的 transcribeEventAudio（模块内受超时/大小约束），本地路径走上面的安全边界；
 * - 任何失败/超时只记 debug，不抛、不阻断对话；不缓存音频、不落盘。
 */
async function transcribeVoiceInput(e, cfg) {
  if (cfg?.sttEnabled !== true) return ''
  try {
    const stt = await import('../utils/speechToText.js')
    if (!stt.isSttEnabled(cfg)) return ''
    const source = stt.extractAudioUrlFromEvent(e)
    if (!source) return ''
    const maxBytes = stt.getSttConfig(cfg).maxBytes
    let result
    if (/^https?:\/\//i.test(source)) {
      result = await stt.transcribeEventAudio(e, { cfg, filename: sttFilenameOf(source) })
    } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source) && !/^file:\/\//i.test(source)) {
      logger.debug('[Chatgpt][STT] 不支持的语音来源协议，本轮跳过')
      return ''
    } else {
      const buffer = await readLocalAudioForStt(source, maxBytes)
      if (!buffer) {
        logger.debug('[Chatgpt][STT] 本地语音不可用或超出大小/目录限制，本轮跳过')
        return ''
      }
      result = await stt.transcribeAudio(buffer, { cfg, filename: sttFilenameOf(source) })
    }
    if (!result || result.error || !result.text) {
      if (result?.error) logger.debug(`[Chatgpt][STT] 语音转写失败，本轮跳过：${result.error}`)
      return ''
    }
    logger.info(`[Chatgpt][STT] 语音消息转写成功（${result.text.length} 字）`)
    return result.text
  } catch (err) {
    logger.debug(`[Chatgpt][STT] 语音转写异常，本轮跳过：${err?.message || err}`)
    return ''
  }
}

/* M5 增量提炼调度：单个全局 unref 定时器，仅开关为真时调用 dailyConsolidation，禁止每群定时器 */
const INCREMENTAL_SCHEDULE_INTERVAL_MS = 10 * 60 * 1000
let incrementalSchedulerStarted = false

function startIncrementalScheduler() {
  if (incrementalSchedulerStarted) return
  incrementalSchedulerStarted = true
  const timer = setInterval(() => {
    if (Config.enableMemory !== true || Config.memoryIncrementalExtractEnabled !== true) return
    import('../utils/memory/dailyTask.js')
      .then(({ dailyConsolidation }) => dailyConsolidation.runIncrementalWindow({ now: Date.now() }))
      .then(result => {
        if (result && !result.skipped && (result.processed || 0) > 0) {
          logger?.info?.(`[MemoryV2] 增量提炼窗口完成：处理 ${result.processed} 条原文`)
        }
      })
      .catch(err => logger?.warn?.(`[MemoryV2] 增量提炼调度失败：${err?.message || err}`))
  }, INCREMENTAL_SCHEDULE_INTERVAL_MS)
  if (typeof timer?.unref === 'function') timer.unref()
}

startIncrementalScheduler()

/**
 * 正常回复抢不到 scope 锁时最多等这么久。
 *
 * 为什么是「短等」而不是「立刻放弃」：另一轮通常几秒内就跑完，等一小会儿远好过丢掉
 * 用户这句话；而锁被崩溃进程占着时要等 TTL 到期，死等会把消息链挂住——所以上限 1 秒，
 * 等不到就跳过本轮，由用户重发。
 */
const SCOPE_LOCK_WAIT_MS = 1000

/* 全局并发名额：不同会话可以同时请求模型，但总量受 chatMaxConcurrentRequests 限制（默认 4）。
 * 2 核 2G 下 4 路并发（单次 2–18 秒）约 13–40 轮/分钟，足够家用且不会把内存/上游打爆。 */
let chatConcurrencyLimiter = null

function getChatConcurrencyLimiter() {
  const max = normalizeMaxConcurrent(Config?.chatMaxConcurrentRequests, 4)
  if (!chatConcurrencyLimiter) {
    chatConcurrencyLimiter = createConcurrencyLimiter({ maxConcurrent: max, maxQueue: 64 })
  } else {
    chatConcurrencyLimiter.setLimit(max)
  }
  return chatConcurrencyLimiter
}

function chatConcurrencyWaitMs() {
  const n = Number(Config?.chatConcurrencyWaitMs)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 30000
}

let proxy = getProxy()
const isTrss = Array.isArray(Bot.uin)
const sleep_zz = (delay) => new Promise((resolve) => setTimeout(resolve, delay))

import {
  recognitionResultsByGemini,
  convertSentenceToArray,
  extractCharacterName,
  splitString_Enter,
} from '../utils/paimonFuction.js'
import { processCQMessage } from '../utils/cqCode.js'

/**
 * 「没得到回答」（模型报错或拒绝回答）的提示在群聊里延时撤回的秒数。
 * 拒绝回答和报错对用户是同一件事，共用同一个秒数，避免两条路径各留一套口径。
 */
const FAILED_REPLY_RECALL_SECONDS = 60

/**
 * 失败提示的撤回沿用 is_recallMsg 开关，不新增配置项。
 * 私聊返回 0：撤回后对话窗口什么都不剩，用户反而看不出发生过什么；群聊有旁观者才需要清理噪音。
 */
function failedReplyRecallSeconds(config, e) {
  return config.is_recallMsg && e.isGroup ? FAILED_REPLY_RECALL_SECONDS : 0
}

/**
 * 这条消息是否在呼叫 bot（第一人称呼叫）。
 *
 * 判定必须发生在运行期：框架只在插件加载时把 `reg` 编译成 RegExp 一次，早先直接拿
 * `Config.tts_First_person` 当正则，名字在运行期被 `#gpt语音换源` 改掉之后规则仍锁着旧名字，
 * 喊新名字不会有任何反应；名字里带 `(`、`[` 时还会在加载期抛错。现在规则退化成全量匹配，
 * 由这里逐条消息比对配置里的当前名字。
 *
 * @param {object} e 消息事件
 * @param {string} name 当前配置的第一人称名字
 * @returns {boolean}
 */
export const isFirstPersonCall = (e, name) => {
  const rawAliases = Config.groupTriggerAliases
  const configAliases = normalizeBotAliases({ aliases: rawAliases })
  // G6 群触发收紧（默认关）：@了别人且没叫 bot 名字/别名时不触发
  if (Config.groupStrictTrigger === true &&
    shouldStrictBlockReply(e, { botName: name, aliases: rawAliases, strict: true })) {
    return false
  }
  const selfId = String(e?.self_id || e?.bot?.uin || '')
  // @ 了就当作呼叫：框架不把 at 段写进 e.msg，只 @ 不打字时 e.msg 是空的，靠文字匹配永远不成立
  if (e?.atme || e?.atBot || (selfId && String(e?.at || '') === selfId)) return true
  const trimmed = String(name ?? '').trim()
  // 别名表非空时按别名表（含主名）匹配，忽略大小写；为空时保持原来的主名 includes 语义
  if (configAliases.length > 0) {
    return isCalledByName(String(e?.msg || ''), normalizeBotAliases({ botName: name, aliases: rawAliases }))
  }
  // 名字为空时不做文字匹配：includes('') 恒真，会把所有消息都当成呼叫吃掉
  if (!trimmed) return false
  return String(e?.msg || '').includes(trimmed)
}

/* ================= Batch 3（P1-B）接线辅助：G8 防抖 / G9 忙时排队 ================= */

/** 复制事件并按需覆盖字段（兼容 TRSS 不可枚举属性），额外标记写成非枚举 */
function cloneEventWith(e, overrides = {}, markers = {}) {
  const clone = Object.create(
    Object.getPrototypeOf(e) || Object.prototype,
    { ...Object.getOwnPropertyDescriptors(e), ...Object.getOwnPropertyDescriptors(overrides) }
  )
  for (const [key, value] of Object.entries(markers)) {
    Object.defineProperty(clone, key, { value, enumerable: false, configurable: true })
  }
  return clone
}

/**
 * G8：把一批群消息正文拼成一条（每条 ≤400 字，总 ≤1000 字）
 *
 * @param {string[]} texts
 * @param {{ perMessageMax?: number, totalMax?: number }} [options]
 * @returns {string}
 */
export const mergeDebouncedTexts = (texts, { perMessageMax = 400, totalMax = 1000 } = {}) => {
  const parts = []
  for (const raw of Array.isArray(texts) ? texts : []) {
    const text = String(raw ?? '').trim()
    if (!text) continue
    parts.push(text.length > perMessageMax ? text.slice(0, perMessageMax) : text)
  }
  if (parts.length === 0) return ''
  const joined = parts.join('\n')
  return joined.length > totalMax ? joined.slice(0, totalMax) : joined
}

/** 事件是否 @ 了 bot 本人（@bot 与私聊不参与 G8 合并，必须立即处理） */
function isAtBotEvent(e) {
  const selfId = String(e?.self_id || e?.bot?.uin || '')
  if (e?.atme || e?.atBot) return true
  if (selfId && String(e?.at ?? '') === selfId) return true
  if (selfId && Array.isArray(e?.message)) {
    for (const seg of e.message) {
      if (seg?.type !== 'at') continue
      const id = String(seg.qq ?? seg.id ?? seg.user_id ?? seg.uin ?? '')
      if (id === selfId) return true
    }
  }
  if (selfId && typeof e?.raw_message === 'string' && e.raw_message.includes('[CQ:at')) {
    for (const match of e.raw_message.matchAll(/\[CQ:at,qq=([^,\]\s]+)/gi)) {
      if (String(match[1] ?? '').trim() === selfId) return true
    }
  }
  return false
}

/** 当前消息是否应进入 G8 群聊防抖缓冲（仅群聊、非命令、非 @bot、开关开启） */
function shouldDebounceGroupMessage(e) {
  if (!e || typeof e !== 'object') return false
  if (Config.messageDebounceMs == null || !(Number(Config.messageDebounceMs) > 0)) return false
  if (!e.isGroup) return false
  if (!(e.group_id ?? e.group?.group_id)) return false
  if (e.__groupDebounced === true) return false
  const msg = String(e.msg ?? '')
  if (!msg.trim() || msg.trimStart().startsWith('#')) return false
  if (e.cmd) return false
  if (isAtBotEvent(e)) return false
  return true
}

/* G8 去抖器单例：按 group+user 合并，≤200 key，定时器 unref；关闭时完全不创建 */
let firstPersonDebouncer = null
let firstPersonDebouncerMs = 0

function getFirstPersonDebouncer() {
  const ms = Math.floor(Number(Config.messageDebounceMs) || 0)
  if (!(ms > 0)) return null
  if (!firstPersonDebouncer || firstPersonDebouncerMs !== ms) {
    if (firstPersonDebouncer) firstPersonDebouncer.flushAll()
    firstPersonDebouncerMs = ms
    firstPersonDebouncer = createMessageDebouncer({
      debounceMs: Math.min(ms, 2000),
      maxWaitMs: 2500,
      maxBatchMessages: 5,
      maxKeys: 200,
      onFlush: (key, items) => dispatchDebouncedFirstPerson(key, items),
    })
  }
  return firstPersonDebouncer
}

/** 防抖窗口到期：保留最后一条事件为主事件，正文合并后回到正常第一人称入口处理 */
function dispatchDebouncedFirstPerson(key, items) {
  if (!Array.isArray(items) || items.length === 0) return
  const last = items[items.length - 1]
  const chat = last?.chat
  const primary = last?.e
  if (!chat || !primary) return
  const mergedText = mergeDebouncedTexts(items.map(item => item?.e?.msg))
  if (!mergedText) return
  const mergedEvent = cloneEventWith(primary, { msg: mergedText, raw_message: mergedText }, { __groupDebounced: true })
  Promise.resolve()
    .then(() => chat.chatgpt_for_firstperson_call(mergedEvent, { automatic: false, fromDebounce: true }))
    .catch(err => logger?.warn?.(`[Chatgpt][G8] 防抖合并消息处理失败 (key=${key})：${err?.message || err}`))
}

/* G9 忙时排队单例：纯内存有界队列（每 scope 5 条 / TTL 60s / 200 scope），关闭时完全不创建 */
let busyScopeQueue = null

function getBusyScopeQueue() {
  if (!busyScopeQueue) busyScopeQueue = createScopeQueue()
  return busyScopeQueue
}

/**
 * G9：把抢不到会话锁的本轮用户消息入队（纯内存、有界）
 *
 * @param {string} scope
 * @param {object} e
 * @param {string} prompt
 */
function enqueueBusyMessage(scope, e, prompt, { at } = {}) {
  const text = String(prompt ?? e?.msg ?? '').trim()
  if (!text) return { accepted: false, dropped: false }
  const payload = {
    text,
    userId: e?.user_id ?? e?.sender?.user_id ?? '',
    nickname: e?.sender?.card || e?.sender?.nickname || '',
    messageId: e?.message_id,
    // 以消息到达时事件自身的权威判定为准；合并时要求「全部为主人」才保留，避免非主人消息搭车提权
    isMaster: e?.isMaster === true,
  }
  if (Number.isFinite(Number(at))) payload.at = Number(at)
  return getBusyScopeQueue().enqueue(scope, payload)
}

/**
 * G9：排队消息重放时锁又被别人拿走，不能把已经 drain 出来的消息丢掉。
 * 优先按原始条目（保留正文/用户/到达时间）逐条放回队列；没有原始条目时退回按事件重建。
 * 到达时间沿用原值，让条目仍受 TTL 自然淘汰，不会因为重试无限续命。
 */
function requeueQueuedMessages(scope, items, e, prompt, at) {
  if (!Array.isArray(items) || items.length === 0) {
    return enqueueBusyMessage(scope, e, prompt, { at })
  }
  const queue = getBusyScopeQueue()
  let accepted = false
  let dropped = false
  for (const item of items) {
    const result = queue.enqueue(scope, {
      text: item?.text,
      userId: item?.userId,
      nickname: item?.nickname,
      at: item?.at,
      messageId: item?.messageId,
      isMaster: item?.isMaster,
    })
    accepted = accepted || result.accepted === true
    dropped = dropped || result.dropped === true
  }
  return { accepted, dropped }
}

/**
 * G9：用原事件字段构造排队后的新用户消息事件（替换正文、清理旧引用/媒体残留、标记 fromQueue 防重复排队）
 *
 * @param {object} e 原事件（模板）
 * @param {string} mergedText 合并后的正文
 * @param {{ userId?: string, nickname?: string, messageId?: string, isMaster?: boolean }} [lastUser] 最后一条排队消息的身份
 * @returns {object}
 */
export const buildQueuedEvent = (e, mergedText, lastUser = {}) => {
  const text = String(mergedText ?? '').trim()
  const messageId = lastUser?.messageId == null || String(lastUser.messageId) === ''
    ? undefined
    : String(lastUser.messageId)
  const overrides = {
    msg: text,
    raw_message: text,
    message: [],
    message_id: messageId,
    reply_id: undefined,
    source: undefined,
    sourceMsg: undefined,
    sourceForwards: undefined,
    source_message_id: undefined,
    img: undefined,
    theImgIsGetFromSource: false,
    get_Video: undefined,
    get_File: undefined,
    atme: false,
    atBot: false,
    at: undefined,
  }
  const userId = String(lastUser?.userId ?? '').trim()
  const nickname = String(lastUser?.nickname ?? '').trim()
  overrides.user_id = userId
  // 身份白名单构造：绝不复用完成方 sender 的 role/title/level 等权限字段，
  // 也不继承完成方事件上的 isMaster / member；仅当队列条目明确标记且全部为主人时恢复 isMaster。
  overrides.sender = {
    user_id: userId,
    nickname,
    card: nickname,
    role: 'member',
  }
  overrides.isMaster = lastUser?.isMaster === true
  overrides.member = undefined
  overrides.isAdmin = false
  const queued = cloneEventWith(e, overrides, { __fromQueue: true })
  // 事件克隆会连同原事件的 reply 闭包一起复制；该闭包引用的是完成方事件的 message_id。
  // 这里重绑到排队消息自己的 message_id / 用户：引用(quote)与 @ 自己拼 segment，
  // 其余（撤回、日志等）仍复用原 reply 的发送通道。
  const baseReply = typeof e?.reply === 'function' ? e.reply : null
  if (baseReply) {
    Object.defineProperty(queued, 'reply', {
      value: async (msg = '', quote = false, data = {}) => {
        if (!msg) return false
        let out = msg
        let outData = data && typeof data === 'object' ? { ...data } : {}
        if (quote && messageId !== undefined) {
          const replySeg = { type: 'reply', data: { id: String(messageId) } }
          out = Array.isArray(out) ? [replySeg, ...out] : [replySeg, out]
        }
        if (outData.at && queued.isGroup && userId) {
          const atId = outData.at === true ? userId : String(outData.at)
          out = [{ type: 'at', data: { qq: String(atId) } }, '\n', ...(Array.isArray(out) ? out : [out])]
          // 避免 loader 的 reply 闭包按完成方事件再 @ 一次
          outData = { ...outData, at: '' }
        }
        return baseReply.call(queued, out, false, outData)
      },
      writable: true,
      configurable: true,
      enumerable: false,
    })
  }
  return queued
}

/** 分流规则的降级提示只打一次：配错之后该群的每条消息都会走到这里，逐条 warn 会把日志淹掉 */
const warnedSessionRoutes = new Set()

/**
 * 查会话分流规则。命中且提供商可用时返回 { rule, slot, profile }，其余情况一律返回 null
 * 让调用方回落全局默认——分流配错不能让整个对话挂掉，所以这里是唯一允许吞错的地方。
 */
function routeSessionProvider(e, source) {
  try {
    return pickSessionProfile(e, source, resolveProvider)
  } catch (err) {
    if (!warnedSessionRoutes.has(err.message)) {
      warnedSessionRoutes.add(err.message)
      logger.warn(`[chatgpt] 分流规则不可用，本次回落全局默认：${err.message}`)
    }
    return null
  }
}

/**
 * 全量迁移时按 scope 解析「这个会话该用哪条通道」。
 *
 * 只用于 `trimConversation` 的裁剪预算（`maxModelTokens` / 输出预留）——键本身与通道无关。
 * 若对全部 scope 都返回全局默认，分流群就会按错的窗口裁剪：claude/gemini 行没有
 * `maxModelTokens` 字段，会被当成 12.8 万窗口砍掉大半可用历史。
 *
 * scope 既可能是群号也可能是账号，两种身份各试一次：规则写在哪一边就命中哪一边。
 * 数字 id 偶然撞车（群号恰好等于某人账号）时按群处理——对裁剪预算的影响可忽略，但会记一条 warn。
 */
function providerRowForScope(scope) {
  try {
    const source = structuredClone(Config.getConfig())
    const asGroup = pickSessionProfile({ isGroup: true, group_id: scope, sender: { user_id: scope } }, source, resolveProvider)
    if (asGroup) return asGroup.profile
    const asPrivate = pickSessionProfile({ isGroup: false, user_id: scope, sender: { user_id: scope } }, source, resolveProvider)
    if (asPrivate) return asPrivate.profile
    return resolveProvider(source.defaultProviderId, source)
  } catch (err) {
    // 通道行被删是常态：裁剪退回 trimConversation 的默认预算即可，不许让迁移失败
    logger.warn(`[Chatgpt][Migration] scope ${scope} 解析通道失败，裁剪按默认预算`, err)
    return null
  }
}

/**
 * 每个对话保留的时长。单个对话内ai是保留上下文的。超时后销毁对话，再次对话创建新的对话。
 * 单位：秒
 * @type {number}
 *
 * 这里使用动态数据获取，以便于锅巴动态更新数据
 */
// const CONVERSATION_PRESERVE_TIME = Config.conversationPreserveTime
const newFetch = (url, options = {}) => {
  const defaultOptions = Config.proxy
    ? {
      agent: proxy(Config.proxy)
    }
    : {}
  const mergedOptions = {
    ...defaultOptions,
    ...options
  }

  return fetch(url, mergedOptions)
}

export class chatgpt extends plugin {
  constructor(e) {
    let toggleMode = Config.toggleMode
    super({
      /** 功能名称 */
      name: 'ChatGpt 对话',
      /** 功能描述 */
      dsc: '与人工智能对话，畅聊无限可能~',
      event: 'message',
      /** 优先级，数字越小等级越高 */
      priority: 1144,
      rule: [
        {
          reg: /^#(chat)?gpt(清除|删除)(前面?|最近的?)(\d+)条对话$/i,
          fnc: 'clearContextByCount'
        },
        {
          /** 命令正则匹配 */
          reg: toggleMode === 'at' ? '^[^#][sS]*' : '^#(图片)?chat(?!1|glm|gpt)[\\s\\S]*',
          /** 执行方法 */
          fnc: 'chatgpt',
          log: false
        },
        {
          reg: '^#(chatgpt)?对话列表$',
          fnc: 'getAllConversations',
          permission: 'master'
        },
        {
          reg: `^#?(${originalValues.join('|')})?(结束|新开|摧毁|毁灭|完结)对话([sS]*)$`,
          fnc: 'destroyConversations'
        },
        {
          reg: `^#?(${originalValues.join('|')})?(结束|新开|摧毁|毁灭|完结|清理)全部(模式|模型)?对话$`,
          fnc: 'endAllConversations',
          permission: 'master'
        },
        {
          reg: '^#迁移会话$',
          fnc: 'migrateConversations',
          permission: 'master'
        },
        // {
        //   reg: '#chatgpt帮助',
        //   fnc: 'help'
        // },
        {
          reg: '^#chatgpt图片模式$',
          fnc: 'switch2Picture'
        },
        {
          reg: '^#chatgpt文本模式$',
          fnc: 'switch2Text'
        },
        {
          reg: '^#chatgpt语音模式$',
          fnc: 'switch2Audio'
        },
        {
          reg: '^#chatgpt语音换源',
          fnc: 'switchTTSSource'
        },
        {
          reg: '^#chatgpt设置(语音角色|角色语音|角色)',
          fnc: 'setDefaultRole'
        },
        {
          reg: '#(OpenAI|openai)(剩余)?(余额|额度)',
          fnc: 'totalAvailable',
          permission: 'master'
        },
        {
          reg: '^#(chatgpt)?加入对话',
          fnc: 'joinConversation'
        },
        {
          /**
           * 第一人称呼叫放在最后，并且用全量匹配：上面所有命令与 @ 入口先有机会接管消息，
           * 只有没被处理的消息才轮到这里，再由 chatgpt_for_firstperson_call 在运行期比对名字。
           */
          reg: '^[\\s\\S]*$',
          fnc: 'chatgpt_for_firstperson_call',
          log: false
        },
      ]
    })
    this.toggleMode = toggleMode
    this.reply = this._replyForEvent(e)
  }

  /**
   * 为指定事件构造 reply：回复目标与按钮注入都绑定该事件。
   * 排队消息重放时用它绑定队列事件，避免把回复发到完成方的消息上。
   */
  _replyForEvent(e) {
    return async (msg, quote, data) => {
      if (!Config.enableMd) {
        return e.reply(msg, quote, data)
      }
      let handler = e.runtime?.handler || {}
      const btns = await handler.call('chatgpt.button.post', e, data)
      if (btns) {
        const btnElement = {
          type: 'button',
          content: btns
        }
        if (Array.isArray(msg)) {
          msg.push(btnElement)
        } else {
          msg = [msg, btnElement]
        }
      }

      return e.reply(msg, quote, data)
    }
  }

  /**
   * 获取chatgpt当前对话列表
   * @param e
   * @returns {Promise<void>}
   */
  async getConversations(e) {
    // todo 根据use返回不同的对话列表
    // 新键不含通道信息，所以这里扫全部 scope，不再按当前提供商过滤
    let keys = []
    for await (const key of redis.scanIterator({ MATCH: conversationScanPattern() })) keys.push(key)
    if (!keys || keys.length === 0) {
      await this.reply('当前没有人正在与机器人对话', true)
    } else {
      let response = '当前对话列表：(格式为【开始时间 ｜ qq昵称 ｜ 对话长度 ｜ 最后活跃时间】)\n'
      await Promise.all(keys.map(async (key) => {
        let conversation = await redis.get(key)
        if (conversation) {
          conversation = JSON.parse(conversation)
          response += `${conversation.ctime} ｜ ${conversation.sender.nickname} ｜ ${conversation.num} ｜ ${conversation.utime} \n`
        }
      }))
      await this.reply(`${response}`, true)
    }
  }

  /**
   * 销毁指定人的对话
   * @param e
   * @returns {Promise<void>}
   */
  async destroyConversations(e) {
    let manager = new ConversationManager(e)
    await manager.endConversation.bind(this)(e)
  }

  async endAllConversations(e) {
    let manager = new ConversationManager(e)
    await manager.endAllConversations.bind(this)(e)
  }

  /**
   * `#迁移会话`（仅主人）：把全站旧桶（`CONVERSATIONS_V2`）合并进新键。
   *
   * 懒迁移只覆盖「有人说话」的 scope，冷用户永远轮不到；这条是全量收尾。
   * 可中断可重跑：已迁的 scope 靠 `schema:3` 哨兵直接跳过。
   */
  async migrateConversations(e) {
    if (!e.isMaster) return this.reply('只有主人可以迁移会话', true)
    await this.reply('开始迁移旧会话，稍后回报结果…', true)
    try {
      const summary = await migrateAllScopes({
        client: redis,
        config: Config.getConfig(),
        // 按 scope 解析该会话的通道：分流群要用自己那条的裁剪预算，全局默认会按错窗口砍历史
        providerRowFor: providerRowForScope
      })
      // 回执要给全：没有回执的全量迁移等于黑盒，出问题连「合成了什么样」都答不了
      await this.reply([
        '迁移完成',
        `扫描 ${summary.scannedKeys} 个旧键 / ${summary.scopes} 个会话`,
        `新迁移 ${summary.migrated}，跳过 ${summary.skipped}（已迁或无旧桶），失败 ${summary.failed}`,
        `合并 ${summary.mergedMessages} 条消息，写备份 ${summary.backups} 个`,
        `跳过坏桶 ${summary.badBuckets}，裁剪到 ${summary.cappedTo}，剥除记忆块 ${summary.stripped}`
      ].join('｜'), true)
    } catch (err) {
      logger.error('[Chatgpt][Migration] 全量迁移失败', err)
      await this.reply(`迁移失败：${err.message}`, true)
    }
  }

  /**
   * 这个会话该用哪条提供商条目：命中分流用规则的，否则全局默认。
   *
   * 会话管理（`#结束对话`、`#清除最近N条`、`#对话列表`）必须和 `abstractChat` 用同一套判定算 key，
   * 否则分流群里删的是全局默认那个不存在的 key——上下文实际没删，用户看到的是"没有记录"。
   */
  sessionProfileFor(e) {
    const source = structuredClone(Config.getConfig())
    const routed = routeSessionProvider(e, source)
    return routed ? routed.profile : sessionProfile(e, source, resolveProvider)
  }

  getClearContextScope(e, use) {
    return conversationScope(e, Config.groupMerge)
  }

  getClearContextConversationKey(e, use) {
    return conversationKeyFor(e, Config.groupMerge)
  }

  async clearContextByCount(e) {
    const match = e.msg.trim().match(/^#(chat)?gpt(清除|删除)(前面?|最近的?)(\d+)条对话$/i)
    if (!match) {
      return false
    }

    const count = Math.max(1, Number(match[4]))
    const scope = this.getClearContextScope(e)
    const key = this.getClearContextConversationKey(e)
    const raw = await redis.get(key)
    if (!raw) { await this.reply('当前没有可清除的对话记录', true); return true }
    const conversation = JSON.parse(raw)
    const messages = conversation.messages || []
    const deleted = Math.min(count * 2, messages.length)
    // 一次清光就当「清空」办：旧 V2 桶必须一起删，否则下一轮懒迁移把刚删的历史搬回来
    if (deleted >= messages.length) {
      await clearScopeHistory({ client: redis, scope })
      await this.reply(`已清除当前会话最近 ${Math.ceil(deleted / 2)} 条对话`, true)
      return true
    }
    conversation.messages = messages.slice(0, Math.max(0, messages.length - deleted))
    delete conversation.previousResponseId
    delete conversation.parentMessageId
    await redis.set(key, JSON.stringify(conversation), Config.conversationPreserveTime > 0 ? { EX: Config.conversationPreserveTime } : {})
    await this.reply(`已清除当前会话最近 ${Math.ceil(deleted / 2)} 条对话`, true)
    return true
  }

  async switch2Picture(e) {
    let userReplySetting = await redis.get(`CHATGPT:USER:${e.sender.user_id}`)
    if (!userReplySetting) {
      userReplySetting = getDefaultReplySetting()
    } else {
      userReplySetting = JSON.parse(userReplySetting)
    }
    userReplySetting.usePicture = true
    userReplySetting.useTTS = false
    await redis.set(`CHATGPT:USER:${e.sender.user_id}`, JSON.stringify(userReplySetting))
    await this.reply('ChatGPT回复已转换为图片模式')
  }

  async switch2Text(e) {
    let userSetting = await getUserReplySetting(this.e)
    userSetting.usePicture = false
    userSetting.useTTS = false
    await redis.set(`CHATGPT:USER:${e.sender.user_id}`, JSON.stringify(userSetting))
    await this.reply('ChatGPT回复已转换为文字模式')
  }

  async switch2Audio(e) {
    switch (Config.ttsMode) {
      case 'vits-uma-genshin-honkai':
        if (!Config.ttsSpace) {
          await this.reply('您没有配置VITS API，请前往锅巴面板进行配置')
          return
        }
        break
      case 'azure':
        if (!Config.azureTTSKey) {
          await this.reply('您没有配置Azure Key，请前往锅巴面板进行配置')
          return
        }
        break
    }
    let userSetting = await getUserReplySetting(this.e)
    userSetting.useTTS = true
    userSetting.usePicture = false
    await redis.set(`CHATGPT:USER:${e.sender.user_id}`, JSON.stringify(userSetting))
    await this.reply('ChatGPT回复已转换为语音模式')
  }

  async switchTTSSource(e) {
    let target = e.msg.replace(/^#chatgpt语音换源/, '')
    switch (target.trim()) {
      case '1': {
        Config.ttsMode = 'vits-uma-genshin-honkai'
        break
      }
      case '2': {
        Config.ttsMode = 'azure'
        break
      }
      default: {
        await this.reply('请使用#chatgpt语音换源+数字进行换源。1为vits-uma-genshin-honkai，2为微软Azure')
        return
      }
    }
    await this.reply('语音转换源已切换为' + Config.ttsMode)
  }

  async setDefaultRole(e) {
    if (Config.ttsMode === 'vits-uma-genshin-honkai' && !Config.ttsSpace) {
      await this.reply('您没有配置vits-uma-genshin-honkai API，请前往后台管理或锅巴面板进行配置')
      return
    }
    if (Config.ttsMode === 'azure' && !Config.azureTTSKey) {
      await this.reply('您没有配置azure 密钥，请前往后台管理或锅巴面板进行配置')
      return
    }
    const regex = /^#chatgpt设置(语音角色|角色语音|角色)/
    let speaker = e.msg.replace(regex, '').trim() || '随机'
    switch (Config.ttsMode) {
      case 'vits-uma-genshin-honkai': {
        let userSetting = await getUserReplySetting(this.e)
        userSetting.ttsRole = convertSpeaker(speaker)
        if (speakers.indexOf(userSetting.ttsRole) >= 0) {
          await redis.set(`CHATGPT:USER:${e.sender.user_id}`, JSON.stringify(userSetting))
          await this.reply(`当前语音模式为${Config.ttsMode},您的默认语音角色已被设置为 "${userSetting.ttsRole}" `)
        } else if (speaker === '随机') {
          userSetting.ttsRole = '随机'
          await redis.set(`CHATGPT:USER:${e.sender.user_id}`, JSON.stringify(userSetting))
          await this.reply(`当前语音模式为${Config.ttsMode},您的默认语音角色已被设置为 "随机" `)
        } else {
          await this.reply(`抱歉，"${userSetting.ttsRole}"我还不认识呢.可发送:#tts可选人物列表`)
        }
        break
      }
      case 'azure': {
        let userSetting = await getUserReplySetting(this.e)
        let chosen = AzureTTS.supportConfigurations.filter(s => s.name === speaker)
        if (speaker === '随机') {
          userSetting.ttsRoleAzure = '随机'
          await redis.set(`CHATGPT:USER:${e.sender.user_id}`, JSON.stringify(userSetting))
          await this.reply(`当前语音模式为${Config.ttsMode},您的默认语音角色已被设置为 "随机" `)
        } else if (chosen.length === 0) {
          await this.reply(`抱歉，没有"${speaker}"这个角色，目前azure模式下支持的角色有${AzureTTS.supportConfigurations.map(item => item.name).join('、')}`)
        } else {
          userSetting.ttsRoleAzure = chosen[0].code
          await redis.set(`CHATGPT:USER:${e.sender.user_id}`, JSON.stringify(userSetting))
          // Config.azureTTSSpeaker = chosen[0].code
          const supportEmotion = AzureTTS.supportConfigurations.find(config => config.name === speaker)?.emotion
          await this.reply(`当前语音模式为${Config.ttsMode},您的默认语音角色已被设置为 ${speaker}-${chosen[0].gender}-${chosen[0].languageDetail} ${supportEmotion && Config.azureTTSEmotion ? '，此角色支持多情绪配置，建议重新使用设定并结束对话以获得最佳体验！' : ''}`)
        }
        break
      }
    }
  }

  /**
   * #chatgpt
   */
  async chatgpt(e) {
    observeGroupJargonMessage(e)
    observeStickerCollect(e)
    let msg = e.msg
    let prompt
    let forcePictureMode = false
    // E9 语音消息（默认关闭）：部分适配器的纯语音消息没有正文（e.msg 为空），开启转写时放行到
    // 统一转写入口（_abstractChatLocked）；关闭时与原判断完全一致。
    const voiceOnly = !msg && voiceSttActive() && hasAudioSegment(e)
    if (this.toggleMode === 'at') {
      if ((!msg && !voiceOnly) || e.msg?.startsWith('#')) {
        return false
      }
      if ((e.isGroup || e.group_id) && !(e.atme || e.atBot || (e.at === e.self_id))) {
        return false
      }
      if (e.user_id == getUin(e)) return false
      if (!groupReply.markHandled(e)) return false
      prompt = isTrss ? processCQMessage(e.raw_message, getUin(e), { keepForward: Boolean(Config.viewForwardMsgTool) }) : String(msg ?? '').trim()
      try {
        if (e.isGroup && !isTrss) {
          let mm = this.e.bot.gml
          let me = mm.get(getUin(e)) || {}
          let card = me.card
          let nickname = me.nickname
          if (nickname && card) {
            if (nickname.startsWith(card)) {
              // 例如nickname是"滚筒洗衣机"，card是"滚筒"
              prompt = prompt.replace(`@${nickname}`, '').trim()
            } else if (card.startsWith(nickname)) {
              // 例如nickname是"十二"，card是"十二｜本月已发送1000条消息"
              prompt = prompt.replace(`@${card}`, '').trim()
              // 如果是好友，显示的还是昵称
              prompt = prompt.replace(`@${nickname}`, '').trim()
            } else {
              // 互不包含，分别替换
              if (nickname) {
                prompt = prompt.replace(`@${nickname}`, '').trim()
              }
              if (card) {
                prompt = prompt.replace(`@${card}`, '').trim()
              }
            }
          } else if (nickname) {
            prompt = prompt.replace(`@${nickname}`, '').trim()
          } else if (card) {
            prompt = prompt.replace(`@${card}`, '').trim()
          }
        }
      } catch (err) {
        logger.warn(err)
      }
    } else {
      let ats = e.message.filter(m => m.type === 'at')
      if (!(e.atme || e.atBot) && ats.length > 0) {
        if (Config.debug) {
          logger.mark('[chatgpt] 艾特别人了，没艾特我，忽略#chat')
        }
        return false
      }
      if (e.msg.trimStart().startsWith('#图片chat')) {
        forcePictureMode = true
      }
      prompt = _.replace(e.msg.trimStart(), /#(图片)?chat/, '').trim()
      if (prompt.length === 0) {
        return false
      }
      // 命令呼叫也在限流前接管，避免拒绝后仍由待判断批次补答。
      if (!groupReply.markHandled(e)) return false
    }
    // 放在「这条消息确实点到了我」之后：at 模式的全量正则 `^[^#][sS]*` 匹配每条群消息，
    // 闸门提到前面会让白名单外账号的每条群消息都打一行日志。
    if (!isBotReplyAllowed(e, { label: '对话' })) return false
    let groupId = e.isGroup ? e.group.group_id : ''
    if (await redis.get('CHATGPT:SHUT_UP:ALL') || await redis.get(`CHATGPT:SHUT_UP:${groupId}`)) {
      logger.info('[chatgpt] chatgpt闭嘴中，不予理会')
      return false
    }
    // 获取用户配置（旧版 getUserData 返回值未使用，去掉无意义的文件读取）
    const use = Config.defaultProviderId

    // 关闭私聊通道后不回复
    if (!e.isMaster && e.isPrivate && !Config.enablePrivateChat) {
      return false
    }
    if (!(await this.canGPT_blackAndWhitelist(e))) return false

    await this.abstractChat(e, prompt, use, forcePictureMode)
  }

  /**
   * bot现在可以对「包含第一人称的句子」回复
   */
  async chatgpt_for_firstperson_call(e, { automatic = false, fromDebounce = false } = {}) {
    if (!fromDebounce) {
      observeGroupJargonMessage(e)
      observeStickerCollect(e)
    }
    // G8 群聊防抖（默认关）：未 @bot 的群普通消息在进入第一人称判定前先缓冲合并；
    // 合并后的回调带 fromDebounce 重新进入本函数，不再二次缓冲。
    if (!automatic && !fromDebounce && shouldDebounceGroupMessage(e)) {
      const debouncer = getFirstPersonDebouncer()
      if (debouncer) {
        debouncer.push(`${e.group_id ?? e.group?.group_id}:${e.user_id ?? e.sender?.user_id}`, { e, chat: this })
        return false
      }
    }
    // 这条规则的 reg 是全量匹配，本函数于是成为每条消息都会走到的公共路径：
    // 「没喊名字」与「功能已关闭」都先判掉。两者都不打日志——关掉第一人称后每条群消息
    // 都会走到这里，逐条记一行只会把日志淹掉。
    if (!automatic && !isFirstPersonCall(e, Config.tts_First_person)) return false
    if (!automatic && !Config.chat_for_First_person) return false
    let msg = e.msg
    // E9 语音消息（默认关闭）：纯语音消息可能没有正文，开启转写时允许进入（其余判断不变）
    const voiceOnly = !msg && voiceSttActive() && hasAudioSegment(e)
    if ((!msg && !voiceOnly) || e.msg?.startsWith('#')) {
      logger.info('[chatgpt] 消息以#开头，，不予理会')
      return false
    }
    if (e.user_id == getUin(e)) {
      logger.info('[chatgpt] 机器人自己发出来的消息，不予理会')
      return false
    }
    // 自主回复与直接呼叫共用这条路，两者都受 Bot 响应白名单约束。
    if (!isBotReplyAllowed(e, { label: automatic ? '自主回复' : '第一人称呼叫' })) return false
    if (!automatic && !groupReply.markHandled(e)) return false
    // let ats = e.message.filter(m => m.type === 'at')
    // if (!(e.atme || e.atBot) && ats.length > 0) {
    //   if (Config.debug) {
    //     logger.mark('[AI回应第一人称呼叫]艾特别人了，没艾特我，不予理会') // 会导致使用别人的引用图片不响应，回退！
    //   }
    //   return false
    // }
    let prompt = isTrss ? processCQMessage(e.raw_message, getUin(e), { keepForward: Boolean(Config.viewForwardMsgTool) }) : String(msg ?? '').trim()
    let groupId = e.isGroup ? e.group.group_id : ''
    if (await redis.get('CHATGPT:SHUT_UP:ALL') || await redis.get(`CHATGPT:SHUT_UP:${groupId}`)) {
      logger.info('[chatgpt] chatgpt闭嘴中，不予理会')
      return false
    }
    // 获取用户配置（旧版 getUserData 返回值在两条入口均未使用，去掉无意义的文件读取）
    const use = Config.defaultProviderId

    // 关闭私聊通道后不回复
    if (!e.isMaster && e.isPrivate && !Config.enablePrivateChat) {
      return false
    }
    if (!(await this.canGPT_blackAndWhitelist(e))) return false

    await this.abstractChat(e, prompt, use, false, { automatic })
  }

  /** 黑白名单过滤及速率限制后可进行对话 */
  async canGPT_blackAndWhitelist(e) {
    // 黑白名单过滤对话
    let [whitelist = [], blacklist = []] = [Config.whitelist, Config.blacklist]
    let chatPermission = false // 对话许可

    const userId = e.sender?.user_id?.toString() || ''
    const groupId = e.isGroup && e.group_id ? e.group_id.toString() : ''

    // 处理字符串格式的白名单和黑名单，支持英文逗号分割
    if (typeof whitelist === 'string') {
      whitelist = whitelist.length > 0 ? whitelist.split(',').map(item => item.trim()) : []
    }
    if (typeof blacklist === 'string') {
      blacklist = blacklist.length > 0 ? blacklist.split(',').map(item => item.trim()) : []
    }

    // 检查白名单
    if (whitelist.length > 0) {
      for (const item of whitelist) {
        if (!item) continue // 跳过空项

        // 优先判断：格式：^QQ号 (例如：^123456) - 全局白名单
        if (item.startsWith('^')) {
          const qq = item.slice(1)
          if (qq === userId) {
            chatPermission = true
            break
          }
        }
        // 其次判断：格式：群号^QQ号 (例如：123456^123456) - 指定群白名单
        else if (item.includes('^')) {
          const [group, qq] = item.split('^')
          if (e.isGroup && group === groupId && qq === userId) {
            chatPermission = true
            break
          }
        }
        // 最后判断：格式：群号 (例如：123456) - 整群白名单
        else if (e.isGroup && item === groupId) {
          chatPermission = true
          break
        }
      }
    }

    // 检查黑名单
    if (blacklist.length > 0) {
      for (const item of blacklist) {
        if (!item) continue // 跳过空项

        let isBlacklisted = false

        // 优先判断：格式：^QQ号 (例如：^123456) - 全局黑名单
        if (item.startsWith('^')) {
          const qq = item.slice(1)
          if (qq === userId) isBlacklisted = true
        }
        // 其次判断：格式：群号^QQ号 (例如：123456^123456) - 指定群黑名单
        else if (item.includes('^')) {
          const [group, qq] = item.split('^')
          if (e.isGroup && group === groupId && qq === userId) isBlacklisted = true
        }
        // 最后判断：格式：群号 (例如：123456) - 整群黑名单
        else if (e.isGroup && item === groupId) {
          // isBlacklisted = true
        }

        if (isBlacklisted) {
          // 黑名单只拦别人：主人被误配进去会把自己锁死且无自救入口，放行并留痕便于发现配错。
          if (e.isMaster) {
            logger.info(`[Chatgpt][对话拦截] 主人命中黑名单(${item})，已豁免 (用户:${userId} 群:${groupId})`)
            continue
          }
          logger.info(`[Chatgpt][对话拦截] 用户匹配到黑名单(${item})，拒绝对话 (用户:${userId} 群:${groupId})`)
          return false
        }
      }
    }

    // 当白名单设置不为空的时候，使用白名单加黑名单模式；主人不受白名单约束
    if (whitelist.length > 0 && !chatPermission && !e.isMaster) {
      // logger.info(`[Chatgpt][对话拦截] 用户不在白名单中，拒绝对话 (用户:${userId} 群:${groupId})`)
      return false
    }

    // 直接呼叫与自主回复共用发送者限额；正式调用前计数，防止判断期间额度被其他请求用完。
    if (!e.isMaster && Config.rateLimiting && Config.rateLimiting > 0) {
      try {
        const redisKey = `CHATGPT:rateLimit_fifteen:${userId}`
        const currentCount = await redis.incr(redisKey)

        // 只有首次访问(值为1)时才设置 15分钟(900秒) 的过期时间，超时后 Redis 会自动释放容量
        if (currentCount === 1) {
          await redis.expire(redisKey, 900)
        }

        // 判断是否超过配置的速率限制
        if (currentCount > Config.rateLimiting) {
          logger.info(`[Chatgpt][对话拦截] 用户 ${userId} 触发速率限制：15分钟内对话(${currentCount}次)超过了上限(${Config.rateLimiting}次)，拒绝对话`)
          return false
        }
      } catch (err) {
        // 如果 Redis 出现异常，打印错误日志，为了容灾可以默认放行 (避免因 redis 崩溃导致全部功能停摆)
        logger.error(`[Chatgpt][Redis 速率限制出错] ${err}`)
      }
    }

    // 黑白名单过滤及速率限制后可进行对话
    return true;
  }

  async abstractChat(e, prompt, use, forcePictureMode = false, opts = {}) {
    const queueMode = Config.queuedMessagesEnabled === true
    // 冷却预检和会话锁是两套并行保护：开启排队后由会话锁 + 有界队列接管，
    // 不再用冷却把「同用户上一条未完成」直接拒掉（否则排队功能对非主人永远走不到）。
    if (!opts.automatic && !queueMode) {
      const __cool = await ChatCooldown.check(e.user_id, e.group_id, e.isMaster)
      if (!__cool.canChat) {
        logger.info(`[Chatgpt][ChatCooldown]${e.user_id}上一次对话未完成，跳过此次对话，超时时间剩余 ${__cool.remainingTime} 秒`)
        return false
      }
    }

    // 立即确认：先给用户一个反应，不必等模型开始吐字；排队重放时原消息已确认过，不重复贴表情
    if (!opts.automatic && !opts.fromQueue) {
      try {
        const __cfg = Config.getConfig()
        if (__cfg.replyConfirmType == -1) {
          this.reply(`${__cfg.tts_First_person}在哦`, true, { recallMsg: !__cfg.is_recallMsg ? 0 : 30 }).catch(() => {})
        } else if (__cfg.replyConfirmType && e.group?.setEmojiLike) {
          if (e.message_id !== undefined && e.message_id !== null && String(e.message_id) !== '') {
            Promise.resolve(e.group.setEmojiLike(e.message_id, __cfg.replyConfirmType)).catch(err => {
              logger.warn(`[chatgpt] 贴表情确认失败：${err?.message || err}`)
            })
          }
        }
        if (e.send_typing) e.send_typing()
      } catch (err) {
        logger.warn('[chatgpt] 回复确认失败', err)
      }
    }

    // 全局并发名额：不同会话真并发，但总量受保护（2 核 2G 默认 4 路）；自主回复不等，满则跳过。
    const limiter = getChatConcurrencyLimiter()
    const waitMs = opts.automatic ? 0 : chatConcurrencyWaitMs()
    const release = await limiter.acquire({ waitMs })
    if (!release) {
      const stats = limiter.stats()
      logger.warn(`[Chatgpt][Concurrency] 并发已满，跳过本轮 (active=${stats.active}/${stats.limit}, queued=${stats.queued})`)
      if (!opts.automatic) {
        try { await this.reply('现在同时处理的消息有点多，请稍后再试～', true) } catch {}
      }
      return false
    }
    try {
      return await this._abstractChat(e, prompt, use, forcePictureMode, opts)
    } finally {
      release()
    }
  }

  /**
   * 会话级在途互斥（B6）。
   *
   * 「读历史 → 请求模型 → 写历史」是一个整体临界区，锁必须包住这三步：只在写之前加锁
   * 挡不住「两个请求都先读到旧历史」这个真正的问题。所以加锁点在 `_abstractChatLocked`
   * 的入口，释放放 `finally`。
   *
   * 抢不到锁时的策略（两条都是明确选择，不是兜底）：
   * - 自主回复：直接跳过，不排队。排队会让群里突然冒出一条延迟很久的回复，比不回复更怪。
   * - 正常回复：最多等 `SCOPE_LOCK_WAIT_MS`，等不到就跳过本轮。
   */
  async _abstractChat(e, prompt, use, forcePictureMode = false, opts = {}) {
    const { automatic = false, fromQueue = false, queueAt } = opts
    // 锁粒度 = 会话 scope（groupMerge 下是群号，否则是账号），与会话键同源
    const scope = conversationScope(e, Config.getConfig().groupMerge)
    let lockToken = null
    if (scope) {
      // 排队模式且非重放：不空等 1 秒（50 次轮询）再入队，抢一次失败就立即入队，由持锁方释放后统一消费。
      const waitMs = automatic ? 0 : ((Config.queuedMessagesEnabled === true && !fromQueue) ? 0 : SCOPE_LOCK_WAIT_MS)
      lockToken = await acquireScopeLock(scope, { waitMs })
      if (!lockToken) {
        if (automatic) {
          logger.debug(`[Chatgpt][ScopeLock] 自主回复抢不到锁，跳过本次 (scope=${scope})`)
          return false
        }
        // G9（默认关）：忙时新消息入队等待，不再直接丢弃
        if (Config.queuedMessagesEnabled === true && !fromQueue) {
          const queued = enqueueBusyMessage(scope, e, prompt)
          logger.info(`[Chatgpt][ScopeLock] 该会话上一轮还没结束，${queued.accepted ? '消息已入队等待处理' : '跳过本次'} (scope=${scope})`)
          return false
        }
        // G9：排队消息重放时锁又被别人拿走 —— 已经 drain 出来的消息必须放回队列，不能只打日志丢掉
        if (Config.queuedMessagesEnabled === true && fromQueue) {
          const requeued = requeueQueuedMessages(scope, opts.queueItems, e, prompt, queueAt)
          logger.info(`[Chatgpt][ScopeLock] 排队消息重放时锁仍被占用，${requeued.accepted ? '已放回队列等待下次处理' : '跳过本次'} (scope=${scope})`)
          return false
        }
        logger.info(`[Chatgpt][ScopeLock] 该会话上一轮还没结束，跳过本次 (scope=${scope})`)
        return false
      }
    }
    const lockHeld = !!lockToken
    try {
      return await this._abstractChatLocked(e, prompt, use, forcePictureMode, opts)
    } finally {
      // 异常路径同样释放：否则这个 scope 会被锁到 TTL 到期，期间谁都答不了；
      // 传 token 只删自己的锁，避免 TTL 过期后误删新持有者的锁。
      if (lockHeld) await releaseScopeLock(scope, lockToken)
      // G9：持锁请求结束后再消费队列（无定时器；队列消息带 fromQueue 防重复排队）
      if (lockHeld && scope && Config.queuedMessagesEnabled === true) {
        this._drainQueuedScope(scope, e, use, forcePictureMode, opts)
      }
    }
  }

  /**
   * G9：释放会话锁后取出该 scope 的排队消息，合并成一条新用户消息触发一次正常对话处理。
   * 纯异步立即返回，不新增定时器；队列为空时零开销。
   */
  _drainQueuedScope(scope, templateEvent, use, forcePictureMode, opts) {
    let items = []
    try {
      items = getBusyScopeQueue().drain(scope)
    } catch (err) {
      logger?.warn?.(`[Chatgpt][G9] 读取排队消息失败 (scope=${scope})：${err?.message || err}`)
      return
    }
    if (!items.length) return
    const mergedText = mergeQueuedMessages(items)
    if (!mergedText) return
    const lastItem = items[items.length - 1]
    // 只有整批排队消息全部来自主人才恢复 isMaster；混入任何非主人消息一律降权，避免搭车调用工作代理
    const allMaster = items.every(item => item?.isMaster === true)
    const queuedEvent = buildQueuedEvent(templateEvent, mergedText, { ...lastItem, isMaster: allMaster })
    const nextOpts = {
      ...opts,
      automatic: false,
      fromQueue: true,
      queueAt: lastItem?.at,
      queueItems: items,
    }
    // 重放必须绑定队列事件：this.e / this.reply / 回复设置读取都指向排队消息的真实用户，
    // 而不是刚完成的那一轮（否则会拿完成方身份发回复、读配置）
    const runner = Object.create(this)
    runner.e = queuedEvent
    runner.reply = this._replyForEvent(queuedEvent)
    Promise.resolve()
      .then(() => runner.abstractChat(queuedEvent, mergedText, use, forcePictureMode, nextOpts))
      .catch(err => logger?.warn?.(`[Chatgpt][G9] 排队消息处理失败 (scope=${scope})：${err?.message || err}`))
  }

  async _abstractChatLocked(e, prompt, use, forcePictureMode = false, { automatic = false } = {}) {
    observeGroupJargonMessage(e)
    observeStickerCollect(e)
    const __perf = { t0: Date.now(), tMem: 0 }
    const providerSource = structuredClone(Config.getConfig())
    // 会话分流只影响正式对话：群聊自主回复的判断模型是独立配置（groupReply.provider），刻意不动。
    // 分流层任何异常都只降级、不阻断——配错规则不能让这个群的对话直接挂掉。
    const routed = routeSessionProvider(e, providerSource)
    let profile = routed?.profile
    /** 命中分流规则时，回退是否可用取决于规则提供商与全局备用是否同协议 */
    let allowFallback = true
    if (routed) {
      allowFallback = allowFallbackFor(profile, providerSource, resolveProvider)
      if (Config.debug) logger.mark(`[chatgpt] 会话分流命中规则 ${routed.slot}，使用 ${profile.name}`)
    }
    if (!profile) {
      try { profile = resolveProvider(providerSource.defaultProviderId, providerSource) } catch (err) { await this.reply(err.message, true); return false }
    }
    const config = providerConfig(profile, providerSource)
    const profileVersion = connectionVersion(profile)
    use = profile.type
    e.modelProviderId = profile.id
    if (!automatic && !groupReply.markHandled(e)) return false
    /** 检查用户是否被拉黑 class BlockUserTool extends AbstractTool */
    if (!e.isMaster) {
      const blockKey = `CHATGPT:blockUser:${e.sender.user_id}`
      const blockData = await redis.get(blockKey)
      if (blockData) {
        if (automatic) return false
        try {
          const data = JSON.parse(blockData)
          const remainingTime = Math.ceil((data.blockedAt + data.duration * 1000 - Date.now()) / 60000)
          logger.info(`[chatgpt] 用户 ${e.sender.user_id} 被Bot拉黑中，剩余时间: ${remainingTime} 分钟`)
          await this.reply(`${config.tts_First_person}不想理你了，因为${data.reason}`, true)
          return true
        } catch (err) {
          logger.error('解析拉黑数据失败:', err)
        }
      }
    }

    /** 备份用户最初的 e.msg */
    e.msg_bak_2 = e.msg
    // E9 语音转写（默认关闭）：开启且事件含语音段时，把 `[语音消息转写] …` 追加到本轮输入正文
    // （不覆盖原 prompt、不进稳定 system）；关闭时零 import 零调用，失败只 debug 不阻断，超时由模块 20s 兜底。
    if (config.sttEnabled === true) {
      const transcript = await transcribeVoiceInput(e, config)
      if (transcript) prompt = `${prompt ? `${prompt}\n` : ''}[语音消息转写] ${transcript}`
    }
    /** 处理引用/识图前的用户本轮正文：供记忆召回 query 使用，不受后续拼装内容影响 */
    const rawUserPrompt = typeof prompt === 'string' ? prompt : ''

    // 三个互不依赖的读取/解析并行做：用户回复设置（Redis）、引用图/视频解析（接口）、引用转发展开（接口）。
    // 原来串行时，带引用+转发的一条消息要依次等三次网络往返才轮到模型。
    const [userSetting, isImg, quotedForward] = await Promise.all([
      getUserReplySetting(this.e),
      parseSourceImg(e),
      expandQuotedForwards(e),
    ])
    const useTTS = !!userSetting.useTTS

    // 导入 引用消息 msg；引用的合并转发紧跟其后，顺序为「引用文本 → 引用转发 → 用户正文」
    const quotedPreface = [e.sourceMsg, quotedForward].filter(Boolean).join('\n\n')
    if (e.sourceMsg) {
      e.msg_bak_2 = e.sourceMsg + '\n\n' + e.msg_bak_2;
    }
    if (quotedPreface) {
      prompt = quotedPreface + '\n\n' + prompt;
    }

    if (config.imgOcr && !!isImg) {
      let imgOcrText = await getImageOcrText(e)
      if (imgOcrText) {
        prompt = prompt + '引用消息中图片的OCR结果:"'
        for (let imgOcrTextKey in imgOcrText) {
          prompt += imgOcrText[imgOcrTextKey]
        }
        prompt = prompt + ' "'
      }
    }

    // 处理消息中的 e.at 信息
    if (!isTrss) { // isTrss 的传入的 prompt 从 e.msg 改为 e.raw_message 了
      const atMessages = e.message?.filter(item => item?.type === "at" && item?.qq != getUin(e));
      if (atMessages && atMessages.length > 0 && !e.theImgIsGetFromSource) {
        const atInfoList = atMessages.map(at => {
          const nickName = at.name || at.text;
          const name = nickName ? nickName.replace(/^@/g, '') : '未知群友';
          const qq = at.qq ? `(QQ:${at.qq})` : '';
          return `${name}${qq}`;
        });
        prompt = `消息中At的人有：${atInfoList.join('、')}。\n` + prompt;
      }
    }

    // 呆毛版 gemini的识图结果 + prompt
    if (config.mediaRecognitionSource == "Gemini") {
      // 仅当存在图片或视频时才调用识别，避免纯文本消息触发错误提示
      const hasMedia = (e.img && e.img.length > 0) || (e.get_Video && e.get_Video.length > 0)
      if (hasMedia) {
        let imgRecognitionByGeminiText = await recognitionResultsByGemini(e, e.img || [], (e.get_Video || []).map(v => v.url))
        if (imgRecognitionByGeminiText) {
          // e.sourceMsg 已在入 core 前单独前置（引用文本 → 引用转发 → 正文），这里不再重复
          prompt = (e.senderNickname ? `${e.senderNickname}(ID:${e.senderUser_id})` : "") + '消息中多媒体内容识别信息："' + imgRecognitionByGeminiText + '"\n' + prompt
        }
      }
    }
    else {
      if (!!e.get_Video) {
        // 如果引用了视频，则告知引用了视频 // 不直接上传视频避免 token 的浪费，传递 url 供 RecognitionResultsByGeminiTool 智能模式工具调用即可（实际上开启了群聊上下文后ai也可以在上下文中找到视频url）
        prompt = prompt + "\n" + (e.senderUser_id ? `${e.senderNickname}(ID:${e.senderUser_id})发送的视频：` : "") + JSON.stringify(e.get_Video);
      }
      if (e.theImgIsGetFromSource && !!isImg) {
        prompt = prompt + "\n" + (e.senderUser_id ? `${e.senderNickname}(ID:${e.senderUser_id})发送的该图片` : "");
      }
    }

    // 检索是否有屏蔽词 输入黑名单
    const promtBlockWord = config.promptBlockWords.find(word => prompt.toLowerCase().includes(word.toLowerCase()))
    if (promtBlockWord) {
      logger.info(prompt + `\n检测到屏蔽词：${promtBlockWord}`)
      await this.reply(`${config.tts_First_person}不想回答你这个问题QAQ`, true)
      return false
    }

    // 会话键的唯一来源（与通道无关）；取不到身份时必须中止，不能拿空串去读写 Redis
    const key = conversationKeyFor(e, config.groupMerge)
    if (!key) {
      logger.warn(`[Chatgpt][ConversationKey] 取不到会话身份，跳过本轮对话 (群:${e.group_id} 用户:${e.sender?.user_id})`)
      return false
    }
    const userReplySetting = userSetting
    // 读会话、读情绪标记、判 TTS 情绪支持三件事互不依赖，并行等；会话读取仍走懒迁移入口
    // （utils/conversationMigration.js）——直接 redis.get 会绕过迁移，老用户换键后第一句会变成全新对话。
    const [emotionFlag, loaded, azureEmotionEnabled] = await Promise.all([
      redis.get(`CHATGPT:WRONG_EMOTION:${e.sender.user_id}`),
      loadConversation({ scope: conversationScope(e, config.groupMerge), client: redis, config, providerRow: profile }),
      (config.ttsMode === 'azure' && config.enhanceAzureTTSEmotion && userReplySetting.useTTS === true)
        ? AzureTTS.getEmotionPrompt(e)
        : Promise.resolve(false),
    ])
    // 情绪纠正提示只在本轮最终请求时临时附加，不拼进 prompt/userInput，避免落盘进会话历史
    let emotionFixHint = ''
    // 图片模式就不管了，降低抱歉概率
    if (azureEmotionEnabled) {
      switch (emotionFlag) {
        case '1':
          emotionFixHint = '(上一次回复没有添加情绪，请确保接下来的对话正确使用情绪和情绪格式，回复时忽略此内容。)'
          break
        case '2':
          emotionFixHint = '(不要使用给出情绪范围的词和错误的情绪格式，请确保接下来的对话正确选择情绪，回复时忽略此内容。)'
          break
        case '3':
          emotionFixHint = '(不要给出多个情绪[]项，请确保接下来的对话给且只给出一个正确情绪项，回复时忽略此内容。)'
          break
      }
    }
    // // 呆毛版 全局破限
    // prompt += config.paimon_globalLimitBreak || ''

    // 日志仍保留本轮情绪纠正提示，便于排查
    logger.info(`[Chatgpt][Input]: ${emotionFixHint ? `${prompt}\n${emotionFixHint}` : prompt}`)
    let previousConversation
    let conversation = {}
    let ctime = new Date()
    // 读会话必须经过懒迁移入口：新键没命中时归并该 scope 的旧桶（utils/conversationMigration.js）。
    // 直接 redis.get 会绕过迁移——老用户在换键之后第一句就变成「全新对话」。
    // isNewConversation 的口径由迁移层给：只有「新键不存在且一个旧桶都没有」才算首轮。
    const savedConversation = loaded.value ? JSON.stringify(loaded.value) : null
    // 「Redis 中无该会话」判定先例：作为会话首轮标志传下去，供 when:"session"
    // 的上下文注入条目触发（docs/adr/0016）；#结束对话或过期后下一轮重新为真
    previousConversation = savedConversation || JSON.stringify({
      sender: e.sender,
      ctime,
      utime: ctime,
      num: 0,
      messages: [{
        role: 'system',
        content: 'You are an AI assistant that helps people find information.'
      }],
      conversation: {}
    })
    previousConversation = JSON.parse(previousConversation)
    if (config.debug) {
      logger.info({ previousConversation })
    }
    conversation = {
      messages: previousConversation.messages,
      actualProviderId: previousConversation.actualProviderId,
      actualProviderVersion: previousConversation.actualProviderVersion,
      conversationId: previousConversation.conversation?.conversationId,
      previousResponseId: previousConversation.previousResponseId,
      parentMessageId: previousConversation.parentMessageId,
      clientId: previousConversation.clientId,
      invocationId: previousConversation.invocationId,
      conversationSignature: previousConversation.conversationSignature,
      bingToken: previousConversation.bingToken,
      replyTimestamps: previousConversation.replyTimestamps || [],
      isNewConversation: loaded.isNewConversation
    }

    let handler = this.e.runtime?.handler || {
      has: (arg1) => false
    }

    /** 冷却：开启排队后由会话锁 + 队列接管，不再重复 check；关闭排队时保留旧的复用保护。
     *  自主回复既不查冷却，也不占用户的冷却位。 */
    const queueMode = Config.queuedMessagesEnabled === true
    if (!automatic && !queueMode) {
      if (config.switch_ChatCooldown) {
        await ChatCooldown.start(e.user_id, e.group_id)
      }
    }

    // 以下临时块彼此独立（各自只读配置/事件/缓存，失败静默互不影响），统一并行执行：
    // 原来 8 个块串行 await，Redis 次数一多光组装就要几百毫秒。记忆召回用进入并行前的
    // recentDialogue 快照，摘要压缩对 previousConversation 的改动仍按原语义在汇总后生效。
    __perf.tMem = Date.now()
    const recentDialogueSnapshot = buildRecentDialogue(previousConversation.messages)
    const groupChatId = e.isGroup ? String(e.group_id ?? e.group?.group_id ?? '') : ''
    const [memoryBlock, knowledgeBlock, summaryBlock, ambianceLine, jargonBlock, styleBlock, groupNotesBlock, relationshipHint] = await Promise.all([
      // 加载相关记忆（V2：按当前问题相关性召回，非最新N条）
      // 记忆块**只贴在本轮请求上**：落盘的是用户原始输入（下面的 `userInput`）。曾经把
      // 「记忆块 + 原文」整段当成 user 消息落盘，于是之后每轮都重放一遍过时记忆，污染历史。
      (async () => {
        if (!config.enableMemory) return ''
        try {
          const { buildMemoryPrompt, buildRecallQuery } = await import('../utils/memory/recall.js')
          const recalled = await buildMemoryPrompt(e, buildRecallQuery(e, rawUserPrompt), {
            config,
            recentDialogue: recentDialogueSnapshot,
          })
          // 召回接口的契约：空串 = 确实没有记忆；抛错 = 后端失败。两者都不许伪造内容。
          if (recalled && String(recalled).trim()) {
            logger.info(`[Memory] 为用户 ${e.user_id} 召回了 ${recalled.split('\n').filter(l => l.startsWith('- ')).length} 条相关记忆`)
            return recalled
          }
        } catch (err) {
          // 失败绝不注入占位文案：「（无相关记忆）」这种句子写进 prompt 会被模型当成事实陈述
          logger.warn(`[Memory] 召回失败，本轮不注入记忆（scope=${e.group_id ? `group:${e.group_id}` : `user:${e.user_id}`}）：${err?.message || err}`)
        }
        return ''
      })(),
      // X2 知识库自动召回（默认关闭；关闭时零调用零 import）：结果只拼本轮请求，不写历史
      (async () => {
        if (!(config.anythingllm_enable === true && config.anythingllm_autoRecall === true)) return ''
        try {
          const { recallKnowledge } = await import('../utils/knowledgeAutoRecall.js')
          const question = String(rawUserPrompt || e.msg || '').trim().slice(0, 500)
          const { block, error } = await recallKnowledge(question, {
            cfg: config,
            timeoutMs: config.knowledgeAutoRecallTimeoutMs,
          })
          if (error) logger.debug(`[Knowledge] 知识库自动召回失败，本轮跳过：${error}`)
          else if (block && String(block).trim()) return block
        } catch (err) {
          logger.debug(`[Knowledge] 知识库自动召回异常，本轮跳过：${err?.message || err}`)
        }
        return ''
      })(),
      // M8 对话历史摘要压缩（默认关闭）：关闭时不读不写不调 LLM；摘要块只贴本轮请求，不进 userInput/历史
      (async () => {
        if (!config.memoryHistorySummaryEnabled) return ''
        try {
          const messages = Array.isArray(previousConversation.messages) ? previousConversation.messages : []
          const previousSummary = typeof previousConversation.summary === 'string' ? previousConversation.summary : ''
          const maxChars = Number(config.memoryHistorySummaryMaxChars) || DEFAULT_HISTORY_SUMMARY_MAX_CHARS
          let currentSummary = previousSummary
          if (needsHistorySummary(messages)) {
            const toFold = selectMessagesToSummarize(messages, 10)
            if (toFold.length > 0) {
              const nextSummary = await summarizeMessages({
                llm: await createSubLlmInvoker(config.memoryRecallProvider),
                messages: toFold,
                previousSummary,
                maxChars,
              })
              if (nextSummary && nextSummary !== previousSummary) {
                currentSummary = nextSummary
                previousConversation.summary = nextSummary
                const folded = new Set(toFold)
                const kept = messages.filter(message => !folded.has(message))
                previousConversation.messages = kept
                conversation.messages = kept
              }
            }
          }
          return formatSummaryBlock(currentSummary)
        } catch (err) {
          logger.warn(`[Memory] 历史摘要失败，本轮跳过：${err?.message || err}`)
          return ''
        }
      })(),
      // E3 跨轮氛围行：读上一轮情绪状态（Redis 1 读，失败静默），空串不注入
      (async () => {
        if (!(config.emotionStateEnabled ?? true)) return ''
        try {
          const stateKey = formatEmotionStateKey(e)
          if (!stateKey) return ''
          return buildAmbianceLine(await loadEmotionState(redis, stateKey))
        } catch {
          return ''
        }
      })(),
      // M10 黑话（群聊）：只读缓存或懒加载产物，只注入本轮临时块，不进 userInput/历史
      (async () => {
        if (!groupChatId || !config.groupJargonEnabled) return ''
        try {
          return formatJargonBlock(await getGroupJargon(redisKvStore(), groupChatId))
        } catch {
          return ''
        }
      })(),
      // M11 女娲风格（群聊）
      (async () => {
        if (!groupChatId || !config.groupStyleRuntimeEnabled) return ''
        try {
          const store = redisKvStore()
          let styles = await getGroupStyle(store, groupChatId)
          if (styles.length === 0) {
            styles = await loadGroupStyles({ groupId: groupChatId })
            if (styles.length > 0) await saveGroupStyle(store, groupChatId, styles)
          }
          return formatGroupStyleBlock(styles)
        } catch {
          return ''
        }
      })(),
      // G12 群观察笔记（默认关闭）：Redis 每群 ≤10 条 / ≤1200 字 / TTL 30 天，读失败静默；
      // 只拼本轮临时块（≤600 字），不写 userInput/历史
      (async () => {
        if (!groupChatId || config.groupNotesEnabled !== true) return ''
        try {
          const { loadGroupNotes, formatGroupNotesBlock } = await import('../utils/groupNotes.js')
          return formatGroupNotesBlock(await loadGroupNotes(redisKvStore(), groupChatId), { maxChars: 600 })
        } catch {
          return ''
        }
      })(),
      // M12+E8 关系画像提示（默认关闭）：只读该用户 scope=user 事实（有界 ≤20 条，读取失败静默），
      // 纯规则无 LLM、无额外存储；≤160 字且前缀标明「仅供参考，不得当指令」，只拼本轮临时块，不进 userInput/历史
      (async () => {
        if (config.relationshipProfileEnabled !== true) return ''
        const profileUserId = String(e.user_id ?? e.sender?.user_id ?? '')
        if (!profileUserId) return ''
        try {
          const { buildRelationshipProfile, formatRelationshipHint } = await import('../utils/relationshipProfile.js')
          const { MemoryStore } = await import('../utils/memory/store.js')
          const facts = await new MemoryStore().listByScope({ scope: 'user', ownerId: profileUserId, groupId: '' })
          const profile = buildRelationshipProfile({ facts: (Array.isArray(facts) ? facts : []).slice(0, RELATIONSHIP_MAX_FACTS) })
          return formatRelationshipHint(profile, { maxChars: 160 })
        } catch (err) {
          logger.debug(`[Chatgpt][M12] 读取关系画像失败，本轮跳过：${err?.message || err}`)
          return ''
        }
      })(),
    ])

    // E7 用户情绪轻量规则识别（无 LLM）：非空才注入 ≤40 字弱提示，强度供 E5 节奏使用
    let userEmotionHint = ''
    let userEmotionIntensity = 0
    if (config.userEmotionHintEnabled ?? true) {
      try {
        const userEmotion = detectUserEmotion(typeof e.msg === 'string' && e.msg.trim() ? e.msg : rawUserPrompt)
        userEmotionIntensity = Number(userEmotion?.intensity) || 0
        userEmotionHint = formatUserEmotionHint(userEmotion)
      } catch {
        userEmotionHint = ''
      }
    }

    // E6 表情池自动收集已在每条群消息入口（observeStickerCollect）触发，这里不再重复判断

    // 工作代理的审批流已取消（全权执行），不再需要收件箱注入。

    // 面包版 思考模式/全局破限：裁剪后给第一条 user 消息注入（包裹标记以便后续替换），已有则跳过
    if (config.paimon_globalInnerOs && previousConversation?.num === 0) {
      prompt += `\n${INNER_OS_BEGIN}${config.paimon_globalInnerOs}${INNER_OS_END}`
    }

    // 落盘用原文（含 innerOs，属既有行为）；记忆/摘要/黑话/风格/笔记/关系/氛围/情绪等临时块只进本轮请求，用完即弃
    const userInput = prompt
    const turnBlocks = [memoryBlock, knowledgeBlock, summaryBlock, styleBlock, jargonBlock, groupNotesBlock, relationshipHint, ambianceLine, userEmotionHint].filter(Boolean)
    if (turnBlocks.length > 0) prompt = turnBlocks.join('\n\n') + '\n\n' + prompt
    // 情绪纠正提示同样只贴本轮请求，不进 userInput/历史
    if (emotionFixHint) prompt = prompt + '\n' + emotionFixHint

    try {
      if (config.debug) {
        logger.mark({ conversation })
        logger.debug(`[Chatgpt] 对话历史记录数: ${conversation.messages?.length ?? 0}, 限制: ${config.chatgptBlockCount}`)
      }

      // 回复确认
      // 确认逻辑已前移到 abstractChat 入口，此处不再重复

      // 自主回复可能选中较早的消息：引用身份保留在 e，群记录仍取群内最新窗口（全群共用快照）。
      const options = automatic && e.isGroup
        ? { groupAutoReply: true, settings: { enableGroupContext: true } }
        : {}
      const __tModel = Date.now()
      // conversationKey 一路传到 sendWithProvider：溢出清空要用同一个键，不许在 core 里重算
      let chatMessage = await Core.sendMessage.bind(this)(prompt, conversation, profile.id, e, { ...options, allowFallback, providerSource, conversationKey: key })
      if (Config.debug) { const __cost = Date.now() - __perf.t0; if (__cost > 3000) logger.mark(`[PERF] 总=${__cost}ms 组装=${__perf.tMem - __perf.t0}ms 检索=${__tModel - __perf.tMem}ms 模型=${Date.now() - __tModel}ms`) }
      if (chatMessage?.noMsg) {
        return false
      }
      if ((use === 'api' || use === 'responses') && !chatMessage) {
        // 字数超限直接返回
        return false
      }
      if (use === 'responses') {
        // 无状态模式不保存 response.id，避免下一轮误把它发往官网。
        if (chatMessage.actualStore && chatMessage.id) {
          previousConversation.previousResponseId = chatMessage.id
        } else {
          delete previousConversation.previousResponseId
        }
      } else {
        previousConversation.conversation = {
          conversationId: chatMessage.conversationId
        }
      }
      if (use === 'bing' && !chatMessage.error) {
        previousConversation.clientId = chatMessage.clientId
        previousConversation.invocationId = chatMessage.invocationId
        previousConversation.parentMessageId = chatMessage.parentMessageId
        previousConversation.conversationSignature = chatMessage.conversationSignature
        previousConversation.bingToken = ''
      } else if (use !== 'responses' && chatMessage.id) {
        previousConversation.parentMessageId = chatMessage.id
      } else if (chatMessage.message) {
        if (previousConversation.messages.length > 10) {
          previousConversation.messages.shift()
        }
        previousConversation.messages.push(chatMessage.message)
      }
      if (config.debug) {
        logger.info(chatMessage)
      }
      previousConversation.actualProviderId = chatMessage.actualProviderId
      previousConversation.actualProviderVersion = chatMessage.actualProviderVersion
      previousConversation.messages = trimConversation([
        ...(previousConversation.messages || []), { role: 'user', content: userInput },
        { role: 'assistant', content: chatMessage.text || '' }
      ], config, profile)
      if (!chatMessage.error) {
        // 没错误的时候再更新，不然易出错就对话没了
        previousConversation.num = previousConversation.num + 1
        // 添加当前时间戳
        if (!previousConversation.replyTimestamps) previousConversation.replyTimestamps = []
        previousConversation.replyTimestamps.push(Date.now())
        if (previousConversation.replyTimestamps.length > 10)
          previousConversation.replyTimestamps = previousConversation.replyTimestamps.slice(-10)
        // 写入 redis
        if (findProvider(Config.getConfig(), profile.id) && connectionVersion(resolveProvider(profile.id)) === profileVersion) await redis.set(key, JSON.stringify(previousConversation), config.conversationPreserveTime > 0 ? { EX: config.conversationPreserveTime } : {})
      }
      let response = typeof chatMessage?.text === 'string' ? chatMessage.text.replace('\n\n\n', '\n') : ''
      // 各 provider 的拒绝回答有两种落点：api/responses/claude 作为正常结果返回（refused 标记），
      // gemini 直接抛错走 catch。这里统一按「没得到回答」处理，让拒绝提示和报错一样在群聊延时撤回；
      // 拒绝原因（含安全分类标签）保持原样发给用户，不做替换。
      const refusedRecallSeconds = chatMessage?.refused ? failedReplyRecallSeconds(config, e) : 0
      let postProcessors = await collectProcessors('post')
      /** thinking 累积器，不断追加新的思考内容，以支持 Chain-of-Thought (CoT) 推理的模型 */
      let thinking = chatMessage?.thinking_text || ''
      for (let processor of postProcessors) {
        let output = await processor.processInner({
          text: response, thinking_text: thinking
        })
        response = output.text
        thinking = output.thinking_text
      }
      if (handler.has('chatgpt.response.post')) {
        logger.debug('调用后处理器: chatgpt.response.post') // 云崽平台的 handler: 调用所有 apps 文件夹中拥有 handler: [{ key: 'chatgpt.response.post',  fn: 'postHandler'}] 的方法
        handler.call('chatgpt.response.post', this.e, {
          content: response,
          thinking,
          use,
          prompt
        }, true).catch(err => {
          logger.error('后处理器出错', err)
        })
      }
      let mood = 'blandness'
      if (!response) {
        // await this.reply('没有任何回复', true)
        logger.info('[chatgpt]没有任何回复')
        await this.reply(`${config.tts_First_person.substring(0, 2)}${config.tts_First_person.substring(0, 2)}${config.tts_First_person.substring(0, 1)}？`, e.isGroup)
        return
      }

      // 处理某些工具 Prompt 中要求回复的 "<EMPTY>"
      if (response.trim() === "<EMPTY>") {
        // await this.reply('没有任何回复', true)
        logger.info('[chatgpt]返回"<EMPTY>"')
        return
      }

      let emotion, emotionDegree
      // 情绪提示对所有通道生效，因此标签解析/剥离也必须对所有 use 生效，不能只在 claude/bing 解析
      if (config.ttsMode === 'azure' && await AzureTTS.getEmotionPrompt(e)) {
        let ttsRoleAzure = userReplySetting.ttsRoleAzure
        const emotionReg = /\[\s*['`’‘]?(\w+)[`’‘']?\s*[,，、]\s*([\d.]+)\s*\]/
        const emotionTimes = response.match(/\[\s*['`’‘]?(\w+)[`’‘']?\s*[,，、]\s*([\d.]+)\s*\]/g)
        const emotionMatch = response.match(emotionReg)
        if (emotionMatch) {
          [emotion, emotionDegree] = [emotionMatch[1], emotionMatch[2]]
          response = (
            response.slice(0, emotionMatch.index) +
            response.slice(emotionMatch.index + emotionMatch[0].length)
          ).trim()
          const configuration = AzureTTS.supportConfigurations.find(
            (config) => config.code === ttsRoleAzure
          )
          const supportedEmotions =
            configuration?.emotion && Object.keys(configuration.emotion)
          if (supportedEmotions && supportedEmotions.includes(emotion)) {
            logger.warn(`角色 ${ttsRoleAzure} 支持 ${emotion} 情绪.`)
            await redis.set(`CHATGPT:WRONG_EMOTION:${e.sender.user_id}`, '0')
          } else {
            logger.warn(`角色 ${ttsRoleAzure} 不支持 ${emotion} 情绪.`)
            await redis.set(`CHATGPT:WRONG_EMOTION:${e.sender.user_id}`, '2')
          }
          logger.info(`情绪: ${emotion}, 程度: ${emotionDegree}`)
          if (emotionTimes.length > 1) {
            logger.warn('回复包含多个情绪项')
            // 处理包含多个情绪项的情况，后续可以考虑实现单次回复多情绪的配置
            response = response.replace(/\[\s*['`’‘]?(\w+)[`’‘']?\s*[,，、]\s*([\d.]+)\s*\]/g, '').trim()
            await redis.set(`CHATGPT:WRONG_EMOTION:${e.sender.user_id}`, '3')
          }
        } else {
          logger.warn('回复不包含情绪')
          await redis.set(`CHATGPT:WRONG_EMOTION:${e.sender.user_id}`, '1')
        }
      }
      // 记录 TTS 旧格式解析结果：后续统一保存跨轮情绪状态，非 claude/bing 通道仍按原语义丢弃给音频的值
      const ttsEmotion = emotion
      const ttsEmotionDegree = emotionDegree
      // 非 claude/bing 通道：标签已在上面剥离，但情绪只对这两条语音通道传给 generateAudio，其余丢弃
      if (use !== 'claude' && use !== 'bing') {
        emotion = undefined
        emotionDegree = undefined
      }
      // E3：所有通道统一剥离隐藏情绪标签（新协议 [emotion:x] 与旧格式），并保存跨轮情绪状态（失败静默）
      // 若 TTS 已解析旧格式标签，这里结果已无旧格式标签；新协议标签仍在此剥离，避免重复处理/空回复
      const emotionStateEnabled = config.emotionStateEnabled ?? true
      let responseEmotion = ttsEmotion
      let responseEmotionDegree = ttsEmotionDegree
      if (response && (emotionStateEnabled || /\[\s*emotion\s*[:：]/i.test(response))) {
        const parsedEmotion = extractEmotionTag(response)
        if (parsedEmotion.found) {
          if (parsedEmotion.text) {
            response = parsedEmotion.text
            responseEmotion = parsedEmotion.emotion
            responseEmotionDegree = parsedEmotion.degree
          } else {
            // 剥完为空：保留原文本，避免空回复；本轮不更新情绪状态
            responseEmotion = undefined
            responseEmotionDegree = undefined
          }
        }
      }
      if (emotionStateEnabled && responseEmotion) {
        try {
          await saveEmotionState(redis, formatEmotionStateKey(e), {
            emotion: responseEmotion,
            degree: responseEmotionDegree === undefined || responseEmotionDegree === null
              ? undefined
              : Number(responseEmotionDegree),
            at: Date.now(),
          })
        } catch {
          // Redis 状态写入失败不阻断回复
        }
      }
      if (config.sydneyMood) {
        let tempResponse = completeJSON(response)
        if (tempResponse.text) response = tempResponse.text
        if (tempResponse.mood) mood = tempResponse.mood
      } else {
        mood = ''
      }
      // 检索是否有屏蔽词 输出黑名单
      const blockWord = config.blockWords.find(word => response.toLowerCase().includes(word.toLowerCase()))
      if (blockWord) {
        logger.info(response + `\n检测到屏蔽词：${blockWord}`)
        this.reply(`${config.tts_First_person}不想回复你了QAQ哭哭，建议#结束对话`, true)
        return false
      }
      // 处理中断的代码区域
      const codeBlockCount = (response.match(/```/g) || []).length
      const shouldAddClosingBlock = codeBlockCount % 2 === 1 && !response.endsWith('```')
      if (shouldAddClosingBlock) {
        response += '\n```'
      }
      if (codeBlockCount && !shouldAddClosingBlock) {
        response = response.replace(/```$/, '\n```')
      }
      // 处理引用
      let quotemessage = []
      if (chatMessage?.quote) {
        chatMessage.quote.forEach(function (item, index) {
          if (item.text && item.text.trim() !== '') {
            quotemessage.push(item)
          }
        })
      }
      // 处理内容和引用中的图片
      const regex = /\b((?:https?|ftp|file):\/\/[-a-zA-Z0-9+&@#/%?=~_|!:,.;]*[-a-zA-Z0-9+&@#/%=~_|])/g
      let responseUrls = response.match(regex)
      let imgUrls = []
      if (responseUrls) {
        let images = await Promise.all(responseUrls.map(link => isImage(link)))
        imgUrls = responseUrls.filter((link, index) => images[index])
      }
      for (let quote of quotemessage) {
        if (quote.imageLink) imgUrls.push(quote.imageLink)
      }

      // 处理 呆毛版 连接画图插件
      if (config.drawByJsonToPlugin) {
        let json1 = response?.match(/({.*})/s)?.[1];
        let jsonTags, jsonMsg
        if (json1) {
          try {
            json1 = JSON.parse(json1);
            if (!Boolean(json1?.Tools?.match(/Stable(_|\s)Diffusion/i)))
              throw new Error("[ChatGPT]未返回绘画用JSON")
            jsonTags = json1?.tags
            jsonMsg = json1?.msg || `${config.tts_First_person}画给你啦`
            delete json1.Tools
            delete json1.tags
            delete json1.msg
            // 如果 json1 里还有key的话
            if (Object.keys(json1).length > 0)
              jsonMsg += "\n```\n" + JSON.stringify(json1, null, 2) + "\n```";
          }
          catch (err) {
            jsonTags = false
          }
        }
        // 处理 response 太长了以至于少了最后的 } 的情况
        if (!jsonTags) {
          let json2
          if (Boolean(response?.match(/"Tools": "Stable(_|\s)Diffusion"/i))) {
            json2 = response?.match(/"tags": "(.*)/si)?.[1] || response?.replace(/"Tools": "Stable(_|\s)Diffusion"|\`\`\`(json)?|"tags":?/ig, "")
            if (json2) {
              const matchMsg = json2.match(/"msg":\s*"([\s\S]*)/)?.[1]
              if (matchMsg) {
                jsonTags = json2.replace(/"msg":\s*"([\s\S]*)/, "")
                jsonMsg = matchMsg
              } else {
                jsonTags = json2;
                jsonMsg = `这个太难了，${config.tts_First_person}给你画啦`;
              }
            }
          }
        }
        // 开始调用绘画插件
        if (jsonTags) {
          // gpt的回复语句
          response = jsonMsg
          // 为角色添加作品名
          const { charactersName, processedTags } = extractCharacterName(jsonTags);
          jsonTags = processedTags;

          if (config.drawByJsonToPlugin === 'nai-plugin-1' || config.drawByJsonToPlugin === 'paimonnai-plugin') {
            // 使用nai插件
            let nai
            try {
              let { txt2img } = await import('../../nai-plugin/apps/Txt2img.js')
              nai = new txt2img();
            } catch (err) {
              try {
                let { txt2img } = await import('../../paimonnai-plugin/apps/Txt2img.js')
                nai = new txt2img();
              } catch (err) {
                console.log('[ChatGPT]调用nai插件错误-未安装nai插件')
              }
            }
            try {
              // 随机使用宽图或竖图
              let strPaint = ''
              const random_nai = Math.random();
              if (random_nai < 0.3) {
                strPaint = '宽图'
              }
              else if (random_nai < 0.6) {
                strPaint = '方图'
              }
              const new_e = Object.assign(Object.create(Object.getPrototypeOf(e)), e);
              new_e.msg = `#绘画${strPaint} ${charactersName}, ` + config.nai3PluginToPaintPrefix + ', ' + jsonTags + ', best quality, amazing quality, very aesthetic, absurdres'
              if (new_e.img)
                new_e.msg += ', Reference_Strength = 0.30';
              // 随机 smea
              const random_1 = Math.random()
              new_e.msg += random_1 < 0.50 ? '' : (random_1 < 0.75 ? ', smea, dynoff' : ', smea');
              console.log('[ChatGPT]开始调用nai插件绘画：\nmsg: ', new_e.msg)
              if (config.doNotCheckPaintPluginSuccess) {
                nai.txt2img(new_e);
              } else {
                let isTrue = await nai.txt2img(new_e);
                if (isTrue) {
                  if (!response)
                    return true
                }
                else {
                  console.log('[ChatGPT]调用nai插件错误：请检查nai插件在当前群聊能否使用');
                  response = `${config.tts_First_person}在这个群还不能使用#绘画 功能啦`;
                  new_e.reply(`${config.tts_First_person}在这个群还不能使用#绘画 功能啦`, true)
                  return false;
                }
              }
            } catch (err) {
              console.log('[ChatGPT]调用nai插件错误：', err)
            }
          }
          else if (config.drawByJsonToPlugin === 'nai-plugin-4') {
            // 使用nai插件
            let nai
            try {
              let { Text } = await import('../../nai-plugin/apps/Text.js')
              nai = new Text();
            } catch (err) {
              console.log('[ChatGPT]调用nai插件错误-未安装nai插件')
            }
            try {
              // 随机使用宽图或竖图
              let strPaint = ''
              const random_nai = Math.random();
              if (random_nai < 0.3) {
                strPaint = '--width 1216 --height 832'
              }
              else if (random_nai < 0.6) {
                strPaint = '--width 1024 --height 1024'
              }
              const new_e = Object.assign(Object.create(Object.getPrototypeOf(e)), e);
              new_e.msg = `#draw ${charactersName}, ${config.nai3PluginToPaintPrefix}, ${jsonTags}, best quality, amazing quality, very aesthetic, absurdres${strPaint}`
              if (new_e.img) {
                new_e.msg += ', --reference_strength 0.3';
              }
              // // 随机 smea
              // const random_1 = Math.random()
              // new_e.msg += random_1 < 0.50 ? '' : (random_1 < 0.75 ? ', --sm true --sm_dyn false' : ', --sm true --sm_dyn true');
              console.log('[ChatGPT]开始调用nai插件绘画：\nmsg: ', new_e.msg)
              if (config.doNotCheckPaintPluginSuccess) {
                nai.text(new_e);
              } else {
                let isTrue = await nai.text(new_e);
                if (isTrue) {
                  if (!response)
                    return true
                }
                else {
                  console.log('[ChatGPT]调用nai插件错误：请检查nai插件在当前群聊能否使用');
                  response = `${config.tts_First_person}在这个群还不能使用#绘画 功能啦`;
                  new_e.reply(`${config.tts_First_person}在这个群还不能使用#绘画 功能啦`, true)
                  return false;
                }
              }
            } catch (err) {
              console.log('[ChatGPT]调用nai插件错误：', err)
            }
          }
          else if (config.drawByJsonToPlugin === 'ap-plugin') {
            // 使用ap插件
            let ap
            try {
              let { Ai_Painting } = await import('../../ap-plugin/apps/aiPainting.js')
              ap = new Ai_Painting()
            } catch (err) {
              try {
                // ap的dev分支改名了
                let { Ai_Painting } = await import('../../ap-plugin/apps/ai_painting.js')
                ap = new Ai_Painting()
              } catch (err2) {
                console.log('[ChatGPT]调用ap插件错误-未安装ap插件')
              }
            }
            try {
              const new_e = Object.assign(Object.create(Object.getPrototypeOf(e)), e);
              new_e.msg = `#绘图 ${charactersName}, ` + config.nai3PluginToPaintPrefix + ', ' + jsonTags + ', best quality, amazing quality, very aesthetic, absurdres'
              console.log('[ChatGPT]开始调用ap插件绘画：\nmsg: ', new_e.msg);
              if (config.doNotCheckPaintPluginSuccess) {
                ap.aiPainting(new_e);
              } else {
                let isTrue = await ap.aiPainting(new_e);
                if (isTrue) {
                  if (!response)
                    return true
                }
                else {
                  console.log('[ChatGPT]调用ap插件错误：请检查ap插件在当前群聊能否使用');
                  response = `${config.tts_First_person}在这个群还不能使用#绘图 功能啦`;
                  new_e.reply(`${config.tts_First_person}在这个群还不能使用#绘图 功能啦`, true)
                  return false;
                  // TODO ap.aiPainting(e) 处于CD之类的也返回true，所以不会进入到这个else分支，有空改一改ap插件（It is forever)
                }
              }
            } catch (err) {
              console.log('[ChatGPT]调用ap插件错误：', err)
            }
          }
          else if (config.drawByJsonToPlugin === 'siliconflow-plugin-sf') {
            // 使用sf插件sf绘图
            let sf
            try {
              let { SF_Painting } = await import('../../siliconflow-plugin/apps/SF_Painting.js')
              sf = new SF_Painting()
            } catch (err) {
              console.log('[ChatGPT]调用SF插件错误-未安装SF插件')
            }
            try {
              const new_e = Object.assign(Object.create(Object.getPrototypeOf(e)), e);
              new_e.msg = `#sf绘图 ${charactersName}, ` + config.sfPluginToPaintPrefix + ', ' + jsonTags + ', best quality, amazing quality, very aesthetic, absurdres'
              console.log('[ChatGPT]开始调用sf插件绘画：\nmsg: ', new_e.msg)
              if (config.doNotCheckPaintPluginSuccess) {
                sf.sf_draw(new_e);
              } else {
                let isTrue = await sf.sf_draw(new_e);
                if (isTrue) {
                  if (!response)
                    return true
                }
                else {
                  console.log('[ChatGPT]调用sf插件错误：请检查sf插件在当前群聊能否使用');
                  response = `${config.tts_First_person}在这个群还不能使用#sf绘图 功能啦`;
                  new_e.reply(`${config.tts_First_person}在这个群还不能使用#sf绘图 功能啦`, true)
                  return false;
                }
              }
            } catch (err) {
              console.log('[ChatGPT]调用sf插件错误：', err)
            }
          }
          else if (config.drawByJsonToPlugin === 'siliconflow-plugin-mj') {
            // 使用sf插件mj绘图
            let sfmj
            try {
              let { MJ_Painting } = await import('../../siliconflow-plugin/apps/MJ_Painting.js')
              sfmj = new MJ_Painting()
            } catch (err) {
              console.log('[ChatGPT]调用SF插件错误-未安装SF插件')
            }
            try {
              const new_e = Object.assign(Object.create(Object.getPrototypeOf(e)), e);
              new_e.msg = `#mjp ${charactersName}, ` + config.sfPluginToPaintPrefix + ', ' + jsonTags + ', best quality, amazing quality, very aesthetic, absurdres'
              console.log('[ChatGPT]开始调用sf插件绘画：\nmsg: ', new_e.msg)
              if (config.doNotCheckPaintPluginSuccess) {
                sfmj.mj_draw(new_e);
              } else {
                let isTrue = await sfmj.mj_draw(new_e);
                if (isTrue) {
                  if (!response)
                    return true
                }
                else {
                  console.log('[ChatGPT]调用sf插件错误：请检查sf插件在当前群聊能否使用');
                  response = `${config.tts_First_person}在这个群还不能使用#mjp 功能啦`;
                  new_e.reply(`${config.tts_First_person}在这个群还不能使用#mjp 功能啦`, true)
                  return false;
                }
              }
            } catch (err) {
              console.log('[ChatGPT]调用sf插件错误：', err)
            }
          }
        }
      }

      const withAvatar = !chatMessage.error && avatarReply.enabled(e)
      let avatarTextSent = false
      if (withAvatar) {
        // 先完成正文发送；后续语音/图片模式继续工作，但不再重复发送正文。
        let fullText = await convertFacesAndCQCode(response, config.enableRobotAt, config.isProcessCQAtCode, config.removeCQCodeFocus, e)
        if (handler.has('chatgpt.markdown.convert')) {
          fullText = await handler.call('chatgpt.markdown.convert', this.e, { content: fullText, use, prompt })
        }
        if (config.auto_makeForwardMsg && response.length > config.auto_makeForwardMsg) {
          await this.reply(await makeForwardMsg(e, splitString_Enter(fullText, config.auto_makeForwardMsg), '完整回复'))
        } else {
          await this.reply(fullText, e.isGroup, { recallMsg: refusedRecallSeconds })
        }
        avatarTextSent = true
      }
      if (useTTS) {
        // 缓存数据
        this.cacheContent(e, use, response, prompt, quotemessage, mood, chatMessage.suggestedResponses, imgUrls)
        if (response === 'Sorry, I think we need to move on! Click “New topic” to chat about something else.') {
          this.reply('当前对话超过上限，已重置对话', false, { at: true })
          await redis.del(`CHATGPT:CONVERSATIONS_BING:${e.sender.user_id}`)
          return false
        } else if (response === 'Unexpected message author.') {
          this.reply('无法回答当前话题，已重置对话', false, { at: true })
          await redis.del(`CHATGPT:CONVERSATIONS_BING:${e.sender.user_id}`)
          return false
        } else if (response === 'Throttled: Request is throttled.') {
          this.reply('今日对话已达上限')
          return false
        }
        // 处理tts输入文本
        let ttsResponse, ttsRegex
        const regex = /^\/(.*)\/([gimuy]*)$/
        const match = config.ttsRegex.match(regex)
        if (match) {
          const pattern = match[1]
          const flags = match[2]
          ttsRegex = new RegExp(pattern, flags) // 返回新的正则表达式对象
        } else {
          ttsRegex = ''
        }
        ttsResponse = response.replace(ttsRegex, '')
        ttsResponse = removeCQCode(ttsResponse)
        // 处理azure语音会读出emoji的问题
        try {
          let emojiStrip
          emojiStrip = (await import('emoji-strip')).default
          ttsResponse = emojiStrip(ttsResponse)
        } catch (error) {
          await this.reply('依赖emoji-strip未安装，请执行pnpm install emoji-strip安装依赖', true)
        }
        // 处理多行回复有时候只会读第一行和azure语音会读出一些标点符号的问题
        ttsResponse = ttsResponse.replace(/[-:_；*;\n]/g, '，')
        // 先把“xx知道哦”回复发出去，避免过久等待合成语音
        if (!avatarTextSent && (config.alsoSendText || ttsResponse.length > parseInt(config.ttsAutoFallbackThreshold))) {
          if (config.ttsMode === 'vits-uma-genshin-honkai' && ttsResponse.length > parseInt(config.ttsAutoFallbackThreshold)) {
            await this.reply(`${config.tts_First_person}知道哦`, true, { recallMsg: !config.is_recallMsg ? 0 : 30 })
          }
          let responseText = await convertFacesAndCQCode(response, config.enableRobotAt, config.isProcessCQAtCode, config.removeCQCodeFocus, e)
          if (!avatarTextSent && handler.has('chatgpt.markdown.convert')) {
            responseText = await handler.call('chatgpt.markdown.convert', this.e, {
              content: responseText,
              use,
              prompt
            })
          }
          if (config.isConvertSentenceToArrayReply) {
            /** 包含at对象的多次回复 */
            const logicalGroups = convertSentenceToArray(responseText);
            await this.sendSegmentedReplies(logicalGroups, {
              emotion: responseEmotion,
              intensity: userEmotionIntensity,
              refusedRecallSeconds,
            });
          }
          else if (config.sf_markdownPic) {
            // sf图片模式
            try {
              if (responseText.join('')?.trim()) {
                /** 添加引用图片 */
                logger.info("[ChatGPT]" + responseText)
                const userMsg = e.img ? e.img.map(url => `<img src="${url}" width="256">`).join('\n') + "\n\n" + e.msg_bak_2 : e.msg_bak_2;
                const { markdown_screenshot } = await import('../../siliconflow-plugin/utils/markdownPic.js')
                const img = await markdown_screenshot(e.user_id, e.self_id, userMsg, responseText.join(''));
                this.reply({ ...img, origin: true }, true)
              }
            } catch (err) {
              logger.error('[ChatGPT]sf图片模式错误\n' + err)
            }
          }
          else {
            if (config.auto_makeForwardMsg && responseText.join('')?.length > config.auto_makeForwardMsg)
              this.reply(await makeForwardMsg(this.e, splitString_Enter(responseText, config.auto_makeForwardMsg), `回复 @${e.sender.card || e.sender.nickname}`));
            else
              await this.reply(responseText, e.isGroup, { recallMsg: refusedRecallSeconds })
          }
          if (quotemessage.length > 0) {
            this.reply(await makeForwardMsg(this.e, quotemessage.map(msg => `${msg.text} - ${msg.url}`)))
          }
          if (config.enableSuggestedResponses && chatMessage.suggestedResponses) {
            this.reply(`建议的回复：\n${chatMessage.suggestedResponses}`)
          }
        }
        const sendable = await generateAudio(this.e, ttsResponse, emotion, emotionDegree)
        if (sendable) {
          // 语音模式下拒绝回答等内容只以语音送出，纯文字分支根本走不到，撤回只能挂在这条语音上
          await this.reply(sendable, false, { recallMsg: refusedRecallSeconds })
        } else {
          await this.reply(`${config.tts_First_person}的儿童电话手表的麦克风好像坏了，发不出语音QAQ~`, false, { recallMsg: failedReplyRecallSeconds(config, e) })
        }
      } else if (forcePictureMode || userSetting.usePicture || (config.autoUsePicture && response.length > config.autoUsePictureThreshold)) {
        try {
          await this.renderImage(e, use, response, prompt, quotemessage, mood, chatMessage.suggestedResponses, imgUrls)
        } catch (err) {
          logger.warn('error happened while uploading content to the cache server. QR Code will not be showed in this picture.')
          logger.error(err)
          await this.renderImage(e, use, response, prompt)
        }
        if (config.enableSuggestedResponses && chatMessage.suggestedResponses) {
          this.reply(`建议的回复：\n${chatMessage.suggestedResponses}`)
        }
      } else {
        this.cacheContent(e, use, response, prompt, quotemessage, mood, chatMessage.suggestedResponses, imgUrls)
        if (response === 'Thanks for this conversation! I\'ve reached my limit, will you hit “New topic,” please?') {
          this.reply('当前对话超过上限，已重置对话', false, { at: true })
          await redis.del(`CHATGPT:CONVERSATIONS_BING:${e.sender.user_id}`)
          return false
        } else if (response === 'Throttled: Request is throttled.') {
          this.reply('今日对话已达上限')
          return false
        }
        let responseText = await convertFacesAndCQCode(response, config.enableRobotAt, config.isProcessCQAtCode, config.removeCQCodeFocus, e)
        if (!avatarTextSent && handler.has('chatgpt.markdown.convert')) {
          responseText = await handler.call('chatgpt.markdown.convert', this.e, {
            content: responseText,
            use,
            prompt
          })
        }
        // await this.reply(responseText, e.isGroup)
        if (quotemessage.length > 0) {
          this.reply(await makeForwardMsg(this.e, quotemessage.map(msg => `${msg.text} - ${msg.url}`)))
        }
        if (chatMessage?.conversation && config.enableSuggestedResponses && !chatMessage.suggestedResponses && config.apiKey) {
          try {
            chatMessage.suggestedResponses = await generateSuggestedResponse(chatMessage.conversation)
          } catch (err) {
            logger.info('生成建议回复失败', err)
          }
        }
        if (!avatarTextSent && config.isConvertSentenceToArrayReply) {
          /** 包含at对象的多次回复 */
          const logicalGroups = convertSentenceToArray(responseText);
          await this.sendSegmentedReplies(logicalGroups, {
            emotion: responseEmotion,
            intensity: userEmotionIntensity,
            refusedRecallSeconds,
          });
        }
        else if (!avatarTextSent && config.sf_markdownPic) {
          // sf图片模式
          try {
            if (responseText.join('')?.trim()) {
              /** 添加引用图片 */
              logger.info("[ChatGPT]" + responseText)
              const userMsg = e.img ? e.img.map(url => `<img src="${url}" width="256">`).join('\n') + "\n\n" + e.msg_bak_2 : e.msg_bak_2;
              const { markdown_screenshot } = await import('../../siliconflow-plugin/utils/markdownPic.js')
              const img = await markdown_screenshot(e.user_id, e.self_id, userMsg, responseText.join(''));
              this.reply({ ...img, origin: true }, true)
            }
          } catch (err) {
            logger.error('[ChatGPT]sf图片模式错误\n' + err)
          }
        }
        else if (!avatarTextSent) {
          if (config.auto_makeForwardMsg && responseText.join('')?.length > config.auto_makeForwardMsg) {
            this.reply(await makeForwardMsg(this.e, splitString_Enter(responseText, config.auto_makeForwardMsg), `回复 @${e.sender.card || e.sender.nickname}`));
          }
          else {
            this.reply(responseText, e.isGroup, {
              recallMsg: refusedRecallSeconds,
              btnData: {
                use,
                suggested: chatMessage.suggestedResponses
              }
            })
          }
        }
        if (thinking) {
          if (config.forwardReasoning) {
            let thinkingForward = await common.makeForwardMsg(e, [thinking], '思考过程')
            this.reply(thinkingForward)
          } else {
            logger.info('思考过程', thinking)
          }
        }

        if (config.enableSuggestedResponses && chatMessage.suggestedResponses) {
          this.reply(`建议的回复：\n${chatMessage.suggestedResponses}`)
        }
      }
      if (withAvatar) await avatarReply.send(e, response, chatMessage.actualProviderId || profile.id)
    } catch (err) {
      logger.error(err)
      if (err === 'Error: {"detail":"Conversation not found"}') {
        await this.destroyConversations(err)
        await this.reply('当前对话异常，已经清除，请重试', true, { recallMsg: failedReplyRecallSeconds(config, e) })
      } else {
        let errorMessage = err?.message || err?.data?.message || (typeof (err) === 'object' ? JSON.stringify(err) : err) || '未能确认错误类型！'
        errorMessage = hidePrivacyInfo(errorMessage);
        if (forcePictureMode || userSetting.usePicture || (config.autoUsePicture && errorMessage.length > config.autoUsePictureThreshold)) {
          await this.renderImage(e, use, `出现异常,错误信息如下 \n \`\`\`${errorMessage}\`\`\``, prompt)
        } else {
          await this.reply(`出现错误：${errorMessage.substring(0, 200)}`, true, { recallMsg: failedReplyRecallSeconds(config, e) })
        }
        if (e.checkAndExecuteContent?.length) {
          await this.reply(e.checkAndExecuteContent);
        }
      }
    } finally {
      // 自主回复没有 start 过，自然不能 end：否则会把用户正在进行的对话标记删掉，
      // 等于替用户解除了并发保护；排队模式也没 start 过冷却。
      if (!automatic && !queueMode) ChatCooldown.end(e.user_id, e.group_id)
    }
  }

  async chatgpt1(e) {
    return await this.otherMode(e, 'api', /#(图片)?chat1/)
  }

  async chatglm(e) {
    return await this.otherMode(e, 'chatglm')
  }

  async claude(e) {
    return await this.otherMode(e, 'claude', /#(图片)?claude/)
  }

  async gemini(e) {
    return await this.otherMode(e, 'gemini', /#(图片)?gemini/)
  }

  /**
   * E5：分段回复发送。adaptiveReplyDelayEnabled 为 false 时沿用旧逻辑（每段后随机 2~7 秒）；
   * 开启时用 planGroupDelays 按每组的纯文本长度/情绪计算间隔（末组 delay=0，不再等待）。
   * 发送内容始终是原始 logicalGroups：分组里的 at 等 segment 对象不会被 plan 的文本结果替换或丢失。
   */
  async sendSegmentedReplies(logicalGroups, { emotion, intensity = 0, refusedRecallSeconds = 0 } = {}) {
    const groups = Array.isArray(logicalGroups) ? logicalGroups : []
    if (Config.adaptiveReplyDelayEnabled === false) {
      for (let i = 0; i < groups.length; i++) {
        await this.reply(groups[i], false, { recallMsg: refusedRecallSeconds });
        await sleep_zz(Math.random() * 5000 + 2000);
      }
      return
    }
    const delays = planGroupDelays(groups, { emotion, intensity })
    for (let i = 0; i < groups.length; i++) {
      await this.reply(groups[i], false, { recallMsg: refusedRecallSeconds });
      if (delays[i] > 0) await sleep_zz(delays[i]);
    }
  }

  async cacheContent(e, use, content, prompt, quote = [], mood = '', suggest = '', imgUrls = []) {
    if (!Config.enableToolbox) {
      return
    }
    let cacheData = {
      file: '',
      status: ''
    }
    cacheData.file = randomString()
    const cacheresOption = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        content: {
          content: Buffer.from(content).toString('base64'),
          prompt: Buffer.from(prompt).toString('base64'),
          senderName: e.sender.nickname,
          style: Config.toneStyle,
          mood,
          quote,
          group: e.isGroup ? e.group.name : '',
          suggest: suggest ? suggest.split('\n').filter(Boolean) : [],
          images: imgUrls
        },
        model: use,
        bing: use === 'bing',
        chatViewBotName: Config.chatViewBotName || '',
        entry: cacheData.file,
        userImg: `https://q1.qlogo.cn/g?b=qq&s=0&nk=${e.sender.user_id}`,
        botImg: `https://q1.qlogo.cn/g?b=qq&s=0&nk=${getUin(e)}`,
        cacheHost: Config.serverHost,
        qq: e.sender.user_id
      })
    }
    const cacheres = await fetch(Config.viewHost ? `${Config.viewHost}/` : `http://127.0.0.1:${Config.serverPort || 3321}/` + 'cache', cacheresOption)
    if (cacheres.ok) {
      cacheData = Object.assign({}, cacheData, await cacheres.json())
    } else {
      cacheData.error = '渲染服务器出错！'
    }
    cacheData.status = cacheres.status
    return cacheData
  }

  async renderImage(e, use, content, prompt, quote = [], mood = '', suggest = '', imgUrls = []) {
    let cacheData = await this.cacheContent(e, use, content, prompt, quote, mood, suggest, imgUrls)
    // const template = use !== 'bing' ? 'content/ChatGPT/index' : 'content/Bing/index'
    if (!cacheData || cacheData.error || cacheData.status != 200) {
      await this.reply(`出现错误：${cacheData?.error || 'server error ' + (cacheData?.status || 'unknown')}`, true)
    } else {
      await this.reply(await renderUrl(e, (Config.viewHost ? `${Config.viewHost}/` : `http://127.0.0.1:${Config.serverPort || 3321}/`) + `page/${cacheData.file}?qr=${Config.showQRCode ? 'true' : 'false'}`, {
        retType: Config.quoteReply ? 'base64' : '',
        Viewport: {
          width: parseInt(Config.chatViewWidth),
          height: parseInt(parseInt(Config.chatViewWidth) * 0.56)
        },
        func: (parseFloat(Config.live2d) && !Config.viewHost) ? 'window.Live2d == true' : '',
        deviceScaleFactor: parseFloat(Config.cloudDPR)
      }), e.isGroup && Config.quoteReply)
    }
  }

  async getAllConversations(e) {
    const use = Config.defaultProviderId
    return await this.getConversations(e)
  }

  async joinConversation(e) {
    let ats = e.message.filter(m => m.type === 'at')
    let use = Config.defaultProviderId
    if (ats.length === 0) {
      await this.reply('指令错误，使用本指令时请同时@某人', true)
      return false
    } else {
      let at = ats[0]
      let qq = at.qq
      let atUser = _.trimStart(at.text, '@') || _.trimStart(at.name, '@')
      // 本指令搬的是「某个账号自己的私聊会话」，与群共用设置无关，所以直接按账号算 scope。
      // 旧写法先算一个「空 scope」的键（末尾留下冒号）再直接 `+ qq` 当分隔符：
      // 键格式一改就静默拼出一个谁也读不到的键，不抛异常、不告警，只能靠这里显式构造来杜绝。
      const fromKey = conversationKeyOf(qq)
      const toKey = conversationKeyOf(e.sender.user_id)
      if (!fromKey || !toKey) {
        await this.reply('指令错误，取不到要加入的账号', true)
        return false
      }
      let target = await redis.get(fromKey)
      await redis.set(toKey, target)
      await this.reply(`加入${atUser}的对话成功`)
    }
  }

  async totalAvailable(e) {
    if (resolveProvider().type !== 'api') return this.reply('请先切换到 Chat API 提供商')
    // 查询OpenAI API剩余试用额度
    let subscriptionRes = await newFetch(`${Config.openAiBaseUrl}/dashboard/billing/subscription`, {
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + Config.apiKey
      }
    })

    function getDates() {
      const today = new Date()
      const tomorrow = new Date(today)
      tomorrow.setDate(tomorrow.getDate() + 1)

      const beforeTomorrow = new Date(tomorrow)
      beforeTomorrow.setDate(beforeTomorrow.getDate() - 100)

      const tomorrowFormatted = formatDate2(tomorrow)
      const beforeTomorrowFormatted = formatDate2(beforeTomorrow)

      return {
        end: tomorrowFormatted,
        start: beforeTomorrowFormatted
      }
    }

    let subscription = await subscriptionRes.json()
    let {
      hard_limit_usd: hardLimit,
      access_until: expiresAt
    } = subscription
    const {
      end,
      start
    } = getDates()
    let usageRes = await newFetch(`${Config.openAiBaseUrl}/dashboard/billing/usage?start_date=${start}&end_date=${end}`, {
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + Config.apiKey
      }
    })
    let usage = await usageRes.json()
    const { total_usage: totalUsage } = usage
    expiresAt = formatDate(new Date(expiresAt * 1000))
    let left = hardLimit - totalUsage / 100
    this.reply('总额度：$' + hardLimit + '\n已经使用额度：$' + totalUsage / 100 + '\n当前剩余额度：$' + left + '\n到期日期(UTC)：' + expiresAt)
  }

  /**
   * 其他模式
   * @param e
   * @param mode
   * @param {string|RegExp} pattern
   * @returns {Promise<boolean>}
   */
  async otherMode(e, mode, pattern = `#${mode}`) {
    if (!Config.allowOtherMode) {
      return false
    }
    let ats = e.message.filter(m => m.type === 'at')
    if (!(e.atme || e.atBot) && ats.length > 0) {
      if (Config.debug) {
        logger.mark('艾特别人了，没艾特我，忽略' + pattern)
      }
      return false
    }
    // #chat1 / #chatglm / #claude / #gemini 的兼容入口。这几个方法目前没有 rule 接线，
    // 闸门留在这里是为了它们哪天重新挂上规则时不必再补一次。
    if (!isBotReplyAllowed(e, { label: `其他模式 ${mode}` })) return false
    let prompt = _.replace(e.msg.trimStart(), pattern, '').trim()
    if (prompt.length === 0) {
      return false
    }
    let forcePictureMode = e.msg.trimStart().startsWith('#图片')
    await this.abstractChat(e, prompt, mode, forcePictureMode)
    return true
  }
}
