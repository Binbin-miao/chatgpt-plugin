import plugin from '../../../lib/plugins/plugin.js'
import { Config } from '../utils/config.js'
import { getStore } from '../utils/memory/v2.js'
import { canonicalFactKey, normalizedFactValue } from '../utils/memory/store.js'
import {
  findCrossGroupPromotionCandidates,
  formatPromotionPreview,
  applyCrossGroupPromotions,
} from '../utils/memory/crossGroupPromotion.js'

/**
 * M7 跨群复现自动升级的指令入口（仅 Bot 主人，无后台扫描、无定时器）。
 *
 * - `#跨群记忆提升`        只读预览（dry-run）：列出在 ≥N 个群的 user_group 记忆里都出现的事实；
 * - `#跨群记忆提升 确认`    真正写入 scope='user' 的跨群个人记忆（需明确二次词「确认」）。
 *
 * 资源与边界（spec 第 2、3 节）：
 * - 只查指令发送者本人的记忆：已授权采集群 + 当前群，逐个 `listByScope`（有界 ≤1000 条）；
 * - 写入走 store 现有 `applyFact`（不构造不存在的字段），source 标记 `cross-group-promoted`，
 *   同 canonical factKey + 规范化 factValue 已存在则跳过、不重复写；
 * - 证据取源记忆已有的原始证据（≤8 条、只保留本人发送的），读不到就计失败而不伪造；
 * - 无模块级缓存/定时器，全部状态在单次指令内释放。
 */

/** 单次指令最多读取的 user_group 记忆条数（有界，避免把该用户全部记忆一次拉进内存） */
const PROMOTION_ROW_LIMIT = 1000
/** 单次最多查询的群数（授权群列表可能很长，超出部分忽略） */
const PROMOTION_MAX_GROUPS = 50
/** 单条记忆最多沿用的原始证据条数（与 store.validateCandidateShape 的上限一致） */
const PROMOTION_MAX_EVIDENCE = 8
/** 证据集合键沿用 utils/memory/store.js 的数据模型：CHATGPT:MEMORY:V2:evd:{memoryId} */
const EVIDENCE_KEY_PREFIX = 'CHATGPT:MEMORY:V2:evd:'
/** 跨群提升写入的来源标记（用于区分普通写入、便于追溯） */
const PROMOTION_SOURCE = 'cross-group-promoted'
/** store.validateCandidateShape 接受的 kind 集合 */
const PROMOTION_KINDS = ['identity', 'preference', 'relationship', 'plan', 'group_rule', 'experience', 'episode']

/** 该主人可查询的群：已授权采集（switchOn）的群 + 当前所在群；去重、有界 */
function candidateGroupIds(e) {
  const groups = Array.isArray(Config.memoryGroupCapture?.groups) ? Config.memoryGroupCapture.groups : []
  const ids = new Set()
  for (const item of groups) {
    if (ids.size >= PROMOTION_MAX_GROUPS) break
    if (item && item.groupId && item.switchOn) ids.add(String(item.groupId))
  }
  if (e?.group_id) ids.add(String(e.group_id))
  return [...ids].slice(0, PROMOTION_MAX_GROUPS)
}

/** 归一键：与 store 的槽位去重口径一致（canonical factKey + 规范化 factValue） */
function promotionValueKey(factKey, factValue) {
  return `${canonicalFactKey(factKey)}\u0000${normalizedFactValue(factValue)}`
}

/** 候选与源记忆的关联键：findCrossGroupPromotionCandidates 的 factKey/factValue 取自首条源记忆的 trim 原值 */
function sourceKeyOf(factKey, factValue) {
  return `${String(factKey ?? '').trim()}\u0000${String(factValue ?? '').trim()}`
}

/**
 * 收集该用户的 user_group 记忆行（有界 ≤PROMOTION_ROW_LIMIT 条）。
 * 只取跨群提升需要的少量字段，不复制整条记忆（R2）；只保留 active 且 ownerId 为本人者。
 */
async function collectUserGroupRows(store, userId, groupIds) {
  const rows = []
  for (const groupId of groupIds) {
    if (rows.length >= PROMOTION_ROW_LIMIT) break
    const memories = await store.listByScope({ scope: 'user_group', ownerId: userId, groupId })
    for (const memory of Array.isArray(memories) ? memories : []) {
      if (rows.length >= PROMOTION_ROW_LIMIT) break
      if (!memory || memory.scope !== 'user_group' || memory.status !== 'active') continue
      if (String(memory.ownerId ?? '') !== String(userId)) continue
      rows.push({
        groupId: String(memory.groupId || groupId),
        scope: 'user_group',
        userId,
        factKey: memory.factKey,
        factValue: memory.factValue,
        text: memory.text,
        kind: memory.kind,
        confidence: memory.confidence,
        importance: memory.importance,
        memoryId: memory.id,
      })
    }
  }
  return rows
}

/**
 * 读取候选对应源记忆的原始证据（≤PROMOTION_MAX_EVIDENCE 条，只保留本人发送的）：
 * 升格为 scope='user' 的记忆仍需要本人的原始消息作证据（store.validateEvidenceOwnership）。
 * 读不到证据不是异常，返回空数组由调用方计入失败，绝不伪造消息 ID。
 */
async function readSourceEvidence(redis, memoryIds, userId) {
  const evidenceMap = {}
  const evidenceMessageIds = []
  if (!redis || typeof redis.sMembers !== 'function') return { evidenceMap, evidenceMessageIds }
  for (const memoryId of memoryIds) {
    if (evidenceMessageIds.length >= PROMOTION_MAX_EVIDENCE) break
    let raw = []
    try {
      raw = await redis.sMembers(`${EVIDENCE_KEY_PREFIX}${memoryId}`)
    } catch {
      continue
    }
    for (const item of Array.isArray(raw) ? raw : []) {
      if (evidenceMessageIds.length >= PROMOTION_MAX_EVIDENCE) break
      let ev
      try {
        ev = JSON.parse(item)
      } catch {
        continue
      }
      if (!ev || !ev.m || String(ev.s ?? '') !== String(userId)) continue
      const id = String(ev.m)
      if (evidenceMap[id]) continue
      evidenceMap[id] = {
        groupId: String(ev.g ?? ''),
        senderId: String(ev.s ?? userId),
        role: String(ev.r ?? ''),
        time: Number(ev.t) || 0,
      }
      evidenceMessageIds.push(id)
    }
  }
  return { evidenceMap, evidenceMessageIds }
}

/**
 * 跨群复现提升主流程（导出便于测试）。
 *
 * @param {Object} e 主人消息事件（用发送者本人 userId 的记忆）
 * @param {{ apply?: boolean }} [options] apply=false 只预览（不写）；true 才写入
 * @returns {Promise<string>} 回复文本
 */
export const runCrossGroupPromotion = async (e, { apply = false } = {}) => {
  const userId = String(e?.user_id ?? e?.sender?.user_id ?? '')
  if (!userId) return '无法确定你的用户 ID，已取消。'
  const groupIds = candidateGroupIds(e)
  if (!groupIds.length) return '没有可查询的记忆群（需先在锅巴「授权采集群」勾选群，或在已授权群里执行）。'
  const store = getStore()
  const rows = await collectUserGroupRows(store, userId, groupIds)
  const minGroups = Math.max(2, Math.floor(Number(Config.crossGroupPromotionMinGroups) || 2))
  const candidates = findCrossGroupPromotionCandidates(rows, { minGroups })
  if (!candidates.length) return `没有发现跨群复现的记忆（同一条事实需至少在 ${minGroups} 个不同群出现）。`
  if (!apply) {
    const preview = formatPromotionPreview(candidates)
    return `${preview || '【跨群复现候选】'}\n共 ${candidates.length} 条候选（只读预览，未写入）。确认提升请发送「#跨群记忆提升 确认」。`
  }

  // 已存在的跨群个人记忆：同 canonical factKey + 规范化 factValue 视为已写，跳过不重复写
  const existing = await store.listByScope({ scope: 'user', ownerId: userId, groupId: '' })
  const existingKeys = new Set()
  for (const memory of Array.isArray(existing) ? existing : []) {
    if (!memory || memory.status !== 'active') continue
    existingKeys.add(promotionValueKey(memory.factKey, memory.factValue))
  }
  // 候选 → 源记忆 id（用于读取原始证据）；只针对本次读到的行，不额外扫描
  const sources = new Map()
  for (const row of rows) {
    if (!row.memoryId) continue
    const key = sourceKeyOf(row.factKey, row.factValue)
    if (!sources.has(key)) sources.set(key, [])
    sources.get(key).push(String(row.memoryId))
  }

  let written = 0
  let skipped = 0
  let failed = 0
  const write = async candidate => {
    const valueKey = promotionValueKey(candidate.factKey, candidate.factValue)
    if (existingKeys.has(valueKey)) {
      skipped++
      return { ok: true, skipped: true }
    }
    const kind = PROMOTION_KINDS.includes(candidate.kind) ? candidate.kind : 'preference'
    const confidence = Number(candidate.confidence)
    const importance = Number(candidate.importance)
    const text = String(candidate.text || candidate.factValue || '').trim().slice(0, 500)
    if (!text || !(confidence > 0 && confidence <= 1) || !Number.isFinite(importance) || importance < 0 || importance > 1) {
      failed++
      return { ok: false, reason: '候选字段不合法' }
    }
    try {
      const { evidenceMap, evidenceMessageIds } = await readSourceEvidence(
        store.redis,
        sources.get(sourceKeyOf(candidate.factKey, candidate.factValue)) || [],
        userId
      )
      if (!evidenceMessageIds.length) {
        failed++
        return { ok: false, reason: '缺少原始证据' }
      }
      const result = await store.applyFact({
        operation: 'add',
        scope: 'user',
        subjectId: userId,
        kind,
        factKey: candidate.factKey,
        factValue: candidate.factValue,
        text,
        confidence,
        importance,
        evidenceMessageIds,
      }, {
        groupId: '',
        source: PROMOTION_SOURCE,
        evidenceMap,
        maxMemoriesPerUser: Number(Config.maxMemoriesPerUser) || 100,
        eventRetentionDays: Number(Config.memoryGroupCapture?.eventRetentionDays) || 90,
      })
      if (!result?.ok) {
        failed++
        return { ok: false, reason: result?.reason || '写入失败' }
      }
      written++
      existingKeys.add(valueKey)
      return result
    } catch (err) {
      failed++
      return { ok: false, reason: err?.message || '写入异常' }
    }
  }
  await applyCrossGroupPromotions(candidates, { apply: true, write })
  return `跨群记忆提升完成：写入 ${written} 条${skipped ? `，已存在跳过 ${skipped} 条` : ''}${failed ? `，失败 ${failed} 条` : ''}。`
}

export class memoryMaintenance extends plugin {
  constructor () {
    super({
      name: 'ChatGPT-Plugin 记忆维护',
      dsc: '仅 Bot 主人：跨群复现记忆提升（#跨群记忆提升 预览 / #跨群记忆提升 确认 写入）',
      event: 'message',
      priority: 10,
      rule: [
        { reg: '^#跨群记忆提升\\s*$', fnc: 'previewPromotion', permission: 'master' },
        { reg: '^#跨群记忆提升\\s+确认\\s*$', fnc: 'applyPromotion', permission: 'master' }
      ]
    })
  }

  async previewPromotion (e) {
    if (!e.isMaster) return false
    try {
      await e.reply(await runCrossGroupPromotion(e, { apply: false }), true)
    } catch (err) {
      await e.reply(`跨群记忆提升预览失败：${err?.message || err}`, true)
    }
    return true
  }

  async applyPromotion (e) {
    if (!e.isMaster) return false
    try {
      await e.reply(await runCrossGroupPromotion(e, { apply: true }), true)
    } catch (err) {
      await e.reply(`跨群记忆提升失败：${err?.message || err}`, true)
    }
    return true
  }
}
