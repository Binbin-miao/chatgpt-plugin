/**
 * 表情池模块（E6）：自动收集群图片、去重、可选 VLM 打情绪标签、按情绪选图。
 *
 * 资源约束（见 spec 第 3 节）：
 * - 磁盘：单图上限 5MB，单情绪目录上限 100 张，全库总大小上限 50MB；
 * - 内存：无常驻缓存、无常驻定时器；hash 走流式读取，一次只处理一张图；
 * - 外部调用：默认不调用任何外部服务；VLM 打标仅在调用方显式注入 llm 时发生（每图一次）。
 */
import crypto from 'node:crypto'
import dns from 'node:dns/promises'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Agent as UndiciAgent } from 'undici'
import { Config } from './config.js'
import { EmojiTool } from './tools/EmojiTool.js'

/** 单张图片大小上限：5MB（超出拒绝，不整图读入内存） */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
/** 单个情绪目录图片数量上限：100 张 */
export const MAX_PER_EMOTION = 100
/** 全表情库总大小上限：50MB */
export const MAX_TOTAL_BYTES = 50 * 1024 * 1024
/** 无法归类时的兜底情绪目录名 */
export const OTHER_EMOTION = 'other'
/** 白名单情绪（与 EmojiTool 共用同一份定义） */
export const STICKER_EMOTIONS = EmojiTool.emotions
/** 池内允许存在的全部目录（20 个白名单情绪 + other） */
const POOL_EMOTIONS = [...STICKER_EMOTIONS, OTHER_EMOTION]
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp'])
const HASH_HEX_LEN = 16
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 10000

/** 默认表情池根目录：data/chatgpt/stickerPool（测试可传 baseDir 覆盖） */
export function getDefaultStickerPoolDir() {
  return path.join(process.cwd(), 'data', 'chatgpt', 'stickerPool')
}

/** 自动收集开关（默认关闭；集成处据此决定是否收集） */
export function isStickerAutoCollectEnabled() {
  return Boolean(Config.stickerAutoCollectEnabled ?? false)
}

/** VLM 打标开关（默认关闭；高资源：每张新图一次外部视觉模型调用） */
export function isStickerVlmLabelEnabled() {
  return Boolean(Config.stickerPoolVlmLabelEnabled ?? false)
}

/** 单情绪目录上限：配置可调小，但不能突破硬上限 MAX_PER_EMOTION */
export function getStickerPoolMaxPerEmotion() {
  const configured = Number(Config.stickerPoolMaxPerEmotion)
  if (!Number.isFinite(configured) || configured <= 0) return MAX_PER_EMOTION
  return Math.min(MAX_PER_EMOTION, Math.max(1, Math.floor(configured)))
}

function resolveLimit(value, fallback, hardCap) {
  const num = Number(value)
  const resolved = Number.isFinite(num) && num > 0 ? Math.floor(num) : fallback
  return typeof hardCap === 'number' ? Math.min(resolved, hardCap) : resolved
}

function isImageName(name) {
  return IMAGE_EXTS.has(path.extname(name).toLowerCase())
}

/** 情绪目录名归一：白名单与 other 原样保留，其余（含空值）统一落到 other */
export function normalizePoolEmotion(emotion) {
  if (typeof emotion !== 'string') return OTHER_EMOTION
  const value = emotion.trim().toLowerCase()
  if (value === OTHER_EMOTION) return OTHER_EMOTION
  return STICKER_EMOTIONS.includes(value) ? value : OTHER_EMOTION
}

/* ================= 文本情绪归一（纯函数） ================= */

const EMOTION_KEYWORDS = {
  laugh: ['大笑', '爆笑', '狂笑', '笑死', '笑哭', '哈哈', '嘻嘻', 'laugh', 'lol', 'lmao', 'rofl', 'giggle'],
  cry: ['大哭', '哭泣', '流泪', '泪目', '抽泣', '呜呜', '哭', 'cry', 'crying', 'tears', 'sob', 'weep'],
  sad: ['难过', '伤心', '悲伤', '忧伤', '失落', '委屈', '沮丧', 'sad', 'unhappy', 'sorrow', 'upset', 'depressed', 'gloomy'],
  angry: ['生气', '愤怒', '发火', '恼火', '暴怒', '气炸', 'angry', 'mad', 'furious', 'rage', 'annoyed', 'irritated'],
  scared: ['害怕', '恐惧', '惊恐', '吓人', '吓死', 'scared', 'afraid', 'fear', 'frightened', 'terrified'],
  surprised: ['惊讶', '震惊', '吃惊', '意外', 'surprised', 'shocked', 'amazed', 'astonished'],
  love: ['爱心', '喜欢', '爱意', '恋爱', '心动', '比心', 'love', 'heart', 'romantic', 'adore'],
  shy: ['害羞', '脸红', '羞涩', '腼腆', 'shy', 'blush', 'blushing', 'embarrassed'],
  cute: ['可爱', '卖萌', '软萌', '萌', 'cute', 'kawaii', 'adorable'],
  thumbsup: ['点赞', '赞同', '大拇指', '竖大拇指', '赞', 'thumbsup', 'thumbs up', 'approve', 'well done'],
  thinking: ['思考', '沉思', '思索', '想想', 'thinking', 'ponder', 'hmm'],
  confused: ['困惑', '疑惑', '不解', '迷茫', 'confused', 'puzzled', 'confusing'],
  tired: ['疲惫', '疲倦', '累了', '好累', '很累', '累', 'tired', 'exhausted', 'weary'],
  sleep: ['睡觉', '晚安', '打盹', '困了', '好困', '犯困', 'sleep', 'sleepy', 'sleeping', 'nap'],
  bored: ['无聊', '乏味', '厌倦', 'bored', 'boring'],
  cool: ['酷', '帅气', '耍帅', '墨镜', 'cool', 'stylish', 'handsome'],
  sick: ['生病', '不舒服', '恶心', '发烧', '感冒', 'sick', 'ill', 'nauseous', 'unwell'],
  eat: ['吃饭', '美食', '好吃', '饿了', '干饭', '饿', 'eat', 'eating', 'food', 'foodie', 'hungry', 'yummy', 'delicious'],
  excited: ['兴奋', '激动', '振奋', 'excited', 'thrilled', 'pumped'],
  happy: ['开心', '高兴', '快乐', '愉快', '喜悦', '幸福', '微笑', 'happy', 'glad', 'joy', 'joyful', 'smile', 'smiling', 'cheerful']
}

/** 检查顺序：更具体的情绪优先，避免「笑着哭」「可爱」之类被泛化词抢先命中 */
const EMOTION_CHECK_ORDER = [
  'laugh', 'cry', 'sad', 'angry', 'scared', 'surprised', 'love', 'shy', 'cute',
  'thumbsup', 'thinking', 'confused', 'tired', 'sleep', 'bored', 'cool', 'sick',
  'eat', 'excited', 'happy'
]

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function matchesKeyword(text, keyword) {
  if (/^[a-z0-9 ]+$/.test(keyword)) {
    // 英文按词边界 + 常见词尾匹配，避免 eat 命中 great、mad 命中 made
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(keyword)}(?:s|es|ed|ing|ly)?(?:[^a-z0-9]|$)`, 'i')
    return re.test(text)
  }
  return text.includes(keyword)
}

/**
 * 把 VLM 返回的描述/标签归一化到白名单情绪。
 * 纯函数：中英文关键词命中即返回对应情绪，无法判断返回 'other'。
 */
export function normalizeEmotion(label) {
  if (typeof label !== 'string') return OTHER_EMOTION
  const text = label.trim().toLowerCase()
  if (!text) return OTHER_EMOTION
  // 「不开心/不高兴」「not happy」不能被 happy 抢走
  if (/不(?:开心|高兴|快乐)/.test(text) || /\bnot\s+(?:happy|glad|cheerful|joyful)\b/i.test(text)) return 'sad'
  for (const emotion of EMOTION_CHECK_ORDER) {
    if (EMOTION_KEYWORDS[emotion].some(keyword => matchesKeyword(text, keyword))) return emotion
  }
  return OTHER_EMOTION
}

/* ================= 哈希与去重 ================= */

/**
 * 计算 Buffer 的 sha256 前 16 位 hex。超过 maxBytes 直接拒绝。
 */
export function hashBuffer(buf, { maxBytes = MAX_IMAGE_BYTES } = {}) {
  if (!Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) {
    throw new TypeError('hashBuffer expects Buffer or Uint8Array')
  }
  const limit = resolveLimit(maxBytes, MAX_IMAGE_BYTES, MAX_IMAGE_BYTES)
  if (buf.length > limit) throw new Error(`image too large: ${buf.length} > ${limit}`)
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, HASH_HEX_LEN)
}

/**
 * 流式计算图片文件 sha256 前 16 位 hex（不整图读入内存）。
 * 超过 maxBytes（默认 5MB，硬上限 MAX_IMAGE_BYTES）抛错。
 */
export async function hashImageFile(filePath, { maxBytes = MAX_IMAGE_BYTES } = {}) {
  const limit = resolveLimit(maxBytes, MAX_IMAGE_BYTES, MAX_IMAGE_BYTES)
  const stat = await fs.promises.stat(filePath)
  if (!stat.isFile()) throw new Error(`not a file: ${filePath}`)
  if (stat.size > limit) throw new Error(`image too large: ${stat.size} > ${limit}`)
  const hash = crypto.createHash('sha256')
  let total = 0
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath)
    stream.on('data', chunk => {
      total += chunk.length
      if (total > limit) {
        stream.destroy(new Error(`image too large: > ${limit}`))
        return
      }
      hash.update(chunk)
    })
    stream.on('error', reject)
    stream.on('end', resolve)
  })
  return hash.digest('hex').slice(0, HASH_HEX_LEN)
}

/** 扫描全库：仅读文件名与 stat 大小（不读文件内容），用于去重与配额判定 */
async function scanPool(baseDir, maxTotalBytes) {
  const perEmotion = new Map()
  const hashes = new Set()
  let totalBytes = 0
  let overTotal = false
  for (const emotion of POOL_EMOTIONS) {
    const dir = path.join(baseDir, emotion)
    let names = []
    try {
      names = await fs.promises.readdir(dir)
    } catch {
      perEmotion.set(emotion, { count: 0, names: [] })
      continue
    }
    const imageNames = names.filter(isImageName)
    perEmotion.set(emotion, { count: imageNames.length, names: imageNames })
    for (const name of imageNames) {
      hashes.add(name.slice(0, HASH_HEX_LEN))
      if (overTotal) continue
      try {
        const stat = await fs.promises.stat(path.join(dir, name))
        if (!stat.isFile()) continue
        totalBytes += stat.size
        if (totalBytes > maxTotalBytes) overTotal = true
      } catch {
        // 文件在扫描期间被删除：忽略即可
      }
    }
  }
  return { perEmotion, hashes, totalBytes, overTotal }
}

/**
 * 把一张图片收进表情池：校验 → 流式 hash → 全库去重 → 配额检查 → 复制。
 * 失败不抛异常，统一返回 { added:false, error }。
 * 重复返回 { added:false, duplicate:true }；成功返回 { added:true, path, hash, emotion }。
 * 支持 opts.llm：仅当未显式给出 emotion 时用 VLM 打标决定情绪（高资源，每图一次）。
 */
export async function addStickerFromFile(srcPath, emotion, opts = {}) {
  try {
    if (typeof srcPath !== 'string' || !srcPath.trim()) {
      return { added: false, error: 'invalid source path' }
    }
    const baseDir = opts.baseDir || getDefaultStickerPoolDir()
    const maxImageBytes = resolveLimit(opts.maxImageBytes, MAX_IMAGE_BYTES, MAX_IMAGE_BYTES)
    const maxPerEmotion = resolveLimit(opts.maxPerEmotion ?? getStickerPoolMaxPerEmotion(), MAX_PER_EMOTION, MAX_PER_EMOTION)
    const maxTotalBytes = resolveLimit(opts.maxTotalBytes, MAX_TOTAL_BYTES, MAX_TOTAL_BYTES)

    const stat = await fs.promises.stat(srcPath)
    if (!stat.isFile()) return { added: false, error: `not a file: ${srcPath}` }
    if (stat.size <= 0) return { added: false, error: 'empty image file' }
    if (stat.size > maxImageBytes) {
      return { added: false, error: `image too large: ${stat.size} > ${maxImageBytes}` }
    }
    const ext = path.extname(srcPath).toLowerCase()
    if (!IMAGE_EXTS.has(ext)) {
      return { added: false, error: `unsupported image extension: ${ext || '(none)'}` }
    }

    const hash = await hashImageFile(srcPath, { maxBytes: maxImageBytes })
    const scan = await scanPool(baseDir, maxTotalBytes)
    // 全库去重：同一内容（hash 前缀一致）无论之前归到哪个情绪都视为重复
    if (scan.hashes.has(hash)) {
      return { added: false, duplicate: true, hash }
    }

    let resolvedEmotion = normalizePoolEmotion(emotion)
    const hasExplicitEmotion = typeof emotion === 'string' && emotion.trim() !== ''
    if (!hasExplicitEmotion && typeof opts.llm === 'function') {
      const labeled = await labelEmotionByVlm(srcPath, { llm: opts.llm })
      if (labeled) resolvedEmotion = normalizePoolEmotion(labeled)
    }

    const currentCount = scan.perEmotion.get(resolvedEmotion)?.count ?? 0
    if (currentCount >= maxPerEmotion) {
      return {
        added: false,
        error: `emotion pool is full: ${resolvedEmotion} (max ${maxPerEmotion})`,
        emotion: resolvedEmotion
      }
    }
    if (scan.overTotal || scan.totalBytes + stat.size > maxTotalBytes) {
      return {
        added: false,
        error: `sticker pool exceeds total size limit (${maxTotalBytes} bytes)`,
        emotion: resolvedEmotion
      }
    }

    const emotionDir = path.join(baseDir, resolvedEmotion)
    await fs.promises.mkdir(emotionDir, { recursive: true })
    const destPath = path.join(emotionDir, `${hash}${ext}`)
    try {
      await fs.promises.copyFile(srcPath, destPath, fs.constants.COPYFILE_EXCL)
    } catch (err) {
      if (err?.code === 'EEXIST') return { added: false, duplicate: true, hash, emotion: resolvedEmotion }
      throw err
    }
    return { added: true, path: destPath, hash, emotion: resolvedEmotion }
  } catch (err) {
    return { added: false, error: err?.message || String(err) }
  }
}

/* ================= VLM 打标（可选，默认关闭） ================= */

/**
 * 若调用方注入 llm（形态 `(imagePath) => Promise<string>`），返回归一化后的白名单情绪；
 * 未注入 / 调用失败 / 返回非字符串返回 null。本函数不主动调用任何外部服务。
 */
export async function labelEmotionByVlm(imagePath, { llm } = {}) {
  if (typeof llm !== 'function') return null
  try {
    const raw = await llm(imagePath)
    if (typeof raw !== 'string' || !raw.trim()) return null
    return normalizeEmotion(raw)
  } catch {
    return null
  }
}

/* ================= 从事件收集（opts 可注入，失败不抛） ================= */

function firstImageRef(e) {
  if (!e || typeof e !== 'object') return null
  const imgList = Array.isArray(e.img) ? e.img : (typeof e.img === 'string' ? [e.img] : [])
  if (imgList.length) {
    const first = imgList[0]
    if (typeof first === 'string' && first.trim()) return first.trim()
    if (first && typeof first === 'object') {
      const ref = first.url || first.file || first.path
      if (typeof ref === 'string' && ref.trim()) return ref.trim()
    }
  }
  const message = e.message
  if (Array.isArray(message)) {
    for (const seg of message) {
      if (!seg || typeof seg !== 'object' || seg.type !== 'image') continue
      const ref = seg.url || seg.file || seg.path
      if (typeof ref === 'string' && ref.trim()) return ref.trim()
    }
  }
  if (typeof message === 'string') {
    const urlMatch = /\[CQ:image,[^\]]*?url=([^,\]]+)/.exec(message)
    if (urlMatch) return urlMatch[1].replace(/&amp;/g, '&').trim()
    const fileMatch = /\[CQ:image,[^\]]*?file=([^,\]]+)/.exec(message)
    if (fileMatch) return fileMatch[1].replace(/&amp;/g, '&').trim()
  }
  return null
}

function pickDownloadExt(sourceUrl, contentType) {
  try {
    const ext = path.extname(new URL(sourceUrl).pathname).toLowerCase()
    if (IMAGE_EXTS.has(ext)) return ext
  } catch {
    // URL 解析失败时退回 Content-Type
  }
  const type = String(contentType || '').toLowerCase()
  if (type.includes('png')) return '.png'
  if (type.includes('gif')) return '.gif'
  if (type.includes('webp')) return '.webp'
  return '.jpg'
}

/* ================= 远程地址安全校验（SSRF 防护） ================= */

/** 最多跟随 3 次重定向，每一跳都重新校验目标地址与协议 */
const MAX_REDIRECT_HOPS = 3
/** 仅接受池内支持的位图 MIME（拒绝 SVG 等可执行/可嗅探类型，也避免错配扩展名） */
const DOWNLOAD_IMAGE_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp'])
/** QQ 图 CDN 可能调度到 CGNAT/私网；与媒体下载口径一致，仅豁免私网/CGNAT，回环/链路本地/元数据永远拒绝 */
const TRUSTED_MEDIA_HOSTS = ['.qq.com', '.qq.com.cn', '.qpic.cn', '.qlogo.cn', '.gtimg.cn']

const IPV4_BLOCKS = [
  { tier: 'always', test: (a) => a === 0 }, // 未指定地址
  { tier: 'always', test: (a) => a === 127 }, // 回环
  { tier: 'always', test: (a, b) => a === 169 && b === 254 }, // 链路本地（含云元数据 169.254.169.254）
  { tier: 'always', test: (a) => a >= 224 }, // 组播与保留
  { tier: 'disallowed', test: (a) => a === 10 }, // 私网 A
  { tier: 'disallowed', test: (a, b) => a === 172 && b >= 16 && b <= 31 },
  { tier: 'disallowed', test: (a, b) => a === 192 && b === 168 },
  { tier: 'disallowed', test: (a, b) => a === 100 && b >= 64 && b <= 127 }, // CGNAT
  { tier: 'disallowed', test: (a, b) => a === 198 && (b === 18 || b === 19) } // benchmark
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

/** 返回地址所属拦截档位：'always' / 'disallowed' / null（公网） */
function ipBlockTier(address) {
  const version = net.isIP(address)
  if (version === 4) return ipv4BlockTier(address)
  if (version !== 6) return 'always'
  const groups = parseIpv6Groups(address)
  if (!groups) return 'always'
  const embedded = embeddedIpv4(groups)
  if (embedded) return ipv4BlockTier(embedded)
  if ((groups[0] & 0xffc0) === 0xfe80) return 'always' // link-local
  if ((groups[0] & 0xffc0) === 0xfec0) return 'always' // site-local
  if ((groups[0] & 0xff00) === 0xff00) return 'always' // 组播
  if ((groups[0] & 0xfe00) === 0xfc00) return 'always' // ULA
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001) return 'always' // local-use NAT64
  return null
}

function isTrustedMediaHost(hostname) {
  const h = String(hostname || '').toLowerCase()
  if (!h) return false
  return TRUSTED_MEDIA_HOSTS.some(suffix => h === suffix.slice(1) || h.endsWith(suffix))
}

/**
 * 校验远程图片地址并解析目标（协议仅 http/https；拒绝内网/回环/链路本地/组播/云元数据）。
 * 每次重定向后的新地址都必须重新调用本函数。
 */
async function resolveSafeRemoteImageUrl(url, { lookup = dns.lookup } = {}) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('image url is not a valid URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('image url only allows http/https')
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '')
  const trusted = isTrustedMediaHost(hostname)
  const literal = net.isIP(hostname)
  if (literal) {
    const tier = ipBlockTier(hostname)
    if (tier === 'always' || (tier === 'disallowed' && !trusted)) {
      throw new Error('image url points to private or loopback address, rejected')
    }
    return { address: hostname, family: literal }
  }
  // 纯数字 / 0x 主机名可能被解析器当成整数形式 IPv4，保守拒绝
  if (/^\d+$/.test(hostname) || /^0x[0-9a-f]+$/i.test(hostname)) {
    throw new Error('image url host is not allowed')
  }
  let resolved
  try {
    resolved = await lookup(hostname, { all: true })
  } catch {
    throw new Error('image url host resolution failed')
  }
  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new Error('image url host has no resolution')
  }
  let picked = null
  let fallback = null
  for (const item of resolved) {
    const tier = ipBlockTier(item?.address)
    if (tier === 'always') throw new Error('image url resolves to private or loopback address, rejected')
    if (tier === null) {
      if (!picked) picked = item
      continue
    }
    if (!trusted) throw new Error('image url resolves to private or loopback address, rejected')
    if (!fallback) fallback = item
  }
  const target = picked || fallback
  if (!target) throw new Error('image url has no usable address, rejected')
  return { address: target.address, family: target.family }
}

/**
 * 构造固定返回已校验地址的 DNS lookup：建连时不再解析域名，杜绝 DNS rebinding / TOCTOU。
 * 校验用的 address/family 必须与实际连接地址是同一个。
 */
export function createPinnedLookup({ address, family }) {
  return (hostname, options, callback) => {
    const done = typeof options === 'function' ? options : callback
    const lookupOptions = typeof options === 'function' ? {} : options
    if (lookupOptions?.all) return done(null, [{ address, family }])
    return done(null, address, family)
  }
}

/**
 * 为单次请求创建固定连接到已校验地址的 undici dispatcher（dispatcher 直接交给 fetch）。
 * 每跳重定向都必须用新校验出的地址重新创建，不能跨跳复用。
 */
export function createPinnedDispatcher(protocol, target) {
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

/* ================= 远程下载（流式限量 + 逐跳校验） ================= */

async function downloadImageToTemp(sourceUrl, opts) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available')
  const maxBytes = resolveLimit(opts.maxImageBytes, MAX_IMAGE_BYTES, MAX_IMAGE_BYTES)
  const timeoutMs = resolveLimit(opts.downloadTimeoutMs, DEFAULT_DOWNLOAD_TIMEOUT_MS)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  if (typeof timer.unref === 'function') timer.unref()
  let dispatcher = null
  let response = null
  let reader = null
  let tempPath = null
  let handle = null
  try {
    let currentUrl = sourceUrl
    for (let hop = 0; ; hop++) {
      // 每一跳都重新校验协议与目标地址，并把本次连接固定到已校验的 IP
      const target = await resolveSafeRemoteImageUrl(currentUrl, { lookup: opts.dnsLookup })
      const hopDispatcher = createPinnedDispatcher(new URL(currentUrl).protocol, target)
      let res
      try {
        res = await fetchImpl(currentUrl, {
          redirect: 'manual',
          signal: controller.signal,
          dispatcher: hopDispatcher
        })
      } catch (err) {
        await destroyDispatcher(hopDispatcher)
        throw err
      }
      if (res && res.status >= 300 && res.status < 400) {
        const location = res.headers?.get?.('location')
        try { await res.body?.cancel?.() } catch { /* 重定向响应体直接丢弃 */ }
        await destroyDispatcher(hopDispatcher)
        if (!location) throw new Error(`download redirect missing location (http ${res.status})`)
        if (hop >= MAX_REDIRECT_HOPS) throw new Error('too many redirects')
        // 相对地址按当前跳解析；下一轮循环会重新校验协议与目标地址并固定新连接
        currentUrl = new URL(location, currentUrl).href
        continue
      }
      dispatcher = hopDispatcher
      response = res
      break
    }
    if (!response || !response.ok) throw new Error(`download failed: http ${response?.status ?? 'unknown'}`)

    const contentType = String(response.headers?.get?.('content-type') || '')
    const mime = contentType.split(';')[0].trim().toLowerCase()
    if (!mime.startsWith('image/') || !DOWNLOAD_IMAGE_MIMES.has(mime)) {
      throw new Error(`unexpected content-type: ${mime || 'unknown'}`)
    }

    const declaredLength = Number(response.headers?.get?.('content-length'))
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new Error(`image too large: ${declaredLength} > ${maxBytes}`)
    }

    reader = response.body?.getReader?.()
    if (!reader) throw new Error('download response body is not readable')
    const ext = pickDownloadExt(currentUrl, contentType)
    tempPath = path.join(
      os.tmpdir(),
      `chatgpt-sticker-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`
    )
    handle = await fs.promises.open(tempPath, 'wx')
    let total = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      const chunk = Buffer.from(value)
      total += chunk.length
      if (total > maxBytes) throw new Error(`image too large: ${total} > ${maxBytes}`)
      let offset = 0
      while (offset < chunk.length) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset)
        if (!bytesWritten) throw new Error('failed to write image chunk')
        offset += bytesWritten
      }
    }
    await handle.close()
    handle = null
    reader = null
    return tempPath
  } catch (err) {
    // 任何失败路径（读写异常、超限、类型不符等）都中止连接并取消响应流
    controller.abort()
    if (reader) {
      try { await reader.cancel() } catch { /* 忽略流取消失败 */ }
    } else if (response?.body?.cancel) {
      try { await response.body.cancel() } catch { /* 忽略流取消失败 */ }
    }
    if (handle) {
      try { await handle.close() } catch { /* 关闭失败不影响错误上报 */ }
      handle = null
    }
    if (tempPath) {
      try { await fs.promises.unlink(tempPath) } catch { /* 临时文件清理失败不影响主流程 */ }
      tempPath = null
    }
    throw err
  } finally {
    clearTimeout(timer)
    if (dispatcher) await destroyDispatcher(dispatcher)
  }
}

/* ================= 本地来源限制 ================= */

/** 图片本地来源只允许位于系统临时目录或 data/chatgpt 下（防止任意本地文件读取） */
function allowedLocalRoots(opts = {}) {
  const roots = [os.tmpdir(), path.join(process.cwd(), 'data', 'chatgpt')]
  if (Array.isArray(opts.allowedLocalDirs)) roots.push(...opts.allowedLocalDirs)
  return roots.filter(Boolean).map(dir => path.resolve(dir))
}

function isPathInside(root, target) {
  const rel = path.relative(root, target)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function isAllowedLocalImagePath(resolved, opts = {}) {
  if (!isImageName(resolved)) return false
  return allowedLocalRoots(opts).some(root => {
    if (isPathInside(root, resolved)) return true
    try {
      return isPathInside(fs.realpathSync(root), resolved)
    } catch {
      return false
    }
  })
}

function toLocalPath(ref, opts = {}) {
  if (typeof ref !== 'string' || !ref.trim()) return null
  let raw = ref.trim()
  if (/^file:\/\//i.test(raw)) {
    try {
      raw = fileURLToPath(raw)
    } catch {
      return null
    }
  }
  const resolved = path.resolve(raw)
  if (!isAllowedLocalImagePath(resolved, opts)) return null
  return resolved
}

/**
 * 从事件消息里取第一张图片并收进表情池。
 * 支持 e.img（数组/字符串）、e.message（segment 数组或 CQ 字符串）；
 * 来源支持本地路径、file://（仅允许系统临时目录或 data/chatgpt 下的图片）与 http(s)
 * （逐跳 SSRF 校验 + 流式限量 + 超时，仅 http/https 与位图 image/*）。
 * 没有图片返回 null；有图片但解析/下载/入库失败返回 { added:false, error }，不抛异常。
 */
export async function collectStickerFromEvent(e, opts = {}) {
  let tempPath = null
  try {
    // 默认关闭：Config.stickerAutoCollectEnabled ?? false；测试/调用方可显式 enabled 覆盖
    const enabled = opts.enabled ?? isStickerAutoCollectEnabled()
    if (!enabled) return null
    const ref = firstImageRef(e)
    if (!ref) return null
    const baseDir = opts.baseDir || getDefaultStickerPoolDir()
    const maxImageBytes = resolveLimit(opts.maxImageBytes, MAX_IMAGE_BYTES, MAX_IMAGE_BYTES)
    // 默认关闭 VLM 打标：Config.stickerPoolVlmLabelEnabled ?? false
    const vlmEnabled = opts.vlmLabelEnabled ?? isStickerVlmLabelEnabled()
    let localPath = null
    if (/^https?:\/\//i.test(ref)) {
      tempPath = await downloadImageToTemp(ref, { ...opts, maxImageBytes })
      localPath = tempPath
    } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(ref) && !/^file:\/\//i.test(ref)) {
      return { added: false, error: `unsupported image source: ${ref.split('://')[0]}://` }
    } else {
      localPath = toLocalPath(ref, opts)
      if (!localPath) return { added: false, error: `local image path not allowed: ${ref}` }
      const stat = await fs.promises.stat(localPath).catch(() => null)
      if (!stat?.isFile()) return { added: false, error: `image file not found: ${localPath}` }
      // 解析真实路径，防止允许目录内的符号链接指向目录外
      const realPath = await fs.promises.realpath(localPath).catch(() => null)
      if (!realPath || !isAllowedLocalImagePath(realPath, opts)) {
        return { added: false, error: `local image path not allowed: ${ref}` }
      }
      localPath = realPath
    }
    return await addStickerFromFile(localPath, opts.emotion, {
      baseDir,
      maxPerEmotion: opts.maxPerEmotion,
      maxTotalBytes: opts.maxTotalBytes,
      maxImageBytes,
      llm: vlmEnabled ? opts.llm : undefined
    })
  } catch (err) {
    return { added: false, error: err?.message || String(err) }
  } finally {
    if (tempPath) {
      try {
        await fs.promises.unlink(tempPath)
      } catch {
        // 临时文件清理失败不影响主流程
      }
    }
  }
}

/* ================= 列举与选图 ================= */

/**
 * 列出某情绪目录下的图片文件名（仅 readdir 文件名，不读文件内容）。
 * 目录不存在/读取失败返回 []；最多返回 MAX_PER_EMOTION（100）条，按文件名排序。
 */
export function listStickerPool(emotion, baseDir = getDefaultStickerPoolDir()) {
  const poolEmotion = normalizePoolEmotion(emotion)
  try {
    return fs.readdirSync(path.join(baseDir, poolEmotion))
      .filter(isImageName)
      .sort()
      .slice(0, MAX_PER_EMOTION)
  } catch {
    return []
  }
}

/**
 * 按情绪随机选一张图的绝对路径。
 * 请求情绪为空时回退到任意非空情绪目录（按白名单顺序 + other）；全部为空返回 null。
 */
export function pickSticker(emotion, { baseDir = getDefaultStickerPoolDir(), rng = Math.random } = {}) {
  const requested = normalizePoolEmotion(emotion)
  const candidates = [requested, ...POOL_EMOTIONS.filter(item => item !== requested)]
  for (const candidate of candidates) {
    const files = listStickerPool(candidate, baseDir)
    if (!files.length) continue
    const raw = typeof rng === 'function' ? Number(rng()) : 0
    const normalized = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 0.999999999) : 0
    const index = Math.floor(normalized * files.length)
    return path.resolve(baseDir, candidate, files[index])
  }
  return null
}
