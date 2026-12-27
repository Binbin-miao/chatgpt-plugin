import assert from 'node:assert/strict'
import test from 'node:test'
import mcpManager, { isMcpConnectionError } from '../utils/mcp.js'

globalThis.logger = globalThis.logger || { info() {}, warn() {}, error() {}, debug() {}, mark() {} }

function fakeClient (callTool) {
  return { callTool, close: async () => {} }
}

test('连接类错误识别：断线/未连接才重连，业务错误不重连', () => {
  assert.equal(isMcpConnectionError(new Error('Connection closed')), true)
  assert.equal(isMcpConnectionError(Object.assign(new Error('x'), { code: 'ECONNRESET' })), true)
  assert.equal(isMcpConnectionError(new Error('Invalid arguments for tool')), false)
  assert.equal(isMcpConnectionError(null), false)
})

test('工具调用遇到断线：重连一次并重试成功；新 client 替换进 maps', async () => {
  const originalCreate = mcpManager.createConnection
  const calls = []
  const oldClient = fakeClient(async () => { throw new Error('Connection closed') })
  const newClient = fakeClient(async request => { calls.push(request); return { content: [{ type: 'text', text: 'ok' }] } })
  mcpManager.serverConfigs.set('fixture-reconnect', { command: 'fixture' })
  mcpManager.clients.set('fixture-reconnect', oldClient)
  mcpManager.createConnection = async () => ({ client: newClient, transport: { close: async () => {} } })
  try {
    const result = await mcpManager.callTool('fixture-reconnect', { name: 'lookup', arguments: { q: 'x' } })
    assert.equal(result.content[0].text, 'ok')
    assert.equal(calls.length, 1)
    assert.equal(mcpManager.clients.get('fixture-reconnect'), newClient)
  } finally {
    mcpManager.createConnection = originalCreate
    mcpManager.clients.delete('fixture-reconnect')
    mcpManager.transports.delete('fixture-reconnect')
    mcpManager.serverConfigs.delete('fixture-reconnect')
  }
})

test('业务错误原样抛出，不触发重连', async () => {
  const originalCreate = mcpManager.createConnection
  let reconnects = 0
  const oldClient = fakeClient(async () => { throw new Error('Invalid arguments for tool lookup') })
  mcpManager.serverConfigs.set('fixture-business', { command: 'fixture' })
  mcpManager.clients.set('fixture-business', oldClient)
  mcpManager.createConnection = async () => { reconnects++; return { client: fakeClient(async () => ({})), transport: {} } }
  try {
    await assert.rejects(() => mcpManager.callTool('fixture-business', { name: 'lookup' }), /Invalid arguments/)
    assert.equal(reconnects, 0)
  } finally {
    mcpManager.createConnection = originalCreate
    mcpManager.clients.delete('fixture-business')
    mcpManager.serverConfigs.delete('fixture-business')
  }
})

test('并发断线只重连一次，两个调用共用同一条新连接', async () => {
  const originalCreate = mcpManager.createConnection
  let reconnects = 0
  const oldClient = fakeClient(async () => { throw new Error('Connection closed') })
  const newClient = fakeClient(async request => ({ content: [{ type: 'text', text: request.name }] }))
  mcpManager.serverConfigs.set('fixture-concurrent', { command: 'fixture' })
  mcpManager.clients.set('fixture-concurrent', oldClient)
  mcpManager.createConnection = async () => {
    reconnects++
    await new Promise(resolve => setTimeout(resolve, 20))
    return { client: newClient, transport: {} }
  }
  try {
    const [a, b] = await Promise.all([
      mcpManager.callTool('fixture-concurrent', { name: 'a' }),
      mcpManager.callTool('fixture-concurrent', { name: 'b' })
    ])
    assert.equal(reconnects, 1)
    assert.deepEqual([a.content[0].text, b.content[0].text].sort(), ['a', 'b'])
  } finally {
    mcpManager.createConnection = originalCreate
    mcpManager.clients.delete('fixture-concurrent')
    mcpManager.serverConfigs.delete('fixture-concurrent')
  }
})

test('没有配置的 server 不会凭空重连', async () => {
  await assert.rejects(() => mcpManager.callTool('fixture-missing', { name: 'x' }), /未连接/)
})
