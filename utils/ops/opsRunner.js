/**
 * 服务器运维的 shell 执行器（无项目依赖，纯 node:child_process）。
 *
 * 只负责「可靠地跑一条命令并回收结果」：
 * - 非交互：stdin 直接关闭（ignore），stdout/stderr 走管道；
 * - 超时杀进程树：POSIX 用 detached 新进程组 + `kill(-pid)`，Windows 用 `taskkill /T /F`；
 * - 输出字节帽：stdout/stderr 各自最多采集 maxOutputBytes（默认 256KB），超出丢弃并标记 truncated；
 * - 环境变量继承宿主但剥掉 `NODE_OPTIONS` / `NODE_PATH`（防止通过环境注进宿主进程）。
 *
 * 命令准入（白名单/审批/拒绝）在 opsPolicy + opsService，这里不做策略判断。
 */

import { spawn } from 'node:child_process'

export const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024

/** 被剥掉的注入型环境变量 */
const BLOCKED_ENV_KEYS = ['NODE_OPTIONS', 'NODE_PATH']

function killProcessTree (child, platform) {
  if (!child?.pid) return
  if (platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true
      })
      killer.on('error', () => {})
    } catch {
      // taskkill 不可用时退回直接 kill
    }
    try { child.kill('SIGKILL') } catch {}
    return
  }
  try {
    // detached: true 让子进程成为进程组组长，负 pid 一次杀掉整棵进程树
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    try { child.kill('SIGKILL') } catch {}
  }
}

function buildEnv (extraEnv) {
  const env = { ...process.env, ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}) }
  for (const key of BLOCKED_ENV_KEYS) delete env[key]
  return env
}

/**
 * 执行一条 shell 命令。
 *
 * @param {{ command: string, cwd?: string, timeoutMs?: number, env?: object, maxOutputBytes?: number }} options
 * @returns {Promise<{exitCode: number|null, signal: string|null, timedOut: boolean, stdout: string, stderr: string, stdoutTruncated: boolean, stderrTruncated: boolean, durationMs: number, cwd: string, error?: string}>}
 */
export function runShellCommand ({ command, cwd, timeoutMs = 30000, env, maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES } = {}) {
  const commandText = String(command ?? '').trim()
  if (!commandText) return Promise.reject(new Error('command 不能为空'))
  const limit = Number.isFinite(Number(maxOutputBytes)) && Number(maxOutputBytes) > 0
    ? Math.floor(Number(maxOutputBytes))
    : DEFAULT_MAX_OUTPUT_BYTES
  const timeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Math.floor(Number(timeoutMs)) : 30000
  const workdir = String(cwd ?? '').trim() || process.cwd()
  const platform = process.platform
  const startedAt = Date.now()

  return new Promise(resolve => {
    let settled = false
    let timedOut = false
    let spawnError = ''
    let timer = null
    const stdoutState = { chunks: [], bytes: 0, truncated: false }
    const stderrState = { chunks: [], bytes: 0, truncated: false }

    const collect = (chunk, state) => {
      if (state.bytes >= limit) {
        state.truncated = true
        return
      }
      const remaining = limit - state.bytes
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (buffer.length > remaining) {
        state.chunks.push(buffer.subarray(0, remaining))
        state.bytes += remaining
        state.truncated = true
        return
      }
      state.chunks.push(buffer)
      state.bytes += buffer.length
    }

    let child
    try {
      child = spawn(commandText, {
        cwd: workdir,
        env: buildEnv(env),
        shell: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        // Windows 不设 detached：detached + shell 会弹独立控制台，且 taskkill /T 已能收树
        detached: platform !== 'win32',
        windowsHide: true
      })
    } catch (err) {
      resolve({
        exitCode: null,
        signal: null,
        timedOut: false,
        stdout: '',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        durationMs: Date.now() - startedAt,
        cwd: workdir,
        error: `启动失败：${err?.message || err}`
      })
      return
    }

    const finish = (code, signal) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      let stderr = Buffer.concat(stderrState.chunks).toString('utf8')
      if (spawnError && !stderr.includes(spawnError)) stderr = stderr ? `${stderr}\n${spawnError}` : spawnError
      resolve({
        exitCode: typeof code === 'number' ? code : null,
        signal: signal || null,
        timedOut,
        stdout: Buffer.concat(stdoutState.chunks).toString('utf8'),
        stderr,
        stdoutTruncated: stdoutState.truncated,
        stderrTruncated: stderrState.truncated,
        durationMs: Date.now() - startedAt,
        cwd: workdir,
        ...(spawnError ? { error: spawnError } : {})
      })
    }

    child.on('error', err => {
      spawnError = `执行失败：${err?.message || err}`
      finish(null, null)
    })

    child.stdout?.on('data', chunk => collect(chunk, stdoutState))
    child.stderr?.on('data', chunk => collect(chunk, stderrState))

    timer = setTimeout(() => {
      if (settled) return
      timedOut = true
      killProcessTree(child, platform)
      // 某些平台杀完进程树后 close 事件会延迟，兜底 2 秒强制收尾，避免调用方一直挂着
      setTimeout(() => finish(null, 'SIGKILL'), 2000).unref?.()
    }, timeout)

    child.on('close', (code, signal) => finish(code, signal))
  })
}
