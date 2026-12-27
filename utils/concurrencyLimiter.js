/**
 * 进程内异步并发限流器（有界等待队列，无定时器泄漏）。
 *
 * 用途：模型响应约 2–18 秒时，不同会话可以并发请求；但 2 核 2G 机器不能无上限放行。
 * 这里只做「同时最多 N 个在途、超出排队、排队超时返回 null」，不负责会话内顺序
 * （会话内顺序仍由 scopeLock + 排队合并保证）。
 *
 * 资源与上限：
 * - 等待队列硬上限 maxQueue（默认 64），满了直接返回 null，不无限堆积 Promise/闭包；
 * - 等待超时定时器 unref，并在授予/超时/取消时立即 clearTimeout；
 * - 记录 peakActive 便于观测；无定时器轮询。
 */

export const DEFAULT_MAX_CONCURRENT = 4
export const DEFAULT_MAX_QUEUE = 64
export const DEFAULT_WAIT_MS = 30000

export function normalizeMaxConcurrent(value, fallback = DEFAULT_MAX_CONCURRENT) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(32, Math.max(1, Math.floor(n)))
}

/**
 * @param {{ maxConcurrent?: number, maxQueue?: number, defaultWaitMs?: number }} [options]
 */
export function createConcurrencyLimiter({
  maxConcurrent = DEFAULT_MAX_CONCURRENT,
  maxQueue = DEFAULT_MAX_QUEUE,
  defaultWaitMs = DEFAULT_WAIT_MS,
} = {}) {
  let limit = normalizeMaxConcurrent(maxConcurrent)
  const queueLimit = Number.isFinite(Number(maxQueue)) && Number(maxQueue) >= 0
    ? Math.floor(Number(maxQueue))
    : DEFAULT_MAX_QUEUE
  const fallbackWait = Number.isFinite(Number(defaultWaitMs)) && Number(defaultWaitMs) >= 0
    ? Math.floor(Number(defaultWaitMs))
    : DEFAULT_WAIT_MS

  let active = 0
  let peakActive = 0
  /** @type {Array<{resolve: Function, timer: any, done: boolean}>} */
  const waiters = []

  function makeRelease() {
    let released = false
    return () => {
      if (released) return
      released = true
      active = Math.max(0, active - 1)
      drain()
    }
  }

  function grant(entry) {
    if (entry.done) return
    entry.done = true
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    active++
    if (active > peakActive) peakActive = active
    entry.resolve(makeRelease())
  }

  function drain() {
    while (active < limit && waiters.length > 0) {
      const entry = waiters.shift()
      if (!entry || entry.done) continue
      grant(entry)
    }
  }

  /**
   * 获取一个在途名额。
   * @param {{ waitMs?: number }} [options] 0 表示不排队，立即返回 null（已满时）
   * @returns {Promise<Function|null>} 成功返回幂等 release 函数；超时/队列满返回 null
   */
  function acquire({ waitMs } = {}) {
    return new Promise(resolve => {
      if (active < limit && waiters.length === 0) {
        active++
        if (active > peakActive) peakActive = active
        resolve(makeRelease())
        return
      }
      const rawWait = Number(waitMs)
      const wait = Number.isFinite(rawWait) ? Math.max(0, Math.floor(rawWait)) : fallbackWait
      if (wait === 0) {
        resolve(null)
        return
      }
      if (waiters.length >= queueLimit) {
        resolve(null)
        return
      }
      const entry = { resolve, timer: null, done: false }
      entry.timer = setTimeout(() => {
        if (entry.done) return
        entry.done = true
        const index = waiters.indexOf(entry)
        if (index >= 0) waiters.splice(index, 1)
        resolve(null)
      }, wait)
      if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref()
      waiters.push(entry)
    })
  }

  function setLimit(value) {
    const next = normalizeMaxConcurrent(value)
    if (next === limit) return
    limit = next
    drain()
  }

  function stats() {
    return { limit, active, queued: waiters.length, peakActive }
  }

  /** 清空等待队列（进程退出/测试用），所有等待者返回 null */
  function clear() {
    for (const entry of waiters.splice(0)) {
      if (entry.done) continue
      entry.done = true
      if (entry.timer) clearTimeout(entry.timer)
      entry.resolve(null)
    }
  }

  return { acquire, setLimit, stats, clear }
}
