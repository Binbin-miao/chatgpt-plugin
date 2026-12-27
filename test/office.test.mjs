/**
 * 办公文档读写（utils/workAgent/office.js）单测：只用已安装的 jszip 与内置兜底解析，不依赖可选库。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const { createDocument, readDocument, OFFICE_READ_MAX_BYTES } = await import('../utils/workAgent/office.js')

async function withDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'office-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('createDocument + readDocument：docx 往返（标题、列表、特殊字符转义）', async () => {
  await withDir(async dir => {
    const target = path.join(dir, 'report.docx')
    const created = await createDocument({ path: target, content: '# 月度报告\n## 摘要\n- 收入 & <增长>\n正文 100%', format: 'docx' })
    assert.equal(created.ok, true)
    assert.equal(created.format, 'docx')
    assert.ok(created.bytes > 500)
    const read = await readDocument(created.path, { maxChars: 2000 })
    assert.equal(read.ok, true)
    assert.equal(read.format, 'docx')
    assert.match(read.content, /月度报告/)
    assert.match(read.content, /摘要/)
    assert.match(read.content, /收入 & <增长>/)
    assert.match(read.content, /正文 100%/)
  })
})

test('createDocument + readDocument：xlsx 往返（CSV 文本与二维数组两种输入）', async () => {
  await withDir(async dir => {
    const csv = await createDocument({ path: path.join(dir, 't1.xlsx'), content: 'name,score\n"甲,1",90\n乙,80', format: 'xlsx' })
    assert.equal(csv.ok, true)
    const read1 = await readDocument(csv.path, { maxChars: 2000 })
    assert.equal(read1.ok, true)
    assert.match(read1.content, /甲,1\t90/)
    assert.match(read1.content, /乙\t80/)

    const arr = await createDocument({ path: path.join(dir, 't2.xlsx'), content: [['a', 'b'], [1, true]], format: 'xlsx' })
    assert.equal(arr.ok, true)
    const read2 = await readDocument(arr.path, { maxChars: 2000 })
    assert.match(read2.content, /a\tb/)
    assert.match(read2.content, /1\tTRUE/)
  })
})

test('createDocument：文本类格式（md/txt/csv/html/json）与自动补扩展名', async () => {
  await withDir(async dir => {
    const md = await createDocument({ path: path.join(dir, 'note'), content: '# 标题', format: 'md' })
    assert.equal(md.ok, true)
    assert.equal(md.path, path.join(dir, 'note.md'))
    const read = await readDocument(md.path)
    assert.equal(read.content, '# 标题')

    const json = await createDocument({ path: path.join(dir, 'd.json'), content: { a: 1 }, format: 'json' })
    assert.equal(json.ok, true)
    assert.equal((await readDocument(json.path)).content, '{\n  "a": 1\n}')
  })
})

test('createDocument：不支持的格式、pptx/pdf 给出明确错误，不抛异常', async () => {
  await withDir(async dir => {
    const bad = await createDocument({ path: path.join(dir, 'x.exe'), content: 'x', format: 'exe' })
    assert.equal(bad.ok, false)
    assert.match(bad.error, /不支持/)

    const pptx = await createDocument({ path: path.join(dir, 'x.pptx'), content: 'x', format: 'pptx' })
    assert.equal(pptx.ok, false)
    assert.match(pptx.error, /pptx/)

    const pdf = await createDocument({ path: path.join(dir, 'x.pdf'), content: 'x', format: 'pdf' })
    assert.equal(pdf.ok, false)
    assert.match(pdf.error, /pdf/)
  })
})

test('readDocument：错误路径、非文件、二进制、旧格式与截断', async () => {
  await withDir(async dir => {
    assert.equal((await readDocument(path.join(dir, 'missing.txt'))).ok, false)

    const file = path.join(dir, 'a.txt')
    await writeFile(file, 'x'.repeat(500))
    const truncated = await readDocument(file, { maxChars: 100 })
    assert.equal(truncated.ok, true)
    assert.equal(truncated.truncated, true)
    assert.ok(truncated.content.length < 400)

    const bin = path.join(dir, 'b.bin')
    await writeFile(bin, Buffer.from([0x00, 0x01, 0x02]))
    const binRead = await readDocument(bin)
    assert.equal(binRead.ok, false)
    assert.match(binRead.error, /二进制/)

    const old = path.join(dir, 'c.xls')
    await writeFile(old, 'x')
    const oldRead = await readDocument(old)
    assert.equal(oldRead.ok, false)
    assert.match(oldRead.error, /暂不支持/)

    assert.ok(OFFICE_READ_MAX_BYTES >= 10 * 1024 * 1024)
  })
})

test('readDocument：伪造扩展名的 docx 不崩，返回空内容或错误对象', async () => {
  await withDir(async dir => {
    const fake = path.join(dir, 'fake.docx')
    await writeFile(fake, 'not a zip')
    const result = await readDocument(fake)
    assert.ok(typeof result.ok === 'boolean')
    if (result.ok) assert.equal(result.content, '')
  })
})
