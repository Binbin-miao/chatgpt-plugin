// manual test: 待集成工单接入 test:* 脚本（B2-I）
/**
 * StickerSendTool（sendSticker）行为测试
 *
 * 覆盖点：
 * 1. 工具名 / 参数枚举与 EmojiTool.emotions 一致
 * 2. 参数校验：缺 emotion / 非白名单情绪返回错误且不发送
 * 3. 空池返回固定提示且不发送
 * 4. 有图时直接 await e.reply(segment.image(path))，返回告知模型不要提及动作的文本
 * 5. 发送异常返回错误文本而不抛出
 *
 * 运行：node --test --test-force-exit test/stickerSendTool.test.mjs
 */
import { test, describe, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

if (!globalThis.logger) {
  globalThis.logger = { info() {}, warn() {}, error() {}, debug() {}, mark() {}, trace() {}, log() {} }
}
globalThis.segment = { image: (file) => ({ type: 'image', file }) }

const { StickerSendTool } = await import('../utils/tools/StickerSendTool.js')
const { EmojiTool } = await import('../utils/tools/EmojiTool.js')
const { addStickerFromFile } = await import('../utils/stickerLibrary.js')

const tempDirs = []
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sticker-tool-test-'))
  tempDirs.push(dir)
  return dir
}

function writeImage(dir, name, content) {
  const filePath = path.join(dir, name)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content)
  return filePath
}

function makeEvent() {
  const replies = []
  const e = {
    reply: async (payload) => {
      replies.push(payload)
      return { message_id: replies.length }
    }
  }
  return { e, replies }
}

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // 临时目录清理失败不影响断言结果
    }
  }
})

describe('StickerSendTool', () => {
  test('工具元信息：名称、枚举与 EmojiTool.emotions 一致', () => {
    const tool = new StickerSendTool()
    assert.equal(tool.name, 'sendSticker')
    assert.deepEqual(tool.parameters.properties.emotion.enum, EmojiTool.emotions)
    assert.deepEqual(tool.parameters.required, ['emotion'])
    const schema = tool.function()
    assert.equal(schema.name, 'sendSticker')
    assert.equal(typeof schema.description, 'string')
    assert.equal(schema.parameters.type, 'object')
  })

  test('缺少 emotion 返回错误且不发送', async () => {
    const tool = new StickerSendTool()
    const { e, replies } = makeEvent()
    const result = await tool.func({}, e)
    assert.equal(result, 'Invalid parameter: emotion is required')
    assert.equal(replies.length, 0)
  })

  test('非白名单情绪返回错误且不发送', async () => {
    const tool = new StickerSendTool()
    const { e, replies } = makeEvent()
    const result = await tool.func({ emotion: 'not-valid' }, e)
    assert.match(result, /^Unsupported emotion: "not-valid"/)
    assert.equal(replies.length, 0)
  })

  test('表情池为空返回固定提示且不发送', async () => {
    const baseDir = path.join(makeTempDir(), 'pool')
    const tool = new StickerSendTool({ baseDir })
    const { e, replies } = makeEvent()
    const result = await tool.func({ emotion: 'happy' }, e)
    assert.equal(result, '当前表情池没有可用表情图')
    assert.equal(replies.length, 0)
  })

  test('按情绪取图并直接 await 发送', async () => {
    const dir = makeTempDir()
    const baseDir = path.join(dir, 'pool')
    const src = writeImage(dir, 'src/pic.png', Buffer.from('tool-sticker'))
    const added = await addStickerFromFile(src, 'happy', { baseDir })
    assert.equal(added.added, true)

    const tool = new StickerSendTool({ baseDir })
    const { e, replies } = makeEvent()
    const result = await tool.func({ emotion: 'happy' }, e)

    assert.equal(replies.length, 1)
    assert.equal(replies[0].type, 'image')
    assert.equal(replies[0].file, added.path)
    assert.match(result, /Do NOT mention this sticker action/)
  })

  test('其他情绪为空时回退到非空情绪目录', async () => {
    const dir = makeTempDir()
    const baseDir = path.join(dir, 'pool')
    const src = writeImage(dir, 'src/pic.png', Buffer.from('tool-fallback'))
    const added = await addStickerFromFile(src, 'sad', { baseDir })

    const tool = new StickerSendTool({ baseDir })
    const { e, replies } = makeEvent()
    await tool.func({ emotion: 'happy' }, e)
    assert.equal(replies.length, 1)
    assert.equal(replies[0].file, added.path)
  })

  test('发送异常返回错误文本而不抛出', async () => {
    const dir = makeTempDir()
    const baseDir = path.join(dir, 'pool')
    const src = writeImage(dir, 'src/pic.png', Buffer.from('tool-reply-fail'))
    await addStickerFromFile(src, 'happy', { baseDir })

    const tool = new StickerSendTool({ baseDir })
    const e = { reply: async () => { throw new Error('network down') } }
    const result = await tool.func({ emotion: 'happy' }, e)
    assert.equal(result, 'Failed to send sticker: network down')
  })
})
