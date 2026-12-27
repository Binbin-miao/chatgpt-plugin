import assert from 'node:assert/strict'
import test from 'node:test'
import os from 'node:os'
import { runShellCommand } from '../utils/ops/opsRunner.js'

/** 用当前 node 可执行文件拼一条跨平台命令（process.execPath 可能含空格，统一加引号） */
function nodeCommand (code) {
  return `"${process.execPath}" -e "${code}"`
}

test('runShellCommand：echo 成功执行并返回结构', async () => {
  const cwd = os.tmpdir()
  const result = await runShellCommand({
    command: nodeCommand("console.log('hello-ops')"),
    cwd,
    timeoutMs: 15000
  })
  assert.equal(result.exitCode, 0)
  assert.equal(result.timedOut, false)
  assert.equal(result.stdout.trim(), 'hello-ops')
  assert.equal(result.stderr, '')
  assert.equal(result.cwd, cwd)
  assert.equal(result.stdoutTruncated, false)
  assert.equal(result.stderrTruncated, false)
  assert.ok(result.durationMs >= 0 && result.durationMs < 15000)
})

test('runShellCommand：非零退出码与 stderr 被采集', async () => {
  const result = await runShellCommand({
    command: nodeCommand("console.error('boom-ops'); process.exit(3)"),
    timeoutMs: 15000
  })
  assert.equal(result.exitCode, 3)
  assert.equal(result.timedOut, false)
  assert.match(result.stderr, /boom-ops/)
})

test('runShellCommand：超时杀进程并标记 timedOut', async () => {
  const started = Date.now()
  const result = await runShellCommand({
    command: nodeCommand('setTimeout(() => {}, 60000)'),
    timeoutMs: 400
  })
  const elapsed = Date.now() - started
  assert.equal(result.timedOut, true)
  assert.ok(elapsed < 6000, `超时后应尽快返回，实际 ${elapsed}ms`)
  assert.equal(result.stdout, '')
})

test('runShellCommand：输出字节上限生效并标记 truncated', async () => {
  const result = await runShellCommand({
    command: nodeCommand("process.stdout.write('x'.repeat(5000))"),
    timeoutMs: 15000,
    maxOutputBytes: 1024
  })
  assert.equal(result.exitCode, 0)
  assert.equal(result.stdoutTruncated, true)
  assert.ok(Buffer.byteLength(result.stdout, 'utf8') <= 1024)
  assert.ok(result.stdout.length > 0)
})

test('runShellCommand：继承环境变量但剥掉 NODE_OPTIONS', async () => {
  const result = await runShellCommand({
    command: nodeCommand("console.log(process.env.OPS_TEST_VAR || 'missing')"),
    timeoutMs: 15000,
    env: {
      OPS_TEST_VAR: 'from-test',
      // 若没剥掉，node 启动会因 --require 指向不存在的文件而报错退出
      NODE_OPTIONS: '--require /definitely/missing/ops-test-hook.js'
    }
  })
  assert.equal(result.exitCode, 0, result.stderr)
  assert.equal(result.stdout.trim(), 'from-test')
})

test('runShellCommand：空命令直接拒绝', async () => {
  await assert.rejects(() => runShellCommand({ command: '   ' }), /command 不能为空/)
})
