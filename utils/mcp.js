import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Config } from './config.js'
import { McpTool } from './tools/McpTool.js'
import { buildMcpTransportOptions } from './mcpHeaders.js'
import { filterMcpToolsByListRules, pickLoadableMcpTools } from './mcpToolFilter.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, '..');

/** 连接断开类错误：只有这些才值得重连一次；工具业务错误（参数非法等）不重连 */
export function isMcpConnectionError (err) {
  if (!err) return false
  const code = String(err.code || '').toUpperCase()
  if (['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) return true
  const message = String(err.message || err || '')
  return /connection closed|not connected|disconnected|socket|fetch failed|transport|broken pipe|连接已关闭|未连接/i.test(message)
}

class McpManager {
  clients = new Map()       // serverName -> Client instance
  transports = new Map()    // serverName -> Transport instance
  serverConfigs = new Map() // serverName -> 原始配置，断线重连时复用
  reconnecting = new Map()  // serverName -> 进行中的重连 Promise（并发调用合并）
  tools = []                // Array of McpTool instances
  initialized = false

  /**
   * 按配置创建一条新连接（不拉工具列表、不写 maps）。
   * 供 init 首次连接与 reconnect 复用，保证两条路径的传输参数完全一致。
   */
  async createConnection (name, serverConfig) {
    const client = new Client(
      { name: 'chatgpt-plugin-mcp-client', version: Config.version || '1.0.0' },
      { capabilities: {} }
    )

    let transport
    const configuredType = typeof serverConfig.type === 'string' ? serverConfig.type.toLowerCase() : ''
    const transportType = configuredType || (serverConfig.url ? 'sse' : (serverConfig.command ? 'stdio' : ''))

    if (!['stdio', 'http', 'sse'].includes(transportType)) {
      throw new Error(`配置类型无效: ${serverConfig.type}`)
    }

    if (transportType === 'http') {
      if (!serverConfig.url) throw new Error('Streamable HTTP 配置无效，必须包含 url')
      logger.info(`[Chatgpt][mcp] 服务器 [${name}] 使用 Streamable HTTP 协议，连接地址: ${serverConfig.url}`)
      // headers 鉴权（如 Bearer token）：未配置时为 undefined，与省略该参数等价，行为不变
      const transportOptions = buildMcpTransportOptions(serverConfig.headers)
      if (transportOptions) {
        // 键名入日志便于排障（区分没读到 headers 还是凭证不对）；值可能含密钥，不打印
        logger.info(`[Chatgpt][mcp] 服务器 [${name}] 已配置自定义请求头: ${Object.keys(transportOptions.requestInit.headers).join(', ')}`)
      }
      transport = new StreamableHTTPClientTransport(new URL(serverConfig.url), transportOptions)
    } else if (transportType === 'sse') {
      if (!serverConfig.url) throw new Error('SSE 配置无效，必须包含 url')
      logger.info(`[Chatgpt][mcp] 服务器 [${name}] 使用 SSE 协议，连接地址: ${serverConfig.url}`)
      const transportOptions = buildMcpTransportOptions(serverConfig.headers)
      if (transportOptions) {
        logger.info(`[Chatgpt][mcp] 服务器 [${name}] 已配置自定义请求头: ${Object.keys(transportOptions.requestInit.headers).join(', ')}`)
      }
      transport = new SSEClientTransport(new URL(serverConfig.url), transportOptions)
    } else if (transportType === 'stdio') {
      if (!serverConfig.command) throw new Error('Stdio 配置无效，必须包含 command')
      // 兼容 Windows 和 Ubuntu：在 Linux (非 win32) 平台下，将 'python' 自动映射为 'python3'
      let execCommand = serverConfig.command
      if (execCommand === 'python' && process.platform !== 'win32') {
        execCommand = 'python3'
      }

      // 路径兼容处理：自动将 args 中的相对路径（以 ./ 或 ../ 开头，或者相对路径）解析为基于插件根目录的绝对路径
      const resolvedArgs = (serverConfig.args || []).map(arg => {
        if (typeof arg === 'string') {
          if (arg.startsWith('./') || arg.startsWith('../') || (!path.isAbsolute(arg) && (arg.endsWith('.py') || arg.endsWith('.js') || arg.includes('/') || arg.includes('\\')))) {
            return path.resolve(pluginRoot, arg)
          }
        }
        return arg
      })

      // Stdio 本地子进程模式
      logger.info(`[Chatgpt][mcp] 服务器 [${name}] 使用 Stdio 协议，执行命令: ${execCommand}，参数: ${JSON.stringify(resolvedArgs)}`)
      transport = new StdioClientTransport({
        command: execCommand,
        args: resolvedArgs,
        env: {
          ...process.env,
          ...(serverConfig.env || {})
        }
      })
    }

    await client.connect(transport)
    return { client, transport }
  }

  /** 传给 McpTool 的轻量门面：调用时按 serverName 走 manager.callTool，断线重连后自动用新 client */
  createToolClient (name) {
    const manager = this
    return {
      callTool: request => manager.callTool(name, request)
    }
  }

  async init() {
    if (!Config.enableMcp) {
      return
    }
    if (this.initialized) {
      return
    }

    logger.info('[Chatgpt][mcp] 正在初始化通用 MCP 客户端管理器...')

    let servers = {}
    try {
      const parsed = JSON.parse(Config.mcpServers || '{}')
      if (parsed && typeof parsed === 'object') {
        if (parsed.mcpServers && typeof parsed.mcpServers === 'object') {
          servers = parsed.mcpServers
        } else {
          servers = parsed
        }
      }
    } catch (e) {
      logger.error(`[Chatgpt][mcp] 解析 mcpServers 配置文件 JSON 失败: ${e.message}。请检查锅巴面板中的配置格式。`)
      return
    }

    // 工具名 → 已加载该工具的 server 名：同名冲突时先连接者保留原名，后连接者拒载
    const loadedToolOwners = new Map()

    for (const [name, serverConfig] of Object.entries(servers)) {
      if (!serverConfig || typeof serverConfig !== 'object') {
        continue
      }

      // 支持在单条 MCP 配置中写 "enabled": false 随时单独关闭
      if (serverConfig.enabled === false) {
        logger.info(`[Chatgpt][mcp] 服务器 [${name}] 已被配置单独关闭，跳过启动`)
        continue
      }

      // 先记配置：首次连接成功后再断线，reconnect 需要用它按原参数重连
      this.serverConfigs.set(name, serverConfig)
      logger.info(`[Chatgpt][mcp] 正在连接 MCP 服务器 [${name}]...`)
      try {
        const { client, transport } = await this.createConnection(name, serverConfig)
        this.clients.set(name, client)
        this.transports.set(name, transport)

        // 连接成功后拉取工具列表
        const toolsResult = await client.listTools()
        let loadedCount = 0
        if (toolsResult && Array.isArray(toolsResult.tools)) {
          // 先按条目 include/exclude 裁剪工具面，再做同名冲突检测：
          // 被裁掉的工具不参与冲突判定，裁剪正是主人绕开冲突的手段
          const filteredTools = filterMcpToolsByListRules(toolsResult.tools, serverConfig.include, serverConfig.exclude)
          const { loadable, conflicts } = pickLoadableMcpTools(filteredTools, loadedToolOwners)
          for (const conflict of conflicts) {
            logger.warn(`[Chatgpt][mcp] 服务器 [${name}] 的工具 [${conflict.name}] 与已加载的服务器 [${conflict.existingServer}] 的同名工具冲突，拒绝加载该工具；可用条目的 include/exclude 裁剪工具面绕开`)
          }
          const toolClient = this.createToolClient(name)
          for (const t of loadable) {
            const mcpTool = new McpTool(name, toolClient, t)
            this.tools.push(mcpTool)
            loadedToolOwners.set(t.name, name)
            loadedCount++
          }
          const skippedCount = toolsResult.tools.length - loadedCount
          if (skippedCount > 0) {
            logger.info(`[Chatgpt][mcp] 服务器 [${name}] 按配置过滤或同名冲突拒载，跳过 ${skippedCount} 个工具`)
          }
        }

        logger.info(`[Chatgpt][mcp] 服务器 [${name}] 连接成功！加载了 ${loadedCount} 个工具。`)
      } catch (err) {
        logger.error(`[Chatgpt][mcp] 服务器 [${name}] 初始化连接失败: ${err.message}`)
      }
    }

    this.initialized = true
    logger.info(`[Chatgpt][mcp] 通用 MCP 客户端管理器初始化完成，共成功加载了 ${this.tools.length} 个 MCP 工具！`)
  }

  /**
   * 工具调用入口：连接已断时懒重连一次再重试；重连失败抛出原始错误。
   * 重连只对连接类错误触发，工具业务错误原样上抛（McpTool.func 会转成错误字符串）。
   */
  async callTool (serverName, request) {
    const client = this.clients.get(serverName)
    if (!client) {
      const fresh = await this.reconnect(serverName)
      if (!fresh) throw new Error(`MCP 服务器 [${serverName}] 未连接`)
      return await fresh.callTool(request)
    }
    try {
      return await client.callTool(request)
    } catch (err) {
      if (!isMcpConnectionError(err)) throw err
      logger.warn(`[Chatgpt][mcp] 服务器 [${serverName}] 连接异常（${err.message}），尝试重连一次`)
      const fresh = await this.reconnect(serverName)
      if (!fresh) throw err
      return await fresh.callTool(request)
    }
  }

  /**
   * 重连指定 server；并发调用合并为同一个 Promise。失败返回 null（不抛），
   * 由 callTool 决定抛原错误还是「未连接」。
   */
  async reconnect (serverName) {
    if (this.reconnecting.has(serverName)) return this.reconnecting.get(serverName)
    const serverConfig = this.serverConfigs.get(serverName)
    if (!serverConfig) return null
    const task = (async () => {
      const old = this.clients.get(serverName)
      if (old) {
        try {
          await old.close()
        } catch {}
      }
      try {
        const { client, transport } = await this.createConnection(serverName, serverConfig)
        this.clients.set(serverName, client)
        this.transports.set(serverName, transport)
        logger.info(`[Chatgpt][mcp] 服务器 [${serverName}] 重连成功`)
        return client
      } catch (err) {
        logger.warn(`[Chatgpt][mcp] 服务器 [${serverName}] 重连失败: ${err.message}`)
        return null
      }
    })().finally(() => {
      this.reconnecting.delete(serverName)
    })
    this.reconnecting.set(serverName, task)
    return task
  }

  getTools() {
    return this.tools
  }

  async destroy() {
    logger.info('[Chatgpt][mcp] 正在销毁所有 MCP 客户端连接...')
    for (const [name, client] of this.clients) {
      try {
        await client.close()
        logger.info(`[Chatgpt][mcp] 服务器 [${name}] 连接已安全关闭`)
      } catch (e) {
        logger.error(`[Chatgpt][mcp] 关闭服务器 [${name}] 失败: ${e.message}`)
      }
    }
    this.clients.clear()
    this.transports.clear()
    this.serverConfigs.clear()
    this.reconnecting.clear()
    this.tools = []
    this.initialized = false
  }
}

export default new McpManager()
