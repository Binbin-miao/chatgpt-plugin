import { AbstractTool } from './tools/AbstractTool.js'

/**
 * G10：工具清单按需激活——分组表 + 会话级激活状态（纯内存，带上限与 TTL）。
 *
 * 资源消耗（spec 第 3 节 R1/R5/R6/R7）：
 * - 状态只在内存 `Map`：键上限 500 条（`TOOL_ACTIVATION_MAX_SESSIONS`），TTL 30 分钟
 *   （`TOOL_ACTIVATION_TTL_MS`），每次读写顺带清理过期项，**不建任何定时器**；
 * - 每条里最多 `TOOL_GROUPS.length` 个组名，最坏内存 ≈ 500 × 0.3 KB ≈ 150 KB（远低于 2 MB）；
 * - 不联网、不落盘，纯字符串判定；只在 `collectTools` 与 `tool_activate` 里被调用。
 *
 * 模块本身不 import 任何 Yunzai 运行时（只依赖 AbstractTool 的纯类），单测可直接加载。
 */

/** 工具组顺序即 `systemAddition` 里目录的书写顺序，必须固定：稳定段逐字节不变才吃得下缓存前缀 */
export const TOOL_GROUPS = Object.freeze(['memory', 'group', 'media', 'sandbox', 'ops', 'other'])

/**
 * 常驻组：`'on'` 模式下也不做按需激活。
 * - `memory` 是核心能力（记忆召回/画像），每轮都该可用；
 * - `ops` 已经由「总开关 + 仅主人 + 场景」三重条件拦住，再叠一层激活只会让主人侧能力被静默关掉。
 */
export const ALWAYS_ON_GROUPS = Object.freeze(['memory', 'ops'])

/** 可激活组的说明（静态字面量，进稳定段） */
export const GROUP_LABELS = Object.freeze({
  group: '群内互动（@ 他人、戳一戳、表情回应、给指定会话发消息、群公告）',
  media: '媒体（绘图、头像、表情、转发查看、语音、识图结果）',
  sandbox: '代码沙箱（JS / 本地 / 远程 / Vercel）',
  other: '其他扩展（导图、定时任务、公式渲染、HTML、指令地图、AnythingLLM）'
})

/**
 * 工具类名 → 组名。`optionalTools` 里的每个类都应显式登记；漏登记的按 `other` 处理，
 * 这样新增工具默认不会被静默藏起来（`other` 可激活）。
 */
const GROUP_OF_TOOL = Object.freeze({
  MemoryTool: 'memory',
  UserProfileTool: 'memory',
  SendMessageToSpecificGroupOrUserTool: 'group',
  AtOtherUserTool: 'group',
  SendGroupPokeTool: 'group',
  GetGroupNoticeTool: 'group',
  EmojiLikeTool: 'group',
  SendAvatarTool: 'media',
  DrawImageTool: 'media',
  GetPixivApiLoliconTool: 'media',
  EmojiTool: 'media',
  RecognitionResultsByGeminiTool: 'media',
  ViewForwardMsgTool: 'media',
  TTSAudioTool: 'media',
  SandboxJSTool: 'sandbox',
  LocalSandboxTool: 'sandbox',
  RemoteSandboxTool: 'sandbox',
  VercelSandboxTool: 'sandbox',
  WorkAgentTool: 'ops',
  GenerateMarkmapTool: 'other',
  ScheduleTaskTool: 'other',
  GenerateMathRenderTool: 'other',
  GenerateHtmlTool: 'other',
  GenerateGraphCalculatorTool: 'other',
  AnythingLLMQueryTool: 'other',
  AnythingLLMWorkspaceTool: 'other',
  CommandLookupTool: 'other',
  CommandRunTool: 'other'
})

export function groupOfTool(toolName) {
  return GROUP_OF_TOOL[toolName] || 'other'
}

export function isAlwaysOnTool(toolName) {
  return ALWAYS_ON_GROUPS.includes(groupOfTool(toolName))
}

export function isActivatableGroup(group) {
  return TOOL_GROUPS.includes(group) && !ALWAYS_ON_GROUPS.includes(group)
}

/**
 * 当前条件下可激活的组名（顺序固定 = `TOOL_GROUPS` 顺序）。
 *
 * @param {string[]} availableToolNames 本轮条件为 true 的可选工具类名
 * @returns {string[]}
 */
export function catalogOf(availableToolNames) {
  const groups = new Set()
  for (const name of Array.isArray(availableToolNames) ? availableToolNames : []) {
    const group = groupOfTool(String(name || ''))
    if (isActivatableGroup(group)) groups.add(group)
  }
  return TOOL_GROUPS.filter(group => groups.has(group))
}

/** 会话级激活键：按「机器人 + 群（或私聊用户）」隔离，不同群互不影响 */
export function toolActivationKey(e) {
  const bot = String(e?.self_id || e?.bot?.uin || '')
  const session = e?.group_id
    ? `g${e.group_id}`
    : `u${e?.user_id ?? e?.sender?.user_id ?? ''}`
  return `${bot}:${session}`
}

export const TOOL_ACTIVATION_MAX_SESSIONS = 500
export const TOOL_ACTIVATION_TTL_MS = 30 * 60 * 1000

/**
 * 激活状态表：`Map<会话键, { groups: Set<组名>, at: 最近访问时刻 }>`。
 *
 * 上限与淘汰规则：
 * - TTL：`at` 距今满 `ttlMs` 即删（读、写时顺手扫一遍，无定时器）；
 * - 条目上限：超 `limit` 时从 Map 插入序头部淘汰最久未访问的会话（读命中与写回都会重新插入到队尾即 LRU）。
 * 组名只接受 `TOOL_GROUPS` 里的可激活组，`Set` 大小天然有界（≤ 4）。
 */
export class ToolActivationStore {
  constructor({ limit = TOOL_ACTIVATION_MAX_SESSIONS, ttlMs = TOOL_ACTIVATION_TTL_MS } = {}) {
    this.limit = limit
    this.ttlMs = ttlMs
    this.sessions = new Map()
  }

  /** 清掉过期条目并压到上限之内；`now` 由调用方注入，方便单测 */
  prune(now = Date.now()) {
    for (const [key, entry] of this.sessions) {
      if (now - entry.at >= this.ttlMs) this.sessions.delete(key)
    }
    while (this.sessions.size > this.limit) {
      const oldest = this.sessions.keys().next().value
      if (oldest === undefined) break
      this.sessions.delete(oldest)
    }
  }

  /**
   * 该会话已激活的组名（按 `TOOL_GROUPS` 顺序）。
   * 读也续期并移到队尾：活跃会话不会因为「只读不写」被淘汰，也不会因为只读而被当成最久未访问。
   */
  active(key, now = Date.now()) {
    this.prune(now)
    const entry = this.sessions.get(key)
    if (!entry) return []
    entry.at = now
    // 重新插入到队尾，保证上限淘汰严格按最近访问顺序
    this.sessions.delete(key)
    this.sessions.set(key, entry)
    return TOOL_GROUPS.filter(group => entry.groups.has(group))
  }

  /**
   * 激活一个组。组名未知 / 属于常驻组 / 越界入参一律拒绝，不抛错。
   *
   * @returns {{ ok: boolean, group: string }}
   */
  activate(key, group, now = Date.now()) {
    const name = typeof group === 'string' ? group.trim().toLowerCase() : ''
    if (!isActivatableGroup(name)) return { ok: false, group: name }
    this.prune(now)
    let entry = this.sessions.get(key)
    if (entry) this.sessions.delete(key)
    else entry = { groups: new Set(), at: now }
    entry.at = now
    entry.groups.add(name)
    this.sessions.set(key, entry)
    this.prune(now)
    return { ok: true, group: name }
  }

  clear() {
    this.sessions.clear()
  }
}

/** 进程级唯一实例：`collectTools` 与 `tool_activate` 共用 */
export const toolActivation = new ToolActivationStore()

/** 仅测试用：清空激活状态，避免用例之间互相污染 */
export function clearToolActivation() {
  toolActivation.clear()
}

/**
 * 让模型按需解锁可选工具的内置工具（只有 `toolActivationMode === 'on'` 时才注册）。
 *
 * 只记组名，不直接改本轮清单：本轮 tools 已经发出去了，新组从**下一轮** collectTools 起生效。
 * 参数与返回都限长、限枚举，避免模型用任意字符串把状态表撑大。
 */
export class ToolActivateTool extends AbstractTool {
  name = 'tool_activate'

  description = `按需激活一组可选工具。默认只挂常驻工具，其余工具按组解锁：调用后从下一轮请求起生效，本轮清单不变。可激活组：${Object.entries(GROUP_LABELS).map(([group, label]) => `${group}（${label}）`).join('、')}。同一会话内激活后一直有效。注意：若当前任务需要立即使用该组工具，本轮无法变更清单，请直接如实告诉主人「已开启，下一轮可用」，不要声称已经开始执行。`

  parameters = {
    properties: {
      group: {
        type: 'string',
        description: '要激活的工具组名，只能是 group / media / sandbox / other 之一。'
      }
    },
    required: ['group']
  }

  func = async function (opts = {}, e) {
    const key = toolActivationKey(e)
    const result = toolActivation.activate(key, opts?.group)
    if (!result.ok) {
      const available = Object.keys(GROUP_LABELS).join(' / ')
      return `未激活：没有名为「${String(opts?.group ?? '').slice(0, 20)}」的可激活工具组。可激活组：${available}。`
    }
    return `已激活工具组 ${result.group}。注意：本轮请求的工具清单已固定，本轮无法调用该组工具，也无法在本轮继续执行依赖它的任务；请如实告诉主人「已开启，下一轮可用」，不要声称正在执行或稍后自动执行。下一轮请求起可用；对当前会话条件下不满足开关的工具无效。`
  }
}
