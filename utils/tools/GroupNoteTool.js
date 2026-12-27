import { AbstractTool } from './AbstractTool.js'
import { resolveGroupToolContext } from './groupAdminToolContext.js'
import {
  NOTES_MAX_PER_GROUP,
  addNote,
  updateNote,
  deleteNote,
  normalizeNoteText,
  loadGroupNotes,
  saveGroupNotes,
  formatGroupNotesBlock,
} from '../groupNotes.js'

const SUPPORTED_ACTIONS = ['add', 'update', 'delete', 'list']
const ACTION_LABELS = { add: '添加', update: '更新', delete: '删除' }
const LIST_MAX_CHARS = 1300

/** Redis 键值适配器：满足 groupNotes 需要的 { get, set, expire }；未注入且无全局 redis 时返回 undefined */
function redisNotesStore() {
  const client = globalThis.redis
  if (!client || typeof client.get !== 'function' || typeof client.set !== 'function') return undefined
  return {
    get: key => client.get(key),
    set: (key, value) => client.set(key, value),
    expire: typeof client.expire === 'function' ? (key, seconds) => client.expire(key, seconds) : undefined,
  }
}

/**
 * G12 群观察笔记工具（仅在 `groupNotesEnabled` 开启时由集成处注册；默认不注册）
 *
 * 只操作当前群的笔记（≤10 条、每条 ≤200 字），读→改→写走 groupNotes 纯函数 + 有 TTL 的 store；
 * `options.store` 可注入 `{ get, set, expire }`（测试用），省略时按 `globalThis.redis` 惰性构造。
 */
export class GroupNoteTool extends AbstractTool {
  name = 'groupNotes'

  constructor(options = {}) {
    super()
    this.store = options?.store
  }

  parameters = {
    properties: {
      action: {
        type: 'string',
        enum: SUPPORTED_ACTIONS,
        description: '要执行的操作：add 添加一条群观察笔记；update 按 id 修改；delete 按 id 删除；list 查看当前群的全部笔记'
      },
      text: {
        type: 'string',
        description: 'add / update 时的笔记正文（≤200 字），只记录本群长期观察'
      },
      id: {
        type: 'string',
        description: 'update / delete 要定位的笔记 id（list 结果里方括号中的短 id）'
      }
    },
    required: ['action']
  }

  description = '管理当前群聊的群观察笔记：记录、修改、删除或查看机器人对本群的长期观察（最多 10 条、每条 ≤200 字，仅本群可见）。只能操作当前正在对话的这个群，仅用于记录本群长期观察，不是面向群成员的公告。'

  func = async function (opts, e) {
    const { error } = resolveGroupToolContext(e)
    if (error) return error
    const groupId = String(e.group_id)
    const action = String(opts?.action ?? '').trim()
    if (!SUPPORTED_ACTIONS.includes(action)) {
      return `Error: 不支持的 action：${action || '(空)'}，只支持 add/update/delete/list。`
    }

    try {
      const store = this.store || redisNotesStore()
      const notes = await loadGroupNotes(store, groupId)

      if (action === 'list') {
        if (notes.length === 0) return '当前群还没有群观察笔记。'
        return formatGroupNotesBlock(notes, { maxChars: LIST_MAX_CHARS }) || '当前群还没有群观察笔记。'
      }

      if (action === 'add') {
        const normalized = normalizeNoteText(String(opts?.text ?? ''))
        if (!normalized) return 'Error: 缺少有效的 text，无法添加群观察笔记。'
        if (notes.some(note => note.text === normalized)) return '该笔记已存在，未重复添加。'
        const next = addNote(notes, normalized, { now: Date.now() })
        const saved = await saveGroupNotes(store, groupId, next)
        if (!saved) return 'Error: 群观察笔记保存失败。'
        return `已记录群观察笔记（当前 ${saved.length}/${NOTES_MAX_PER_GROUP} 条）。`
      }

      const id = String(opts?.id ?? '').trim()
      if (!id) return `Error: 缺少 id，无法${ACTION_LABELS[action]}群观察笔记（可从 list 结果的 [id] 获取）。`
      const existing = notes.find(note => note.id === id)
      if (!existing) return `Error: 未找到 id 为 ${id} 的群观察笔记。`

      if (action === 'update') {
        const normalized = normalizeNoteText(String(opts?.text ?? ''))
        if (!normalized) return 'Error: 缺少有效的 text，无法更新群观察笔记。'
        if (normalized === existing.text) return '笔记内容未变化。'
        const next = updateNote(notes, id, normalized, { now: Date.now() })
        if (next.some(note => note.id === id && note.text !== normalized)) {
          return '未更新：新内容与已有笔记重复。'
        }
        const saved = await saveGroupNotes(store, groupId, next)
        if (!saved) return 'Error: 群观察笔记保存失败。'
        return `已更新群观察笔记 [${id}]。`
      }

      // delete
      const next = deleteNote(notes, id)
      const saved = await saveGroupNotes(store, groupId, next)
      if (!saved) return 'Error: 群观察笔记保存失败。'
      return `已删除群观察笔记 [${id}]（剩余 ${saved.length} 条）。`
    } catch (err) {
      return `Error: 群观察笔记操作失败：${err?.message ? String(err.message) : '未知错误'}`
    }
  }
}
