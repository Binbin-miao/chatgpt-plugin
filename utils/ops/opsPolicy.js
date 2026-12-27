/**
 * 运维 / 工作代理策略（纯函数，零项目依赖）。
 *
 * 命令分类、写入判定、脱敏与超时归一化都放在这里，全是无副作用纯函数。
 * 权限模型（2026-12-27 决定）：固定全权执行，仅硬拒命令（rm -rf /、mkfs、dd 写块设备、
 * fork 炸弹等）会被拒绝；文件写入仅禁止系统虚拟目录（/dev、/proc、/sys）。
 * 访问控制（仅主人 + 总开关 + 智能模式 + 群聊开关）由 isServerOpsActive / opsService 负责。
 */

import path from 'node:path'

export const OPS_TOOL_NAMES = ['ops_shell', 'ops_read_file', 'ops_write_file', 'ops_web_search', 'ops_web_fetch']

/** 是否满足运维工具的前置条件：开关、主人身份、群聊放开、智能模式 */
export function isServerOpsActive (config, e) {
  if (!config || typeof config !== 'object') return false
  if (config.enableServerOps !== true) return false
  if (config.smartMode !== true) return false
  if (e?.isMaster !== true) return false
  if (e?.isGroup === true && config.serverOpsAllowGroup !== true) return false
  return true
}

/* ================= 命令拆分与基础词法 ================= */

/** 按顶层 `;`、`|`、`||`、`&&`、`&`、换行切段；引号内的分隔符不算，同时记录是否出现后台符 */
function splitCommandSegments (command) {
  const segments = []
  let current = ''
  let quote = ''
  let escaped = false
  let background = false
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      current += ch
      escaped = true
      continue
    }
    if (quote) {
      current += ch
      if (quote === 'ansi' ? ch === "'" : ch === quote) quote = ''
      continue
    }
    if (ch === '$' && command[i + 1] === "'") {
      // `$'...'` 内反斜杠转义有效，避免 `\'` 提前结束引号
      quote = 'ansi'
      current += "$'"
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === ';' || ch === '\n') {
      segments.push(current)
      current = ''
      continue
    }
    if (ch === '|') {
      if (command[i + 1] === '|') i++
      segments.push(current)
      current = ''
      continue
    }
    if (ch === '&') {
      if (command[i + 1] === '&') {
        i++
        segments.push(current)
        current = ''
        continue
      }
      // `2>&1` 这类 fd 复制也按“出现 &”归入变更（保守判定，防止借重定向藏事）
      background = true
      segments.push(current)
      current = ''
      continue
    }
    current += ch
  }
  segments.push(current)
  return { segments: segments.map(item => item.trim()).filter(Boolean), background }
}

/** 去掉引号内的内容（仅用于检测重定向这类在引号内为字面量的元字符） */
function stripQuotes (text) {
  let out = ''
  let quote = ''
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (escaped) {
      escaped = false
      if (!quote) out += ch
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      if (!quote) out += ch
      continue
    }
    if (quote) {
      if (ch === quote) quote = ''
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    out += ch
  }
  return out
}

/** 提取 `$(...)`、反引号与进程替换 `<(...)` / `>(...)` 内的子命令原文，用于递归分类 */
function extractSubstitutions (text) {
  const found = []
  const patterns = [
    /\$\(([^()]*)\)/g,
    /`([^`]*)`/g,
    /<\(([^()]*)\)/g,
    />\(([^()]*)\)/g
  ]
  for (const pattern of patterns) {
    let matched
    while ((matched = pattern.exec(text))) found.push(matched[1])
  }
  return found
}

/** 是否含命令替换（`$()`、反引号、进程替换 `<()` / `>()`） */
const SUBSTITUTION_RE = /\$\(|`|<\(|>\(/

const ANSI_C_SIMPLE_ESCAPES = {
  '\\': '\\',
  "'": "'",
  '"': '"',
  n: '\n',
  t: '\t'
}

/**
 * 解码 `$'...'` ANSI-C 引号内容：支持 `\xHH`、`\NNN`（八进制 1–3 位）、`\uHHHH`、
 * `\\`、`\'`、`\"`、`\n`、`\t`。未知/非法转义或 NUL 返回 null（调用方保留原样，交由
 * classifyNested 对含反斜杠的脚本判高危）。
 */
function decodeAnsiC (text) {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch !== '\\') {
      out += ch
      continue
    }
    if (i + 1 >= text.length) return null
    const next = text[i + 1]
    if (next === 'x') {
      const hex = /^[0-9A-Fa-f]{1,2}/.exec(text.slice(i + 2))
      if (!hex) return null
      const code = parseInt(hex[0], 16)
      if (code === 0) return null
      out += String.fromCharCode(code)
      i += 1 + hex[0].length
      continue
    }
    if (next === 'u') {
      const hex = /^[0-9A-Fa-f]{1,4}/.exec(text.slice(i + 2))
      if (!hex) return null
      const code = parseInt(hex[0], 16)
      if (code === 0) return null
      out += String.fromCharCode(code)
      i += 1 + hex[0].length
      continue
    }
    if (next >= '0' && next <= '7') {
      const oct = /^[0-7]{1,3}/.exec(text.slice(i + 1))
      const code = parseInt(oct[0], 8)
      if (!code) return null
      out += String.fromCharCode(code)
      i += oct[0].length
      continue
    }
    if (Object.prototype.hasOwnProperty.call(ANSI_C_SIMPLE_ESCAPES, next)) {
      out += ANSI_C_SIMPLE_ESCAPES[next]
      i += 1
      continue
    }
    return null
  }
  return out
}

/** 简单分词：双引号/单引号（含 `$'...'` / `$"..."` ANSI-C 引号）整体算一个 token，空白分隔其余参数 */
function tokenize (segment) {
  const tokens = []
  const re = /\$'((?:[^'\\]|\\.)*)'|\$"((?:[^"\\]|\\.)*)"|"([^"]*)"|'([^']*)'|(\S+)/g
  let matched
  while ((matched = re.exec(segment))) {
    if (matched[1] !== undefined) {
      const decoded = decodeAnsiC(matched[1])
      // 解码失败保留原样（含反斜杠），由 classifyNested 判高危
      tokens.push(decoded === null ? matched[1] : decoded)
    } else if (matched[2] !== undefined) tokens.push(matched[2])
    else if (matched[3] !== undefined) tokens.push(matched[3])
    else if (matched[4] !== undefined) tokens.push(matched[4])
    else tokens.push(matched[5])
  }
  return tokens
}

/** 取命令名（去掉路径前缀、小写） */
function baseCommand (token) {
  const raw = String(token ?? '')
  const idx = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'))
  return (idx >= 0 ? raw.slice(idx + 1) : raw).toLowerCase()
}

/** `env -S` 拆分串：按空白拆词并递归分类；引号/转义/动态内容无法静态解析，直接高危 */
function classifyEnvSplitString (rawValue, restTokens, depth, cwd) {
  const raw = String(rawValue ?? '').trim()
  if (!raw) return { level: 'high_risk', reason: 'env -S 缺少拆分字符串' }
  if (/[\\'"`$]/.test(raw) || SUBSTITUTION_RE.test(raw)) {
    return { level: 'high_risk', reason: 'env -S 拆分字符串含引号/转义/动态内容，无法静态判定' }
  }
  const words = raw.split(/\s+/).filter(Boolean).concat(restTokens)
  if (!words.length) return { level: 'high_risk', reason: 'env -S 无法解析内层命令' }
  return classifyNestedTokens(words, depth, cwd)
}

/**
 * 剥掉前置包装（sudo / env / nohup / timeout / nice 等）与前导环境变量赋值，
 * 拿到真正要执行的命令与参数。
 * 返回 `{ tokens, result }`：`result` 非空表示包装器本身已能定性（如 `command -v`、`env -S`）。
 */
function stripWrappers (tokens, depth = 0, cwd) {
  const list = tokens.slice()
  let guard = 0
  while (list.length && guard++ < 8) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(list[0])) {
      list.shift()
      continue
    }
    const head = baseCommand(list[0])
    if (head === 'sudo') {
      list.shift()
      while (list.length && list[0].startsWith('-')) {
        const opt = list.shift()
        if (/^-[ugpCh]$/.test(opt) && list.length) list.shift()
      }
      continue
    }
    if (head === 'env') {
      let i = 1
      let splitAt = -1
      let splitValue
      while (i < list.length) {
        const token = list[i]
        if (token === '--') { i++; break }
        if (token === '-S' || token === '--split-string') {
          splitAt = i
          splitValue = list[i + 1]
          i += 2
          break
        }
        if (token.startsWith('--split-string=')) {
          splitAt = i
          splitValue = token.slice('--split-string='.length)
          i += 1
          break
        }
        if (token.startsWith('-S') && token.length > 2) {
          splitAt = i
          splitValue = token.slice(2)
          i += 1
          break
        }
        if (['-u', '--unset', '-C', '--chdir'].includes(token)) { i += 2; continue }
        if (token.startsWith('-')) { i += 1; continue }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) { i += 1; continue }
        break
      }
      if (splitAt >= 0) {
        const result = classifyEnvSplitString(splitValue, list.slice(i), depth, cwd)
        return { tokens: [], result }
      }
      list.splice(0, i)
      continue
    }
    if (head === 'command') {
      list.shift()
      let queryOnly = false
      while (list.length && list[0].startsWith('-')) {
        const opt = list.shift()
        if (opt === '--') break
        if (!opt.startsWith('--') && /[vV]/.test(opt.slice(1))) queryOnly = true
      }
      // `command -v/-V` 只查询命令路径，不执行命令
      if (queryOnly) return { tokens: [], result: { level: 'readonly', reason: '' } }
      continue
    }
    if (head === 'exec') {
      list.shift()
      while (list.length && list[0].startsWith('-')) {
        const opt = list.shift()
        if (opt === '--') break
        if (opt === '-a' && list.length) list.shift()
      }
      continue
    }
    if (head === 'time') {
      list.shift()
      while (list.length && list[0].startsWith('-')) {
        const opt = list.shift()
        if (opt === '--') break
        if ((opt === '-f' || opt === '-o') && list.length) list.shift()
      }
      continue
    }
    if (head === 'nohup' || head === 'builtin') {
      list.shift()
      continue
    }
    if (head === 'nice') {
      list.shift()
      while (list.length && list[0].startsWith('-')) {
        const opt = list.shift()
        if (opt === '-n' && list.length) list.shift()
      }
      if (list.length && /^-?\d+$/.test(list[0])) list.shift()
      continue
    }
    if (head === 'timeout') {
      list.shift()
      while (list.length && list[0].startsWith('-')) {
        const opt = list.shift()
        if (/^-[sk]$/.test(opt) && list.length) list.shift()
      }
      // 时长参数
      if (list.length) list.shift()
      continue
    }
    break
  }
  return { tokens: list, result: null }
}

/** 取第一个非选项参数（子命令），跳过需要值的选项 */
function firstPositional (args, valueOptions = []) {
  const skip = new Set(valueOptions)
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (token === '--') return args[i + 1] ?? ''
    if (skip.has(token)) {
      i++
      continue
    }
    if (token.startsWith('-')) continue
    return token
  }
  return ''
}

function hasFlag (args, flags) {
  return args.some(token => flags.includes(token))
}

/* ================= 危险目标判定 ================= */

/** 系统顶级目录（绝对路径第一段命中即视为系统目录，含其子路径） */
const SYSTEM_TOP_DIRS = new Set([
  'bin', 'boot', 'dev', 'etc', 'home', 'lib', 'lib64', 'opt', 'proc', 'root',
  'run', 'sbin', 'srv', 'sys', 'usr', 'var'
])

function rawTarget (token) {
  return String(token ?? '').trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/')
}

/** 目标是否无法静态解析（含变量/命令替换） */
function isDynamicTarget (token) {
  return /[$`]/.test(rawTarget(token))
}

/** 归一化目标路径：折叠 `.` / `..` 与多余斜杠；`$` / 反引号动态目标返回空串 */
function normalizeTarget (token) {
  const raw = rawTarget(token)
  if (!raw || isDynamicTarget(raw)) return ''
  try {
    return path.posix.normalize(raw)
  } catch {
    return ''
  }
}

/** 根目录或家目录（硬拒递归删除） */
function isRootOrHomeTarget (token) {
  const raw = rawTarget(token)
  if (!raw) return false
  if (/^(?:\$HOME|\$\{HOME\})(?:\/\*?)?$/.test(raw)) return true
  if (isDynamicTarget(raw)) return false
  const normalized = normalizeTarget(raw)
  if (!normalized) return false
  const stripped = normalized.replace(/\/+$/, '') || '/'
  if (stripped === '/' || stripped === '/*') return true
  return stripped === '~' || stripped === '~/*'
}

/** 系统目录（折叠 `..` 后判断；含通配符 `/etc/*`、子路径 `/usr/local/app`，以及相对路径越界 `../etc`） */
function isSystemDirTarget (token) {
  const raw = rawTarget(token)
  if (!raw || isDynamicTarget(raw)) return false
  const normalized = normalizeTarget(raw)
  if (!normalized) return false
  if (isRootOrHomeTarget(raw)) return true
  if (normalized === '..' || normalized.startsWith('../')) return true
  const stripped = normalized.replace(/\/\*+$/, '') || '/'
  if (stripped === '/') return true
  if (!stripped.startsWith('/')) return false
  const top = stripped.split('/')[1] || ''
  return SYSTEM_TOP_DIRS.has(top)
}

/* ================= 分段分类 ================= */

const SYSTEMCTL_READONLY = new Set([
  'status', 'is-active', 'is-enabled', 'is-failed', 'is-system-running',
  'list-units', 'list-unit-files', 'list-timers', 'list-sockets', 'list-jobs',
  'list-dependencies', 'show', 'show-environment', 'cat', 'get-default', 'list-machines'
])
const SYSTEMCTL_HIGH_RISK = new Set(['reboot', 'poweroff', 'halt', 'kexec', 'suspend', 'hibernate', 'rescue', 'emergency'])

const DOCKER_READONLY = new Set(['ps', 'images', 'inspect', 'logs', 'info', 'version', 'top', 'port', 'diff', 'history', 'search', 'stats'])
const DOCKER_HIGH_RISK_VERBS = new Set(['prune', 'rm', 'rmi'])

const KUBECTL_READONLY = new Set(['get', 'describe', 'logs', 'top', 'explain', 'api-resources', 'api-versions', 'version', 'cluster-info'])

const REDIS_READONLY = new Set([
  'get', 'mget', 'keys', 'scan', 'ttl', 'pttl', 'type', 'exists', 'llen', 'lrange', 'lindex',
  'hget', 'hgetall', 'hkeys', 'hvals', 'hlen', 'hmget', 'smembers', 'scard', 'sismember',
  'zrange', 'zrevrange', 'zcard', 'zscore', 'zrangebyscore', 'info', 'dbsize', 'ping', 'time',
  'echo', 'strlen', 'getrange', 'lastsave', 'role', 'dump', 'object', 'memory', 'slowlog', 'client', 'config'
])

const GIT_READONLY = new Set([
  'status', 'log', 'diff', 'show', 'blame', 'rev-parse', 'describe', 'ls-files', 'ls-remote',
  'ls-tree', 'cat-file', 'show-ref', 'shortlog', 'count-objects', 'reflog', 'whatchanged',
  'name-rev', 'merge-base', 'rev-list', 'show-branch', 'grep'
])

const IP_MUTATION_VERBS = new Set([
  'set', 's', 'add', 'a', 'del', 'd', 'delete', 'change', 'c', 'chg', 'replace', 'r',
  'flush', 'f', 'append', 'prepend', 'up', 'down', 'restore', 'save', 'exec', 'attach', 'detach'
])

const FIND_ACTIVITY_FLAGS = ['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls']

const CURL_REQUEST_FLAGS = ['-X', '--request']
const CURL_WRITE_VALUE_FLAGS = [
  '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii', '--json',
  '-F', '--form', '--form-string', '-T', '--upload-file', '-o', '--output', '-O', '--remote-name',
  '--remote-name-all', '-K', '--config', '-c', '--cookie-jar', '-D', '--dump-header', '--output-dir',
  '--create-file-mode', '--etag-save', '--trace', '--trace-ascii', '--stderr', '--libcurl',
  '--alt-svc', '--hsts'
]
/** curl 单横线短选项里会写文件/传数据的字母：数据、表单、上传、输出、配置、cookie、头转储 */
const CURL_SHORT_WRITE_LETTERS = 'dFTKoOcD'

/** shell 解释器：`-c` 后的脚本串要递归分类；无法解析（无 -c）时至少 high_risk */
const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'mksh', 'ash', 'csh', 'tcsh', 'fish'])
/** 其它脚本解释器：任意脚本都按高危处理（无法静态判定其行为） */
const SCRIPT_INTERPRETERS = new Set([
  'python', 'python2', 'python3', 'perl', 'ruby', 'php', 'lua',
  'node', 'nodejs', 'deno', 'bun', 'awk', 'gawk', 'mawk', 'nawk'
])
const INTERPRETER_VERSION_FLAGS = new Set(['-v', '-V', '--version', '-version', 'version', '-h', '--help'])

function classifySystemctl (args) {
  const verb = firstPositional(args, ['-t', '--type', '-p', '--property', '--state'])
  if (!verb) return { level: 'readonly', reason: '' }
  if (SYSTEMCTL_HIGH_RISK.has(verb)) return { level: 'high_risk', reason: `systemctl ${verb}` }
  if (SYSTEMCTL_READONLY.has(verb)) return { level: 'readonly', reason: '' }
  return { level: 'mutating', reason: `systemctl ${verb}` }
}

function classifyJournalctl (args) {
  if (args.some(token => /^--vacuum/.test(token))) return { level: 'high_risk', reason: 'journalctl 清理日志' }
  if (args.some(token => /^--(rotate|flush|relinquish-var|relinquish-var|setup-keys)/.test(token))) {
    return { level: 'mutating', reason: 'journalctl 变更日志状态' }
  }
  return { level: 'readonly', reason: '' }
}

function classifyDocker (args) {
  const sub = firstPositional(args, ['-H', '--host', '--context', '--config', '-c', '-l', '--log-level'])
  if (!sub) return { level: 'readonly', reason: '' }
  if (DOCKER_READONLY.has(sub)) return { level: 'readonly', reason: '' }
  if (sub === 'compose') {
    const verb = firstPositional(args.slice(args.indexOf(sub) + 1), ['-f', '--file', '-p', '--project-name', '--env-file', '--profile'])
    if (['ps', 'logs', 'config', 'top', 'ls', 'images', 'port'].includes(verb)) return { level: 'readonly', reason: '' }
    if (verb === 'down' || verb === 'rm') return { level: 'mutating', reason: ` compose ${verb}` }
    return { level: 'mutating', reason: `docker compose ${verb || ''}`.trim() }
  }
  if (sub === 'system') {
    const verb = firstPositional(args.slice(args.indexOf(sub) + 1))
    if (['df', 'info', 'events'].includes(verb)) return { level: 'readonly', reason: '' }
    if (verb === 'prune') return { level: 'high_risk', reason: 'docker system prune' }
    return { level: 'mutating', reason: `docker system ${verb || ''}`.trim() }
  }
  if (sub === 'volume' || sub === 'container' || sub === 'image' || sub === 'network' || sub === 'builder') {
    const verb = firstPositional(args.slice(args.indexOf(sub) + 1))
    const readonlyVerbs = sub === 'volume'
      ? ['ls', 'inspect']
      : sub === 'container'
        ? ['ls', 'inspect', 'logs', 'top', 'stats', 'port', 'diff']
        : sub === 'image'
          ? ['ls', 'inspect', 'history']
          : sub === 'network'
            ? ['ls', 'inspect']
            : ['ls', 'du', 'prune']
    if (readonlyVerbs.includes(verb) && !(sub === 'builder' && verb === 'prune')) {
      return { level: 'readonly', reason: '' }
    }
    if (DOCKER_HIGH_RISK_VERBS.has(verb)) {
      return { level: 'high_risk', reason: `docker ${sub} ${verb}` }
    }
    return { level: 'mutating', reason: `docker ${sub} ${verb || ''}`.trim() }
  }
  return { level: 'mutating', reason: `docker ${sub}` }
}

function classifyKubectl (args) {
  const sub = firstPositional(args)
  if (!sub) return { level: 'readonly', reason: '' }
  if (KUBECTL_READONLY.has(sub)) return { level: 'readonly', reason: '' }
  if (sub === 'config') {
    const verb = firstPositional(args.slice(args.indexOf(sub) + 1))
    if (['view', 'get-contexts', 'current-context', 'get-clusters', 'get-users'].includes(verb)) return { level: 'readonly', reason: '' }
    return { level: 'mutating', reason: `kubectl config ${verb || ''}`.trim() }
  }
  return { level: 'mutating', reason: `kubectl ${sub}` }
}

function classifyRedisCli (args) {
  const sub = firstPositional(args, ['-h', '-p', '-a', '-n', '-u', '-s', '--user', '--pass', '--tls', '--cacert', '--cert', '--key'])
  if (!sub) return { level: 'mutating', reason: 'redis-cli 未指定只读子命令' }
  const verb = sub.toLowerCase()
  if (!REDIS_READONLY.has(verb)) return { level: 'mutating', reason: `redis-cli ${verb}` }
  const rest = args.slice(args.indexOf(sub) + 1)
  if (verb === 'config') {
    const action = (firstPositional(rest) || '').toLowerCase()
    if (action !== 'get') return { level: 'mutating', reason: `redis-cli config ${action}` }
  }
  if (verb === 'client') {
    const action = (firstPositional(rest) || '').toLowerCase()
    if (!['list', 'info', 'getname', 'id'].includes(action)) return { level: 'mutating', reason: `redis-cli client ${action}` }
  }
  if (verb === 'memory') {
    const action = (firstPositional(rest) || '').toLowerCase()
    if (action === 'purge') return { level: 'mutating', reason: 'redis-cli memory purge' }
  }
  if (verb === 'slowlog') {
    const action = (firstPositional(rest) || '').toLowerCase()
    if (action === 'reset') return { level: 'mutating', reason: 'redis-cli slowlog reset' }
  }
  return { level: 'readonly', reason: '' }
}

function classifyGit (args) {
  // 跳过 git 全局选项
  const skipWithValue = ['-C', '-c', '--git-dir', '--work-tree', '--namespace']
  let index = 0
  while (index < args.length && args[index].startsWith('-')) {
    if (skipWithValue.includes(args[index])) index += 2
    else index += 1
  }
  const sub = args[index]
  if (!sub) return { level: 'readonly', reason: '' }
  const rest = args.slice(index + 1)
  if (GIT_READONLY.has(sub)) {
    // diff/log/show/grep 等支持 --output 落盘；-O 在 git grep 是分页器、在 diff 是顺序文件：一律不做只读
    const writes = rest.some(token => token.startsWith('--output') || /^-[a-zA-Z]*O/.test(token))
    if (writes) return { level: 'mutating', reason: `git ${sub} 带写入/外部程序参数` }
    return { level: 'readonly', reason: '' }
  }
  if (sub === 'branch') {
    if (hasFlag(rest, ['-d', '-D', '-m', '-M', '-c', '-C', '--delete', '--move', '--copy', '-f', '--force', '-u', '--set-upstream-to', '--unset-upstream', '--edit-description'])) {
      return { level: 'mutating', reason: `git branch` }
    }
    const positional = rest.filter(token => !token.startsWith('-'))
    if (positional.length) return { level: 'mutating', reason: 'git branch 创建分支' }
    return { level: 'readonly', reason: '' }
  }
  if (sub === 'remote') {
    const action = firstPositional(rest)
    if (!action || ['-v', 'show', 'get-url'].includes(action)) return { level: 'readonly', reason: '' }
    return { level: 'mutating', reason: `git remote ${action}` }
  }
  if (sub === 'tag') {
    if (rest.some(token => /^-[adfsm]$/.test(token) || token === '--delete' || token === '--force' || token === '--annotate')) {
      return { level: 'mutating', reason: 'git tag 变更' }
    }
    const positional = rest.filter(token => !token.startsWith('-'))
    if (positional.length) return { level: 'mutating', reason: 'git tag 创建标签' }
    return { level: 'readonly', reason: '' }
  }
  if (sub === 'config') {
    if (hasFlag(rest, ['--get', '--get-all', '--get-regexp', '--list', '-l', '--show-origin', '--get-urlmatch'])) {
      return { level: 'readonly', reason: '' }
    }
    return { level: 'mutating', reason: 'git config 写入' }
  }
  if (sub === 'stash') {
    const action = firstPositional(rest)
    // 裸 `git stash` 等价于 push（变更）；只有 list/show 是只读
    if (action === 'list' || action === 'show') return { level: 'readonly', reason: '' }
    return { level: 'mutating', reason: `git stash ${action || 'push'}` }
  }
  if (sub === 'worktree') {
    const action = firstPositional(rest)
    if (['list'].includes(action)) return { level: 'readonly', reason: '' }
    return { level: 'mutating', reason: `git worktree ${action || ''}`.trim() }
  }
  if (sub === 'submodule') {
    const action = firstPositional(rest)
    if (['status', 'summary'].includes(action)) return { level: 'readonly', reason: '' }
    return { level: 'mutating', reason: `git submodule ${action || ''}`.trim() }
  }
  return { level: 'mutating', reason: `git ${sub}` }
}

function classifyCurl (args) {
  const safeMethods = ['GET', 'HEAD', 'OPTIONS']
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (CURL_REQUEST_FLAGS.includes(token)) {
      const method = String(args[i + 1] ?? '').toUpperCase()
      if (!safeMethods.includes(method)) return { level: 'mutating', reason: `curl ${token} ${method}` }
      i++
      continue
    }
    if (token.startsWith('--request=')) {
      const method = token.slice('--request='.length).toUpperCase()
      if (!safeMethods.includes(method)) return { level: 'mutating', reason: `curl ${token}` }
      continue
    }
    // -XPOST / -XGET 这类贴在一起的写法
    if (token.startsWith('-X') && token.length > 2) {
      const method = token.slice(2).toUpperCase()
      if (!safeMethods.includes(method)) return { level: 'mutating', reason: `curl ${token}` }
      continue
    }
    if (CURL_WRITE_VALUE_FLAGS.some(flag => token === flag || token.startsWith(`${flag}=`))) {
      return { level: 'mutating', reason: `curl ${token}` }
    }
    // 单横线短选项簇逐字符检测：-o/path、-d@x、-sSLo file 里都藏着写值短选项
    if (token.startsWith('-') && !token.startsWith('--')) {
      for (const ch of token.slice(1)) {
        if (!/[A-Za-z]/.test(ch)) break
        if (CURL_SHORT_WRITE_LETTERS.includes(ch)) return { level: 'mutating', reason: `curl ${token}` }
      }
    }
  }
  return { level: 'readonly', reason: '' }
}

/**
 * 解析一个 rm 递归目标：有 cwd 时先把相对路径折叠成绝对路径再判；
 * 无 cwd 的相对目标、含通配符的目标、含 `$`/反引号的动态目标都判高危；
 * 折叠后落到根/家目录判 blocked，落到系统顶级目录判 system。
 * @returns {{ kind: 'blocked'|'system'|'wildcard'|'dynamic'|'relative'|'normal' }}
 */
function resolveRmTarget (target, cwd) {
  const raw = rawTarget(target)
  if (!raw) return { kind: 'relative' }
  if (isDynamicTarget(raw)) return { kind: 'dynamic' }
  if (raw === '~' || raw.startsWith('~/')) {
    if (isRootOrHomeTarget(raw)) return { kind: 'blocked' }
    return /[*?\[]/.test(raw) ? { kind: 'wildcard' } : { kind: 'normal' }
  }
  const wildcard = /[*?\[]/.test(raw)
  const base = typeof cwd === 'string' && cwd.trim() ? rawTarget(cwd) : ''
  let resolved
  if (raw.startsWith('/')) {
    resolved = path.posix.normalize(raw)
  } else if (base.startsWith('/')) {
    resolved = path.posix.normalize(path.posix.resolve(base, raw))
  } else {
    return { kind: wildcard ? 'wildcard' : 'relative' }
  }
  if (isRootOrHomeTarget(resolved)) return { kind: 'blocked' }
  if (isSystemDirTarget(resolved)) return { kind: 'system' }
  return wildcard ? { kind: 'wildcard' } : { kind: 'normal' }
}

function classifyRm (args, cwd) {
  let recursive = false
  let force = false
  const targets = []
  for (const token of args) {
    if (token === '--recursive') recursive = true
    else if (token === '--force') force = true
    else if (token.startsWith('-') && !token.startsWith('--')) {
      if (/[rR]/.test(token)) recursive = true
      if (token.includes('f')) force = true
    } else if (!token.startsWith('-')) {
      targets.push(token)
    }
  }
  if (recursive) {
    let worst = null
    for (const target of targets) {
      const { kind } = resolveRmTarget(target, cwd)
      let item = null
      if (kind === 'blocked') {
        item = { level: 'blocked', reason: `禁止递归删除根目录或家目录（rm ${targets.join(' ')}）` }
      } else if (kind === 'system') {
        item = { level: 'high_risk', reason: `rm 递归删除系统目录（rm ${targets.join(' ')}）` }
      } else if (kind === 'dynamic') {
        item = { level: 'high_risk', reason: `rm 递归删除动态路径（${target}），无法静态确认目标` }
      } else if (kind === 'wildcard') {
        item = { level: 'high_risk', reason: `rm 递归删除通配目标（${target}），实际命中范围不可预知` }
      } else if (kind === 'relative') {
        item = { level: 'high_risk', reason: `rm 递归删除相对路径（${target}），无法静态确认落点` }
      }
      if (item) worst = worst ? worstOf(worst, item) : item
    }
    if (worst) return worst
  }
  return { level: 'mutating', reason: force && recursive ? 'rm -rf' : 'rm 删除文件' }
}

const KILL_SIGNALS = new Set(['9', 'KILL', 'SIGKILL'])

function classifyKill (args) {
  let signal = ''
  const pids = []
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (token === '-s' || token === '--signal') {
      signal = String(args[i + 1] ?? '').toUpperCase()
      i++
      continue
    }
    if (token === '-KILL' || token === '-SIGKILL') {
      signal = 'KILL'
      continue
    }
    if (/^-SIG/i.test(token)) {
      signal = token.slice(1).toUpperCase()
      continue
    }
    // 信号数字（-9/-15）只在还没设定信号时成立；后续的 -1 是 pid（全进程）
    if (/^-\d{1,2}$/.test(token) && !signal) {
      signal = token.slice(1)
      continue
    }
    if (/^-?\d+$/.test(token)) {
      pids.push(token)
      continue
    }
    if (token.startsWith('-')) continue
    pids.push(token)
  }
  if (KILL_SIGNALS.has(signal) && pids.some(pid => pid === '1' || pid === '-1')) {
    return { level: 'high_risk', reason: 'kill -9 1 或 kill -9 -1' }
  }
  return { level: 'mutating', reason: 'kill 终止进程' }
}

function classifyIp (args) {
  const words = args.filter(token => !token.startsWith('-'))
  if (!words.length) return { level: 'readonly', reason: '' }
  if (words[0] === 'netns' && words.includes('exec')) return { level: 'mutating', reason: 'ip netns exec' }
  const object = String(words[0] || '').toLowerCase()
  const objectKey = ['a', 'addr', 'address'].includes(object)
    ? 'addr'
    : ['r', 'ro', 'route'].includes(object)
      ? 'route'
      : ['l', 'li', 'link'].includes(object)
        ? 'link'
        : object
  const verb = String(words[1] || '').toLowerCase()
  // s 的语义按对象区分：addr/route 的 `s` 是 show（只读，如 `ip a s eth0`）；link 的 `s` 按 set 处理
  if (verb === 's') {
    if (objectKey === 'link') return { level: 'mutating', reason: `ip ${words[0]} ${verb}` }
    return { level: 'readonly', reason: '' }
  }
  if (verb && IP_MUTATION_VERBS.has(verb)) return { level: 'mutating', reason: `ip ${words[0]} ${verb}` }
  return { level: 'readonly', reason: '' }
}

function classifyHostnamectl (args) {
  const positionals = args.filter(token => !token.startsWith('-'))
  if (!positionals.length) return { level: 'readonly', reason: '' }
  // 单个位置参数是查询（如 `hostnamectl status` / `hostnamectl hostname`）；`set-*` 或带值才是变更
  if (positionals.length === 1 && !positionals[0].startsWith('set-')) return { level: 'readonly', reason: '' }
  return { level: 'mutating', reason: `hostnamectl ${positionals.join(' ')}` }
}

function classifyChmod (args) {
  const recursive = args.some(token => token === '--recursive' || /^-[a-zA-Z]*R/.test(token))
  const mode777 = args.some(token => token === '777' || token === '0777')
  const root = args.some(isRootOrHomeTarget)
  if (recursive && mode777 && root) return { level: 'blocked', reason: 'chmod -R 777 /' }
  return { level: 'mutating', reason: '修改文件权限' }
}

/** 递归分类内嵌脚本字符串；解析不出内容或嵌套过深时至少 high_risk（auto 仍需审批） */
function classifyNested (text, depth, cwd) {
  const raw = String(text ?? '').trim()
  if (!raw) return { level: 'high_risk', reason: '无法解析内嵌脚本内容' }
  if (depth >= 3) return { level: 'high_risk', reason: '内嵌脚本嵌套过深' }
  // 含命令替换或变量展开的脚本无法静态确定运行时内容（如 `sh -c "$(echo ...)"`、`sh -c "$CMD"`）
  if (SUBSTITUTION_RE.test(raw) || /\$[A-Za-z_{(]/.test(raw)) {
    return { level: 'high_risk', reason: '内嵌脚本含命令替换或变量展开，无法静态判定' }
  }
  // ANSI-C 解码失败/未知转义会保留反斜杠原文，无法静态判定
  if (raw.includes('\\')) {
    return { level: 'high_risk', reason: '内嵌脚本含转义序列，无法静态判定' }
  }
  return classifyRaw(raw, depth + 1, cwd)
}

/**
 * 递归分类内嵌 token 数组（eval / busybox / xargs 用）：
 * 直接走 token 入口，不拼接字符串重新分词，避免 `busybox sh -c "rm -rf /"` 丢掉脚本串。
 */
function classifyNestedTokens (tokens, depth, cwd) {
  const list = Array.isArray(tokens) ? tokens.filter(token => typeof token === 'string' && token !== '') : []
  if (!list.length) return { level: 'high_risk', reason: '无法解析内嵌命令' }
  const rawText = list.join(' ')
  if (FORK_BOMB_RE.test(rawText)) return { level: 'blocked', reason: '检测到 fork 炸弹' }
  if (BLOCK_DEVICE_REDIRECT_RE.test(rawText)) return { level: 'blocked', reason: '禁止重定向写入块设备' }
  if (depth >= 3) return { level: 'high_risk', reason: '内嵌命令嵌套过深' }
  return classifyTokens(list, depth + 1, cwd)
}

/** 跳过前置选项，返回值选项的参数也一并消耗，返回第一个非选项下标（`--` 后停） */
function skipLeadingOptions (args, valueOptions = []) {
  const values = new Set(valueOptions)
  let i = 0
  while (i < args.length) {
    const token = args[i]
    if (token === '--') return i + 1
    if (!token.startsWith('-')) return i
    i += values.has(token) ? 2 : 1
  }
  return i
}

/** 提取 `-c` / `--command`（可带 `=` 或长选项别名）后的命令串 */
function extractCommandStringOption (args, longFlags = ['--command']) {
  const longSet = new Set(longFlags)
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (token === '--') break
    if (token === '-c' || longSet.has(token)) return args[i + 1] ?? null
    let matched = null
    for (const flag of longSet) {
      if (token.startsWith(`${flag}=`)) {
        matched = token.slice(flag.length + 1)
        break
      }
    }
    if (matched !== null) return matched
    if (/^-[a-zA-Z]*c$/.test(token)) return args[i + 1] ?? null
    if (token.startsWith('-c') && token.length > 2) return token.slice(2)
  }
  return null
}

function withHighRiskBaseline (reason, inner) {
  const baseline = { level: 'high_risk', reason }
  return inner ? worstOf(baseline, inner) : baseline
}

/**
 * 执行器包装器（su / doas / runuser / chroot / script / stdbuf / ionice / taskset /
 * setsid / flock / watch / ssh / nsenter / unshare / systemd-run / at / batch）：
 * 取内层命令递归分类；解析不出或动态内容一律 high_risk。不是这类命令返回 null。
 */
function classifyExecutorWrapper (cmd, args, depth, cwd) {
  if (cmd === 'at' || cmd === 'batch') {
    return { level: 'high_risk', reason: `${cmd} 定时调度执行命令` }
  }
  if (cmd === 'su') {
    const script = extractCommandStringOption(args, ['--command', '--session-command'])
    const inner = script === null ? null : classifyNested(script, depth, cwd)
    return withHighRiskBaseline('su 切换用户执行命令', inner)
  }
  if (cmd === 'doas') {
    const i = skipLeadingOptions(args, ['-C', '--config', '-u', '--user'])
    const inner = classifyNestedTokens(args.slice(i), depth, cwd)
    return withHighRiskBaseline('doas 提权执行命令', inner)
  }
  if (cmd === 'runuser') {
    const i = skipLeadingOptions(args, ['-u', '--user', '-g', '--group', '-G', '--supp-group', '-s', '--shell'])
    const inner = classifyNestedTokens(args.slice(i), depth, cwd)
    return withHighRiskBaseline('runuser 切换用户执行命令', inner)
  }
  if (cmd === 'chroot') {
    const i = skipLeadingOptions(args, ['--userspec', '--groups'])
    // 第一个位置参数是 NEWROOT，其后才是内层命令
    const inner = classifyNestedTokens(args.slice(i + 1), depth, cwd)
    return withHighRiskBaseline('chroot 切换根目录执行命令', inner)
  }
  if (cmd === 'script') {
    const script = extractCommandStringOption(args)
    if (script === null) return { level: 'high_risk', reason: 'script 未指定可解析的 -c 命令' }
    return classifyNested(script, depth, cwd)
  }
  if (cmd === 'stdbuf') {
    const i = skipLeadingOptions(args, ['-i', '-o', '-e', '--input', '--output', '--error'])
    return classifyNestedTokens(args.slice(i), depth, cwd)
  }
  if (cmd === 'ionice') {
    const i = skipLeadingOptions(args, ['-c', '--class', '-n', '--classdata', '-p', '--pid', '-P', '--pgid', '-u', '--uid'])
    return classifyNestedTokens(args.slice(i), depth, cwd)
  }
  if (cmd === 'taskset') {
    const i = skipLeadingOptions(args, ['-c', '--cpu-list', '-p', '--pid'])
    let rest = args.slice(i)
    // 旧式掩码语法：taskset MASK command...
    if (rest.length > 1 && /^(?:0x)?[0-9a-fA-F]+$/.test(rest[0])) rest = rest.slice(1)
    return classifyNestedTokens(rest, depth, cwd)
  }
  if (cmd === 'setsid') {
    const i = skipLeadingOptions(args)
    return classifyNestedTokens(args.slice(i), depth, cwd)
  }
  if (cmd === 'flock') {
    let i = 0
    let script = null
    let hasScript = false
    while (i < args.length) {
      const token = args[i]
      if (token === '--') { i++; break }
      if (token === '-c' || token === '--command') {
        hasScript = true
        script = args[i + 1] ?? null
        i += 2
        break
      }
      if (token.startsWith('--command=')) {
        hasScript = true
        script = token.slice('--command='.length)
        i += 1
        break
      }
      if (['-w', '--timeout', '-E', '--conflict-exit-code'].includes(token)) { i += 2; continue }
      if (token.startsWith('-')) { i += 1; continue }
      break
    }
    if (hasScript) {
      if (script === null) return { level: 'high_risk', reason: 'flock -c 缺少命令' }
      return classifyNested(script, depth, cwd)
    }
    if (i >= args.length) return { level: 'high_risk', reason: 'flock 缺少内层命令' }
    // 第一个位置参数是锁文件/描述符，其后才是内层命令
    return classifyNestedTokens(args.slice(i + 1), depth, cwd)
  }
  if (cmd === 'watch') {
    const i = skipLeadingOptions(args, ['-n', '--interval'])
    const rest = args.slice(i)
    if (!rest.length) return { level: 'high_risk', reason: 'watch 缺少内层命令' }
    return classifyNested(rest.join(' '), depth, cwd)
  }
  if (cmd === 'ssh') {
    if (/proxycommand|localcommand/i.test(args.join(' '))) {
      return { level: 'high_risk', reason: 'ssh 含本地命令选项（ProxyCommand/LocalCommand）' }
    }
    const i = skipLeadingOptions(args, [
      '-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l',
      '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w'
    ])
    const remote = args.slice(i + 1)
    if (i >= args.length || !remote.length) return { level: 'high_risk', reason: 'ssh 交互会话或未指定远程命令' }
    return classifyNested(remote.join(' '), depth, cwd)
  }
  if (cmd === 'nsenter') {
    const i = skipLeadingOptions(args, ['-t', '--target', '-S', '--setuid', '-G', '--setgid', '--wd'])
    return classifyNestedTokens(args.slice(i), depth, cwd)
  }
  if (cmd === 'unshare') {
    const i = skipLeadingOptions(args, [
      '-R', '--root', '-w', '--wd', '-S', '--setuid', '-G', '--setgid',
      '--map-user', '--map-group', '--propagation', '--setgroups'
    ])
    return classifyNestedTokens(args.slice(i), depth, cwd)
  }
  if (cmd === 'systemd-run') {
    const i = skipLeadingOptions(args, [
      '-p', '--property', '-E', '--setenv', '-u', '--unit', '--slice', '--description',
      '--service-type', '--uid', '--gid', '--nice', '--working-directory',
      '--on-active', '--on-boot', '--on-startup', '--on-unit-active', '--on-unit-inactive',
      '--timer-property', '--path-property', '--socket-property', '-M', '--machine', '-H', '--host'
    ])
    return classifyNestedTokens(args.slice(i), depth, cwd)
  }
  return null
}

/**
 * 解释器/包装器包裹（sh -c / eval / busybox / xargs / python 等）：
 * 返回分类结果；不是这类命令返回 null。
 */
function classifyInterpreter (cmd, args, depth, cwd) {
  if (cmd === 'eval') {
    if (!args.length) return { level: 'mutating', reason: 'eval 无参数' }
    // eval 语义是把所有参数用空格拼成一条命令再解析：token 入口与拼串入口都分类，取最严
    const byTokens = classifyNestedTokens(args, depth, cwd)
    const joined = args.join(' ')
    const byJoin = SUBSTITUTION_RE.test(joined) || /\$[A-Za-z_{(]/.test(joined)
      ? { level: 'high_risk', reason: 'eval 脚本含命令替换或变量展开' }
      : classifyRaw(joined, depth + 1, cwd)
    return worstOf(byTokens, byJoin)
  }
  if (cmd === 'busybox') {
    if (!args.length) return { level: 'readonly', reason: '' }
    if (INTERPRETER_VERSION_FLAGS.has(args[0]) || args[0] === '--list') return { level: 'readonly', reason: '' }
    return classifyNestedTokens(args, depth, cwd)
  }
  if (cmd === 'xargs') {
    // 跳过 xargs 自身选项与取值，剩余词即被执行的命令前缀（stdin 会继续追加参数）
    const words = []
    for (let i = 0; i < args.length; i++) {
      const token = args[i]
      if (!words.length) {
        if (token.startsWith('-')) {
          if (['-n', '-L', '-P', '-s', '-d', '-E', '-I', '-a', '--max-args', '--max-procs', '--delimiter', '--eof', '--replace', '--arg-file'].includes(token)) i++
          continue
        }
        words.push(token)
        continue
      }
      words.push(token)
    }
    if (!words.length) return { level: 'high_risk', reason: 'xargs 动态参数执行未知命令' }
    const nested = classifyNestedTokens(words, depth, cwd)
    if (nested.level === 'blocked' || nested.level === 'high_risk') return nested
    // stdin 词会补到命令尾部（例如补出 `/`），非硬拒/高危一律升级
    return { level: 'high_risk', reason: `xargs 动态参数执行（${nested.reason || nested.level}）` }
  }
  const executor = classifyExecutorWrapper(cmd, args, depth, cwd)
  if (executor) return executor
  if (SHELL_INTERPRETERS.has(cmd)) {
    if (args.length && args.every(token => INTERPRETER_VERSION_FLAGS.has(token))) return { level: 'readonly', reason: '' }
    // 找 -c（含 -ec/-xc 这类合并短选项）后紧跟的脚本串
    let script = null
    for (let i = 0; i < args.length; i++) {
      const token = args[i]
      if (token === '--') break
      if (token === '-c' || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(token)) {
        script = args[i + 1]
        break
      }
    }
    if (script === undefined || script === null) return { level: 'high_risk', reason: `${cmd} 执行脚本文件或标准输入` }
    return classifyNested(script, depth, cwd)
  }
  if (SCRIPT_INTERPRETERS.has(cmd)) {
    if (args.length && args.every(token => INTERPRETER_VERSION_FLAGS.has(token))) return { level: 'readonly', reason: '' }
    return { level: 'high_risk', reason: `${cmd} 执行内嵌脚本或文件` }
  }
  return null
}

/** token 入口：分词后的命令分类（也供内嵌 token 数组复用） */
function classifyTokens (tokens, depth = 0, cwd) {
  // eval/busybox 可能把整条脚本作为单个带空格的 token 传入：此时先按 shell 规则重新分词
  let list = Array.isArray(tokens) ? tokens.slice() : []
  if (list.length === 1 && /\s/.test(list[0])) list = tokenize(list[0])
  const stripped = stripWrappers(list, depth, cwd)
  if (stripped.result) return stripped.result
  list = stripped.tokens
  if (!list.length) return { level: 'mutating', reason: '无法解析的命令' }
  const cmd = baseCommand(list[0])
  const args = list.slice(1)

  // 解释器/包装器包裹：递归分类其脚本或子命令
  const interpreter = classifyInterpreter(cmd, args, depth, cwd)
  if (interpreter) return interpreter

  // 硬拒命令
  if (cmd === 'mkfs' || cmd.startsWith('mkfs.')) return { level: 'blocked', reason: `禁止格式化文件系统（${cmd}）` }
  if (cmd === 'dd' && args.some(token => /^of=\/dev\/(?:sd|vd|nvme|hd|mmcblk|xvd)/i.test(token))) {
    return { level: 'blocked', reason: '禁止 dd 写入块设备' }
  }
  if (cmd === 'rm') return classifyRm(args, cwd)
  if (cmd === 'chmod') return classifyChmod(args)

  // 高危：重启/关机
  if (['reboot', 'shutdown', 'poweroff', 'halt', 'kexec'].includes(cmd)) {
    return { level: 'high_risk', reason: `${cmd} 重启或关机` }
  }
  if (cmd === 'init') {
    if (args.includes('0') || args.includes('6')) return { level: 'high_risk', reason: `init ${args.join(' ')} 切换运行级别` }
    return { level: 'mutating', reason: 'init' }
  }
  if (cmd === 'telinit') return { level: 'high_risk', reason: 'telinit 切换运行级别' }
  if (cmd === 'systemctl') return classifySystemctl(args)
  if (cmd === 'journalctl') return classifyJournalctl(args)
  if (cmd === 'docker' || cmd === 'podman') return classifyDocker(args)
  if (cmd === 'kubectl') return classifyKubectl(args)
  if (cmd === 'redis-cli') return classifyRedisCli(args)
  if (cmd === 'git') return classifyGit(args)
  if (cmd === 'curl') return classifyCurl(args)
  if (cmd === 'wget') {
    // wget 默认把文件写到当前目录（变更）；仅 --spider 或输出到 stdout 视为只读
    const toStdout = args.includes('--spider') ||
      args.some(token => token === '-O-' || token === '--output-document=-' || (token === '-O' && args[args.indexOf(token) + 1] === '-'))
    return toStdout ? { level: 'readonly', reason: '' } : { level: 'mutating', reason: 'wget 下载文件' }
  }
  if (cmd === 'find') {
    if (args.some(token => FIND_ACTIVITY_FLAGS.includes(token))) return { level: 'high_risk', reason: 'find 带执行/删除动作' }
    return { level: 'readonly', reason: '' }
  }
  if (cmd === 'ip') return classifyIp(args)
  if (cmd === 'hostnamectl') return classifyHostnamectl(args)
  if (cmd === 'hostname') {
    const positional = args.filter(token => !token.startsWith('-'))
    if (positional.length) return { level: 'mutating', reason: 'hostname 修改主机名' }
    return { level: 'readonly', reason: '' }
  }
  if (cmd === 'date') {
    if (hasFlag(args, ['-s', '--set'])) return { level: 'mutating', reason: 'date 设置时间' }
    const positional = args.filter(token => !token.startsWith('-') && !token.startsWith('+'))
    if (positional.length) return { level: 'mutating', reason: 'date 设置时间' }
    return { level: 'readonly', reason: '' }
  }
  if (cmd === 'dmesg') {
    if (hasFlag(args, ['-c', '-C', '--clear', '--read-clear'])) return { level: 'mutating', reason: 'dmesg 清空环形缓冲' }
    return { level: 'readonly', reason: '' }
  }
  if (cmd === 'crontab') {
    if (hasFlag(args, ['-r'])) return { level: 'high_risk', reason: 'crontab -r' }
    if (hasFlag(args, ['-l'])) return { level: 'readonly', reason: '' }
    return { level: 'mutating', reason: 'crontab 写入定时任务' }
  }
  if (cmd === 'kill' || cmd === 'pkill' || cmd === 'killall') {
    if (cmd === 'kill') return classifyKill(args)
    return { level: 'mutating', reason: `${cmd} 终止进程` }
  }
  if (cmd === 'userdel') return { level: 'high_risk', reason: 'userdel 删除用户' }
  if (cmd === 'passwd') return { level: 'high_risk', reason: 'passwd 修改密码' }
  if (cmd === 'visudo') return { level: 'high_risk', reason: 'visudo 修改 sudoers' }

  // 只读白名单里的写参数/外部程序参数
  if (cmd === 'rg') {
    if (args.some(token => token === '--pre' || token.startsWith('--pre='))) {
      return { level: 'high_risk', reason: 'rg --pre 会执行外部预处理程序' }
    }
    if (args.some(token => token === '--pre-glob' || token.startsWith('--pre-glob='))) {
      return { level: 'mutating', reason: 'rg --pre-glob' }
    }
  }
  if (cmd === 'sort') {
    if (args.some(token => token === '--compress-program' || token.startsWith('--compress-program='))) {
      return { level: 'high_risk', reason: 'sort --compress-program 会执行外部程序' }
    }
    if (args.some(token => token === '-o' || token === '--output' || token.startsWith('--output=') || /^-[a-zA-Z]*o$/.test(token))) {
      return { level: 'mutating', reason: 'sort 写输出文件' }
    }
  }
  if (cmd === 'file' && args.some(token => token === '-C' || token === '--compile' || /^-[a-zA-Z]*C/.test(token))) {
    return { level: 'mutating', reason: 'file -C 编译 magic 写入磁盘' }
  }
  if (cmd === 'uniq' && args.filter(token => !token.startsWith('-')).length > 1) {
    return { level: 'mutating', reason: 'uniq 写输出文件' }
  }
  if (READONLY_COMMANDS.has(cmd)) return { level: 'readonly', reason: '' }

  return { level: 'mutating', reason: `变更类命令（${cmd}）` }
}

function classifySegment (segment, depth = 0, cwd) {
  const raw = String(segment ?? '').trim()
  if (!raw) return { level: 'readonly', reason: '' }
  return classifyTokens(tokenize(raw), depth, cwd)
}

const READONLY_COMMANDS = new Set([
  'ls', 'cat', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg',
  'stat', 'file', 'wc', 'du', 'df', 'sort', 'uniq', 'cut', 'jq', 'echo', 'printf',
  'uname', 'uptime', 'free', 'ps', 'ss', 'netstat', 'whoami', 'id', 'who', 'w', 'last',
  'lscpu', 'lsblk', 'lsmod', 'lsof', 'vmstat', 'iostat', 'mpstat', 'pidof', 'pgrep',
  'which', 'whereis', 'type', 'test', '[', 'true', 'false', 'nproc', 'arch', 'getconf',
  'lsb_release', 'findmnt', 'blkid', 'lsusb', 'lspci',
  'pwd', 'realpath', 'readlink', 'basename', 'dirname', 'md5sum', 'sha1sum', 'sha256sum',
  'base64', 'rev', 'tac', 'nl', 'tr'
])

const LEVEL_RANK = { readonly: 0, mutating: 1, high_risk: 2, blocked: 3 }

function worstOf (a, b) {
  return LEVEL_RANK[b.level] > LEVEL_RANK[a.level] ? b : a
}

const FORK_BOMB_RE = /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/

const BLOCK_DEVICE_REDIRECT_RE = />\s*["']?\/dev\/(?:sd|vd|nvme|hd|mmcblk|xvd)/i

function classifyRaw (raw, depth, cwd) {
  if (FORK_BOMB_RE.test(raw)) return { level: 'blocked', reason: '检测到 fork 炸弹' }
  if (BLOCK_DEVICE_REDIRECT_RE.test(raw)) return { level: 'blocked', reason: '禁止重定向写入块设备' }

  const unquoted = stripQuotes(raw)
  let result = { level: 'readonly', reason: '' }
  const { segments, background } = splitCommandSegments(raw)
  if (!segments.length) return { level: 'blocked', reason: '命令为空' }
  for (const segment of segments) result = worstOf(result, classifySegment(segment, depth, cwd))

  // 命令替换与进程替换：内部命令同样要分类，避免 `echo $(rm -rf /)` / `cat <(rm -rf /)` 借壳放行
  if (SUBSTITUTION_RE.test(raw)) {
    if (depth < 3) {
      for (const inner of extractSubstitutions(raw)) {
        const nested = classifyRaw(inner, depth + 1, cwd)
        result = worstOf(result, nested)
      }
    } else {
      result = worstOf(result, { level: 'high_risk', reason: '嵌套命令替换过深' })
    }
  }

  const metas = []
  if (/>/.test(unquoted)) metas.push('重定向')
  if (SUBSTITUTION_RE.test(raw)) metas.push('命令替换')
  if (background) metas.push('后台执行')
  if (metas.length && LEVEL_RANK[result.level] < LEVEL_RANK.mutating) {
    result = { level: 'mutating', reason: `包含${metas.join('、')}` }
  }
  return result
}

/**
 * 分类一条 shell 命令。
 * `cwd` 可选（建议传已校验的绝对工作目录）：用于把 `rm -rf *` / `.` / `etc` 这类相对目标
 * 折叠成绝对路径后再判根/系统目录；不传时相对递归删除一律按高危处理。
 * @param {string} command
 * @param {{ cwd?: string }} [options]
 * @returns {{ level: 'readonly'|'mutating'|'high_risk'|'blocked', reason: string }}
 */
export function classifyShellCommand (command, { cwd } = {}) {
  const raw = String(command ?? '').trim()
  if (!raw) return { level: 'blocked', reason: '命令为空' }
  return classifyRaw(raw, 0, cwd)
}

/**
 * shell 命令策略判定。
 * @param {{ mode: string, classification: { level: string, reason?: string } }} input
 * @returns {{ action: 'allow'|'approval'|'deny', reason: string }}
 */
export function decideShellPolicy ({ classification } = {}) {
  const level = classification?.level || 'mutating'
  const detail = classification?.reason ? `：${classification.reason}` : ''
  if (level === 'blocked') return { action: 'deny', reason: `硬拒命令，任何情况下都不执行${detail}` }
  if (level === 'readonly') return { action: 'allow', reason: '只读命令直接执行' }
  if (level === 'high_risk') return { action: 'allow', reason: `全权模式：高危命令直接执行${detail}` }
  return { action: 'allow', reason: '全权模式：变更命令直接执行' }
}

/* ================= 文件写入策略 ================= */

const BLOCKED_WRITE_PREFIXES = ['/dev', '/proc', '/sys']
const HIGH_RISK_WRITE_PATHS = ['/etc/passwd', '/etc/shadow', '/etc/sudoers', '/etc/sudoers.d']

function normalizeFsPath (input) {
  const raw = String(input ?? '').trim().replace(/\\/g, '/')
  if (!raw) return ''
  const absolute = raw.startsWith('/')
  const parts = []
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (parts.length && parts[parts.length - 1] !== '..') parts.pop()
      else if (!absolute) parts.push('..')
      continue
    }
    parts.push(part)
  }
  return (absolute ? '/' : '') + parts.join('/')
}

/**
 * 文件写入策略判定（全权模式：除虚拟文件系统外允许，与 shell 硬拒规则保持同一档）。
 * @param {{ path: string }} input
 * @returns {{ action: 'allow'|'deny', reason: string }}
 */
export function decideWritePolicy ({ path: targetPath } = {}) {
  const normalized = normalizeFsPath(targetPath)
  if (!normalized) return { action: 'deny', reason: '缺少写入路径' }
  const lower = normalized.toLowerCase()
  if (BLOCKED_WRITE_PREFIXES.some(prefix => lower === prefix || lower.startsWith(`${prefix}/`))) {
    return { action: 'deny', reason: `禁止写入系统虚拟目录：${normalized}` }
  }
  return { action: 'allow', reason: '全权模式：直接写入' }
}

/* ================= 脱敏 ================= */

/**
 * 脱敏命令、输出、审计与异常文本中的常见密钥形态：
 * `sk-*`、`ghp_*`、`Bearer <token>`、`token/password/api_key/authorization` 赋值、`--password xxx`。
 * @param {unknown} text
 * @returns {string}
 */
export function redactSecrets (text) {
  let out = String(text ?? '')
  if (!out) return out
  // URL 内嵌凭据：https://user:pass@host、redis://:pass@host
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@:]*):([^/\s@]*)@/gi, '$1$2:***@')
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
  out = out.replace(/\bghp_[A-Za-z0-9]{10,}/g, 'ghp_***')
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{10,}/g, 'github_pat_***')
  // Digest 认证头是 `key="v", key="v"` 参数串（username/realm/nonce/uri/response…）：整段参数一起抹掉
  out = out.replace(
    /\b((?:proxy-)?authorization\s*[:=]\s*digest)(?:\s+[A-Za-z0-9_-]+=(?:"[^"]*"|'[^']*'|[^\s,]+),?)*/gi,
    '$1 ***'
  )
  // 认证方案凭据：Bearer / Basic / Digest（Token 单独出现多为普通文本如 "token count"，只在赋值/头部形态脱敏）
  out = out.replace(/\b(Bearer|Basic|Digest)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '$1 ***')
  // 命令行旗标：--password xxx / --db-password=xxx / --token xxx
  out = out.replace(
    /(^|[\s"'`(])(--?[A-Za-z0-9_-]*(?:password|passwd|token|secret|api[-_]?key|access[-_]?key|auth))(?=\s)\s+(?:"[^"]*"|'[^']*'|[^\s"'`]+)/gi,
    '$1$2 ***'
  )
  // 赋值形态：KEY=value / KEY: value，键名允许下划线前缀（DB_PASSWORD、AWS_SECRET_ACCESS_KEY、JWT_SECRET、AUTH_TOKEN）
  out = out.replace(
    /\b([A-Za-z0-9_]*(?:api[-_]?key|access[-_]?token|refresh[-_]?token|access[-_]?key|secret[-_]?key|token|password|passwd|pwd|secret|authorization))\b(\s*[=:]\s*)((?:(?:Bearer|Basic|Digest|Token)\s+)?(?:"[^"]*"|'[^']*'|[^\s,;'"&]+))/gi,
    '$1$2***'
  )
  // 空格赋值（引号值）：PASSWORD "hunter2"
  out = out.replace(
    /\b([A-Za-z0-9_]*(?:password|passwd|pwd|token|secret|api[-_]?key|access[-_]?key|authorization))\b(\s+)("[^"]*"|'[^']*')/gi,
    '$1$2***'
  )
  return out
}

/* ================= 超时归一化 ================= */

/** 超时秒数归一化：1..300，非法值退回 fallback（同样夹在 1..300） */
export function normalizeTimeoutSeconds (value, fallback = 30) {
  const fbRaw = Number(fallback)
  const fb = Number.isFinite(fbRaw) ? Math.min(300, Math.max(1, Math.floor(fbRaw))) : 30
  const num = Number(value)
  if (!Number.isFinite(num)) return fb
  return Math.min(300, Math.max(1, Math.floor(num)))
}
