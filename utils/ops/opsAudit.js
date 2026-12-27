/**
 * 服务器运维审计日志（无项目依赖）。
 *
 * 按天落盘 `data/chatgpt/serverOps/audit-YYYY-MM-DD.jsonl`，JSONL 追加；
 * 保留 `serverOpsAuditRetentionDays` 天，追加时顺手清理超期文件（best effort，失败不影响主流程）。
 * 审计里只保存脱敏后的命令/路径/原因，截断到 500 字，不落密钥与 Token。
 */

import { appendFile, mkdir, readFile, readdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { redactSecrets } from './opsPolicy.js'

export const DEFAULT_AUDIT_DIR = path.resolve(process.cwd(), 'data', 'chatgpt', 'serverOps')

const AUDIT_FILE_RE = /^audit-(\d{4}-\d{2}-\d{2})\.jsonl$/
const MAX_FIELD_CHARS = 500
const DEFAULT_RETENTION_DAYS = 30

function pad2 (value) {
  return String(value).padStart(2, '0')
}

function formatLocalDate (date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function todayLocalDate () {
  return formatLocalDate(new Date())
}

function normalizeRetention (value) {
  const num = Number(value)
  if (!Number.isFinite(num) || num < 1) return DEFAULT_RETENTION_DAYS
  return Math.floor(num)
}

/** 审计字段统一裁剪与脱敏 */
function cleanField (value) {
  if (value === undefined || value === null) return ''
  return redactSecrets(String(value)).slice(0, MAX_FIELD_CHARS)
}

function numberOrNull (value) {
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

/**
 * 构造一条审计记录。
 *
 * @param {{ userId?: string, mode?: string, tool?: string, decision?: string, command?: string, path?: string, exitCode?: number|null, durationMs?: number|null, outputBytes?: number|null, reason?: string }} input
 * @returns {object}
 */
export function buildAuditEntry (input = {}) {
  const {
    userId, mode, tool, decision, command, path: filePath,
    exitCode, durationMs, outputBytes, reason
  } = input
  const entry = {
    ts: new Date().toISOString(),
    userId: String(userId ?? ''),
    mode: String(mode ?? ''),
    tool: String(tool ?? ''),
    decision: String(decision ?? ''),
    exitCode: numberOrNull(exitCode),
    durationMs: numberOrNull(durationMs),
    outputBytes: numberOrNull(outputBytes),
    reason: cleanField(reason)
  }
  if (command !== undefined && command !== null && command !== '') entry.command = cleanField(command)
  if (filePath !== undefined && filePath !== null && filePath !== '') entry.path = cleanField(filePath)
  return entry
}

/**
 * 追加一条审计记录到当天的 JSONL 文件，并顺手清理超期文件。
 * 写入失败只返回 false（调用方只记日志，不阻断主流程）。
 *
 * @param {object} entry buildAuditEntry() 的返回值
 * @param {{ dir?: string, retentionDays?: number }} [options]
 * @returns {Promise<boolean>}
 */
export async function appendAudit (entry, { dir = DEFAULT_AUDIT_DIR, retentionDays = DEFAULT_RETENTION_DAYS } = {}) {
  if (!entry || typeof entry !== 'object') return false
  const auditDir = String(dir || DEFAULT_AUDIT_DIR)
  try {
    await mkdir(auditDir, { recursive: true })
    const file = path.join(auditDir, `audit-${todayLocalDate()}.jsonl`)
    await appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8')
  } catch {
    return false
  }
  try {
    await pruneAudit(auditDir, retentionDays)
  } catch {
    // 清理失败不影响已写入的审计
  }
  return true
}

/**
 * 删除超过保留天数的审计文件。
 *
 * @param {string} [dir]
 * @param {number} [retentionDays]
 * @returns {Promise<void>}
 */
export async function pruneAudit (dir = DEFAULT_AUDIT_DIR, retentionDays = DEFAULT_RETENTION_DAYS) {
  const auditDir = String(dir || DEFAULT_AUDIT_DIR)
  const keepDays = normalizeRetention(retentionDays)
  let names
  try {
    names = await readdir(auditDir)
  } catch {
    return
  }
  const now = new Date()
  const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (keepDays - 1))
  for (const name of names) {
    const matched = AUDIT_FILE_RE.exec(name)
    if (!matched) continue
    const fileDate = new Date(`${matched[1]}T00:00:00`)
    if (Number.isNaN(fileDate.getTime())) continue
    if (fileDate < cutoff) {
      try {
        await unlink(path.join(auditDir, name))
      } catch {
        // 单个文件清理失败忽略，下次追加再试
      }
    }
  }
}

/**
 * 读取最近的审计原文行（按时间正序返回，最多 limit 条；跨天时从最新文件往前凑）。
 *
 * @param {number} [limit]
 * @param {{ dir?: string }} [options]
 * @returns {Promise<string[]>}
 */
export async function readAuditTail (limit = 10, { dir = DEFAULT_AUDIT_DIR } = {}) {
  const auditDir = String(dir || DEFAULT_AUDIT_DIR)
  const num = Number(limit)
  const count = Number.isFinite(num) && num > 0 ? Math.min(50, Math.floor(num)) : 10
  let names
  try {
    names = await readdir(auditDir)
  } catch {
    return []
  }
  const files = names.filter(name => AUDIT_FILE_RE.test(name)).sort().reverse()
  const collected = []
  for (const name of files) {
    if (collected.length >= count) break
    let text
    try {
      text = await readFile(path.join(auditDir, name), 'utf8')
    } catch {
      continue
    }
    const lines = text.split(/\r?\n/).filter(line => line.trim())
    const tail = lines.slice(Math.max(0, lines.length - (count - collected.length)))
    collected.unshift(...tail)
  }
  return collected.slice(-count)
}
