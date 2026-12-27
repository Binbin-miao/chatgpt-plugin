import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { appendAudit, buildAuditEntry, pruneAudit, readAuditTail } from '../utils/ops/opsAudit.js'

async function tempDir () {
  return mkdtemp(path.join(os.tmpdir(), 'ops-audit-'))
}

function dateStr (date) {
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function daysAgo (days) {
  const now = new Date()
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - days)
}

test('buildAuditEntry：字段完整、命令/路径脱敏并截 500 字', () => {
  const entry = buildAuditEntry({
    userId: 10001,
    mode: 'confirm',
    tool: 'ops_shell',
    decision: 'allow',
    command: 'curl -H "Authorization: Bearer abcdef123456" --password secret123 https://x',
    exitCode: 0,
    durationMs: 42,
    outputBytes: 128,
    reason: '只读命令'
  })
  assert.equal(entry.userId, '10001')
  assert.equal(entry.mode, 'confirm')
  assert.equal(entry.tool, 'ops_shell')
  assert.equal(entry.decision, 'allow')
  assert.equal(entry.exitCode, 0)
  assert.equal(entry.durationMs, 42)
  assert.equal(entry.outputBytes, 128)
  assert.ok(!entry.command.includes('secret123'))
  assert.ok(!entry.command.includes('abcdef123456'))
  assert.match(entry.command, /password \*\*\*/)
  assert.ok(!Number.isNaN(Date.parse(entry.ts)))

  const long = buildAuditEntry({ command: `echo ${'a'.repeat(800)}` })
  assert.equal(long.command.length, 500)
  assert.equal(long.exitCode, null)
  assert.equal(long.path, undefined)

  const withPath = buildAuditEntry({ path: '/etc/passwd', reason: 'token=abc123' })
  assert.equal(withPath.path, '/etc/passwd')
  assert.equal(withPath.reason, 'token=***')
  assert.equal(withPath.command, undefined)
  assert.doesNotThrow(() => buildAuditEntry())
})

test('appendAudit：按天追加 JSONL，失败返回 false', async () => {
  const dir = await tempDir()
  try {
    const first = buildAuditEntry({ userId: '1', tool: 'ops_shell', decision: 'allow', command: 'ls' })
    const second = buildAuditEntry({ userId: '1', tool: 'ops_shell', decision: 'allow', command: 'df -h' })
    assert.equal(await appendAudit(first, { dir }), true)
    assert.equal(await appendAudit(second, { dir }), true)

    const files = await readdir(dir)
    const today = files.find(name => /^audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
    assert.ok(today, '应生成当天审计文件')
    const content = await readFile(path.join(dir, today), 'utf8')
    const rows = content.trim().split('\n').map(line => JSON.parse(line))
    assert.equal(rows.length, 2)
    assert.equal(rows[0].command, 'ls')
    assert.equal(rows[1].command, 'df -h')

    assert.equal(await appendAudit(null, { dir }), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('appendAudit：目录不可写时返回 false 而不抛错', async () => {
  const base = await tempDir()
  try {
    const blocker = path.join(base, 'not-a-dir')
    await writeFile(blocker, 'x')
    const ok = await appendAudit(buildAuditEntry({ tool: 'ops_shell', decision: 'allow' }), { dir: blocker })
    assert.equal(ok, false)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('pruneAudit：删除超过保留天数的审计文件，保留其余文件', async () => {
  const dir = await tempDir()
  try {
    const oldName = `audit-${dateStr(daysAgo(40))}.jsonl`
    const midName = `audit-${dateStr(daysAgo(5))}.jsonl`
    const todayName = `audit-${dateStr(new Date())}.jsonl`
    await writeFile(path.join(dir, oldName), '{}\n')
    await writeFile(path.join(dir, midName), '{}\n')
    await writeFile(path.join(dir, todayName), '{}\n')
    await writeFile(path.join(dir, 'other.jsonl'), '{}\n')

    await pruneAudit(dir, 30)
    let files = await readdir(dir)
    assert.ok(!files.includes(oldName), '40 天前的文件应被清理')
    assert.ok(files.includes(midName), '5 天前的文件应保留')
    assert.ok(files.includes(todayName))
    assert.ok(files.includes('other.jsonl'), '非审计文件不动')

    await pruneAudit(dir, 3)
    files = await readdir(dir)
    assert.ok(!files.includes(midName), '保留 3 天时 5 天前的文件应被清理')
    assert.ok(files.includes(todayName))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('readAuditTail：跨天按时间正序返回最近 limit 条', async () => {
  const dir = await tempDir()
  try {
    const empty = await readAuditTail(10, { dir })
    assert.deepEqual(empty, [])

    const yesterday = `audit-${dateStr(daysAgo(1))}.jsonl`
    const today = `audit-${dateStr(new Date())}.jsonl`
    await writeFile(path.join(dir, yesterday), ['{"n":1}', '{"n":2}'].join('\n') + '\n')
    await writeFile(path.join(dir, today), ['{"n":3}', '{"n":4}', '{"n":5}'].join('\n') + '\n')

    const tail = await readAuditTail(3, { dir })
    assert.deepEqual(tail, ['{"n":3}', '{"n":4}', '{"n":5}'])

    const crossDay = await readAuditTail(4, { dir })
    assert.deepEqual(crossDay, ['{"n":2}', '{"n":3}', '{"n":4}', '{"n":5}'])

    const all = await readAuditTail(50, { dir })
    assert.equal(all.length, 5)
    assert.equal(all[0], '{"n":1}')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
