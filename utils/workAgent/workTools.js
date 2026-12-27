/**
 * 通用工作代理的工具层：把运维类工具（shell/read_file/write_file/web_*）与办公类工具
 * （list_dir/office_read/create_document/send_file）统一成一套给子代理使用的目录与执行入口。
 *
 * 纯模块，不 import Config / logger（通过 opsService 间接读取），方便单测注入。
 */

import { mkdir, readdir, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { activeContext, getWorkDir, runOpsTool, truncateForModel } from '../ops/opsService.js'
import { decideWritePolicy, redactSecrets } from '../ops/opsPolicy.js'
import { createDocument, readDocument } from './office.js'

export const WORK_TOOL_NAMES = Object.freeze([
  'shell',
  'read_file',
  'write_file',
  'list_dir',
  'web_search',
  'web_fetch',
  'office_read',
  'create_document',
  'send_file'
])

const OPS_TOOL_MAP = Object.freeze({
  shell: 'ops_shell',
  read_file: 'ops_read_file',
  write_file: 'ops_write_file',
  web_search: 'ops_web_search',
  web_fetch: 'ops_web_fetch'
})

export const SEND_FILE_MAX_BYTES = 30 * 1024 * 1024
const LIST_DIR_MAX_ENTRIES = 200
const OUTPUT_DIR = path.join('data', 'chatgpt', 'workAgent', 'output')

/** 给子代理提示词用的工具说明（中文，静态字面量） */
export const WORK_TOOL_SPECS = Object.freeze([
  { name: 'shell', args: '{command, cwd?, timeout_seconds?, purpose?}', desc: '在服务器上执行 shell 命令（全权：除 rm -rf /、mkfs、dd 写块设备、fork 炸弹等硬拒命令外都直接执行）。' },
  { name: 'read_file', args: '{path, offset?, limit?}', desc: '按行读取文本文件（相对路径按工作目录解析；单文件 ≤2MB，默认 200 行、最多 1000 行）。' },
  { name: 'write_file', args: '{path, content, mode?, create_dirs?}', desc: '写入/追加文本文件（overwrite 或 append）。' },
  { name: 'list_dir', args: '{path?}', desc: '列出目录内容（最多 200 项，含类型与大小）。' },
  { name: 'web_search', args: '{query}', desc: '联网搜索（免密钥搜索，结果带不可信声明）。' },
  { name: 'web_fetch', args: '{url}', desc: '抓取公网网页正文（拒绝私网/回环/非 http(s)）。' },
  { name: 'office_read', args: '{path, max_chars?}', desc: '读取 docx / xlsx / pptx / pdf / 文本文件并提取文字（≤10MB，默认最多 8000 字）。' },
  { name: 'create_document', args: '{path, content, format?}', desc: '生成办公文件：docx（content 为 markdown 风格文本）、xlsx（content 为 CSV/TSV 文本或二维数组）、md/txt/csv/html/json。相对路径按工作目录；只写文件名时落到 data/chatgpt/workAgent/output/。' },
  { name: 'send_file', args: '{path, name?}', desc: '把已生成的文件（工作目录、data/chatgpt 或系统临时目录下，≤30MB）作为文件发到当前对话。' }
].map(item => `- ${item.name}${item.args}：${item.desc}`).join('\n'))

function asString (value) {
  return value === undefined || value === null ? '' : String(value)
}

function parseToolArgs (args) {
  if (args && typeof args === 'object' && !Array.isArray(args)) return args
  if (typeof args === 'string' && args.trim()) {
    try {
      const parsed = JSON.parse(args)
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  }
  return {}
}

function resolveAgainstWorkDir (inputPath) {
  const raw = asString(inputPath).trim()
  if (!raw) return ''
  const ctx = activeContext()
  return path.resolve(getWorkDir(ctx), raw)
}

function isInsideRoot (target, root) {
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

async function safeRealpath (target) {
  try {
    return await realpath(target)
  } catch {
    return null
  }
}

async function handleListDir (args, ctx) {
  const target = resolveAgainstWorkDir(args.path || '.')
  if (!target) return { ok: false, status: 'error', reason: '缺少 path 参数' }
  try {
    const info = await stat(target)
    if (!info.isDirectory()) return { ok: false, status: 'error', reason: `不是目录：${target}` }
    const dirents = await readdir(target, { withFileTypes: true })
    const sorted = dirents.slice().sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    const entries = []
    for (const dirent of sorted.slice(0, LIST_DIR_MAX_ENTRIES)) {
      const full = path.join(target, dirent.name)
      let size = null
      try { size = (await stat(full)).size } catch {}
      entries.push({ name: dirent.name, type: dirent.isDirectory() ? 'dir' : dirent.isFile() ? 'file' : 'other', size })
    }
    return {
      ok: true,
      status: 'completed',
      path: target,
      entries,
      truncated: dirents.length > LIST_DIR_MAX_ENTRIES
    }
  } catch (err) {
    return { ok: false, status: 'error', reason: `列目录失败：${err?.message || err}` }
  }
}

async function handleOfficeRead (args, ctx) {
  const target = resolveAgainstWorkDir(args.path)
  if (!target) return { ok: false, status: 'error', reason: '缺少 path 参数' }
  const maxChars = Number(args.max_chars ?? 8000)
  const result = await readDocument(target, { maxChars: Number.isFinite(maxChars) ? maxChars : 8000 })
  if (!result.ok) return { ok: false, status: 'error', reason: result.error }
  const text = ctx.serverOpsRedactSecrets ? redactSecrets(result.content) : result.content
  const truncated = truncateForModel(text, ctx.serverOpsMaxOutputChars)
  return {
    ok: true,
    status: 'completed',
    path: result.path,
    format: result.format,
    content: truncated.text,
    truncated: Boolean(result.truncated || truncated.truncated)
  }
}

async function handleCreateDocument (args, ctx) {
  const rawPath = asString(args.path).trim()
  if (!rawPath) return { ok: false, status: 'error', reason: '缺少 path 参数' }
  const hasDir = path.isAbsolute(rawPath) || rawPath.includes('/') || rawPath.includes('\\')
  const target = hasDir
    ? resolveAgainstWorkDir(rawPath)
    : path.resolve(process.cwd(), OUTPUT_DIR, rawPath)
  const policy = decideWritePolicy({ path: target })
  if (policy.action === 'deny') return { ok: false, status: 'denied', reason: policy.reason }
  try {
    await mkdir(path.dirname(target), { recursive: true })
  } catch (err) {
    return { ok: false, status: 'error', reason: `创建目录失败：${err?.message || err}` }
  }
  const result = await createDocument({ path: target, content: args.content ?? '', format: args.format })
  if (!result.ok) return { ok: false, status: 'error', reason: result.error }
  return { ok: true, status: 'completed', path: result.path, format: result.format, bytes: result.bytes }
}

async function handleSendFile (args, e, ctx) {
  const target = resolveAgainstWorkDir(args.path)
  if (!target) return { ok: false, status: 'error', reason: '缺少 path 参数' }
  const resolved = await safeRealpath(target)
  if (!resolved) return { ok: false, status: 'error', reason: `文件不存在：${target}` }
  let info
  try { info = await stat(resolved) } catch (err) {
    return { ok: false, status: 'error', reason: `无法读取文件：${err?.message || err}` }
  }
  if (!info.isFile()) return { ok: false, status: 'error', reason: '只能发送普通文件' }
  if (info.size > SEND_FILE_MAX_BYTES) return { ok: false, status: 'error', reason: `文件过大（${info.size} 字节，上限 ${SEND_FILE_MAX_BYTES}）` }

  // 防止提示注入诱导外发敏感文件：仅允许工作目录、data/chatgpt 与系统临时目录
  const allowedRoots = [path.resolve(getWorkDir(ctx)), path.resolve(process.cwd(), 'data', 'chatgpt'), path.resolve(os.tmpdir())]
  const realRoots = []
  for (const root of allowedRoots) {
    const real = await safeRealpath(root)
    if (real) realRoots.push(real)
  }
  if (!realRoots.some(root => isInsideRoot(resolved, root))) {
    return { ok: false, status: 'denied', reason: '只允许发送工作目录、data/chatgpt 或系统临时目录下的文件' }
  }
  const name = asString(args.name).trim().slice(0, 120) || path.basename(resolved)
  if (typeof e?.reply !== 'function') return { ok: false, status: 'error', reason: '当前上下文无法发送文件' }
  try {
    const fileSegment = typeof globalThis.segment?.file === 'function'
      ? globalThis.segment.file(resolved, name)
      : { type: 'file', file: resolved, name }
    await e.reply(fileSegment)
    return { ok: true, status: 'completed', path: resolved, name, bytes: info.size, sent: true }
  } catch (err) {
    return { ok: false, status: 'error', reason: `发送文件失败：${err?.message || err}` }
  }
}

/**
 * 执行一次工作代理工具调用。
 * @param {{ tool: string, args?: object|string, e?: object }} input
 * @returns {Promise<object>} 结构化结果（永远不抛异常）
 */
export async function executeWorkTool ({ tool, args, e } = {}) {
  const name = asString(tool).trim()
  const safeArgs = parseToolArgs(args)
  const ctx = activeContext()
  try {
    if (OPS_TOOL_MAP[name]) {
      const raw = await runOpsTool({ tool: OPS_TOOL_MAP[name], args: safeArgs, e })
      try {
        const parsed = JSON.parse(raw)
        return parsed && typeof parsed === 'object' ? parsed : { ok: false, status: 'error', reason: String(raw).slice(0, 500) }
      } catch {
        return { ok: false, status: 'error', reason: String(raw).slice(0, 500) }
      }
    }
    if (name === 'list_dir') return await handleListDir(safeArgs, ctx)
    if (name === 'office_read') return await handleOfficeRead(safeArgs, ctx)
    if (name === 'create_document') return await handleCreateDocument(safeArgs, ctx)
    if (name === 'send_file') return await handleSendFile(safeArgs, e, ctx)
    return { ok: false, status: 'denied', reason: `未知工具：${name}（可用：${WORK_TOOL_NAMES.join('、')}）` }
  } catch (err) {
    return { ok: false, status: 'error', reason: `工具执行异常：${err?.message || err}` }
  }
}
