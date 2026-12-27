/**
 * 运维 / 工作代理底层工具执行服务（唯一读取 Config / logger 的模块）。
 *
 * 全权模式（2026-12-27 决定）：除硬拒命令（rm -rf /、mkfs、dd 写块设备、fork 炸弹等）
 * 外都直接执行；不再有只读/确认模式、审批号与收件箱。访问控制仍是「仅主人 + 总开关 + 智能模式 + 群聊开关」。
 * 每个操作都写审计（data/chatgpt/serverOps/audit-YYYY-MM-DD.jsonl），输出统一脱敏。
 *
 * 所有工具返回都是 JSON 字符串。
 */

import { stat } from 'node:fs/promises'
import path from 'node:path'
import { Config } from '../config.js'
import {
  OPS_TOOL_NAMES,
  classifyShellCommand,
  decideShellPolicy,
  decideWritePolicy,
  normalizeTimeoutSeconds,
  redactSecrets
} from './opsPolicy.js'
import { DEFAULT_MAX_OUTPUT_BYTES, runShellCommand } from './opsRunner.js'
import { readFileWindow, resolveWriteTarget, writeTextFile } from './opsFiles.js'
import { appendAudit, buildAuditEntry } from './opsAudit.js'
import { fetchLocalPage } from '../tools/localFetch.js'
import { UNTRUSTED_NOTICE } from '../tools/webContent.js'
import { OpenCodeWebSearchTool } from '../tools/OpenCodeWebSearchTool.js'

const MAX_AUDIT_REASON_CHARS = 300
const AUDIT_MODE = 'auto'

function logWarn (message) {
  try { globalThis.logger?.warn?.(message) } catch {}
}

function logError (message) {
  try { globalThis.logger?.error?.(message) } catch {}
}

function readConfig (key, fallback) {
  try {
    const value = Config?.[key]
    return value === undefined || value === null ? fallback : value
  } catch {
    return fallback
  }
}

export function activeContext () {
  const maxCharsRaw = Number(readConfig('serverOpsMaxOutputChars', 16000))
  const retentionRaw = Number(readConfig('serverOpsAuditRetentionDays', 30))
  return {
    enableServerOps: readConfig('enableServerOps', false) === true,
    smartMode: readConfig('smartMode', false) === true,
    serverOpsAllowGroup: readConfig('serverOpsAllowGroup', false) === true,
    serverOpsWorkdir: String(readConfig('serverOpsWorkdir', '') || '').trim(),
    serverOpsTimeoutSeconds: normalizeTimeoutSeconds(readConfig('serverOpsTimeoutSeconds', 30), 30),
    serverOpsMaxOutputChars: Number.isFinite(maxCharsRaw) ? Math.max(1000, Math.floor(maxCharsRaw)) : 16000,
    serverOpsAuditRetentionDays: Number.isFinite(retentionRaw) ? Math.max(1, Math.floor(retentionRaw)) : 30,
    serverOpsRedactSecrets: readConfig('serverOpsRedactSecrets', true) !== false
  }
}

export function accessDenial (e, ctx = activeContext()) {
  if (e?.isMaster !== true) return '仅主人可用'
  if (!ctx.enableServerOps) return '工作代理未开启（请在锅巴打开「启用工作代理」）'
  if (e?.isGroup === true && !ctx.serverOpsAllowGroup) return '群聊未开放工作代理（请在锅巴打开「允许群聊使用」）'
  if (!ctx.smartMode) return '当前未开启智能模式，工作代理不可用（请在锅巴打开「智能模式」）'
  return ''
}

export function getWorkDir (ctx = activeContext()) {
  return ctx.serverOpsWorkdir || process.cwd()
}

function maybeRedact (text, ctx) {
  const value = String(text ?? '')
  return ctx.serverOpsRedactSecrets ? redactSecrets(value) : value
}

export function truncateForModel (text, maxChars) {
  const value = String(text ?? '')
  if (maxChars <= 0 || value.length <= maxChars) return { text: value, truncated: false }
  return {
    text: `${value.slice(0, maxChars)}\n…[输出超过 ${maxChars} 字符，已截断；原始 ${value.length} 字符]`,
    truncated: true
  }
}

function parseJsonObject (raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function currentUserId (e) {
  return String(e?.user_id ?? e?.sender?.user_id ?? '')
}

async function writeAudit (ctx, input) {
  try {
    const entry = buildAuditEntry({ ...input, mode: AUDIT_MODE })
    const ok = await appendAudit(entry, { retentionDays: ctx.serverOpsAuditRetentionDays })
    if (!ok) logWarn('[WorkAgent] 审计写入失败（不影响主流程）')
  } catch (err) {
    logWarn(`[WorkAgent] 审计写入异常（不影响主流程）：${err?.message || err}`)
  }
}

function resolveWorkdir (ctx, requested) {
  const raw = String(requested ?? '').trim()
  const base = getWorkDir(ctx)
  return raw ? path.resolve(base, raw) : path.resolve(base)
}

async function isDirectory (dir) {
  try {
    const info = await stat(dir)
    return info.isDirectory()
  } catch {
    return false
  }
}

function deniedResult (reason, extra = {}) {
  return { ok: false, status: 'denied', reason, ...extra }
}

async function handleShell ({ args, ctx, userId }) {
  const command = String(args.command ?? '').trim()
  if (!command) return deniedResult('缺少 command 参数')
  const purpose = String(args.purpose ?? '').trim()
  const timeoutSeconds = normalizeTimeoutSeconds(args.timeout_seconds, ctx.serverOpsTimeoutSeconds)
  const cwd = resolveWorkdir(ctx, args.cwd)
  if (!(await isDirectory(cwd))) {
    const reason = `工作目录不存在或不是目录：${maybeRedact(cwd, ctx)}`
    await writeAudit(ctx, { userId, tool: 'ops_shell', decision: 'denied', command, reason })
    return deniedResult(reason)
  }
  const classification = classifyShellCommand(command, { cwd })
  const decision = decideShellPolicy({ classification })
  const auditBase = {
    userId,
    tool: 'ops_shell',
    command,
    reason: purpose ? `${decision.reason}；目的：${purpose}`.slice(0, MAX_AUDIT_REASON_CHARS) : decision.reason
  }

  if (decision.action === 'deny') {
    const decisionTag = classification.level === 'blocked' ? 'blocked' : 'denied'
    await writeAudit(ctx, { ...auditBase, decision: decisionTag })
    return deniedResult(decision.reason, { level: classification.level })
  }

  const run = await runShellCommand({
    command,
    cwd,
    timeoutMs: timeoutSeconds * 1000,
    maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES
  })
  const stdout = truncateForModel(maybeRedact(run.stdout, ctx), ctx.serverOpsMaxOutputChars)
  const stderr = truncateForModel(maybeRedact(run.stderr, ctx), ctx.serverOpsMaxOutputChars)
  const ok = !run.timedOut && run.exitCode === 0
  const status = run.timedOut ? 'timed_out' : ok ? 'completed' : 'failed'
  const payload = {
    ok,
    status,
    exit_code: run.exitCode,
    signal: run.signal,
    timed_out: run.timedOut,
    duration_ms: run.durationMs,
    cwd,
    stdout: stdout.text,
    stderr: stderr.text,
    truncated: Boolean(run.stdoutTruncated || run.stderrTruncated || stdout.truncated || stderr.truncated)
  }
  if (run.error) payload.error = maybeRedact(run.error, ctx)
  await writeAudit(ctx, {
    ...auditBase,
    decision: 'allow',
    exitCode: run.exitCode,
    durationMs: run.durationMs,
    outputBytes: Buffer.byteLength(run.stdout, 'utf8') + Buffer.byteLength(run.stderr, 'utf8'),
    reason: run.timedOut ? `${decision.reason}；执行超时` : decision.reason
  })
  return payload
}

async function handleReadFile ({ args, ctx, userId }) {
  const inputPath = String(args.path ?? '').trim()
  if (!inputPath) return deniedResult('缺少 path 参数')
  const resolved = path.resolve(getWorkDir(ctx), inputPath)
  const result = await readFileWindow({ path: resolved, offset: args.offset, limit: args.limit })
  if (!result.ok) {
    await writeAudit(ctx, { userId, tool: 'ops_read_file', decision: 'error', path: inputPath, reason: result.error })
    return { ok: false, status: 'error', reason: result.error }
  }
  const content = truncateForModel(maybeRedact(result.content, ctx), ctx.serverOpsMaxOutputChars)
  await writeAudit(ctx, {
    userId,
    tool: 'ops_read_file',
    decision: 'allow',
    path: inputPath,
    outputBytes: result.bytes,
    reason: `读取第 ${args.offset ?? 1} 行起 ${args.limit ?? 200} 行`
  })
  return {
    ok: true,
    status: 'completed',
    path: result.path,
    total_lines: result.total_lines,
    content: content.text,
    truncated: Boolean(result.truncated || content.truncated),
    bytes: result.bytes
  }
}

async function handleWriteFile ({ args, ctx, userId }) {
  const inputPath = String(args.path ?? '').trim()
  if (!inputPath) return deniedResult('缺少 path 参数')
  const literalPath = path.resolve(getWorkDir(ctx), inputPath)
  const content = typeof args.content === 'string' ? args.content : String(args.content ?? '')
  const writeMode = String(args.mode ?? 'overwrite').trim().toLowerCase()
  const createDirs = args.create_dirs !== false
  const bytes = Buffer.byteLength(content, 'utf8')
  const auditBase = { userId, tool: 'ops_write_file', path: inputPath }

  // 防软链绕过：先解析真实路径，策略判定与实际写入都以真实路径为准
  const resolvedTarget = await resolveWriteTarget(literalPath)
  if (!resolvedTarget.ok) {
    await writeAudit(ctx, { ...auditBase, decision: 'denied', reason: resolvedTarget.reason })
    return deniedResult(resolvedTarget.reason)
  }
  const realPath = resolvedTarget.realPath
  const decision = decideWritePolicy({ path: realPath })
  if (decision.action === 'deny') {
    await writeAudit(ctx, { ...auditBase, decision: 'denied', reason: decision.reason })
    return deniedResult(decision.reason)
  }

  const result = await writeTextFile({ path: realPath, content, mode: writeMode, createDirs })
  if (!result.ok) {
    await writeAudit(ctx, { ...auditBase, decision: 'error', reason: result.error })
    return { ok: false, status: 'error', reason: result.error }
  }
  await writeAudit(ctx, { ...auditBase, decision: 'allow', outputBytes: result.bytes, reason: decision.reason })
  return { ok: true, status: 'completed', path: inputPath, bytes: result.bytes }
}

async function handleWebSearch ({ args, e, ctx, userId }) {
  const query = String(args.query ?? '').trim()
  if (!query) return deniedResult('缺少 query 参数')
  try {
    const searchTool = new OpenCodeWebSearchTool()
    const raw = await searchTool.func({ query }, e)
    const text = String(raw ?? '')
    const failed = /^Error:/.test(text.trim())
    const redacted = truncateForModel(maybeRedact(text, ctx), ctx.serverOpsMaxOutputChars)
    await writeAudit(ctx, {
      userId,
      tool: 'ops_web_search',
      decision: failed ? 'error' : 'allow',
      reason: `搜索：${query.slice(0, 200)}`
    })
    if (failed) return { ok: false, status: 'error', reason: redacted.text }
    return {
      ok: true,
      status: 'completed',
      query,
      untrusted: true,
      notice: UNTRUSTED_NOTICE,
      content: redacted.text,
      truncated: redacted.truncated
    }
  } catch (err) {
    const reason = maybeRedact(err?.message || String(err), ctx)
    await writeAudit(ctx, { userId, tool: 'ops_web_search', decision: 'error', reason: `搜索失败：${reason}` })
    return { ok: false, status: 'error', reason: `联网搜索失败：${reason}` }
  }
}

async function handleWebFetch ({ args, ctx, userId }) {
  const url = String(args.url ?? '').trim()
  if (!url) return deniedResult('缺少 url 参数')
  let page
  try {
    page = await fetchLocalPage(url)
  } catch (err) {
    const reason = maybeRedact(err?.message || String(err), ctx)
    await writeAudit(ctx, {
      userId,
      tool: 'ops_web_fetch',
      decision: 'error',
      command: url,
      reason: `抓取失败：${reason}`
    })
    return { ok: false, status: 'error', reason: `抓取失败：${reason}` }
  }
  const body = truncateForModel(maybeRedact(page.text, ctx), ctx.serverOpsMaxOutputChars)
  await writeAudit(ctx, {
    userId,
    tool: 'ops_web_fetch',
    decision: 'allow',
    command: page.url || url,
    outputBytes: Buffer.byteLength(page.text ?? '', 'utf8'),
    reason: `抓取网页：${page.title || '(无标题)'}`.slice(0, MAX_AUDIT_REASON_CHARS)
  })
  return {
    ok: true,
    status: 'completed',
    untrusted: true,
    notice: UNTRUSTED_NOTICE,
    url: page.url || url,
    title: maybeRedact(page.title ?? '', ctx),
    content: body.text,
    truncated: body.truncated
  }
}

/**
 * 执行一次 ops_* 工具调用，返回 JSON 文本。
 * 仅供工作代理内部调用；主模型只通过 work_agent 工具间接使用。
 *
 * @param {{ tool: string, args?: object, e?: object }} input
 * @returns {Promise<string>}
 */
export async function runOpsTool ({ tool, args, e } = {}) {
  const safeArgs = parseJsonObject(args)
  const userId = currentUserId(e)
  const toolName = String(tool ?? '').trim()
  const ctx = activeContext()
  const denial = accessDenial(e, ctx)
  if (denial) return JSON.stringify({ ok: false, status: 'denied', reason: denial })
  if (!OPS_TOOL_NAMES.includes(toolName)) {
    return JSON.stringify({ ok: false, status: 'denied', reason: `未知运维工具：${toolName}` })
  }
  try {
    let payload
    switch (toolName) {
      case 'ops_shell':
        payload = await handleShell({ args: safeArgs, ctx, userId })
        break
      case 'ops_read_file':
        payload = await handleReadFile({ args: safeArgs, ctx, userId })
        break
      case 'ops_write_file':
        payload = await handleWriteFile({ args: safeArgs, ctx, userId })
        break
      case 'ops_web_search':
        payload = await handleWebSearch({ args: safeArgs, e, ctx, userId })
        break
      case 'ops_web_fetch':
        payload = await handleWebFetch({ args: safeArgs, ctx, userId })
        break
      default:
        payload = deniedResult(`未知运维工具：${toolName}`)
    }
    return JSON.stringify(payload)
  } catch (err) {
    const reason = maybeRedact(err?.message || String(err), ctx)
    logError(`[WorkAgent] 执行 ${toolName} 失败：${err?.stack || err}`)
    await writeAudit(ctx, { userId, tool: toolName, decision: 'error', reason: `执行异常：${reason}` })
    return JSON.stringify({ ok: false, status: 'error', reason: `执行异常：${reason}` })
  }
}

/** 对外脱敏工具（便于外部复用） */
export function maskSecrets (text) {
  return redactSecrets(String(text ?? ''))
}
