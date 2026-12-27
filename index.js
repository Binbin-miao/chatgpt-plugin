import fs from 'node:fs'
import plugin from '../../lib/plugins/plugin.js'
import { Config } from './utils/config.js'
import { createServer, runServer } from './server/index.js'

logger.info('**************************************')
logger.info('chatgpt-plugin加载中')

if (!global.segment) {
  try {
    global.segment = (await import('@icqqjs/icqq')).segment
  } catch (err) {
    try {
      global.segment = (await import('icqq')).segment
    } catch (err) {
      global.segment = (await import('oicq')).segment
    }
  }
}

const files = fs.readdirSync('./plugins/chatgpt-plugin/apps').filter(file => file.endsWith('.js'))

let ret = []

files.forEach((file) => {
  ret.push(import(`./apps/${file}`))
})

ret = await Promise.allSettled(ret)

let apps = {}
for (let i in files) {
  let name = files[i].replace('.js', '')
  if (ret[i].status !== 'fulfilled') {
    logger.error(`载入插件错误：${logger.red(name)}`)
    logger.error(ret[i].reason)
    continue
  }
  // 一个 app 文件可能同时导出插件类与可单测的辅助函数（如 apps/chat.js 的
  // isFirstPersonCall/buildQueuedEvent）。Yunzai loader 只会把这里的值当插件类 new，
  // 所以必须挑出 plugin 子类：按导出名取第一个会取到辅助函数，导致整个聊天主类不注册。
  const mod = ret[i].value
  const pluginClass = Object.values(mod).find(
    value => typeof value === 'function' && value.prototype instanceof plugin
  )
  apps[name] = pluginClass || mod[Object.keys(mod)[0]]
}
import McpManager from './utils/mcp.js'
import { resumePendingRawTail } from './utils/memory/autoMigrate.js'

global.chatgpt = {

}

// 启动通用 MCP 协议客户端
if (Config.enableMcp) {
  try {
    await McpManager.init()
  } catch (err) {
    logger.error(`[Chatgpt][mcp] 初始化失败: ${err.message}`)
  }
}

// 上次切文件后端时尾窗没补完（进程被杀 / 补迁失败）：启动后补一遍。
// 放 setImmediate 里不阻塞加载；补齐前 file 模式照常能读，只是少最后几十条。
if (Config.memoryStorage === 'file' && Config.memoryStorageTailPendingAt) {
  setImmediate(() => {
    resumePendingRawTail().catch(err => logger.warn?.(`[Chatgpt][memory] 补尾窗失败: ${err?.message || err}`))
  })
}

// 启动服务器
if (Config.enableToolbox) {
  logger.info('开启工具箱配置项，工具箱启动中')
  await createServer()
  await runServer()
  logger.info('工具箱启动成功')
} else {
  logger.info('提示：当前配置未开启chatgpt工具箱，可通过锅巴或`#chatgpt开启工具箱`指令开启')
}
logger.info('chatgpt-plugin加载成功')
logger.info(`当前版本${Config.version}`)
logger.info('仓库地址 https://github.com/misaka20002/chatgpt-plugin')
// logger.info('文档地址 https://www.yunzai.chat')
logger.info('插件群号 1022982073')
logger.info('**************************************')

export { apps }
