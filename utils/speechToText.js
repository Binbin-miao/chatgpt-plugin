/**
 * E9 语音转文字（STT，默认关闭，高资源：需要外部 HTTP 服务）
 *
 * 资源与安全说明（R3/R5/R7）：
 * - 默认关闭：`Config.sttEnabled ?? false`，且必须同时配置 `sttBaseUrl` 与 `sttApiKey` 才生效；
 * - 无模块级缓存、无定时器残留（AbortController 超时定时器用后即清并 `unref()`）、不落盘音频；
 * - 单次请求体受 `maxBytes`（默认 5MB，上限 20MB）约束，超限直接拒绝；
 * - 语音下载仅允许 http/https，逐跳校验目标地址（拒绝回环/私网/链路本地/云元数据/组播），
 *   并固定连接到已校验 IP（防 DNS rebinding），流式读取超限立即取消；
 * - 文本结果 trim 后截断 ≤2000 字；任何失败/超时返回 `{ text: '', error }`，不向调用方抛异常。
 *
 * 配置字段（供集成/锅巴面板）：sttEnabled、sttBaseUrl、sttApiKey、sttModel、sttTimeoutMs、sttMaxBytes。
 */

import dns from 'node:dns/promises'
import net from 'node:net'
import { Agent as UndiciAgent } from 'undici'

const DEFAULT_MODEL = 'whisper-1'
const DEFAULT_TIMEOUT_MS = 20000
const MAX_TIMEOUT_MS = 120000
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024
const MAX_MAX_BYTES = 20 * 1024 * 1024
const MAX_TRANSCRIPT_CHARS = 2000
const AUDIO_SEGMENT_TYPES = new Set(['record', 'voice', 'audio'])

function positiveInt(value, fallback, max) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(max, Math.floor(n))
}

/**
 * 读取并归一 STT 配置（允许 cfg 覆盖默认值）。
 * @param {Object} cfg 通常为 Config
 * @returns {{ baseUrl: string, apiKey: string, model: string, timeoutMs: number, maxBytes: number }}
 */
export function getSttConfig(cfg) {
  const source = cfg && typeof cfg === 'object' ? cfg : {}
  return {
    baseUrl: typeof source.sttBaseUrl === 'string' ? source.sttBaseUrl.trim() : '',
    apiKey: typeof source.sttApiKey === 'string' ? source.sttApiKey.trim() : '',
    model: typeof source.sttModel === 'string' && source.sttModel.trim() ? source.sttModel.trim() : DEFAULT_MODEL,
    timeoutMs: positiveInt(source.sttTimeoutMs, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS),
    maxBytes: positiveInt(source.sttMaxBytes, DEFAULT_MAX_BYTES, MAX_MAX_BYTES),
  }
}

/**
 * STT 是否启用：显式开关打开且 baseUrl / apiKey 非空。
 * @param {Object} cfg
 * @returns {boolean}
 */
export function isSttEnabled(cfg) {
  if (!cfg || typeof cfg !== 'object' || !cfg.sttEnabled) return false
  const { baseUrl, apiKey } = getSttConfig(cfg)
  return Boolean(baseUrl && apiKey)
}

function isAudioBuffer(value) {
  return Buffer.isBuffer(value) || value instanceof Uint8Array
}

/**
 * 调用 OpenAI 兼容的 `/audio/transcriptions` 转写音频（不缓存、不抛异常）。
 *
 * @param {Buffer|Uint8Array} buffer 音频字节
 * @param {{ cfg?: Object, filename?: string, fetchImpl?: Function }} [options]
 * @returns {Promise<{ text: string, error: string }>}
 */
export async function transcribeAudio(buffer, { cfg, filename = 'audio.amr', fetchImpl = fetch } = {}) {
  if (!isAudioBuffer(buffer)) return { text: '', error: 'invalid audio' }
  const bytes = buffer instanceof Uint8Array && !Buffer.isBuffer(buffer)
    ? Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    : buffer
  if (bytes.byteLength <= 0) return { text: '', error: 'empty audio' }

  const stt = getSttConfig(cfg)
  if (bytes.byteLength > stt.maxBytes) return { text: '', error: 'audio too large' }
  if (!stt.baseUrl || !stt.apiKey) return { text: '', error: 'stt not configured' }
  if (typeof fetchImpl !== 'function') return { text: '', error: 'fetch unavailable' }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), stt.timeoutMs)
  if (timer && typeof timer.unref === 'function') timer.unref()
  try {
    const form = new FormData()
    form.append('file', new Blob([bytes], { type: 'application/octet-stream' }), filename)
    form.append('model', stt.model)
    form.append('response_format', 'json')
    const response = await fetchImpl(`${stt.baseUrl.replace(/\/$/, '')}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stt.apiKey}` },
      body: form,
      signal: controller.signal,
    })
    if (!response) return { text: '', error: 'empty response' }
    if (response.ok === false) return { text: '', error: `http ${response.status}` }
    let payload
    try {
      payload = typeof response.json === 'function' ? await response.json() : JSON.parse(await response.text())
    } catch {
      return { text: '', error: controller.signal.aborted ? 'timeout' : 'invalid response' }
    }
    if (!payload || typeof payload !== 'object' || typeof payload.text !== 'string') {
      return { text: '', error: 'invalid response' }
    }
    const text = Array.from(payload.text.trim()).slice(0, MAX_TRANSCRIPT_CHARS).join('')
    if (!text) return { text: '', error: 'empty transcript' }
    return { text, error: '' }
  } catch (err) {
    if (controller.signal.aborted || err?.name === 'AbortError') return { text: '', error: 'timeout' }
    return { text: '', error: err?.message ? String(err.message) : 'stt failed' }
  } finally {
    clearTimeout(timer)
  }
}

function pickAudioSource(segment) {
  if (!segment) return ''
  const candidates = typeof segment === 'string'
    ? [segment]
    : [segment.url, segment.data?.url, segment.file, segment.data?.file, segment.path, segment.data?.path]
  for (const value of candidates) {
    if (typeof value !== 'string') continue
    const text = value.trim()
    if (!text || text === '[语音]') continue
    return text
  }
  return ''
}

function decodeCqValue(value) {
  return String(value ?? '')
    .replace(/&#44;/g, ',')
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
    .replace(/&amp;/g, '&')
    .trim()
}

/** 从 CQ 码字符串里取语音段（优先 url，其次 file） */
function extractFromCqString(raw) {
  if (typeof raw !== 'string' || !raw) return ''
  const match = /\[CQ:(?:record|voice|audio)(?:,([^\]]*))?\]/i.exec(raw)
  if (!match) return ''
  const params = {}
  for (const pair of String(match[1] || '').split(',')) {
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    params[pair.slice(0, eq).trim()] = decodeCqValue(pair.slice(eq + 1))
  }
  for (const key of ['url', 'file', 'path']) {
    if (typeof params[key] === 'string' && params[key]) return params[key]
  }
  return ''
}

/**
 * 从常见事件结构（OneBot/TRSS 消息段、CQ 码字符串、附加字段）里提取语音文件路径/URL。
 * 纯函数：没有语音就返回空串，只返回字符串。
 *
 * @param {Object} e 事件对象
 * @returns {string}
 */
export function extractAudioUrlFromEvent(e) {
  if (!e || typeof e !== 'object') return ''
  // 1) 消息段数组（OneBot / TRSS：{ type: 'record', url|file|data }）
  if (Array.isArray(e.message)) {
    for (const segment of e.message) {
      if (!segment || typeof segment !== 'object') continue
      if (!AUDIO_SEGMENT_TYPES.has(String(segment.type ?? '').toLowerCase())) continue
      const source = pickAudioSource(segment)
      if (source) return source
    }
  } else if (e.message && typeof e.message === 'object') {
    if (AUDIO_SEGMENT_TYPES.has(String(e.message.type ?? '').toLowerCase())) {
      const source = pickAudioSource(e.message)
      if (source) return source
    }
  }
  // 2) CQ 码字符串
  const fromRaw = extractFromCqString(typeof e.raw_message === 'string' ? e.raw_message : '')
  if (fromRaw) return fromRaw
  const fromMsg = extractFromCqString(typeof e.message === 'string' ? e.message : '')
  if (fromMsg) return fromMsg
  // 3) 宿主附加字段
  for (const key of ['record', 'voice', 'audio']) {
    const source = pickAudioSource(e[key])
    if (source) return source
  }
  return ''
}

/* ================= 远程语音地址安全校验（SSRF 防护） =================
 * 与 utils/stickerLibrary.js、utils/paimonFuction.js 的已验证守卫同一口径；
 * 这里自包含一份最小实现，避免纯模块测试依赖宿主全局（Yunzai logger 等）。
 * - 仅 http/https；拒绝回环/私网/链路本地/云元数据/组播/保留段及内嵌 IPv4 的 IPv6；
 * - 校验与连接必须钉死同一 IP：resolve 返回的 address/family 交给 createPinnedDispatcher，
 *   否则建连时二次解析可被 DNS rebinding 绕过；
 * - 重定向手动逐跳校验，每跳重新解析并固定连接，≤ MAX_REDIRECT_HOPS 跳。
 */
const MAX_REDIRECT_HOPS = 3

const IPV4_BLOCKS = [
  { tier: 'always', test: a => a === 0 }, // 未指定地址
  { tier: 'always', test: a => a === 127 }, // 回环
  { tier: 'always', test: (a, b) => a === 169 && b === 254 }, // 链路本地（含云元数据 169.254.169.254）
  { tier: 'always', test: a => a >= 224 }, // 组播与保留
  { tier: 'disallowed', test: a => a === 10 }, // 私网 A
  { tier: 'disallowed', test: (a, b) => a === 172 && b >= 16 && b <= 31 },
  { tier: 'disallowed', test: (a, b) => a === 192 && b === 168 },
  { tier: 'disallowed', test: (a, b) => a === 100 && b >= 64 && b <= 127 }, // CGNAT
  { tier: 'disallowed', test: (a, b) => a === 198 && (b === 18 || b === 19) }, // benchmark
]

function ipv4BlockTier(address) {
  const [a, b] = address.split('.').map(Number)
  return IPV4_BLOCKS.find(block => block.test(a, b))?.tier ?? null
}

/** 把 IPv6 文本解析成 8 个 16 位分组（支持 `::` 压缩、末尾 IPv4 写法与 zone id），非法返回 null */
function parseIpv6Groups(address) {
  let text = String(address || '').toLowerCase()
  const zoneIndex = text.indexOf('%')
  if (zoneIndex >= 0) text = text.slice(0, zoneIndex)
  if (text.indexOf('::') !== text.lastIndexOf('::')) return null

  const parseSegment = (segment) => {
    if (!segment) return []
    const groups = []
    for (const part of segment.split(':')) {
      if (!part) return null
      if (part.includes('.')) {
        const nums = part.split('.').map(Number)
        if (nums.length !== 4 || nums.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null
        groups.push((nums[0] << 8) | nums[1], (nums[2] << 8) | nums[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return null
        groups.push(parseInt(part, 16))
      }
    }
    return groups
  }

  const doubleColon = text.indexOf('::')
  if (doubleColon < 0) {
    const groups = parseSegment(text)
    return groups && groups.length === 8 ? groups : null
  }
  const head = parseSegment(text.slice(0, doubleColon))
  const tail = parseSegment(text.slice(doubleColon + 2))
  if (!head || !tail) return null
  const fill = 8 - head.length - tail.length
  if (fill < 1) return null
  return [...head, ...new Array(fill).fill(0), ...tail]
}

/** 取 IPv6 里内嵌的 IPv4（IPv4-mapped / compatible / WKP NAT64），没有则返回 null */
function embeddedIpv4(groups) {
  if (!groups || groups.length !== 8) return null
  const mapped = groups.slice(0, 5).every(g => g === 0) && (groups[5] === 0xffff || groups[5] === 0)
  const nat64 = groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every(g => g === 0)
  if (!mapped && !nat64) return null
  return `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`
}

/** 地址是否属于必须拒绝的网段（回环/私网/链路本地/云元数据/组播/保留） */
function ipBlocked(address) {
  const version = net.isIP(address)
  if (version === 4) return ipv4BlockTier(address) !== null
  if (version !== 6) return true
  const groups = parseIpv6Groups(address)
  if (!groups) return true
  const embedded = embeddedIpv4(groups)
  if (embedded) return ipv4BlockTier(embedded) !== null
  if ((groups[0] & 0xffc0) === 0xfe80) return true // link-local
  if ((groups[0] & 0xffc0) === 0xfec0) return true // site-local
  if ((groups[0] & 0xff00) === 0xff00) return true // 组播
  if ((groups[0] & 0xfe00) === 0xfc00) return true // ULA
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001) return true // local-use NAT64
  return false
}

/** 校验远程语音地址并解析出唯一目标（仅 http/https；任何内网/回环/元数据目标一律拒绝） */
async function resolveSafeAudioUrl(url, { dnsLookup = dns.lookup } = {}) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('audio url is not a valid URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('audio url only allows http/https')
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '')
  const literal = net.isIP(hostname)
  if (literal) {
    if (ipBlocked(hostname)) throw new Error('audio url points to private or loopback address, rejected')
    return { address: hostname, family: literal }
  }
  // 纯数字 / 0x 主机名可能被解析器当成整数形式 IPv4，保守拒绝
  if (/^\d+$/.test(hostname) || /^0x[0-9a-f]+$/i.test(hostname)) {
    throw new Error('audio url host is not allowed')
  }
  let resolved
  try {
    resolved = await dnsLookup(hostname, { all: true })
  } catch {
    throw new Error('audio url host resolution failed')
  }
  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new Error('audio url host has no resolution')
  }
  let picked = null
  for (const item of resolved) {
    if (ipBlocked(item?.address)) {
      throw new Error('audio url resolves to private or loopback address, rejected')
    }
    if (!picked) picked = item
  }
  if (!picked) throw new Error('audio url has no usable address, rejected')
  return { address: picked.address, family: picked.family }
}

/** 固定返回已校验地址的 DNS lookup：建连时不再解析域名，杜绝 DNS rebinding / TOCTOU */
function createPinnedLookup({ address, family }) {
  return (hostname, options, callback) => {
    const done = typeof options === 'function' ? options : callback
    const lookupOptions = typeof options === 'function' ? {} : options
    if (lookupOptions?.all) return done(null, [{ address, family }])
    return done(null, address, family)
  }
}

/** 为单次请求创建固定连接到已校验地址的 undici dispatcher；每跳重定向必须重新创建 */
function createPinnedDispatcher(target) {
  const dispatcher = new UndiciAgent({
    connect: { lookup: createPinnedLookup(target) }
  })
  // 暴露固定目标，便于测试与排查确认「校验地址 === 连接地址」
  Object.defineProperty(dispatcher, 'pinnedTarget', {
    value: Object.freeze({ address: target.address, family: target.family }),
    enumerable: true
  })
  return dispatcher
}

async function destroyDispatcher(dispatcher) {
  try {
    await dispatcher?.destroy?.()
  } catch {
    // 释放连接失败不影响主流程
  }
}

/**
 * 下载音频字节（受 timeout / maxBytes 约束；失败返回 `{ buffer: null, error }`，不抛）。
 * 不允许裸 fetch：逐跳 SSRF 校验 + 固定连接已校验 IP + 流式限量（超限立即取消读取）。
 *
 * @returns {Promise<{ buffer: Buffer|null, error: string }>}
 */
async function downloadAudio(url, stt, fetchImpl, dnsLookup) {
  if (typeof fetchImpl !== 'function') return { buffer: null, error: 'fetch unavailable' }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), stt.timeoutMs)
  if (timer && typeof timer.unref === 'function') timer.unref()
  let dispatcher = null
  let reader = null
  try {
    let currentUrl = url
    let response = null
    for (let hop = 0; ; hop++) {
      // 每一跳都重新校验协议与目标地址，并把本次连接固定到已校验的 IP
      const target = await resolveSafeAudioUrl(currentUrl, { dnsLookup })
      const hopDispatcher = createPinnedDispatcher(target)
      let res
      try {
        res = await fetchImpl(currentUrl, {
          redirect: 'manual',
          signal: controller.signal,
          dispatcher: hopDispatcher,
        })
      } catch (err) {
        await destroyDispatcher(hopDispatcher)
        throw err
      }
      if (!res) {
        await destroyDispatcher(hopDispatcher)
        throw new Error('empty response')
      }
      if (typeof res.status === 'number' && res.status >= 300 && res.status < 400) {
        const location = res.headers?.get?.('location')
        try { await res.body?.cancel?.() } catch { /* 重定向响应体直接丢弃 */ }
        await destroyDispatcher(hopDispatcher)
        if (!location) throw new Error(`download redirect missing location (http ${res.status})`)
        if (hop >= MAX_REDIRECT_HOPS) throw new Error('too many redirects')
        // 相对地址按当前跳解析；下一轮循环会重新校验协议与目标地址并固定新连接
        currentUrl = new URL(location, currentUrl).href
        continue
      }
      if (res.ok === false || (typeof res.status === 'number' && (res.status < 200 || res.status >= 300))) {
        try { await res.body?.cancel?.() } catch { /* 失败响应体直接丢弃 */ }
        await destroyDispatcher(hopDispatcher)
        throw new Error(`http ${res.status ?? 'error'}`)
      }
      dispatcher = hopDispatcher
      response = res
      break
    }

    // 读前按声明的 content-length 预判，避免白白读取超大响应体
    const declaredLength = Number(response.headers?.get?.('content-length'))
    if (Number.isFinite(declaredLength) && declaredLength > stt.maxBytes) {
      try { await response.body?.cancel?.() } catch { /* 超限响应体直接丢弃 */ }
      controller.abort()
      return { buffer: null, error: 'audio too large' }
    }

    reader = response.body?.getReader?.()
    if (reader) {
      const chunks = []
      let total = 0
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
        total += chunk.length
        if (total > stt.maxBytes) {
          // 超限立即取消流并中止连接：不把剩余响应继续读进内存
          const currentReader = reader
          reader = null
          try { await currentReader.cancel() } catch { /* 忽略流取消失败 */ }
          controller.abort()
          return { buffer: null, error: 'audio too large' }
        }
        chunks.push(chunk)
      }
      reader = null
      if (total <= 0) return { buffer: null, error: 'empty audio' }
      return { buffer: Buffer.concat(chunks, total), error: '' }
    }

    // 无流式 body 的兼容回退：合并前已用 content-length 预判，读后仍按实际字节复核
    if (typeof response.arrayBuffer === 'function') {
      const buffer = Buffer.from(await response.arrayBuffer())
      if (buffer.byteLength > stt.maxBytes) {
        controller.abort()
        return { buffer: null, error: 'audio too large' }
      }
      if (buffer.byteLength <= 0) return { buffer: null, error: 'empty audio' }
      return { buffer, error: '' }
    }
    return { buffer: null, error: 'invalid response' }
  } catch (err) {
    if (controller.signal.aborted || err?.name === 'AbortError') return { buffer: null, error: 'timeout' }
    return { buffer: null, error: err?.message ? String(err.message) : 'audio download failed' }
  } finally {
    clearTimeout(timer)
    if (reader) {
      try { await reader.cancel() } catch { /* 忽略流取消失败 */ }
    }
    if (dispatcher) await destroyDispatcher(dispatcher)
  }
}

/**
 * 组合：从事件提取语音地址 → 下载/加载字节 → 转写。无语音或未启用直接返回空文本 + 原因。
 *
 * @param {Object} e 事件对象
 * @param {{ cfg?: Object, filename?: string, fetchImpl?: Function, loadAudio?: (url: string) => Promise<Buffer|Uint8Array>, dnsLookup?: Function }} [options]
 * @returns {Promise<{ text: string, error: string }>}
 */
export async function transcribeEventAudio(e, { cfg, filename = 'audio.amr', fetchImpl = fetch, loadAudio, dnsLookup } = {}) {
  const url = extractAudioUrlFromEvent(e)
  if (!url) return { text: '', error: 'no audio' }
  const source = cfg && typeof cfg === 'object' ? cfg : {}
  if (!isSttEnabled(source)) return { text: '', error: 'stt disabled' }
  try {
    if (typeof loadAudio === 'function') {
      const buffer = await loadAudio(url)
      return await transcribeAudio(buffer, { cfg: source, filename, fetchImpl })
    }
    const downloaded = await downloadAudio(url, getSttConfig(source), fetchImpl, dnsLookup)
    if (downloaded.error) return { text: '', error: downloaded.error }
    return await transcribeAudio(downloaded.buffer, { cfg: source, filename, fetchImpl })
  } catch (err) {
    return { text: '', error: err?.message ? String(err.message) : 'audio download failed' }
  }
}
