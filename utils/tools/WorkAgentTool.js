/**
 * 主模型唯一可见的工作代理入口工具。
 *
 * 主 bot 只负责把主人的需求转交给工作代理（runWorkAgent），再把结果转述给主人；
 * 真正的 shell/文件/网页/办公工具只在工作代理内部使用，不暴露给主模型。
 */

import { AbstractTool } from './AbstractTool.js'
import { runWorkAgent } from '../workAgent/workAgent.js'

export class WorkAgentTool extends AbstractTool {
  name = 'work_agent'

  parameters = {
    type: 'object',
    properties: {
      task: {
        type: 'string',
        description: '主人的完整需求原文：要做什么、涉及的文件/目录/服务、期望产出（例如生成的文档格式、发送的文件等）。尽量保留主人原话中的关键细节。'
      }
    },
    required: ['task']
  }

  description = '把主人交代的实际任务交给「工作代理」执行：可运行服务器命令、读写文件、写代码/脚本、联网搜索与抓取网页、读写与生成办公文档（docx/xlsx 等），并可把生成的文件发到当前对话。当主人明确提出要你做实际事情（运维、改配置、查资料、做表格/文档、写脚本、处理文件等）时调用；普通聊天不要调用。传入完整需求，工具会返回工作代理的最终结果，直接转述给主人即可，不要编造执行结果。'

  func = async function (opts, e) {
    const task = String(opts?.task ?? opts?.request ?? '').trim()
    const result = await runWorkAgent({ request: task, e })
    return JSON.stringify({
      ok: result.ok === true,
      reply: String(result.reply ?? ''),
      steps: result.steps ?? 0,
      reachedMaxSteps: result.reachedMaxSteps === true
    })
  }
}
