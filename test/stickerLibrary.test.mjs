// manual test: 待集成工单接入 test:* 脚本（B2-I）
/**
 * 表情池模块（utils/stickerLibrary.js）行为测试
 *
 * 覆盖点：
 * 1. 流式 hash：与 sha256 前 16 hex 一致，超大文件/缓冲拒绝
 * 2. 情绪归一：中英文关键词 → 白名单情绪，未知 → other；英文按词边界匹配
 * 3. 入库：命名 <hash16><ext>、全库去重、未知情绪落 other、错误返回而不抛
 * 4. 配额：单情绪 100 张、全库 50MB（注入小配额验证拒绝且不删旧图）
 * 5. VLM：未注入 llm 返回 null；注入后归一化；重复图不会重复调用 llm
 * 6. 事件收集：e.img / e.message / CQ 字符串、本地路径 / file:// / http(s)，无图返回 null
 * 7. 列举与选图：≤100 条、只读文件名、rng 可注入、空目录回退非空目录
 *
 * 运行：node --test --test-force-exit test/stickerLibrary.test.mjs
 */
import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

if (!globalThis.logger) {
  globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {}, trace() {}, log() {} }
}

const {
  MAX_IMAGE_BYTES,
  MAX_PER_EMOTION,
  MAX_TOTAL_BYTES,
  STICKER_EMOTIONS,
  getDefaultStickerPoolDir,
  normalizeEmotion,
  normalizePoolEmotion,
  hashBuffer,
  hashImageFile,
  addStickerFromFile,
  labelEmotionByVlm,
  collectStickerFromEvent,
  listStickerPool,
  pickSticker,
  isStickerAutoCollectEnabled,
  isStickerVlmLabelEnabled,
  getStickerPoolMaxPerEmotion,
  createPinnedDispatcher
} = await import('../utils/stickerLibrary.js')

const tempDirs = []
function makeTempDir(prefix = 'sticker-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeImage(dir, name, content) {
  const filePath = path.join(dir, name)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content)
  return filePath
}

/** 公网字面量 IP：不触发 DNS，仅用于通过 SSRF 校验后测试下载行为 */
const PUBLIC_IMAGE_URL = 'https://93.184.216.34/pic.png'

/** 构造带流式 body 的假 Response（只需实现下载代码用到的字段） */
function streamResponse({ chunks = [], headers = { 'content-type': 'image/png' }, status = 200 } = {}) {
  const normalized = Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [String(name).toLowerCase(), value])
  )
  let cancelled = false
  const res = {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => normalized[String(name).toLowerCase()] ?? null },
    body: {
      async cancel() { cancelled = true },
      getReader() {
        let index = 0
        return {
          async read() {
            if (index >= chunks.length) return { done: true }
            return { done: false, value: chunks[index++] }
          },
          async cancel() { cancelled = true },
        }
      },
    },
  }
  return { res, wasCancelled: () => cancelled }
}

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // 临时目录清理失败不影响断言结果
    }
  }
})

/* ================= 哈希 ================= */

describe('hashBuffer / hashImageFile', () => {
  test('sha256 前 16 位 hex，与 node:crypto 一致', async () => {
    const buf = Buffer.from('sticker-demo-bytes')
    const expected = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16)
    assert.equal(hashBuffer(buf), expected)
    assert.match(hashBuffer(buf), /^[0-9a-f]{16}$/)

    const dir = makeTempDir()
    const file = writeImage(dir, 'a.png', buf)
    assert.equal(await hashImageFile(file), expected)
  })

  test('超过大小上限拒绝（默认 5MB 与注入上限）', async () => {
    assert.equal(MAX_IMAGE_BYTES, 5 * 1024 * 1024)
    assert.throws(() => hashBuffer(Buffer.alloc(MAX_IMAGE_BYTES + 1)), /too large/)
    assert.throws(() => hashBuffer(Buffer.alloc(10), { maxBytes: 5 }), /too large/)

    const dir = makeTempDir()
    const big = path.join(dir, 'big.png')
    fs.writeFileSync(big, Buffer.alloc(MAX_IMAGE_BYTES + 1))
    await assert.rejects(() => hashImageFile(big), /too large/)
    await assert.rejects(() => hashImageFile(big, { maxBytes: 10 }), /too large/)
  })

  test('非文件路径与非法缓冲类型抛错', async () => {
    const dir = makeTempDir()
    await assert.rejects(() => hashImageFile(path.join(dir, 'missing.png')), /ENOENT/)
    assert.throws(() => hashBuffer('not-a-buffer'), /Buffer or Uint8Array/)
  })
})

/* ================= 情绪归一 ================= */

describe('normalizeEmotion / normalizePoolEmotion', () => {
  test('全部白名单情绪名可原样归一', () => {
    for (const emotion of STICKER_EMOTIONS) {
      assert.equal(normalizeEmotion(emotion), emotion)
    }
  })

  test('中英文关键词命中对应情绪', () => {
    assert.equal(normalizeEmotion('happy: 开心地笑'), 'happy')
    assert.equal(normalizeEmotion('laugh: 爆笑'), 'laugh')
    assert.equal(normalizeEmotion('cute: 软萌可爱'), 'cute')
    assert.equal(normalizeEmotion('难过 伤心'), 'sad')
    assert.equal(normalizeEmotion('angry'), 'angry')
    assert.equal(normalizeEmotion('thumbs up'), 'thumbsup')
    assert.equal(normalizeEmotion('晚安'), 'sleep')
    assert.equal(normalizeEmotion('美食'), 'eat')
  })

  test('否定形式不被 happy 抢走，未知与非法输入落到 other', () => {
    assert.equal(normalizeEmotion('不开心'), 'sad')
    assert.equal(normalizeEmotion('not happy at all'), 'sad')
    assert.equal(normalizeEmotion('great'), 'other')
    assert.equal(normalizeEmotion(''), 'other')
    assert.equal(normalizeEmotion(null), 'other')
    assert.equal(normalizeEmotion(123), 'other')
  })

  test('英文按词边界匹配，不把 great 当成 eat', () => {
    assert.equal(normalizeEmotion('great'), 'other')
    assert.equal(normalizeEmotion('eating noodles'), 'eat')
  })

  test('池目录名归一：白名单与 other 原样，其余落 other', () => {
    assert.equal(normalizePoolEmotion('happy'), 'happy')
    assert.equal(normalizePoolEmotion('HAPPY'), 'happy')
    assert.equal(normalizePoolEmotion('other'), 'other')
    assert.equal(normalizePoolEmotion('unknown-xyz'), 'other')
    assert.equal(normalizePoolEmotion(undefined), 'other')
  })
})

/* ================= 入库、去重、配额 ================= */

describe('addStickerFromFile', () => {
  test('入库命名 <hash16><ext>，复制而非移动源文件', async () => {
    const dir = makeTempDir()
    const baseDir = path.join(dir, 'pool')
    const src = writeImage(dir, 'src/pic.png', Buffer.from('sticker-a'))

    const result = await addStickerFromFile(src, 'happy', { baseDir })
    assert.equal(result.added, true)
    assert.equal(result.emotion, 'happy')
    assert.equal(result.hash, hashBuffer(Buffer.from('sticker-a')))
    assert.equal(path.basename(result.path), `${result.hash}.png`)
    assert.equal(path.dirname(result.path), path.join(baseDir, 'happy'))
    assert.equal(fs.existsSync(result.path), true)
    assert.equal(fs.existsSync(src), true)
    assert.deepEqual(fs.readFileSync(result.path), Buffer.from('sticker-a'))
  })

  test('重复图返回 duplicate，且不重复落盘（跨情绪也去重）', async () => {
    const dir = makeTempDir()
    const baseDir = path.join(dir, 'pool')
    const src = writeImage(dir, 'src/pic.jpg', Buffer.from('sticker-b'))

    const first = await addStickerFromFile(src, 'happy', { baseDir })
    assert.equal(first.added, true)
    const second = await addStickerFromFile(src, 'happy', { baseDir })
    assert.equal(second.added, false)
    assert.equal(second.duplicate, true)
    const third = await addStickerFromFile(src, 'sad', { baseDir })
    assert.equal(third.added, false)
    assert.equal(third.duplicate, true)
    assert.equal(fs.readdirSync(path.join(baseDir, 'happy')).length, 1)
    assert.equal(fs.existsSync(path.join(baseDir, 'sad')), false)
  })

  test('未知情绪落到 other 目录', async () => {
    const dir = makeTempDir()
    const baseDir = path.join(dir, 'pool')
    const src = writeImage(dir, 'src/pic.webp', Buffer.from('sticker-c'))

    const result = await addStickerFromFile(src, 'not-an-emotion', { baseDir })
    assert.equal(result.added, true)
    assert.equal(result.emotion, 'other')
    assert.equal(path.basename(path.dirname(result.path)), 'other')
  })

  test('错误场景返回 {added:false,error} 不抛异常', async () => {
    const dir = makeTempDir()
    const baseDir = path.join(dir, 'pool')

    const missing = await addStickerFromFile(path.join(dir, 'nope.png'), 'happy', { baseDir })
    assert.equal(missing.added, false)
    assert.match(missing.error, /ENOENT/)

    const txt = writeImage(dir, 'src/a.txt', 'hello')
    const badExt = await addStickerFromFile(txt, 'happy', { baseDir })
    assert.equal(badExt.added, false)
    assert.match(badExt.error, /unsupported image extension/)

    const big = writeImage(dir, 'src/big.png', Buffer.alloc(100))
    const tooBig = await addStickerFromFile(big, 'happy', { baseDir, maxImageBytes: 10 })
    assert.equal(tooBig.added, false)
    assert.match(tooBig.error, /too large/)

    const empty = writeImage(dir, 'src/empty.png', Buffer.alloc(0))
    const emptyRes = await addStickerFromFile(empty, 'happy', { baseDir })
    assert.equal(emptyRes.added, false)
    assert.match(emptyRes.error, /empty/)
  })

  test('单情绪上限拒绝新图且不删除旧图', async () => {
    const dir = makeTempDir()
    const baseDir = path.join(dir, 'pool')
    assert.equal(MAX_PER_EMOTION, 100)

    const srcA = writeImage(dir, 'src/a.png', Buffer.from('limit-a'))
    const srcB = writeImage(dir, 'src/b.png', Buffer.from('limit-b'))
    const first = await addStickerFromFile(srcA, 'happy', { baseDir, maxPerEmotion: 1 })
    assert.equal(first.added, true)
    const second = await addStickerFromFile(srcB, 'happy', { baseDir, maxPerEmotion: 1 })
    assert.equal(second.added, false)
    assert.match(second.error, /full/)
    assert.equal(listStickerPool('happy', baseDir).length, 1)
  })

  test('全库总大小上限拒绝新图且保留旧图', async () => {
    const dir = makeTempDir()
    const baseDir = path.join(dir, 'pool')
    assert.equal(MAX_TOTAL_BYTES, 50 * 1024 * 1024)

    const srcA = writeImage(dir, 'src/a.png', Buffer.alloc(40, 1))
    const srcB = writeImage(dir, 'src/b.png', Buffer.alloc(40, 2))
    const first = await addStickerFromFile(srcA, 'happy', { baseDir, maxTotalBytes: 60 })
    assert.equal(first.added, true)
    const second = await addStickerFromFile(srcB, 'sad', { baseDir, maxTotalBytes: 60 })
    assert.equal(second.added, false)
    assert.match(second.error, /total size limit/)
    assert.equal(listStickerPool('happy', baseDir).length, 1)
    assert.equal(listStickerPool('sad', baseDir).length, 0)
  })
})

/* ================= VLM 打标 ================= */

describe('labelEmotionByVlm', () => {
  test('未注入 llm 返回 null，不调用外部服务', async () => {
    assert.equal(await labelEmotionByVlm('/tmp/a.png', {}), null)
    assert.equal(await labelEmotionByVlm('/tmp/a.png'), null)
  })

  test('注入 llm 后归一化返回白名单情绪，失败返回 null', async () => {
    const ok = await labelEmotionByVlm('/tmp/a.png', { llm: async () => 'laugh: 大笑' })
    assert.equal(ok, 'laugh')
    const unknown = await labelEmotionByVlm('/tmp/a.png', { llm: async () => '???' })
    assert.equal(unknown, 'other')
    const throws = await labelEmotionByVlm('/tmp/a.png', { llm: async () => { throw new Error('vlm down') } })
    assert.equal(throws, null)
    const nonString = await labelEmotionByVlm('/tmp/a.png', { llm: async () => ({ label: 'happy' }) })
    assert.equal(nonString, null)
  })

  test('未显式给 emotion 时用 VLM 标签定目录；重复图不重复调用 VLM', async () => {
    const dir = makeTempDir()
    const baseDir = path.join(dir, 'pool')
    const src = writeImage(dir, 'src/pic.png', Buffer.from('sticker-vlm'))
    let calls = 0
    const llm = async () => {
      calls++
      return 'sad: 难过'
    }

    const first = await addStickerFromFile(src, undefined, { baseDir, llm })
    assert.equal(first.added, true)
    assert.equal(first.emotion, 'sad')
    assert.equal(calls, 1)

    const second = await addStickerFromFile(src, undefined, { baseDir, llm })
    assert.equal(second.added, false)
    assert.equal(second.duplicate, true)
    assert.equal(calls, 1)

    const explicit = writeImage(dir, 'src/pic2.png', Buffer.from('sticker-vlm-2'))
    const third = await addStickerFromFile(explicit, 'happy', { baseDir, llm })
    assert.equal(third.added, true)
    assert.equal(third.emotion, 'happy')
    assert.equal(calls, 1)
  })
})

/* ================= 事件收集 ================= */

describe('collectStickerFromEvent', () => {
  test('默认关闭：未开启时即使有图也返回 null', async () => {
    const dir = makeTempDir()
    const baseDir = path.join(dir, 'pool')
    const src = writeImage(dir, 'src/disabled.png', Buffer.from('sticker-disabled'))
    assert.equal(await collectStickerFromEvent({ img: [src] }, { baseDir, emotion: 'happy' }), null)
    assert.equal(fs.existsSync(path.join(baseDir, 'happy')), false)
  })

  test('没有图片返回 null', async () => {
    assert.equal(await collectStickerFromEvent(undefined, { baseDir: makeTempDir(), enabled: true }), null)
    assert.equal(await collectStickerFromEvent({}, { baseDir: makeTempDir(), enabled: true }), null)
    assert.equal(
      await collectStickerFromEvent({ message: [{ type: 'text', text: 'hi' }] }, { baseDir: makeTempDir(), enabled: true }),
      null
    )
  })

  test('e.img 本地路径入库', async () => {
    const dir = makeTempDir()
    const baseDir = path.join(dir, 'pool')
    const src = writeImage(dir, 'src/local.png', Buffer.from('sticker-event-local'))

    const result = await collectStickerFromEvent({ img: [src] }, { baseDir, emotion: 'cute', enabled: true })
    assert.equal(result.added, true)
    assert.equal(result.emotion, 'cute')
    assert.equal(fs.existsSync(result.path), true)
  })

  test('e.message 的 file:// 段入库', async () => {
    const dir = makeTempDir()
    const baseDir = path.join(dir, 'pool')
    const src = writeImage(dir, 'src/file-url.gif', Buffer.from('sticker-event-file'))

    const result = await collectStickerFromEvent(
      { message: [{ type: 'image', url: pathToFileURL(src).href }] },
      { baseDir, enabled: true }
    )
    assert.equal(result.added, true)
    assert.equal(result.emotion, 'other')
    assert.match(result.path, /\.gif$/)
  })

  test('CQ 字符串里的 url 通过注入了 fetch 下载入库，临时文件清理', async () => {
    const dir = makeTempDir()
    const baseDir = path.join(dir, 'pool')
    const calls = []
    const fetchImpl = async (url, init) => {
      calls.push({ url, signal: init?.signal, redirect: init?.redirect, dispatcher: init?.dispatcher })
      return streamResponse({
        chunks: [Buffer.from('cq-imgs')],
        headers: { 'content-type': 'image/png', 'content-length': '7' },
      }).res
    }

    const result = await collectStickerFromEvent(
      { message: `[CQ:image,file=abc,url=${PUBLIC_IMAGE_URL}?a=1&amp;b=2]` },
      { baseDir, emotion: 'happy', fetchImpl, enabled: true }
    )
    assert.equal(result.added, true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, `${PUBLIC_IMAGE_URL}?a=1&b=2`)
    assert.equal(calls[0].redirect, 'manual')
    assert.deepEqual(calls[0].dispatcher?.pinnedTarget, { address: '93.184.216.34', family: 4 }, 'fetch 必须带固定连接地址的 dispatcher')
    assert.equal(initSignalAborted(calls[0].signal), false)
    assert.match(result.path, /\.png$/)
  })

  test('SSRF 连接固定：每跳重定向都按新校验地址重建 pinned dispatcher', async () => {
    const baseDir = makeTempDir()
    const lookupCalls = []
    const dnsLookup = async hostname => {
      lookupCalls.push(hostname)
      if (hostname === 'evil.example.test') return [{ address: '93.184.216.34', family: 4 }]
      if (hostname === 'cdn.example.test') return [{ address: '93.184.216.35', family: 4 }]
      throw new Error(`unexpected lookup: ${hostname}`)
    }
    const seen = []
    const result = await collectStickerFromEvent(
      { img: ['http://evil.example.test/start.png'] },
      {
        baseDir,
        emotion: 'happy',
        enabled: true,
        dnsLookup,
        fetchImpl: async (url, init) => {
          seen.push({ url, dispatcher: init?.dispatcher, redirect: init?.redirect })
          if (seen.length === 1) {
            return streamResponse({ status: 302, headers: { location: 'http://cdn.example.test/next.png' } }).res
          }
          return streamResponse({ chunks: [Buffer.from('pinned-image')] }).res
        }
      }
    )
    assert.equal(result.added, true)
    assert.deepEqual(lookupCalls, ['evil.example.test', 'cdn.example.test'])
    assert.equal(seen.length, 2)
    assert.equal(seen[0].redirect, 'manual')
    assert.equal(seen[1].redirect, 'manual')
    assert.deepEqual(seen[0].dispatcher?.pinnedTarget, { address: '93.184.216.34', family: 4 })
    assert.deepEqual(seen[1].dispatcher?.pinnedTarget, { address: '93.184.216.35', family: 4 })
    assert.notEqual(seen[0].dispatcher, seen[1].dispatcher, '每跳必须新建固定该地址的 dispatcher')
  })

  test('createPinnedDispatcher 实际连接到固定地址（不解析域名）', async () => {
    const http = await import('node:http')
    let hits = 0
    const server = http.createServer((req, res) => {
      hits++
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end('pinned-ok')
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    const dispatcher = createPinnedDispatcher('http:', { address: '127.0.0.1', family: 4 })
    try {
      // 主机名本身不可解析，只有固定 lookup 命中已校验地址才能连通
      const res = await fetch(`http://pinned.invalid:${port}/x.png`, { dispatcher })
      assert.equal(res.status, 200)
      assert.equal(await res.text(), 'pinned-ok')
      assert.equal(hits, 1)
    } finally {
      await dispatcher.destroy().catch(() => {})
      await new Promise(resolve => server.close(resolve))
    }
  })

  test('读写异常时取消响应流、abort 控制器并删除临时文件', async () => {
    const baseDir = makeTempDir()
    let cancelled = false
    let capturedSignal = null
    const failingResponse = {
      ok: true,
      status: 200,
      headers: { get: name => (String(name).toLowerCase() === 'content-type' ? 'image/png' : null) },
      body: {
        async cancel() { cancelled = true },
        getReader() {
          let count = 0
          return {
            async read() {
              count++
              if (count === 1) return { done: false, value: Buffer.from('partial') }
              throw new Error('stream exploded')
            },
            async cancel() { cancelled = true }
          }
        }
      }
    }
    const tempsBefore = new Set(
      fs.readdirSync(os.tmpdir()).filter(name => name.startsWith(`chatgpt-sticker-${process.pid}-`))
    )
    const result = await collectStickerFromEvent(
      { img: [PUBLIC_IMAGE_URL] },
      {
        baseDir,
        enabled: true,
        fetchImpl: async (url, init) => {
          capturedSignal = init?.signal
          return failingResponse
        }
      }
    )
    assert.equal(result.added, false)
    assert.match(result.error, /stream exploded/)
    assert.equal(cancelled, true, '读流异常后应 cancel 响应流')
    assert.equal(capturedSignal?.aborted, true, '读流异常后应 abort 下载控制器')
    const leaked = fs.readdirSync(os.tmpdir()).filter(name =>
      name.startsWith(`chatgpt-sticker-${process.pid}-`) && !tempsBefore.has(name))
    assert.deepEqual(leaked, [], '读流异常后必须删除临时文件')
  })

  test('VLM 打标默认关闭：注入 llm 但未开启开关时不调用', async () => {
    const dir = makeTempDir()
    const baseDir = path.join(dir, 'pool')
    const src = writeImage(dir, 'src/vlm-off.png', Buffer.from('sticker-vlm-off'))
    let calls = 0
    const llm = async () => {
      calls++
      return 'sad'
    }

    const off = await collectStickerFromEvent(
      { img: [src] },
      { baseDir, llm, enabled: true }
    )
    assert.equal(off.added, true)
    assert.equal(off.emotion, 'other')
    assert.equal(calls, 0)

    const srcOn = writeImage(dir, 'src/vlm-on.png', Buffer.from('sticker-vlm-on'))
    const on = await collectStickerFromEvent(
      { img: [srcOn] },
      { baseDir, llm, enabled: true, vlmLabelEnabled: true }
    )
    assert.equal(on.added, true)
    assert.equal(on.emotion, 'sad')
    assert.equal(calls, 1)
  })

  test('下载失败 / 超限 / 不支持协议返回错误对象不抛', async () => {
    const dir = makeTempDir()
    const baseDir = path.join(dir, 'pool')

    const notFound = await collectStickerFromEvent(
      { img: [PUBLIC_IMAGE_URL] },
      { baseDir, enabled: true, fetchImpl: async () => ({ ok: false, status: 404, headers: { get: () => null } }) }
    )
    assert.equal(notFound.added, false)
    assert.match(notFound.error, /404/)

    let bigSignal = null
    const bigResponse = streamResponse({
      chunks: [Buffer.alloc(3), Buffer.alloc(3)],
      headers: { 'content-type': 'image/png' },
    })
    const stickerTempsBefore = new Set(
      fs.readdirSync(os.tmpdir()).filter(name => name.startsWith(`chatgpt-sticker-${process.pid}-`))
    )
    const tooBig = await collectStickerFromEvent(
      { img: [PUBLIC_IMAGE_URL] },
      {
        baseDir,
        enabled: true,
        maxImageBytes: 4,
        fetchImpl: async (url, init) => {
          bigSignal = init?.signal
          return bigResponse.res
        }
      }
    )
    assert.equal(tooBig.added, false)
    assert.match(tooBig.error, /too large/)
    assert.equal(bigResponse.wasCancelled(), true, '超限后应立即 cancel 响应流')
    assert.equal(bigSignal?.aborted, true, '超限后应 abort 下载控制器')
    const leakedTemp = fs.readdirSync(os.tmpdir()).filter(name =>
      name.startsWith(`chatgpt-sticker-${process.pid}-`) && !stickerTempsBefore.has(name))
    assert.deepEqual(leakedTemp, [], '超限截断后必须删除临时文件')

    const unsupported = await collectStickerFromEvent(
      { img: ['ftp://example.test/pic.png'] },
      { baseDir, enabled: true }
    )
    assert.equal(unsupported.added, false)
    assert.match(unsupported.error, /unsupported image source/)

    const missing = await collectStickerFromEvent(
      { img: [path.join(dir, 'missing.png')] },
      { baseDir, enabled: true }
    )
    assert.equal(missing.added, false)
    assert.match(missing.error, /not found/)
  })

  test('SSRF 防护：内网/回环/元数据地址直接拒绝，不发 fetch', async () => {
    const baseDir = makeTempDir()
    const blocked = [
      'http://127.0.0.1/a.png',
      'http://10.0.0.1/a.png',
      'http://172.16.0.1/a.png',
      'http://192.168.1.10/a.png',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/a.png',
      'http://[::ffff:127.0.0.1]/a.png',
      'http://[fe80::1]/a.png',
    ]
    for (const url of blocked) {
      let calls = 0
      const result = await collectStickerFromEvent(
        { img: [url] },
        { baseDir, enabled: true, fetchImpl: async () => { calls++; throw new Error('should not fetch') } }
      )
      assert.equal(result.added, false, `${url} 应被拒绝`)
      assert.match(result.error, /rejected|not allowed|http\/https/i, `${url} 错误原因`)
      assert.equal(calls, 0, `${url} 不应发起请求`)
    }
  })

  test('SSRF 防护：重定向到内网被拒绝，重定向到公网逐跳 manual 校验后可入库', async () => {
    const baseDir = makeTempDir()
    const calls = []
    const toInternal = await collectStickerFromEvent(
      { img: [PUBLIC_IMAGE_URL] },
      {
        baseDir,
        enabled: true,
        fetchImpl: async url => {
          calls.push(url)
          return streamResponse({ status: 302, headers: { location: 'http://127.0.0.1/secret.png' } }).res
        },
      }
    )
    assert.equal(toInternal.added, false)
    assert.match(toInternal.error, /rejected/i)
    assert.equal(calls.length, 1, '重定向目标在发请求前被拒绝')

    const redirectCalls = []
    const toPublic = await collectStickerFromEvent(
      { img: [PUBLIC_IMAGE_URL] },
      {
        baseDir,
        emotion: 'happy',
        enabled: true,
        fetchImpl: async (url, init) => {
          redirectCalls.push({ url, redirect: init?.redirect })
          if (redirectCalls.length === 1) {
            return streamResponse({ status: 302, headers: { location: '/next.png' } }).res
          }
          return streamResponse({ chunks: [Buffer.from('redirected-image')] }).res
        },
      }
    )
    assert.equal(toPublic.added, true, '相对重定向解析到同公网主机后允许')
    assert.equal(redirectCalls.length, 2)
    assert.equal(redirectCalls[0].redirect, 'manual')
    assert.equal(redirectCalls[1].redirect, 'manual')
    assert.equal(redirectCalls[1].url, 'https://93.184.216.34/next.png')
  })

  test('非 image/* Content-Type 被拒绝且取消响应流', async () => {
    const baseDir = makeTempDir()
    const response = streamResponse({
      chunks: [Buffer.from('<html>blocked</html>')],
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })
    const result = await collectStickerFromEvent(
      { img: [PUBLIC_IMAGE_URL] },
      { baseDir, enabled: true, fetchImpl: async () => response.res }
    )
    assert.equal(result.added, false)
    assert.match(result.error, /content-type/i)
    assert.equal(response.wasCancelled(), true)
  })

  test('本地来源限制：任意绝对路径 / 指向目录外的 file:// 拒绝，不抛异常', async () => {
    const baseDir = makeTempDir()
    const outside = path.resolve(os.tmpdir(), '..', 'outside-sticker.png')
    const fromAbsolute = await collectStickerFromEvent(
      { img: [outside] },
      { baseDir, enabled: true }
    )
    assert.equal(fromAbsolute.added, false)
    assert.match(fromAbsolute.error, /not allowed/)

    const fromFileUrl = await collectStickerFromEvent(
      { img: [pathToFileURL(outside).href] },
      { baseDir, enabled: true }
    )
    assert.equal(fromFileUrl.added, false)
    assert.match(fromFileUrl.error, /not allowed/)

    // 允许目录内但非图片扩展名同样拒绝
    const dir = makeTempDir()
    const txt = writeImage(dir, 'src/note.txt', 'plain text')
    const fromTxt = await collectStickerFromEvent(
      { img: [txt] },
      { baseDir, enabled: true }
    )
    assert.equal(fromTxt.added, false)
    assert.match(fromTxt.error, /not allowed/)
  })
})

function initSignalAborted(signal) {
  return Boolean(signal?.aborted)
}

/* ================= 列举与选图 ================= */

describe('listStickerPool / pickSticker', () => {
  test('不存在或空目录返回空列表，pickSticker 返回 null', () => {
    const dir = makeTempDir()
    const baseDir = path.join(dir, 'pool')
    assert.deepEqual(listStickerPool('happy', baseDir), [])
    assert.equal(pickSticker('happy', { baseDir }), null)
  })

  test('列举只返回图片文件名且按名排序，最多 100 条', () => {
    const dir = makeTempDir()
    const baseDir = path.join(dir, 'pool')
    const happyDir = path.join(baseDir, 'happy')
    fs.mkdirSync(happyDir, { recursive: true })
    fs.writeFileSync(path.join(happyDir, 'note.txt'), 'ignored')
    for (let i = 0; i < 105; i++) {
      fs.writeFileSync(path.join(happyDir, `img-${String(i).padStart(3, '0')}.png`), 'x')
    }

    const names = listStickerPool('happy', baseDir)
    assert.equal(names.length, 100)
    assert.equal(names[0], 'img-000.png')
    assert.equal(names[99], 'img-099.png')
    assert.equal(names.includes('note.txt'), false)
  })

  test('rng 可注入，返回情绪目录内的绝对路径', async () => {
    const dir = makeTempDir()
    const baseDir = path.join(dir, 'pool')
    const srcA = writeImage(dir, 'src/a.png', Buffer.from('pick-a'))
    const srcB = writeImage(dir, 'src/b.png', Buffer.from('pick-b'))
    await addStickerFromFile(srcA, 'happy', { baseDir })
    await addStickerFromFile(srcB, 'happy', { baseDir })

    const files = listStickerPool('happy', baseDir)
    assert.equal(files.length, 2)

    const first = pickSticker('happy', { baseDir, rng: () => 0 })
    assert.equal(first, path.resolve(baseDir, 'happy', files[0]))
    assert.equal(path.isAbsolute(first), true)
    assert.equal(fs.existsSync(first), true)

    const last = pickSticker('happy', { baseDir, rng: () => 0.99999 })
    assert.equal(last, path.resolve(baseDir, 'happy', files[1]))
  })

  test('请求目录为空或 other 时回退到任意非空情绪目录', async () => {
    const dir = makeTempDir()
    const baseDir = path.join(dir, 'pool')
    const src = writeImage(dir, 'src/sad.png', Buffer.from('fallback-sad'))
    await addStickerFromFile(src, 'sad', { baseDir })

    const fromHappy = pickSticker('happy', { baseDir, rng: () => 0 })
    assert.equal(path.basename(path.dirname(fromHappy)), 'sad')

    const fromOther = pickSticker('other', { baseDir, rng: () => 0 })
    assert.equal(path.basename(path.dirname(fromOther)), 'sad')
  })

  test('默认目录与配置读取辅助函数保持保守默认值', () => {
    assert.equal(getDefaultStickerPoolDir(), path.join(process.cwd(), 'data', 'chatgpt', 'stickerPool'))
    assert.equal(isStickerAutoCollectEnabled(), false)
    assert.equal(isStickerVlmLabelEnabled(), false)
    assert.equal(getStickerPoolMaxPerEmotion(), 100)
  })
})
