/**
 * 每日批量提炼任务（锅巴 EasyCron 配置，修改后重启生效）
 *
 * - 只处理已结束的北京时间自然日
 * - 断点游标：group policy 的 lastDailyEnd，逐日推进，漏跑自动补提炼
 * - 幂等：任务唯一（group+day），completed 且内容哈希一致则跳过
 * - 失败重试：runDaily（drainDueWindows）对每个窗口**当日最多尝试 3 次**，
 *   节奏 0/5/10min（第 1 次立即，每次失败后固定等 backoffBaseMs=5min 再试；
 *   第 3 次仍失败则当日额度耗尽，任务留 pending 等次日 runDaily 继续）
 * - 总尝试上限 MAX_ATTEMPTS（默认 20，跨天累计）：达到即 failed 终态，不再自动重试；
 *   手动重置 failed 任务时 attemptCount 归零（重新给完整预算）
 * - 手动 #立即提取（waitRetry=false，flushDueWindows）不等退避，失败即返回
 * - 错误分类：网络错误 / 429 / 5xx 可重试；其他 4xx（鉴权失败等确定性错误）短路直接 failed
 * - 分片断点：窗口按 token 上限分片，每片成功即持久化（task.chunksDone），
 *   失败重试时 resumeChunks 命中跳过已成功片，只重试失败片
 * - 崩溃恢复：running 超过 10 分钟重置为 pending
 */

import { Config } from '../config.js'
import { MemoryStore, normalizeRetentionDays } from './store.js'
import { runExtraction, toPromptRows, isRetryableLLMError, MEMORY_INPUT_TOKEN_LIMIT } from './extractor.js'
import { contentHash } from './capture.js'
import { compressMemoryScope } from './compression.js'
import { tokenize, relevanceScore } from './recall.js'

const DEFAULT_CRON = '0 0 4 * * ? *'
// 总尝试上限（跨 runDaily 日累计；配合每日 MAX_ATTEMPTS_PER_RUN 次额度）
const MAX_ATTEMPTS = 20
// 每次 runDaily 单窗口当日尝试额度（节奏 0/5/10min：2 次失败等待 × backoffBaseMs）
const MAX_ATTEMPTS_PER_RUN = 3
const MAX_WINDOWS_PER_SCAN = 2
const CRASH_TIMEOUT_MS = 10 * 60 * 1000
/** 关闭群清理单轮上限：一次清太多群会长时间占住事件循环（只限清理，打标不设限） */
const MAX_SWEEP_GROUPS = 50
const DAY_MS = 86400000

/** now 接受毫秒或秒级时间戳，统一为秒（dailyTask 其余逻辑均为秒） */
function normalizeNowSec(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return Math.floor(Date.now() / 1000)
  return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n)
}

/* ================= 北京时间工具 ================= */

/** 北京时间偏移（中国无夏令时） */
const BJT_OFFSET = 8 * 3600 * 1000

/** 时间戳 → 北京时间 YYYY-MM-DD */
export function dayKey(ts) {
  const d = new Date(Number(ts) * 1000 + BJT_OFFSET)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

/** 北京时间 YYYY-MM-DD → 当日 00:00 时间戳（秒） */
export function dayToTs(day) {
  const [y, m, d] = day.split('-').map(Number)
  return Math.floor(Date.UTC(y, m - 1, d) / 1000) - BJT_OFFSET / 1000
}

export function nextDayKey(day) {
  return dayKey(dayToTs(day) + 86400)
}

export function yesterdayKey() {
  return dayKey(Math.floor(Date.now() / 1000) - 86400)
}

export function todayKey() {
  return dayKey(Math.floor(Date.now() / 1000))
}

/** 归一化 cron：只保留前 6 段（TRSS task 机制会 slice(0,6)），不可解析回退默认 */
export function normalizeCron(cron) {
  const raw = (cron || DEFAULT_CRON).trim()
  const parts = raw.split(/\s+/).slice(0, 6)
  if (parts.length === 5) parts.unshift('0') // 5 段（分 时 日 月 周）补秒
  const candidate = parts.join(' ')
  if (candidate.split(/\s+/).length !== 6) return '0 0 4 * * ?'
  // 简单字段校验：每段只能是数字/星/问号/逗号/斜杠/减号
  for (const p of candidate.split(/\s+/)) {
    if (!/^[*?0-9,\-/]+$/.test(p)) return '0 0 4 * * ?'
  }
  return candidate
}

export class DailyConsolidation {
  constructor(options = {}) {
    this.store = options.store || new MemoryStore()
    this.processing = false
    // 可注入项供测试：失败重试固定等待间隔（生产默认 5min，实现 0/5/10min 节奏）、sleep 实现
    this.backoffBaseMs = options.backoffBaseMs ?? 5 * 60 * 1000
    this.sleepMs = options.sleepMs ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  }

  cfg() {
    const g = Config.memoryGroupCapture || {}
    return {
      groups: g.groups || [],
      inputTokenLimit: MEMORY_INPUT_TOKEN_LIMIT,
      rawRetentionDays: normalizeRetentionDays(g.rawRetentionDays, 30),
      // 临时事件（episode/plan）的默认有效期，独立于原文保留天数；锅巴面板不暴露，改配置即可
      eventRetentionDays: Number(g.eventRetentionDays) || 90,
      // 关闭采集的群，其记忆保留天数（0 = 永不自动清理）
      closedGroupRetentionDays: normalizeRetentionDays(g.closedGroupRetentionDays, 90),
      maxAttempts: MAX_ATTEMPTS,
      // 提炼供应商：条目 ID 或 'current'（跟随全局对话模型），对应锅巴「提炼模型来源」
      use: typeof g.provider === 'string' && g.provider ? g.provider : 'current',
    }
  }

  /** 每日任务入口（EasyCron 触发）；overrideCfg 供测试/自定义覆盖 */
  async runDaily(overrideCfg = null) {
    if (!Config.enableMemory) return { skipped: true, reason: '总开关未启用' }
    if (this.processing) return { skipped: true, reason: '上次任务仍在执行' }
    this.processing = true
    try {
      const cfg = { ...this.cfg(), ...(overrideCfg || {}) }
      const groups = MemoryStore.authorizedGroups(cfg.groups)
      const report = { groups: [] }
      for (const g of groups) {
        const groupReport = await this.processGroupDaily(g.groupId, cfg)
        report.groups.push({ groupId: g.groupId, ...groupReport })
      }
      // 同步按作用域检查容量：不要求当天在群里发言，只对严格 >95% 的作用域增加独立 POST。
      // 每个作用域本轮最多一次；压缩没到 70% 只告警，不重试请求。
      try {
        const scopes = await this.store.listCompressionScopes({
          maxMemoriesPerUser: Config.maxMemoriesPerUser,
          maxMemoriesPerGroup: Config.maxMemoriesPerGroup,
        })
        report.compression = []
        for (const scopeInfo of scopes) {
          report.compression.push({
            scope: scopeInfo.scope, ownerId: scopeInfo.ownerId, groupId: scopeInfo.groupId,
            ...await compressMemoryScope({ store: this.store, scopeInfo, cfg, llm: cfg.compressionLLM || cfg.llm }),
          })
        }
      } catch (err) {
        logger?.warn?.(`[MemoryV2] 每日记忆压缩扫描失败，保留原记忆：${err.message}`)
        report.compressionError = err.message
      }
      // 无论压缩模型成功与否，确定性过期清理都独立执行。
      const removed = await this.store.deleteExpired(30)
      report.expiredRemoved = removed
      // 关闭采集的群（不在授权列表）：首次只打标，满保留期才清记忆，不清原文以外的授权群数据
      try {
        report.closedGroupsSweep = await this.sweepClosedGroups(cfg)
      } catch (err) {
        logger?.warn?.(`[MemoryV2] 关闭群清理失败，数据保持原样：${err.message}`)
        report.closedGroupsSweepError = err.message
      }
      logger?.info?.(`[MemoryV2] 每日提炼完成: ${JSON.stringify(report)}`)
      return report
    } finally {
      this.processing = false
    }
  }

  /**
   * 清理「已不在授权列表」的群记忆（在逐群 cleanupExpiredRaw 之后执行）
   *
   * 语义（spec D5/D6）：
   * - 非授权群没有 closedAt → 本轮只打标，不删（防止面板取消选中被第二天清空）
   * - 有 closedAt 且 retentionDays > 0 且已满期 → `clearGroupMemories`：**只清记忆与索引**，
   *   不动原文（原文只归 rawRetentionDays）、不动 policy（lastDailyEnd 一删，重新授权会把残留原文整段重提炼）
   * - retentionDays = 0 → 永不自动清理
   * - 授权中的群 → 不可清理；若还留着历史 closedAt 则**顺手清掉**（自愈，计入 healed）：
   *   面板重新勾选不走 #群记忆开启，旧 closedAt 会让「下次取消选中」直接满期被清
   *
   * @param {Object} cfg cfg() 结果（测试可直接注入 groups / closedGroupRetentionDays）
   * @returns {Promise<{scanned: number, marked: number, healed: number, purged: number, purgedGroups: Array}>}
   */
  async sweepClosedGroups(cfg = this.cfg()) {
    const store = this.store
    const now = Date.now()
    const retentionDaysValue = normalizeRetentionDays(cfg.closedGroupRetentionDays, 90)
    const rawRetentionDays = normalizeRetentionDays(cfg.rawRetentionDays, 30)
    const authorized = new Set(MemoryStore.authorizedGroups(cfg.groups).map(g => g.groupId))
    const purgedGroups = []
    let scanned = 0
    let marked = 0
    let healed = 0

    const memoryGroups = new Set(await store.listGroupsWithData())
    // 文件模式没有 TTL：只在原文里出现过、从未提炼过的群不在 grp 索引中，
    // 必须把原文目录也纳入扫描，否则关闭后这些群的 ndjson 永远不会过期。
    const candidates = new Set(memoryGroups)
    if (store.memoryStorage() === 'file') {
      for (const gid of await store.rawStore.listGroups()) candidates.add(gid)
    }

    for (const gid of candidates) {
      const policy = await store.getPolicy(gid)
      const closedAt = Number(policy.closedAt || 0)
      if (authorized.has(gid)) {
        // 自愈：重新授权的群不该背着他日的关闭时间戳
        if (closedAt) {
          await store.clearGroupClosedAt(gid)
          healed++
          logger?.info?.(`[MemoryV2] 群 ${gid} 已重新授权，清除历史关闭标记 ${policy.closedAt}`)
        }
        continue
      }
      scanned++
      // 原文只按 rawRetentionDays 过期。redis 模式有 TTL 兜底，文件模式没有，
      // 关闭群又不在逐群提炼循环里，所以必须在这里主动删过期日期文件。
      if (rawRetentionDays > 0) await store.cleanupExpiredRaw(gid, rawRetentionDays)
      if (!closedAt) {
        // 首次发现：只打标，留着完整的反悔窗口（只有原文、没有记忆的群不写 policy）
        if (memoryGroups.has(gid) && await store.markGroupClosed(gid, now)) marked++
        continue
      }
      if (retentionDaysValue <= 0) continue
      if (now - closedAt < retentionDaysValue * DAY_MS) continue
      // 上限只限「清理」这一个动作：打标与自愈照常走完全部群，多出的清理留到下一轮
      if (purgedGroups.length >= MAX_SWEEP_GROUPS) continue
      const result = await store.clearGroupMemories(gid)
      purgedGroups.push({ groupId: gid, memories: result.memoryIds })
      logger?.info?.(`[MemoryV2] 群 ${gid} 关闭已满 ${retentionDaysValue} 天，清理 ${result.memoryIds} 条记忆（原文按 ${rawRetentionDays} 天保留）`)
    }

    const summary = { scanned, marked, healed, purged: purgedGroups.length, purgedGroups }
    // 状态展示（#群记忆状态）读这两个字段；写入失败不影响清理结果
    await store.setMeta({ lastSweepAt: now, lastSweepPurged: purgedGroups.length })
    return summary
  }

  /**
   * 处理单个群的每日提炼
   * @param {string} groupId
   * @param {Object} cfg
   * @param {Object} [options] { includeToday: boolean, waitRetry: boolean }
   *   includeToday: 立即提取时允许处理今天
   *   waitRetry: 默认 true（后台 runDaily）失败按退避等待当天重试；
   *              false（手动 #立即提取）只消化当前到期任务，失败即返回等下次自动重试
   */
  async processGroupDaily(groupId, cfg, options = {}) {
    const store = this.store
    const gid = String(groupId)

    // 1. 清理过期原文
    await store.cleanupExpiredRaw(gid, cfg.rawRetentionDays)

    // 2. 崩溃恢复
    await this.recoverCrashedTasks(gid)

    // 3. 断点游标推进，入队已结束自然日
    const policy = await store.getPolicy(gid)
    let cursor = policy.lastDailyEnd || null
    if (!cursor) {
      const range = await store.getRawTimeRange(gid)
      if (!range) {
        // 无任何原文：不推进游标（保持空），下次从首条消息所在日重新定位，
        // 避免历史补录（如 #群记忆开启 补录 24h）的消息因游标已越过而被永久跳过
        return { queued: 0, lastDailyEnd: policy.lastDailyEnd || '' }
      }
      cursor = dayKey(range.minTime)
    } else {
      cursor = nextDayKey(cursor)
    }

    const bound = options.includeToday ? todayKey() : yesterdayKey()
    let queued = 0
    let guard = 0
    // lastDailyEnd 语义 = 已入队的最后一天；lastProcessed 只记录"实际有内容处理"的最后一天：
    // 无原文的空日不推进游标，之后补录到该日的消息仍会在后续扫描中被覆盖，避免漏提炼
    let lastProcessed = null
    while (cursor <= bound && guard < 400) {
      const dayStart = dayToTs(cursor)
      const dayRows = await store.getRawMessages(gid, dayStart, dayStart + 86400 - 1)
      if (dayRows.length > 0) {
        if (await this.ensureTask(gid, cursor)) queued++
        lastProcessed = cursor
      }
      cursor = nextDayKey(cursor)
      guard++
    }
    // 只在实际处理过内容时才推进游标；否则保持原值（空日/区间外不推进，下次仍可覆盖）
    const newCursor = lastProcessed || policy.lastDailyEnd || ''
    if (newCursor) await store.setPolicy(gid, { lastDailyEnd: newCursor })

    // 3.5 消化悬空的 needsReextract 标记（游标范围外的 dirty 任务，如"立即提取后又有新消息"的今天）
    const requeuedDirty = await this.requeueDirtyTasks(gid)

    // 4. 处理到期任务：后台 runDaily 按退避真实等待当天完成多次轮询；
    //    手动 #立即提取（waitRetry=false）不等退避，失败即返回，重试留给下次 runDaily/手动
    const processed = options.waitRetry === false
      ? await this.flushDueWindows(gid, cfg)
      : await this.drainDueWindows(gid, cfg)
    return { queued, requeuedDirty, processed, lastDailyEnd: newCursor }
  }

  /**
   * 只消化当前到期任务（不等待退避）：每窗口本轮至多尝试一次，
   * 失败后任务回 pending 等下次 runDaily / #立即提取 到期再试。
   * 用于手动 #立即提取群记忆，避免指令被退避 sleep 阻塞数十分钟。
   */
  async flushDueWindows(groupId, cfg) {
    const processed = []
    for (let round = 0; round < 10; round++) {
      const batch = await this.processDueWindows(groupId, cfg)
      processed.push(...batch)
      if (batch.length === 0) break
    }
    return processed
  }

  /**
   * 消化到期任务：对每个窗口**当日最多尝试 MAX_ATTEMPTS_PER_RUN 次**（节奏 0/5/10min）——
   * 处理一批后，若存在"失败重试且当日额度未耗尽"（pending 且 nextAttemptAt 未到）的任务，
   * sleep 等到最早到期点（固定 5min）继续；窗口第 3 次仍失败则当日额度耗尽，
   * 不再等待它（任务留 pending 等次日 runDaily / 手动触发），直到无到期窗口、无有额度等待任务。
   * sleep 用异步定时器，等待期间不阻塞事件循环（群消息/请求照常处理）。
   */
  async drainDueWindows(groupId, cfg) {
    const processed = []
    // day -> 本次运行内该窗口失败的次数（== 已执行的尝试数，成功路径不计）
    const failCount = new Map()
    const exhausted = (day) => (failCount.get(day) || 0) >= MAX_ATTEMPTS_PER_RUN
    for (;;) {
      const batch = await this.processDueWindows(groupId, cfg)
      for (const r of batch) {
        processed.push(r)
        // 仅计数失败重试：失败一次 → retry 一次，达到当日额度即停止当天继续尝试
        if (r.status === 'retry') failCount.set(r.day, (failCount.get(r.day) || 0) + 1)
      }
      // 本批仍有到期窗口被处理（每批最多 MAX_WINDOWS_PER_SCAN 个）→ 继续消化剩余到期窗口
      if (batch.length > 0) continue
      const waitMs = await this.nextRetryWaitMs(groupId, exhausted)
      if (waitMs === null) break
      if (waitMs > 0) await this.sleepMs(waitMs)
    }
    return processed
  }

  /** 距最近一个"pending、未到期且当日额度未耗尽"的重试任务的等待毫秒；无则 null */
  async nextRetryWaitMs(groupId, exhausted) {
    const tasks = await this.store.listTasks(groupId)
    const now = Date.now()
    let earliest = Infinity
    for (const t of tasks) {
      if (t.status === 'pending') {
        if (exhausted && exhausted(t.day)) continue // 当日额度用完：留待下次 runDaily/手动
        const at = Number(t.nextAttemptAt || 0)
        if (at > now && at < earliest) earliest = at
      }
    }
    if (!Number.isFinite(earliest)) return null
    const waitMs = Math.max(0, earliest - now)
    // 脏数据守卫：退避由 processWindow 保证 ≤ backoffBaseMs，超限说明任务数据异常，留待下次调度
    if (waitMs > this.backoffBaseMs + 5000) return null
    return waitMs
  }

  /**
   * 将 completed 且 needsReextract=1 的任务重新入队
   * 覆盖游标范围之外的脏标记（例如 #立即提取群记忆 处理完当天后又有新消息）
   */
  async requeueDirtyTasks(groupId) {
    const tasks = await this.store.listTasks(groupId)
    let requeued = 0
    for (const t of tasks) {
      if (t.status === 'completed' && String(t.needsReextract) === '1') {
        if (await this.ensureTask(groupId, t.day)) requeued++
      }
    }
    return requeued
  }

  /**
   * 幂等入队：任务不存在则创建；
   * completed 且被标记 needsReextract（补录/新消息改变原文）→ 重新入队；
   * 其余情况跳过
   */
  async ensureTask(groupId, day) {
    const store = this.store
    const existing = await store.getTask(groupId, day)
    if (!existing) {
      await store.setTask(groupId, day, {
        status: 'pending',
        attemptCount: 0,
        nextAttemptAt: Date.now(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      return true
    }
    if (existing.status === 'completed' && String(existing.needsReextract) === '1') {
      await store.setTask(groupId, day, {
        status: 'pending',
        needsReextract: '',
        // 原文已变化：旧分片结果作废，且重提炼应重新计数尝试
        chunksDone: '',
        attemptCount: 0,
        nextAttemptAt: Date.now(),
        updatedAt: Date.now(),
      })
      logger?.info?.(`[MemoryV2] 群 ${groupId} ${day} 原文已更新，重新入队提炼`)
      return true
    }
    return false
  }

  /** 崩溃恢复：running 超时重置为 pending */
  async recoverCrashedTasks(groupId) {
    const tasks = await this.store.listTasks(groupId)
    const now = Date.now()
    for (const t of tasks) {
      if (t.status === 'running' && now - Number(t.updatedAt || 0) > CRASH_TIMEOUT_MS) {
        await this.store.setTask(groupId, t.day, { status: 'pending', nextAttemptAt: now, updatedAt: now })
      }
    }
  }

  /** 处理到期任务（pending 且 nextAttemptAt<=now），每轮最多 N 个 */
  async processDueWindows(groupId, cfg) {
    const tasks = await this.store.listTasks(groupId)
    const due = tasks
      .filter(t => t.status === 'pending' && Number(t.nextAttemptAt || 0) <= Date.now())
      .slice(0, MAX_WINDOWS_PER_SCAN)
    const results = []
    for (const t of due) {
      const r = await this.processWindow(groupId, t.day, cfg)
      results.push({ day: t.day, ...r })
    }
    return results
  }

  /**
   * M5：当天记忆增量提炼窗口（默认关闭；不自建定时器，由调用方调度）
   *
   * - 只处理「今天已结束的时间段」：按 intervalMinutes 对齐当日桶，当前未结束的桶不动；
   * - 游标 incrementalCursor 存 policy（小基数持久 hash），记录已消费到的窗口结束秒；
   *   重复调用同一时刻幂等跳过，不重复提炼同一批 raw rows；
   * - 当日窗口行数 < minRows 且距上次成功提炼不足 interval 时跳过（不推进游标，行留待下次）；
   * - 只加载本窗口原文（受 inputTokenLimit 分片约束），不常驻；分片断点存 policy.incrementalChunksDone；
   * - 资源：开启后每窗口会触发一次 LLM 提炼调用（分片数按 token 上限），默认关闭。
   * @param {Object} [options] { now, cfg, groupId }
   * @returns {Promise<Object>} 报告
   */
  async runIncrementalWindow(options = {}) {
    const nowSec = normalizeNowSec(options.now ?? Date.now())
    const cfgOverride = options.cfg || null
    const pick = (key, fallback) => {
      if (cfgOverride && cfgOverride[key] !== undefined && cfgOverride[key] !== null) return cfgOverride[key]
      const value = Config[key]
      return value === undefined || value === null ? fallback : value
    }
    const enabledRaw = pick('memoryIncrementalExtractEnabled', false)
    const enabled = enabledRaw === true || enabledRaw === 'true'
    if (!enabled) return { skipped: true, reason: '增量提炼未开启' }
    if (!Config.enableMemory) return { skipped: true, reason: '总开关未启用' }
    if (this.processing) return { skipped: true, reason: '上次任务仍在执行' }

    const intervalRaw = Number(pick('memoryIncrementalIntervalMinutes', 120))
    const intervalMinutes = Number.isFinite(intervalRaw) && intervalRaw > 0 ? Math.trunc(intervalRaw) : 120
    const minRowsRaw = Number(pick('memoryIncrementalMinRows', 200))
    const minRows = Number.isFinite(minRowsRaw) && minRowsRaw >= 0 ? Math.trunc(minRowsRaw) : 200

    const day = dayKey(nowSec)
    const dayStart = dayToTs(day)
    const intervalSec = Math.max(1, intervalMinutes) * 60
    const finishedEnd = dayStart + Math.floor(Math.max(0, nowSec - dayStart) / intervalSec) * intervalSec
    if (finishedEnd <= dayStart) return { skipped: true, reason: '没有已结束的时间段', day, groups: [] }

    this.processing = true
    try {
      const cfg = { ...this.cfg(), ...(cfgOverride || {}) }
      const onlyGroup = options.groupId
        ? String(options.groupId)
        : (cfgOverride?.groupId ? String(cfgOverride.groupId) : '')
      const groups = onlyGroup
        ? [{ groupId: onlyGroup }]
        : MemoryStore.authorizedGroups(cfg.groups)
      const report = { day, now: nowSec, finishedEnd, groups: [] }
      for (const g of groups) {
        const gid = String(g.groupId)
        if (onlyGroup && !MemoryStore.isGroupAuthorized(cfg.groups, gid)) {
          report.groups.push({ groupId: gid, skipped: true, reason: '群未授权' })
          continue
        }
        let groupReport
        try {
          groupReport = await this.processIncrementalGroup(gid, {
            nowSec, day, dayStart, finishedEnd, intervalSec, minRows, cfg,
          })
        } catch (err) {
          // 单群读取/写入失败静默降级，不影响其他群与主对话
          const message = String(err?.message || err).slice(0, 300)
          logger?.warn?.(`[MemoryV2] 群 ${gid} 增量提炼窗口处理失败：${message}`)
          groupReport = { status: 'failed', error: message, processed: 0 }
        }
        report.groups.push({ groupId: gid, ...groupReport })
      }
      report.processed = report.groups.reduce((sum, item) => sum + (item.processed || 0), 0)
      return report
    } finally {
      this.processing = false
    }
  }

  /** M5 单群增量窗口处理：只加载 [cursor, finishedEnd) 的当天原文并复用 runExtraction 断点/幂等合并 */
  async processIncrementalGroup(groupId, ctx) {
    const store = this.store
    const gid = String(groupId)
    const policy = await store.getPolicy(gid)
    let cursor = Number(policy.incrementalCursor || 0)
    if (!Number.isFinite(cursor) || cursor < ctx.dayStart) cursor = ctx.dayStart
    if (cursor >= ctx.finishedEnd) {
      return { skipped: true, reason: '无新增已结束时间段', cursor, finishedEnd: ctx.finishedEnd }
    }

    const raws = await store.getRawMessages(gid, cursor, ctx.finishedEnd - 1)
    const rows = raws.filter(r => !r.isCommand && r.text)
    if (rows.length === 0) {
      await store.setPolicy(gid, { incrementalCursor: String(ctx.finishedEnd) })
      return { skipped: true, reason: '窗口内无原文', processed: 0, cursor: ctx.finishedEnd }
    }
    const lastRunAt = Number(policy.incrementalLastRunAt || ctx.dayStart)
    if (rows.length < ctx.minRows && (ctx.nowSec - lastRunAt) < ctx.intervalSec) {
      return { skipped: true, reason: '未达行数阈值且未到间隔', pendingRows: rows.length, cursor }
    }

    const evidenceMap = {}
    for (const r of rows) {
      evidenceMap[r.messageId] = { groupId: gid, senderId: r.senderId, senderName: r.senderName, role: r.role, time: r.time }
    }
    let resumeChunks = []
    try {
      const parsed = JSON.parse(policy.incrementalChunksDone || '[]')
      if (Array.isArray(parsed)) resumeChunks = parsed
    } catch { /* 坏断点按无断点处理 */ }

    try {
      const { candidates, rejected } = await runExtraction({
        rows: toPromptRows(rows),
        ctx: { groupId: gid, day: ctx.day, windowLabel: `${ctx.day} 增量窗口` },
        evidenceMap,
        llm: ctx.cfg.llm,
        historyLoader: this.createHistoryLoader(gid),
        resumeChunks,
        // 每成功一片即持久化断点，游标保持在窗口起点，失败/崩溃后只补跑未完成片
        onChunkProgress: async (done) => {
          await store.setPolicy(gid, { incrementalChunksDone: JSON.stringify(done), incrementalCursor: String(cursor) })
        },
        cfg: { inputTokenLimit: ctx.cfg.inputTokenLimit, use: ctx.cfg.use },
      })
      const results = await store.applyCandidates(candidates, {
        groupId: gid,
        day: ctx.day,
        source: `group-incremental:${gid}:${ctx.day}:${cursor}-${ctx.finishedEnd}`,
        evidenceMap,
        maxMemoriesPerUser: Number(Config.maxMemoriesPerUser) || 100,
        eventRetentionDays: ctx.cfg.eventRetentionDays,
      })
      const accepted = results.filter(r => r.ok).length
      await store.setPolicy(gid, {
        incrementalCursor: String(ctx.finishedEnd),
        incrementalLastRunAt: String(ctx.nowSec),
        incrementalChunksDone: '',
        incrementalLastError: '',
      })
      logger?.info?.(`[MemoryV2] 群 ${gid} 增量提炼完成：窗口 ${cursor}-${ctx.finishedEnd}，原文 ${rows.length} 条，候选 ${results.length}，入库/强化 ${accepted}`)
      return { processed: rows.length, candidates: results.length, accepted, rejected: rejected.length, cursor: ctx.finishedEnd }
    } catch (err) {
      const message = String(err?.message || err).slice(0, 300)
      try {
        await store.setPolicy(gid, { incrementalLastError: message, incrementalCursor: String(cursor) })
      } catch { /* 状态记录失败不阻断调用方 */ }
      logger?.warn?.(`[MemoryV2] 群 ${gid} 增量提炼失败，保留游标待重试：${message}`)
      return { status: 'failed', error: message, processed: 0, cursor }
    }
  }

  /**
   * 提炼分片的历史事实加载器（日窗口与增量窗口共用）：
   * 将本片发言者及当前群的历史事实作为不可信数据放入原提炼 POST，不按成员新增请求。
   */
  createHistoryLoader(groupId) {
    const store = this.store
    if (typeof store.listRecallCandidates !== 'function') return async () => '[]'
    return async (chunk) => {
      const ids = [...new Set(chunk.map(row => String(row.senderId)).filter(Boolean))]
      const items = new Map()
      for (const uid of ids) {
        const existing = await store.listRecallCandidates(uid, String(groupId))
        for (const m of existing) {
          if (m.scope === 'group' || (m.scope === 'user' || m.scope === 'user_group') && String(m.ownerId) === uid) {
            items.set(m.id, {
              id: m.id,
              scope: m.scope,
              subjectId: m.scope === 'group' ? '' : m.ownerId,
              factKey: m.factKey,
              factValue: m.factValue,
              text: m.text,
            })
          }
        }
      }
      // 优先选取与当前发言者语义相关的旧事实，避免按长度优先丢弃较长的相关记忆。
      const queries = new Map()
      for (const row of chunk) {
        const uid = String(row.senderId)
        queries.set(uid, `${queries.get(uid) || ''} ${row.text || ''}`.slice(-6000))
      }
      const selected = [...items.values()].sort((a, b) => {
        const relevance = m => {
          const query = m.scope === 'group' ? [...queries.values()].join(' ') : (queries.get(m.subjectId) || '')
          return relevanceScore(m, tokenize(query))
        }
        return relevance(b) - relevance(a) || JSON.stringify(a).length - JSON.stringify(b).length
      })
      const out = []
      let size = 2
      for (const m of selected) {
        const serialized = JSON.stringify(m)
        if (size + serialized.length + 1 > 8000) break
        out.push(serialized)
        size += serialized.length + 1
      }
      return `[${out.join(',')}]`
    }
  }

  /**
   * 处理单个日窗口
   * @returns {Promise<{status: string, candidates?: number, error?: string}>}
   */
  async processWindow(groupId, day, cfg) {
    const store = this.store
    const task = await store.getTask(groupId, day)
    if (!task || task.status !== 'pending') return { status: 'skipped' }
    if (Number(task.nextAttemptAt || 0) > Date.now()) return { status: 'waiting' }

    const attemptCount = Number(task.attemptCount || 0) + 1
    const maxAttempts = cfg.maxAttempts || MAX_ATTEMPTS
    // 运行开始时清脏：模型生成期间新到达的消息会由 saveRawMessage 重新标记，
    // 完成后保留脏标记，由下一轮 runDaily 的 requeueDirtyTasks 重提炼
    await store.setTask(groupId, day, { status: 'running', attemptCount, needsReextract: '', nextAttemptAt: '', updatedAt: Date.now() })

    // 断点续跑：上次失败时已成功的分片（chunksDone）本窗继续复用，只重试失败片
    let resumeChunks = []
    try {
      const parsed = JSON.parse(task.chunksDone || '[]')
      if (Array.isArray(parsed)) resumeChunks = parsed
    } catch { /* 坏数据按无断点处理 */ }

    try {
      const dayStart = dayToTs(day)
      const raws = await store.getRawMessages(String(groupId), dayStart, dayStart + 86400 - 1)
      const rows = raws.filter(r => !r.isCommand && r.text)
      if (rows.length === 0) {
        const hash = contentHash('')
        await store.setTask(groupId, day, { status: 'completed', contentHash: hash, chunksDone: '', resultJson: '{"candidates":0}', updatedAt: Date.now() })
        return { status: 'completed', candidates: 0 }
      }

      const evidenceMap = {}
      for (const r of rows) {
        evidenceMap[r.messageId] = { groupId: String(groupId), senderId: r.senderId, senderName: r.senderName, role: r.role, time: r.time }
      }

      const { candidates, rejected } = await runExtraction({
        rows: toPromptRows(rows),
        ctx: { groupId: String(groupId), day, windowLabel: `${day} 全天` },
        evidenceMap,
        llm: cfg.llm, // 测试注入/自定义提取调用
        historyLoader: this.createHistoryLoader(groupId),
        resumeChunks,
        // 每成功一片即持久化断点：窗口级重试/崩溃恢复后只补跑未完成片
        onChunkProgress: async (done) => {
          await store.setTask(groupId, day, { chunksDone: JSON.stringify(done) })
        },
        cfg: {
          inputTokenLimit: cfg.inputTokenLimit,
          use: cfg.use,
        },
      })

      const results = await this.store.applyCandidates(candidates, {
        groupId: String(groupId),
        day,
        source: `group-window:${groupId}:${day}`,
        evidenceMap,
        maxMemoriesPerUser: Number(Config.maxMemoriesPerUser) || 100,
        eventRetentionDays: cfg.eventRetentionDays,
      })
      const accepted = results.filter(r => r.ok).length
      const hash = contentHash(rows.map(r => `${r.messageId}:${r.text}`).join('\n'))
      await store.setTask(groupId, day, {
        status: 'completed',
        contentHash: hash,
        chunksDone: '', // 全部片成功，清除断点
        // 不写 needsReextract：运行期间若到达新消息已由 saveRawMessage 标记，保留给下一轮重提炼
        resultJson: JSON.stringify({ candidates: results.length, accepted, rejected: rejected.length }),
        updatedAt: Date.now(),
      })
      return { status: 'completed', candidates: results.length, accepted, rejected: rejected.length }
    } catch (err) {
      const message = String(err?.message || err).slice(0, 500)
      // 确定性错误（4xx 除 429：鉴权失败、模型不存在等）重试无意义 → 直接 failed；
      // 网络/429/5xx 且未达次数上限 → 退避后重试
      if (!isRetryableLLMError(err) || attemptCount >= maxAttempts) {
        await store.setTask(groupId, day, { status: 'failed', error: message, updatedAt: Date.now() })
        return { status: 'failed', error: message }
      }
      // 保留 chunksDone：已成功片断点留在任务上，下次重试只补跑失败片。
      // 节奏 0/5/10min：每次失败后固定等 backoffBaseMs（5min），当日尝试次数由 drain 额度（3）控制
      const nextAt = Date.now() + this.backoffBaseMs
      await store.setTask(groupId, day, { status: 'pending', nextAttemptAt: nextAt, error: message.slice(0, 300), updatedAt: Date.now() })
      return { status: 'retry', nextAttemptAt: nextAt }
    }
  }

  /**
   * 立即提取：入队最近未处理窗口（含今天）+ 重置 failed + 立即处理
   * 仅限已授权采集的群；与 runDaily 共享 processing 并发锁，避免重复调用模型
   * 注意：waitRetry=false —— 不等退避（失败即返回，重试由下次 runDaily/手动到期触发），
   * 避免手动指令被 5/10/20min 退避 sleep 阻塞数十分钟
   */
  async runImmediate(groupId, cfg = this.cfg()) {
    if (!Config.enableMemory) return { ok: false, message: '总开关未启用' }
    const gid = String(groupId)
    if (!MemoryStore.isGroupAuthorized(cfg.groups || Config.memoryGroupCapture?.groups, gid)) {
      return { ok: false, message: '本群未开启记忆采集，无法立即提取（可在锅巴"授权采集群"或群内 #群记忆开启 授权）' }
    }
    if (this.processing) return { ok: false, message: '每日提炼任务正在执行中，请稍后再试' }
    this.processing = true
    try {
      // 重置 failed 任务为 pending（失败重试）：attemptCount 归零，重新给满 maxAttempts 预算
      const tasks = await this.store.listTasks(gid)
      let retried = 0
      for (const t of tasks) {
        if (t.status === 'failed') {
          await this.store.setTask(gid, t.day, { status: 'pending', attemptCount: 0, nextAttemptAt: Date.now(), error: '', updatedAt: Date.now() })
          retried++
        }
      }

      // 入队已结束日 + 今天（含补漏）；processGroupDaily 内部已消化到期任务与脏标记
      const report = await this.processGroupDaily(gid, cfg, { includeToday: true, waitRetry: false })
      const processedCount = (report.processed || []).length
      let message = `已触发提取：入队 ${report.queued} 个窗口，失败重试 ${retried} 个，脏标记重提炼 ${report.requeuedDirty || 0} 个，本轮处理 ${processedCount} 个窗口`
      // 退避等待中的窗口提示：手动 flush 不等退避，这些窗口会在到期后由后台自动重试
      const now = Date.now()
      const waiting = []
      for (const t of await this.store.listTasks(gid)) {
        if (t.status === 'pending') {
          const at = Number(t.nextAttemptAt || 0)
          if (at > now) waiting.push(at)
        }
      }
      if (waiting.length > 0) {
        waiting.sort((a, b) => a - b)
        const eta = new Date(waiting[0])
        const pad = (n) => String(n).padStart(2, '0')
        message += `；另有 ${waiting.length} 个窗口处于失败退避等待（最早 ${pad(eta.getHours())}:${pad(eta.getMinutes())} 到期后自动重试）`
      }
      return { ok: true, message }
    } finally {
      this.processing = false
    }
  }
}

export const dailyConsolidation = new DailyConsolidation()
