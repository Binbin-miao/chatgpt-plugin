/**
 * 工作代理工具层（utils/workAgent/workTools.js）单测。
 * 只隔离 opsService（避免真实审计落盘与 Config 依赖），其余 office.js、opsPolicy 走真实实现。
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const harness = {
  workdir: '',
  ctx: { serverOpsMaxOutputChars: 16000, serverOpsRedactSecrets: true },
  opsCalls: [],
  opsResult: () => ({ ok: true, status: 'completed' }),
  truncate: (text, maxChars) => {
    const value = String(text ?? '')
    if (maxChars <= 0 || value.length <= maxChars) return { text: value, truncated: false }
    return { text: `${value.slice(0, maxChars)}\n…[已截断]`, truncated: true }
  }
}

mock.module('../utils/ops/opsService.js', { namedExports: {
  activeContext: () => harness.ctx,
  getWorkDir: () => harness.workdir,
  truncateForModel: (text, maxChars) => harness.truncate(text, maxChars),
  runOpsTool: async input => {
    harness.opsCalls.push(input)
    return JSON.stringify(harness.opsResult(input))
  }
} })

const { executeWorkTool, WORK_TOOL_NAMES, WORK_TOOL_SPECS } = await import('../utils/workAgent/workTools.js')

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'worktools-'))
  const prev = harness.workdir
  harness.workdir = dir
  harness.opsCalls.length = 0
  harness.ctx = { serverOpsMaxOutputChars: 16000, serverOpsRedactSecrets: true }
  try {
    return await fn(dir)
  } finally {
    harness.workdir = prev
    await rm(dir, { recursive: true, force: true })
  }
}

test('工具目录与说明：9 个工具且说明是中文静态文本', () => {
  assert.deepEqual([...WORK_TOOL_NAMES], ['shell', 'read_file', 'write_file', 'list_dir', 'web_search', 'web_fetch', 'office_read', 'create_document', 'send_file'])
  for (const name of WORK_TOOL_NAMES) assert.ok(WORK_TOOL_SPECS.includes(`- ${name}{`), name)
})

test('ops 类工具委托给 runOpsTool（工具名映射正确，结果 JSON 解析为对象）', async () => {
  await withTempDir(async () => {
    harness.opsResult = input => ({ ok: true, stdout: `ran ${input.args.command || input.tool}` })
    const result = await executeWorkTool({ tool: 'shell', args: { command: 'uptime' }, e: { isMaster: true } })
    assert.equal(result.ok, true)
    assert.equal(result.stdout, 'ran uptime')
    assert.equal(harness.opsCalls.length, 1)
    assert.equal(harness.opsCalls[0].tool, 'ops_shell')
    assert.deepEqual(harness.opsCalls[0].args, { command: 'uptime' })
    await executeWorkTool({ tool: 'web_search', args: { query: 'x' }, e: {} })
    assert.equal(harness.opsCalls[1].tool, 'ops_web_search')
  })
})

test('未知工具与异常返回结构化错误，不向外抛', async () => {
  await withTempDir(async () => {
    const unknown = await executeWorkTool({ tool: 'rm_rf', args: {} })
    assert.equal(unknown.ok, false)
    assert.equal(unknown.status, 'denied')
    harness.opsResult = () => { throw new Error('boom') }
    const failed = await executeWorkTool({ tool: 'shell', args: { command: 'x' } })
    assert.equal(failed.ok, false)
    assert.equal(failed.status, 'error')
    assert.match(failed.reason, /执行异常/)
  })
})

test('list_dir：相对工作目录解析，目录优先排序，目录/文件带类型与大小', async () => {
  await withTempDir(async dir => {
    await mkdir(path.join(dir, 'sub'))
    await writeFile(path.join(dir, 'a.txt'), 'hello')
    const result = await executeWorkTool({ tool: 'list_dir', args: {} })
    assert.equal(result.ok, true)
    assert.equal(result.path, dir)
    assert.deepEqual(result.entries.map(item => [item.name, item.type]), [['sub', 'dir'], ['a.txt', 'file']])
    assert.equal(result.entries[1].size, 5)
    assert.equal(result.truncated, false)

    const notDir = await executeWorkTool({ tool: 'list_dir', args: { path: 'a.txt' } })
    assert.equal(notDir.ok, false)
    assert.match(notDir.reason, /不是目录/)
  })
})

test('create_document + office_read：生成 docx / xlsx / md 并能读回（写在工作目录内）', async () => {
  await withTempDir(async dir => {
    const docx = await executeWorkTool({ tool: 'create_document', args: { path: 'out/report.docx', content: '# 周报\n- 完成 A\n正文', format: 'docx' } })
    assert.equal(docx.ok, true)
    assert.equal(docx.format, 'docx')
    assert.ok(docx.bytes > 100)
    const readDocx = await executeWorkTool({ tool: 'office_read', args: { path: 'out/report.docx' } })
    assert.equal(readDocx.ok, true)
    assert.match(readDocx.content, /周报/)
    assert.match(readDocx.content, /完成 A/)

    const xlsx = await executeWorkTool({ tool: 'create_document', args: { path: 'out/table.xlsx', content: 'name,score\n甲,90\n乙,80', format: 'xlsx' } })
    assert.equal(xlsx.ok, true)
    const readXlsx = await executeWorkTool({ tool: 'office_read', args: { path: 'out/table.xlsx' } })
    assert.equal(readXlsx.ok, true)
    assert.match(readXlsx.content, /甲\t90/)

    const md = await executeWorkTool({ tool: 'create_document', args: { path: 'out/note.md', content: '# 标题', format: 'md' } })
    assert.equal(md.ok, true)
    const readMd = await executeWorkTool({ tool: 'office_read', args: { path: 'out/note.md', max_chars: 100 } })
    assert.equal(readMd.ok, true)
    assert.equal(readMd.content, '# 标题')
  })
})

test('create_document：禁止写系统虚拟目录（/dev /proc /sys）', async t => {
  // Windows 下 path.resolve 会把 /dev/x.txt 折叠成当前盘符下的 dev\x.txt，无法命中 POSIX 虚拟目录判定
  if (process.platform === 'win32') {
    t.skip('Windows 路径解析不保留 POSIX 根；虚拟目录拒绝已由 opsPolicy 单测覆盖')
    return
  }
  await withTempDir(async () => {
    const denied = await executeWorkTool({ tool: 'create_document', args: { path: '/dev/x.txt', content: 'x', format: 'txt' } })
    assert.equal(denied.ok, false)
    assert.equal(denied.status, 'denied')
  })
})

test('office_read：文件不存在 / 二进制 / 不支持的格式返回错误；输出按上限截断', async () => {
  await withTempDir(async dir => {
    const missing = await executeWorkTool({ tool: 'office_read', args: { path: 'nope.txt' } })
    assert.equal(missing.ok, false)

    await writeFile(path.join(dir, 'old.doc'), 'x')
    const legacy = await executeWorkTool({ tool: 'office_read', args: { path: 'old.doc' } })
    assert.equal(legacy.ok, false)
    assert.match(legacy.reason, /docx\/xlsx\/pptx\/pdf/)

    harness.ctx.serverOpsMaxOutputChars = 50
    await writeFile(path.join(dir, 'big.txt'), 'a'.repeat(500))
    const truncated = await executeWorkTool({ tool: 'office_read', args: { path: 'big.txt' } })
    assert.equal(truncated.ok, true)
    assert.equal(truncated.truncated, true)
    assert.ok(truncated.content.length < 200)
  })
})

test('send_file：仅允许工作目录/data/chatgpt/临时目录内的普通文件，并调用 e.reply 发送', async () => {
  await withTempDir(async dir => {
    const file = path.join(dir, 'report.md')
    await writeFile(file, '# hi')
    const sent = []
    const e = { reply: async seg => {
      sent.push(seg)
      return { message_id: 'm1' }
    } }
    const ok = await executeWorkTool({ tool: 'send_file', args: { path: 'report.md' }, e })
    assert.equal(ok.ok, true)
    assert.equal(ok.sent, true)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].type, 'file')
    assert.equal(sent[0].file, file)

    const outside = path.resolve(process.cwd(), 'package.json')
    const denied = await executeWorkTool({ tool: 'send_file', args: { path: outside }, e })
    assert.equal(denied.ok, false)
    assert.equal(denied.status, 'denied')

    const dirOnly = await executeWorkTool({ tool: 'send_file', args: { path: '.' }, e })
    assert.equal(dirOnly.ok, false)

    const noReply = await executeWorkTool({ tool: 'send_file', args: { path: 'report.md' }, e: {} })
    assert.equal(noReply.ok, false)
  })
})
