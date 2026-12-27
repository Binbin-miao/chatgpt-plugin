import test from 'node:test'
import assert from 'node:assert/strict'

const {
  isSttEnabled,
  getSttConfig,
  transcribeAudio,
  extractAudioUrlFromEvent,
  transcribeEventAudio,
} = await import('../utils/speechToText.js')

const baseCfg = {
  sttEnabled: true,
  sttBaseUrl: 'https://stt.example.com/v1/',
  sttApiKey: 'test-key',
}

test('E9 isSttEnabled / getSttConfig：默认关闭、需 baseUrl+apiKey、允许覆盖', () => {
  assert.equal(isSttEnabled(), false)
  assert.equal(isSttEnabled({}), false)
  assert.equal(isSttEnabled({ sttEnabled: true }), false)
  assert.equal(isSttEnabled({ sttEnabled: true, sttBaseUrl: 'https://x' }), false)
  assert.equal(isSttEnabled({ sttEnabled: true, sttApiKey: 'k' }), false)
  assert.equal(isSttEnabled({ sttBaseUrl: 'https://x', sttApiKey: 'k' }), false)
  assert.equal(isSttEnabled(baseCfg), true)

  assert.deepEqual(getSttConfig(), {
    baseUrl: '',
    apiKey: '',
    model: 'whisper-1',
    timeoutMs: 20000,
    maxBytes: 5 * 1024 * 1024,
  })
  const custom = getSttConfig({
    sttBaseUrl: '  https://a.example.com/  ',
    sttApiKey: ' key ',
    sttModel: 'whisper-large',
    sttTimeoutMs: 5000,
    sttMaxBytes: 1024,
  })
  assert.deepEqual(custom, {
    baseUrl: 'https://a.example.com/',
    apiKey: 'key',
    model: 'whisper-large',
    timeoutMs: 5000,
    maxBytes: 1024,
  })
  // 非法值回退默认
  const invalid = getSttConfig({ sttTimeoutMs: -1, sttMaxBytes: 'abc' })
  assert.equal(invalid.timeoutMs, 20000)
  assert.equal(invalid.maxBytes, 5 * 1024 * 1024)
  assert.equal(getSttConfig({ sttModel: '  ' }).model, 'whisper-1')
})

test('E9 transcribeAudio：成功解析 JSON、校验 FormData 字段与请求头（fake fetch）', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200, json: async () => ({ text: '  你好，世界  ' }) }
  }
  const result = await transcribeAudio(Buffer.from('audio-bytes'), { cfg: baseCfg, filename: 'voice.amr', fetchImpl })
  assert.deepEqual(result, { text: '你好，世界', error: '' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://stt.example.com/v1/audio/transcriptions')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer test-key')
  const body = calls[0].init.body
  assert.ok(body instanceof FormData)
  assert.equal(body.get('model'), 'whisper-1')
  assert.equal(body.get('response_format'), 'json')
  const file = body.get('file')
  assert.ok(file && typeof file === 'object')
  assert.equal(file.name, 'voice.amr')
  assert.equal(file.size, 'audio-bytes'.length)
  assert.ok(calls[0].init.signal instanceof AbortSignal)
})

test('E9 transcribeAudio：文本截断 ≤2000 字，接受 Uint8Array', async () => {
  const longText = '字'.repeat(2500)
  const result = await transcribeAudio(new Uint8Array([1, 2, 3]), {
    cfg: baseCfg,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ text: longText }) }),
  })
  assert.equal(result.error, '')
  assert.equal(result.text.length, 2000)
  assert.equal(result.text, '字'.repeat(2000))
})

test('E9 transcribeAudio：超大/空/非法音频直接拒绝且不调用 fetch', async () => {
  let called = 0
  const fetchImpl = async () => { called++; return { ok: true, json: async () => ({ text: 'x' }) } }

  const tooLarge = await transcribeAudio(Buffer.alloc(64), { cfg: { ...baseCfg, sttMaxBytes: 32 }, fetchImpl })
  assert.deepEqual(tooLarge, { text: '', error: 'audio too large' })

  const empty = await transcribeAudio(Buffer.alloc(0), { cfg: baseCfg, fetchImpl })
  assert.deepEqual(empty, { text: '', error: 'empty audio' })

  assert.deepEqual(await transcribeAudio('not-a-buffer', { cfg: baseCfg, fetchImpl }), { text: '', error: 'invalid audio' })
  assert.deepEqual(await transcribeAudio(null, { cfg: baseCfg, fetchImpl }), { text: '', error: 'invalid audio' })
  assert.equal(called, 0)
})

test('E9 transcribeAudio：未配置/错误响应/非文本/异常均返回 {text:"", error}，不抛', async () => {
  const buffer = Buffer.from('abc')
  let called = 0
  const countingFetch = async () => { called++; return { ok: true, json: async () => ({ text: 'x' }) } }

  assert.deepEqual(
    await transcribeAudio(buffer, { cfg: {}, fetchImpl: countingFetch }),
    { text: '', error: 'stt not configured' }
  )
  assert.equal(called, 0)

  const httpErr = await transcribeAudio(buffer, {
    cfg: baseCfg,
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }),
  })
  assert.deepEqual(httpErr, { text: '', error: 'http 500' })

  const badJson = await transcribeAudio(buffer, {
    cfg: baseCfg,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad') } }),
  })
  assert.deepEqual(badJson, { text: '', error: 'invalid response' })

  const noText = await transcribeAudio(buffer, {
    cfg: baseCfg,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  })
  assert.deepEqual(noText, { text: '', error: 'invalid response' })

  const nonStringText = await transcribeAudio(buffer, {
    cfg: baseCfg,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ text: 123 }) }),
  })
  assert.deepEqual(nonStringText, { text: '', error: 'invalid response' })

  const blankText = await transcribeAudio(buffer, {
    cfg: baseCfg,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ text: '   ' }) }),
  })
  assert.deepEqual(blankText, { text: '', error: 'empty transcript' })

  const thrown = await transcribeAudio(buffer, {
    cfg: baseCfg,
    fetchImpl: async () => { throw new Error('network down') },
  })
  assert.deepEqual(thrown, { text: '', error: 'network down' })
})

test('E9 transcribeAudio：超时触发 AbortController.abort 并返回 timeout', async () => {
  let aborted = false
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      aborted = true
      const err = new Error('aborted')
      err.name = 'AbortError'
      reject(err)
    })
  })
  // transcribeAudio 的超时定时器带 unref（不阻止进程退出）；测试里用一个 ref 定时器撑住事件循环
  const keepAlive = setInterval(() => {}, 1000)
  let result
  try {
    result = await transcribeAudio(Buffer.from('abc'), {
      cfg: { ...baseCfg, sttTimeoutMs: 20 },
      fetchImpl,
    })
  } finally {
    clearInterval(keepAlive)
  }
  assert.equal(aborted, true)
  assert.deepEqual(result, { text: '', error: 'timeout' })
})

test('E9 extractAudioUrlFromEvent：消息段 / CQ 码 / 附加字段 / 无语音', () => {
  assert.equal(extractAudioUrlFromEvent(null), '')
  assert.equal(extractAudioUrlFromEvent({}), '')
  assert.equal(extractAudioUrlFromEvent({ msg: '[语音]', message: [{ type: 'text', text: '你好' }] }), '')
  assert.equal(extractAudioUrlFromEvent({ message: [{ type: 'record', url: '  ' }] }), '')
  assert.equal(extractAudioUrlFromEvent({ message: [{ type: 'record', url: '[语音]' }] }), '')

  assert.equal(extractAudioUrlFromEvent({ message: [{ type: 'record', url: 'https://x/a.amr' }] }), 'https://x/a.amr')
  assert.equal(extractAudioUrlFromEvent({ message: [{ type: 'record', file: 'abc.amr' }] }), 'abc.amr')
  assert.equal(extractAudioUrlFromEvent({ message: [{ type: 'record', data: { url: 'https://x/b.amr' } }] }), 'https://x/b.amr')
  assert.equal(extractAudioUrlFromEvent({ message: [{ type: 'record', data: { file: 'c.silk' } }] }), 'c.silk')
  assert.equal(extractAudioUrlFromEvent({ message: [{ type: 'voice', path: '/tmp/d.amr' }] }), '/tmp/d.amr')
  assert.equal(extractAudioUrlFromEvent({ message: { type: 'record', url: 'https://x/e.amr' } }), 'https://x/e.amr')

  assert.equal(
    extractAudioUrlFromEvent({ raw_message: 'abc[CQ:record,file=abc.amr,url=https://x/f.amr]def' }),
    'https://x/f.amr'
  )
  assert.equal(extractAudioUrlFromEvent({ raw_message: '[CQ:record,file=https://x/g.amr]' }), 'https://x/g.amr')
  assert.equal(extractAudioUrlFromEvent({ raw_message: '[CQ:record,file=a.amr&#44;b]' }), 'a.amr,b')
  assert.equal(extractAudioUrlFromEvent({ raw_message: '[CQ:image,file=1.png]' }), '')

  assert.equal(extractAudioUrlFromEvent({ record: { url: 'https://x/h.amr' } }), 'https://x/h.amr')
})

test('E9 transcribeEventAudio：无语音/未启用短路，有 URL 时组合转写', async () => {
  assert.deepEqual(await transcribeEventAudio({ message: [] }, { cfg: baseCfg }), { text: '', error: 'no audio' })
  assert.deepEqual(
    await transcribeEventAudio({ message: [{ type: 'record', url: 'https://x/a.amr' }] }, { cfg: {} }),
    { text: '', error: 'stt disabled' }
  )

  const event = { message: [{ type: 'record', url: 'https://x/a.amr' }] }
  let loadedUrl = ''
  const result = await transcribeEventAudio(event, {
    cfg: baseCfg,
    loadAudio: async url => {
      loadedUrl = url
      return Buffer.from('bytes')
    },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ text: '你好' }) }),
  })
  assert.equal(loadedUrl, 'https://x/a.amr')
  assert.deepEqual(result, { text: '你好', error: '' })

  const loadFailed = await transcribeEventAudio(event, {
    cfg: baseCfg,
    loadAudio: async () => { throw new Error('download failed') },
  })
  assert.deepEqual(loadFailed, { text: '', error: 'download failed' })
})

const publicDns = async () => [{ address: '93.184.216.34', family: 4 }]

/** 模拟带流的响应：记录 cancel 调用，read 逐块返回 */
function streamBody(chunks, onCancel) {
  let index = 0
  let canceled = false
  return {
    getReader() {
      return {
        async read() {
          if (canceled || index >= chunks.length) return { done: true, value: undefined }
          return { done: false, value: new Uint8Array(chunks[index++]) }
        },
        async cancel() {
          canceled = true
          onCancel?.()
        },
      }
    },
    async cancel() {
      canceled = true
      onCancel?.()
    },
  }
}

test('E9 远程语音下载 SSRF 守卫：内网/回环/元数据/非法协议直接拒绝且不发 fetch', async () => {
  const blocked = [
    'http://127.0.0.1/a.amr',
    'http://0.0.0.0/a.amr',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.8/a.amr',
    'http://172.16.0.5/a.amr',
    'http://192.168.1.2/a.amr',
    'http://100.64.0.1/a.amr',
    'http://[::1]/a.amr',
    'http://[fe80::1]/a.amr',
    'http://[fc00::1]/a.amr',
    'http://[::ffff:127.0.0.1]/a.amr',
    'http://224.0.0.1/a.amr',
    'file:///etc/passwd',
    'ftp://example.com/a.amr',
  ]
  for (const url of blocked) {
    let calls = 0
    const result = await transcribeEventAudio(
      { message: [{ type: 'record', url }] },
      { cfg: baseCfg, fetchImpl: async () => { calls++; throw new Error('should not fetch') } }
    )
    assert.equal(calls, 0, `${url} 不应发出请求`)
    assert.equal(result.text, '')
    assert.ok(result.error, `${url} 应返回错误`)
  }
  // 域名解析到内网/回环/云元数据/ULA 同样拒绝
  for (const address of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '::1', 'fc00::1']) {
    let calls = 0
    const result = await transcribeEventAudio(
      { message: [{ type: 'record', url: 'https://audio.example.com/a.amr' }] },
      {
        cfg: baseCfg,
        dnsLookup: async () => [{ address, family: address.includes(':') ? 6 : 4 }],
        fetchImpl: async () => { calls++; throw new Error('should not fetch') },
      }
    )
    assert.equal(calls, 0, `解析到 ${address} 不应发出请求`)
    assert.match(result.error, /rejected/)
  }
})

test('E9 远程语音下载：重定向手动逐跳校验（≤3 跳），每跳固定连接到已校验 IP', async () => {
  // 重定向到云元数据：不发第二跳请求
  const seen = []
  const rejected = await transcribeEventAudio(
    { message: [{ type: 'record', url: 'https://audio.example.com/a.amr' }] },
    {
      cfg: baseCfg,
      dnsLookup: publicDns,
      fetchImpl: async (url, init) => {
        seen.push({ url, redirect: init.redirect, pinned: init.dispatcher?.pinnedTarget })
        return {
          ok: false,
          status: 302,
          headers: { get: key => (key === 'location' ? 'http://169.254.169.254/latest/meta-data/' : null) },
          body: { cancel: async () => {} },
        }
      },
    }
  )
  assert.equal(seen.length, 1, '内网重定向目标不得再发请求')
  assert.equal(seen[0].redirect, 'manual')
  assert.deepEqual(seen[0].pinned, { address: '93.184.216.34', family: 4 })
  assert.match(rejected.error, /rejected/)

  // 公网重定向：每跳重新解析、重新钉 IP，最终成功
  const hops = []
  const dnsByHost = async hostname => hostname === 'cdn.example.com'
    ? [{ address: '203.0.114.10', family: 4 }]
    : [{ address: '93.184.216.34', family: 4 }]
  const ok = await transcribeEventAudio(
    { message: [{ type: 'record', url: 'https://audio.example.com/a.amr' }] },
    {
      cfg: baseCfg,
      dnsLookup: dnsByHost,
      fetchImpl: async (url, init) => {
        hops.push({ url, pinned: init.dispatcher?.pinnedTarget, redirect: init.redirect, method: init.method })
        if (url === 'https://audio.example.com/a.amr') {
          return {
            ok: false,
            status: 301,
            headers: { get: key => (key === 'location' ? 'https://cdn.example.com/b.amr' : null) },
            body: { cancel: async () => {} },
          }
        }
        if (init.method === 'POST') {
          return { ok: true, status: 200, json: async () => ({ text: '重定向后转写成功' }) }
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          body: streamBody([new Uint8Array([1, 2]), new Uint8Array([3, 4])]),
        }
      },
    }
  )
  assert.deepEqual(ok, { text: '重定向后转写成功', error: '' })
  assert.equal(hops.length, 3, '跳1 + 跳2 下载 + 转写 POST')
  assert.deepEqual(hops[0].pinned, { address: '93.184.216.34', family: 4 })
  assert.deepEqual(hops[1].pinned, { address: '203.0.114.10', family: 4 })
  assert.equal(hops[0].redirect, 'manual')
  assert.equal(hops[1].redirect, 'manual')

  // 超过 3 跳重定向拒绝
  let redirectCalls = 0
  const tooMany = await transcribeEventAudio(
    { message: [{ type: 'record', url: 'https://audio.example.com/a.amr' }] },
    {
      cfg: baseCfg,
      dnsLookup: publicDns,
      fetchImpl: async () => {
        redirectCalls++
        return {
          ok: false,
          status: 302,
          headers: { get: key => (key === 'location' ? `https://audio.example.com/${redirectCalls}.amr` : null) },
          body: { cancel: async () => {} },
        }
      },
    }
  )
  assert.equal(redirectCalls, 4, '初始请求 + 3 次跟随，第 4 个重定向被拒绝')
  assert.match(tooMany.error, /too many redirects/)
})

test('E9 远程语音下载：流式读取超 maxBytes 立即 cancel+abort 并返回错误；正常流拼 Buffer；无 body 回退', async () => {
  const dns = publicDns

  // 正常流：分块拼接成 Buffer 送转写
  let recordedAudio = null
  const ok = await transcribeEventAudio(
    { message: [{ type: 'record', url: 'https://audio.example.com/a.amr' }] },
    {
      cfg: { ...baseCfg, sttMaxBytes: 8 },
      dnsLookup: dns,
      fetchImpl: async (url, init) => {
        if (init.method === 'POST') {
          const file = init.body.get('file')
          recordedAudio = Buffer.from(await file.arrayBuffer())
          return { ok: true, status: 200, json: async () => ({ text: '正常流' }) }
        }
        return {
          ok: true,
          status: 200,
          headers: { get: key => (key === 'content-length' ? '4' : null) },
          body: streamBody([new Uint8Array([1, 2]), new Uint8Array([3, 4])]),
        }
      },
    }
  )
  assert.deepEqual(ok, { text: '正常流', error: '' })
  assert.deepEqual(recordedAudio, Buffer.from([1, 2, 3, 4]))

  // 流式超限：累计超过 maxBytes 立即 reader.cancel + controller.abort，不再发转写请求
  let canceled = 0
  let aborted = false
  let fetchCount = 0
  const oversize = await transcribeEventAudio(
    { message: [{ type: 'record', url: 'https://audio.example.com/a.amr' }] },
    {
      cfg: { ...baseCfg, sttMaxBytes: 4 },
      dnsLookup: dns,
      fetchImpl: async (url, init) => {
        fetchCount++
        init.signal.addEventListener('abort', () => { aborted = true })
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          body: streamBody([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])], () => { canceled++ }),
        }
      },
    }
  )
  assert.deepEqual(oversize, { text: '', error: 'audio too large' })
  assert.equal(fetchCount, 1, '超限后不得再发转写请求')
  assert.ok(canceled >= 1, 'reader.cancel 被调用')
  assert.equal(aborted, true, 'controller.abort 被调用')

  // content-length 预判超限：不读取响应体
  let bodyCanceled = 0
  let readerRequested = 0
  const precheck = await transcribeEventAudio(
    { message: [{ type: 'record', url: 'https://audio.example.com/a.amr' }] },
    {
      cfg: { ...baseCfg, sttMaxBytes: 8 },
      dnsLookup: dns,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { get: key => (key === 'content-length' ? '999999' : null) },
        body: {
          getReader: () => { readerRequested++; return { read: async () => ({ done: true }) } },
          cancel: async () => { bodyCanceled++ },
        },
      }),
    }
  )
  assert.deepEqual(precheck, { text: '', error: 'audio too large' })
  assert.equal(readerRequested, 0)
  assert.ok(bodyCanceled >= 1)

  // 无 body 时回退 arrayBuffer：读后按实际字节复核
  const fallback = await transcribeEventAudio(
    { message: [{ type: 'record', url: 'https://audio.example.com/a.amr' }] },
    {
      cfg: { ...baseCfg, sttMaxBytes: 8 },
      dnsLookup: dns,
      fetchImpl: async (url, init) => {
        if (init.method === 'POST') return { ok: true, status: 200, json: async () => ({ text: '回退成功' }) }
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
        }
      },
    }
  )
  assert.deepEqual(fallback, { text: '回退成功', error: '' })

  const fallbackTooLarge = await transcribeEventAudio(
    { message: [{ type: 'record', url: 'https://audio.example.com/a.amr' }] },
    {
      cfg: { ...baseCfg, sttMaxBytes: 2 },
      dnsLookup: dns,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      }),
    }
  )
  assert.deepEqual(fallbackTooLarge, { text: '', error: 'audio too large' })

  // 空流
  const empty = await transcribeEventAudio(
    { message: [{ type: 'record', url: 'https://audio.example.com/a.amr' }] },
    {
      cfg: baseCfg,
      dnsLookup: dns,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: streamBody([]),
      }),
    }
  )
  assert.deepEqual(empty, { text: '', error: 'empty audio' })
})
