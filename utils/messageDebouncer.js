/**
 * G8 对话内消息防抖合并（纯调度器，可注入 timer / clock，无全局 setInterval）
 *
 * 同 key 的消息在 debounceMs 静默窗口内合并成一个数组交给 onFlush(key, items)；
 * 首条到达后 maxWaitMs 为硬上限（持续刷屏也会强制 flush）；批内条数达 maxBatchMessages 立即 flush。
 *
 * 资源与上限（R1/R6）：
 * - key 数硬上限 maxKeys（默认 200）；超限时淘汰最旧 key 并**立即 flush 其缓冲**（不丢消息）；
 * - 已 flush / cancel 的 key 立即从 Map 删除并清掉两个定时器；
 * - 定时器一律 `unref()`（若可用），不阻止进程退出；每 key 最多 2 个定时器（debounce + maxWait）。
 */

const DEFAULT_DEBOUNCE_MS = 800
const DEFAULT_MAX_WAIT_MS = 2500
const DEFAULT_MAX_BATCH_MESSAGES = 5
const DEFAULT_MAX_KEYS = 200

function toInt(value, fallback, min) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.floor(n))
}

function warn(message) {
  try {
    globalThis.logger?.warn?.(message)
  } catch {
    // 日志失败不影响调度
  }
}

/**
 * @param {Object} options
 * @param {number} [options.debounceMs] 静默窗口
 * @param {number} [options.maxWaitMs] 首条到达后的硬上限
 * @param {number} [options.maxBatchMessages] 批内条数上限（达到立即 flush）
 * @param {number} [options.maxKeys] 同时缓冲的 key 上限
 * @param {(key: string, items: any[]) => void} options.onFlush 同步回调；抛错被吞掉
 * @param {Function} [options.setTimeoutFn]
 * @param {Function} [options.clearTimeoutFn]
 * @param {() => number} [options.now]
 */
export function createMessageDebouncer({
  debounceMs = DEFAULT_DEBOUNCE_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  maxBatchMessages = DEFAULT_MAX_BATCH_MESSAGES,
  maxKeys = DEFAULT_MAX_KEYS,
  onFlush,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  now = () => Date.now()
} = {}) {
  if (typeof onFlush !== 'function') throw new TypeError('[chatgpt][debouncer] onFlush 必须是函数')
  const debounce = toInt(debounceMs, DEFAULT_DEBOUNCE_MS, 0)
  const maxWait = toInt(maxWaitMs, DEFAULT_MAX_WAIT_MS, 0)
  const batchLimit = toInt(maxBatchMessages, DEFAULT_MAX_BATCH_MESSAGES, 1)
  const keyLimit = toInt(maxKeys, DEFAULT_MAX_KEYS, 1)
  const setTimer = typeof setTimeoutFn === 'function' ? setTimeoutFn : setTimeout
  const clearTimer = typeof clearTimeoutFn === 'function' ? clearTimeoutFn : clearTimeout
  const nowFn = typeof now === 'function' ? now : () => Date.now()

  /** key -> { items: any[], debounceTimer, maxTimer }；Map 插入顺序即 key 创建顺序 */
  const buffers = new Map()

  function schedule(fn, delay) {
    const timer = setTimer(fn, Math.max(0, delay))
    if (timer && typeof timer.unref === 'function') timer.unref()
    return timer
  }

  function clearEntry(entry) {
    if (entry.debounceTimer != null) clearTimer(entry.debounceTimer)
    if (entry.maxTimer != null) clearTimer(entry.maxTimer)
    entry.debounceTimer = null
    entry.maxTimer = null
  }

  function flush(key) {
    const entry = buffers.get(key)
    if (!entry) return
    clearEntry(entry)
    buffers.delete(key)
    try {
      onFlush(key, entry.items)
    } catch (err) {
      warn(`[chatgpt][debouncer] onFlush 异常：${err?.message || err}`)
    }
  }

  /** 淘汰最旧 key（按首条到达时间，同时间按插入顺序）并立即 flush，不丢消息 */
  function evictOldest() {
    let oldestKey
    let oldestAt = Infinity
    let found = false
    for (const [key, entry] of buffers) {
      if (!found || entry.firstAt < oldestAt) {
        found = true
        oldestAt = entry.firstAt
        oldestKey = key
      }
    }
    if (found) flush(oldestKey)
  }

  /**
   * 追加一条消息到 key 的缓冲
   * @param {string} key
   * @param {any} item
   */
  function push(key, item) {
    let entry = buffers.get(key)
    if (!entry) {
      if (buffers.size >= keyLimit) evictOldest()
      entry = { items: [], firstAt: nowFn(), debounceTimer: null, maxTimer: null }
      buffers.set(key, entry)
      // 首条到达即定下硬上限
      entry.maxTimer = schedule(() => flush(key), maxWait)
    }
    entry.items.push(item)
    if (entry.items.length >= batchLimit) {
      flush(key)
      return
    }
    if (entry.debounceTimer != null) clearTimer(entry.debounceTimer)
    entry.debounceTimer = schedule(() => flush(key), debounce)
  }

  /** 取消 key 的缓冲与定时器，不触发 onFlush */
  function cancel(key) {
    const entry = buffers.get(key)
    if (!entry) return
    clearEntry(entry)
    buffers.delete(key)
  }

  /** 立即 flush 所有缓冲 key（按 key 创建顺序） */
  function flushAll() {
    for (const key of [...buffers.keys()]) flush(key)
  }

  /** 当前仍有缓冲的 key 数量 */
  function size() {
    return buffers.size
  }

  return { push, cancel, flushAll, size }
}
