/**
 * X3 模型负载均衡与并发占位（纯函数 + 有界租约表；默认关闭，由 `providerLoadBalanceEnabled` 控制接入）
 *
 * 资源与上限（R1/R7）：
 * - `createLeaseTracker` 的 Map 硬上限 `maxEntries`（默认 500），超过时淘汰最早条目；
 * - 过期条目懒清理（`now - at > ttlMs`，默认 120s），无定时器；最坏约 500 × 几十字节 ≈ 数十 KB；
 * - 所有函数不修改入参；`scoreProvider` / `pickProvider` 为确定性纯计算。
 *
 * 评分权重（合计 1）：成功率 0.5、近期失败 0.2、平均延迟 0.2、并发占位 0.1。
 * - 成功率默认 1，clamp 到 0..1；
 * - 失败因子 = 1 / (1 + recentFailures)；
 * - 延迟因子 = 1 / (1 + avgLatencyMs / 2000)（2000ms 时降一半）；
 * - 占位因子 = 1 / (1 + inflight)。
 */

const WEIGHT_SUCCESS = 0.5
const WEIGHT_FAILURES = 0.2
const WEIGHT_LATENCY = 0.2
const WEIGHT_INFLIGHT = 0.1
const LATENCY_BENCHMARK_MS = 2000
const DEFAULT_MAX_ENTRIES = 500
const DEFAULT_TTL_MS = 120000

function clamp01(value) {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

function nonNegative(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * 由提供商统计数据合成 0..1 的可用性分数（越高越优先）。
 *
 * @param {{ rollingSuccessRate?: number, recentFailures?: number, avgLatencyMs?: number, inflight?: number }} [stats]
 * @returns {number} 0..1（保留 4 位小数）
 */
export function scoreProvider(stats = {}) {
  const source = stats && typeof stats === 'object' ? stats : {}
  const successRaw = Number(source.rollingSuccessRate)
  const success = Number.isFinite(successRaw) ? clamp01(successRaw) : 1
  const failures = nonNegative(source.recentFailures)
  const latency = nonNegative(source.avgLatencyMs)
  const inflight = nonNegative(source.inflight)

  const failFactor = 1 / (1 + failures)
  const latencyFactor = 1 / (1 + latency / LATENCY_BENCHMARK_MS)
  const inflightFactor = 1 / (1 + inflight)

  const score = WEIGHT_SUCCESS * success
    + WEIGHT_FAILURES * failFactor
    + WEIGHT_LATENCY * latencyFactor
    + WEIGHT_INFLIGHT * inflightFactor
  return Number(clamp01(score).toFixed(4))
}

/**
 * 有界并发占位表：记录每个 provider 当前 inflight 数与最近占位时间。
 *
 * @param {{ maxEntries?: number, ttlMs?: number, now?: () => number }} [options]
 * @returns {{ acquire: (key: string) => boolean, release: (key: string) => boolean, inflight: (key: string) => number, cleanup: () => number, size: () => number }}
 */
export function createLeaseTracker({ maxEntries = DEFAULT_MAX_ENTRIES, ttlMs = DEFAULT_TTL_MS, now = () => Date.now() } = {}) {
  const maxRaw = Number(maxEntries)
  const max = Number.isFinite(maxRaw) && maxRaw >= 1 ? Math.floor(maxRaw) : DEFAULT_MAX_ENTRIES
  const ttlRaw = Number(ttlMs)
  const ttl = Number.isFinite(ttlRaw) && ttlRaw > 0 ? Math.floor(ttlRaw) : DEFAULT_TTL_MS
  const nowFn = typeof now === 'function' ? now : () => Date.now()
  /** key -> { count, at }；Map 插入顺序用于超限时淘汰最旧 */
  const leases = new Map()

  function normalizeKey(key) {
    return key === undefined || key === null ? '' : String(key)
  }

  /** 懒清理过期条目：now - at > ttlMs */
  function purgeExpired() {
    const current = nowFn()
    for (const [key, entry] of leases) {
      if (!entry || current - entry.at > ttl) leases.delete(key)
    }
  }

  function evictOverflow() {
    while (leases.size > max) {
      const oldest = leases.keys().next().value
      if (oldest === undefined) break
      leases.delete(oldest)
    }
  }

  return {
    acquire(key) {
      const k = normalizeKey(key)
      if (!k) return false
      purgeExpired()
      const current = nowFn()
      const entry = leases.get(k)
      if (entry) {
        entry.count += 1
        entry.at = current
        // 刷新为最近使用：重新插入到 Map 尾部
        leases.delete(k)
        leases.set(k, entry)
      } else {
        leases.set(k, { count: 1, at: current })
      }
      evictOverflow()
      return true
    },
    release(key) {
      const k = normalizeKey(key)
      if (!k) return false
      purgeExpired()
      const entry = leases.get(k)
      if (!entry) return false
      entry.count -= 1
      if (entry.count <= 0) {
        leases.delete(k)
        return true
      }
      return false
    },
    inflight(key) {
      purgeExpired()
      const entry = leases.get(normalizeKey(key))
      return entry ? entry.count : 0
    },
    cleanup() {
      purgeExpired()
      return leases.size
    },
    size() {
      purgeExpired()
      return leases.size
    },
  }
}

/**
 * 按分数挑选 provider（分数降序，同分保持输入顺序），选中后用 `leases.acquire(provider)` 占位。
 *
 * @param {{ providers?: string[], statsByProvider?: Object|Map, leases?: { acquire: Function }, exclude?: string[] }} [options]
 * @returns {{ provider: string, score: number, reserved: boolean } | null}
 */
export function pickProvider({ providers = [], statsByProvider = {}, leases, exclude = [] } = {}) {
  if (!Array.isArray(providers) || providers.length === 0) return null
  const excluded = new Set(
    (Array.isArray(exclude) ? exclude : [])
      .filter(item => typeof item === 'string' && item.trim())
      .map(item => item.trim())
  )
  const statsMap = statsByProvider instanceof Map ? statsByProvider : null
  const statsOf = name => {
    if (statsMap) return statsMap.get(name)
    return statsByProvider && typeof statsByProvider === 'object' ? statsByProvider[name] : undefined
  }

  const candidates = []
  providers.forEach((raw, index) => {
    if (typeof raw !== 'string') return
    const name = raw.trim()
    if (!name || excluded.has(name)) return
    const stats = statsOf(raw) ?? statsOf(name) ?? {}
    candidates.push({ provider: name, score: scoreProvider(stats), index })
  })
  if (candidates.length === 0) return null

  candidates.sort((a, b) => b.score - a.score || a.index - b.index)
  const best = candidates[0]

  let reserved = false
  if (leases && typeof leases.acquire === 'function') {
    try {
      reserved = leases.acquire(best.provider) !== false
    } catch {
      reserved = false
    }
  }
  return { provider: best.provider, score: best.score, reserved }
}
