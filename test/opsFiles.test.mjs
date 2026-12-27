import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, realpath, rm, symlink, unlink, writeFile, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { readFileWindow, resolveWriteTarget, writeTextFile, DEFAULT_READ_LIMIT, MAX_READ_LIMIT } from '../utils/ops/opsFiles.js'
import { decideWritePolicy } from '../utils/ops/opsPolicy.js'

async function tempDir () {
  return mkdtemp(path.join(os.tmpdir(), 'ops-files-'))
}

function lines (count, prefix = 'line') {
  return Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`).join('\n') + '\n'
}

test('writeTextFile + readFileWindow：覆盖写入并读回窗口', async () => {
  const dir = await tempDir()
  try {
    const file = path.join(dir, 'a.txt')
    const written = await writeTextFile({ path: file, content: 'alpha\nbeta\ngamma\n' })
    assert.equal(written.ok, true)
    assert.equal(written.bytes, Buffer.byteLength('alpha\nbeta\ngamma\n'))

    const read = await readFileWindow({ path: file })
    assert.equal(read.ok, true)
    assert.equal(read.total_lines, 3)
    assert.equal(read.content, 'alpha\nbeta\ngamma')
    assert.equal(read.truncated, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('readFileWindow：offset 从 1 起，limit 控制窗口并标记 truncated', async () => {
  const dir = await tempDir()
  try {
    const file = path.join(dir, 'ten.txt')
    await writeTextFile({ path: file, content: lines(10) })

    const window = await readFileWindow({ path: file, offset: 3, limit: 3 })
    assert.equal(window.ok, true)
    assert.equal(window.total_lines, 10)
    assert.equal(window.content, 'line3\nline4\nline5')
    assert.equal(window.truncated, true)

    const tail = await readFileWindow({ path: file, offset: 9, limit: 5 })
    assert.equal(tail.content, 'line9\nline10')
    assert.equal(tail.truncated, false)

    const outOfRange = await readFileWindow({ path: file, offset: 99, limit: 5 })
    assert.equal(outOfRange.ok, true)
    assert.equal(outOfRange.content, '')
    assert.equal(outOfRange.truncated, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('readFileWindow：默认 limit 200，最大 1000', async () => {
  assert.equal(DEFAULT_READ_LIMIT, 200)
  assert.equal(MAX_READ_LIMIT, 1000)
  const dir = await tempDir()
  try {
    const file = path.join(dir, 'many.txt')
    await writeTextFile({ path: file, content: lines(1200) })

    const byDefault = await readFileWindow({ path: file })
    assert.equal(byDefault.ok, true)
    assert.equal(byDefault.total_lines, 1200)
    assert.equal(byDefault.content.split('\n').length, 200)
    assert.equal(byDefault.truncated, true)

    const clamped = await readFileWindow({ path: file, offset: 1, limit: 5000 })
    assert.equal(clamped.content.split('\n').length, 1000)
    assert.equal(clamped.truncated, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('writeTextFile：append 追加与 create_dirs 行为', async () => {
  const dir = await tempDir()
  try {
    const file = path.join(dir, 'nested', 'deep', 'log.txt')
    const created = await writeTextFile({ path: file, content: 'first\n', createDirs: true })
    assert.equal(created.ok, true)
    const appended = await writeTextFile({ path: file, content: 'second\n', mode: 'append' })
    assert.equal(appended.ok, true)
    assert.equal(await readFile(file, 'utf8'), 'first\nsecond\n')

    const noDirs = await writeTextFile({
      path: path.join(dir, 'missing', 'x.txt'),
      content: 'x',
      createDirs: false
    })
    assert.equal(noDirs.ok, false)
    assert.match(noDirs.error, /父目录/)

    const badMode = await writeTextFile({ path: path.join(dir, 'x.txt'), content: 'x', mode: 'weird' })
    assert.equal(badMode.ok, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('readFileWindow：文件不存在 / 非普通文件 / 超过字节上限均返回错误', async () => {
  const dir = await tempDir()
  try {
    const missing = await readFileWindow({ path: path.join(dir, 'nope.txt') })
    assert.equal(missing.ok, false)
    assert.match(missing.error, /文件不存在/)

    const asDir = await readFileWindow({ path: dir })
    assert.equal(asDir.ok, false)
    assert.match(asDir.error, /不是普通文件/)

    const file = path.join(dir, 'big.txt')
    await writeFile(file, '0123456789abcdefghij')
    const tooBig = await readFileWindow({ path: file, maxBytes: 10 })
    assert.equal(tooBig.ok, false)
    assert.match(tooBig.error, /文件过大/)

    const emptyPath = await readFileWindow({ path: '' })
    assert.equal(emptyPath.ok, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('writeTextFile：空路径拒绝', async () => {
  const result = await writeTextFile({ path: '  ', content: 'x' })
  assert.equal(result.ok, false)
})

test('resolveWriteTarget：正常路径（存在/不存在/多级不存在）解析为真实路径', async () => {
  const dir = await tempDir()
  try {
    const realDir = await realpath(dir)

    const nested = await resolveWriteTarget(path.join(dir, 'newdir', 'sub', 'file.txt'))
    assert.equal(nested.ok, true)
    assert.equal(nested.realPath, path.join(realDir, 'newdir', 'sub', 'file.txt'))

    const existing = path.join(dir, 'exist.txt')
    await writeFile(existing, 'x')
    const resolved = await resolveWriteTarget(existing)
    assert.equal(resolved.ok, true)
    assert.equal(resolved.realPath, path.join(realDir, 'exist.txt'))

    const empty = await resolveWriteTarget('  ')
    assert.equal(empty.ok, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('回归 BLOCK 5：软链目标拒绝、软链目录解析到真实路径且策略不因字面路径放宽', async () => {
  const dir = await tempDir()
  const outside = await tempDir()
  try {
    // 目录软链：Windows 非管理员用 junction，POSIX 上 type 被忽略即普通软链
    const linkDir = path.join(dir, 'link-dir')
    await symlink(outside, linkDir, 'junction')

    // 经软链目录写入：解析出的真实路径落在外部目录，与字面路径不同 → 服务层会升级为须审批
    const literal = path.join(linkDir, 'passwd')
    const viaLink = await resolveWriteTarget(literal)
    assert.equal(viaLink.ok, true)
    const realOutside = await realpath(outside)
    assert.equal(viaLink.realPath, path.join(realOutside, 'passwd'))
    assert.notEqual(viaLink.realPath, literal, '真实路径与字面路径应不同')

    // 直接以链接本身作为写入目标 → 拒绝
    const direct = await resolveWriteTarget(linkDir)
    assert.equal(direct.ok, false)
    assert.match(direct.reason, /符号链接/)

    // 全权模式：/etc 下可写，但 /dev /proc /sys 禁止（策略按解析出的真实路径判定）
    assert.equal(decideWritePolicy({ path: '/etc/sudoers' }).action, 'allow')
    assert.equal(decideWritePolicy({ path: '/tmp/../etc/sudoers' }).action, 'allow')
    assert.equal(decideWritePolicy({ path: '/dev/sda' }).action, 'deny')

    // 若当前环境允许创建文件软链（POSIX / 开启开发者模式的 Windows），指向外部文件的软链目标应被拒绝
    const externalFile = path.join(outside, 'secret.txt')
    await writeFile(externalFile, 'secret')
    const fileLink = path.join(dir, 'link.txt')
    let created = false
    try {
      await symlink(externalFile, fileLink, 'file')
      created = true
    } catch (err) {
      if (!['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(err?.code)) throw err
    }
    if (created) {
      const rejected = await resolveWriteTarget(fileLink)
      assert.equal(rejected.ok, false)
      assert.match(rejected.reason, /符号链接/)
    }

    await unlink(linkDir).catch(() => {})
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})
