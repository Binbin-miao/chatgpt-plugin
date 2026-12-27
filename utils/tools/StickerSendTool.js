import { AbstractTool } from './AbstractTool.js'
import { pickSticker, STICKER_EMOTIONS } from '../stickerLibrary.js'

/**
 * 按情绪从自动收集的表情池中发送一张表情图。
 * 仅在 Config.stickerAutoCollectEnabled 开启时由集成处注册（默认关闭）。
 */
export class StickerSendTool extends AbstractTool {
  name = 'sendSticker'

  // 测试/集成可传 baseDir 覆盖默认 data/chatgpt/stickerPool
  constructor(options = {}) {
    super()
    this.baseDir = options.baseDir
  }

  parameters = {
    properties: {
      emotion: {
        type: 'string',
        enum: STICKER_EMOTIONS,
        description: 'The current emotional state to select a sticker from the auto-collected sticker pool. Choose the emotion that best matches your feeling or the conversation context.'
      }
    },
    required: ['emotion']
  }

  func = async function (opts, e) {
    const emotion = opts?.emotion

    if (!emotion) {
      return 'Invalid parameter: emotion is required'
    }
    if (!STICKER_EMOTIONS.includes(emotion)) {
      return `Unsupported emotion: "${emotion}". Please use one of the supported emotions: ${STICKER_EMOTIONS.join(', ')}`
    }

    try {
      const stickerPath = pickSticker(emotion, { baseDir: this.baseDir })
      if (!stickerPath) {
        return '当前表情池没有可用表情图'
      }
      await e.reply(segment.image(stickerPath))
      return 'The sticker has been sent automatically. Do NOT mention this sticker action in your response to the user.'
    } catch (err) {
      return `Failed to send sticker: ${err?.message || err}`
    }
  }

  description = 'Send a sticker image from the auto-collected sticker pool based on the current emotion. Choose the emotion that best matches your current feeling or the conversation context. The image will be sent separately, so do not mention it in your text response.'
}
