/**
 * 服务器运维的文件读写（无项目依赖）。
 *
 * 读：按行开窗（offset 从 1 起，默认 limit 200、最大 1000），单文件上限 2MB，
 *     超出上限直接拒绝而不是偷偷截断——模型看到残缺文件会误判。
 * 写：只支持 overwrite / append，按需自动建目录；路径策略（只读 / 审批 / 拒绝）
 *     由 opsPolicy 决定，在 opsService 里完成。
 */

import { appendFile, lstat, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const MAX_READ_BYTES = 2 * 1024 * 1024
export const DEFAULT_READ_LIMIT = 200
export const MAX_READ_LIMIT = 1000

function normalizeLimit (value) {
  const num = Number(value)
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_READ_LIMIT
  return Math.min(MAX_READ_LIMIT, Math.floor(num))
}

function normalizeOffset (value) {
  const num = Number(value)
  if (!Number.isFinite(num) || num < 1) return 1
  return Math.floor(num)
}

/**
 * 读取文件的行窗口。
 *
 * @param {{ path: string, offset?: number, limit?: number, maxBytes?: number }} options
 * @returns {Promise<{ok: true, path: string, total_lines: number, content: string, truncated: boolean, bytes: number} | {ok: false, path?: string, error: string}>}
 */
export async function readFileWindow ({ path: targetPath, offset = 1, limit = DEFAULT_READ_LIMIT, maxBytes = MAX_READ_BYTES } = {}) {
  const input = String(targetPath ?? '').trim()
  if (!input) return { ok: false, error: '缺少 path' }
  const resolved = path.resolve(input)
  let info
  try {
    info = await stat(resolved)
  } catch (err) {
    return { ok: false, path: input, error: `读取失败：${err?.code === 'ENOENT' ? '文件不存在' : (err?.message || err)}` }
  }
  if (!info.isFile()) return { ok: false, path: input, error: '目标不是普通文件' }
  const limitBytes = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Math.floor(Number(maxBytes)) : MAX_READ_BYTES
  if (info.size > limitBytes) {
    return { ok: false, path: input, error: `文件过大（${info.size} 字节 > 上限 ${limitBytes} 字节），已拒绝读取` }
  }
  let raw
  try {
    raw = await readFile(resolved, 'utf8')
  } catch (err) {
    return { ok: false, path: input, error: `读取失败：${err?.message || err}` }
  }

  const lines = raw.length ? raw.split(/\r?\n/) : []
  if (lines.length && raw.endsWith('\n')) lines.pop()
  const totalLines = lines.length
  const start = normalizeOffset(offset)
  const count = normalizeLimit(limit)
  const slice = lines.slice(start - 1, start - 1 + count)
  const end = start - 1 + slice.length
  const truncated = end < totalLines
  return {
    ok: true,
    path: input,
    total_lines: totalLines,
    content: slice.join('\n'),
    truncated,
    bytes: info.size
  }
}

/**
 * 解析写入目标的真实路径（防软链绕过策略）：
 * - 目标本身是符号链接（含 Windows junction）→ 直接拒绝；
 * - 目标已存在 → realpath 解析（父目录软链会被展开）；
 * - 目标不存在 → 向上找到最近的已存在祖先目录 realpath，再把剩余路径段拼回去。
 * 调用方应基于返回的 realPath 做 decideWritePolicy 与实际写入；realPath 与字面路径不一致时至少需审批。
 *
 * @param {string} filePath
 * @returns {Promise<{ok: true, realPath: string} | {ok: false, reason: string}>}
 */
export async function resolveWriteTarget (filePath) {
  const input = String(filePath ?? '').trim()
  if (!input) return { ok: false, reason: '缺少写入路径' }
  const resolved = path.resolve(input)
  let info = null
  try {
    info = await lstat(resolved)
  } catch {
    info = null
  }
  if (info?.isSymbolicLink()) return { ok: false, reason: '拒绝写入符号链接目标' }
  if (info) {
    try {
      return { ok: true, realPath: await realpath(resolved) }
    } catch (err) {
      return { ok: false, reason: `解析真实路径失败：${err?.message || err}` }
    }
  }
  const missing = [path.basename(resolved)]
  let current = path.dirname(resolved)
  for (let guard = 0; guard < 64; guard++) {
    try {
      const realDir = await realpath(current)
      return { ok: true, realPath: path.join(realDir, ...missing.slice().reverse()) }
    } catch (err) {
      if (err?.code !== 'ENOENT') return { ok: false, reason: `解析真实路径失败：${err?.message || err}` }
      const parent = path.dirname(current)
      if (parent === current) return { ok: false, reason: '无法解析目标路径的父目录' }
      missing.push(path.basename(current))
      current = parent
    }
  }
  return { ok: false, reason: '目标路径层级过深，无法解析' }
}

/**
 * 写入 / 追加文本文件。
 *
 * @param {{ path: string, content: string, mode?: 'overwrite'|'append', createDirs?: boolean }} options
 * @returns {Promise<{ok: true, path: string, bytes: number} | {ok: false, path?: string, error: string}>}
 */
export async function writeTextFile ({ path: targetPath, content, mode = 'overwrite', createDirs = true } = {}) {
  const input = String(targetPath ?? '').trim()
  if (!input) return { ok: false, error: '缺少 path' }
  const writeMode = String(mode ?? 'overwrite').trim().toLowerCase()
  if (writeMode !== 'overwrite' && writeMode !== 'append') {
    return { ok: false, path: input, error: `不支持的写入模式：${mode}（仅 overwrite / append）` }
  }
  const text = typeof content === 'string' ? content : String(content ?? '')
  const resolved = path.resolve(input)
  try {
    if (createDirs !== false) {
      await mkdir(path.dirname(resolved), { recursive: true })
    } else {
      let dirInfo = null
      try {
        dirInfo = await stat(path.dirname(resolved))
      } catch {
        dirInfo = null
      }
      if (!dirInfo || !dirInfo.isDirectory()) return { ok: false, path: input, error: '父目录不存在或不是目录（create_dirs=false）' }
    }
    if (writeMode === 'append') await appendFile(resolved, text, 'utf8')
    else await writeFile(resolved, text, 'utf8')
    return { ok: true, path: input, bytes: Buffer.byteLength(text, 'utf8') }
  } catch (err) {
    return { ok: false, path: input, error: `写入失败：${err?.message || err}` }
  }
}
