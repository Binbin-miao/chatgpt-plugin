import plugin from '../../../lib/plugins/plugin.js'

/**
 * 缓存前缀统计指令（仅 Bot 主人）。
 *
 * 统计本体在 utils/cachePrefixStats.js：默认关闭、纯进程内存（最多 200 条前缀键 / 6 小时过期，约 40KB），
 * 开关为锅巴里的 cachePrefixStatsEnabled。这里只做指令入口，按需动态加载统计模块，
 * 避免插件载入时就把统计模块拉进常驻依赖。
 */
export class cacheStats extends plugin {
  constructor () {
    super({
      name: 'ChatGPT-Plugin 缓存前缀统计',
      dsc: '仅主人可用：查看/重置 prompt 缓存前缀命中率统计（需先在锅巴开启 cachePrefixStatsEnabled）',
      event: 'message',
      priority: 10,
      rule: [
        { reg: '^#缓存统计\\s*$', fnc: 'stats', permission: 'master' },
        { reg: '^#缓存统计\\s+重置\\s*$', fnc: 'reset', permission: 'master' }
      ]
    })
  }

  async stats (e) {
    if (!e.isMaster) return false
    try {
      const { formatCachePrefixStats, getCachePrefixStats, isCachePrefixStatsEnabled } = await import('../utils/cachePrefixStats.js')
      const summary = getCachePrefixStats()
      if (!summary.count) {
        await e.reply(isCachePrefixStatsEnabled()
          ? '缓存前缀统计已开启，但暂无样本（还没有携带缓存用量的请求）。'
          : '统计未开启（锅巴里打开 cachePrefixStatsEnabled）或暂无样本。', true)
        return true
      }
      await e.reply(formatCachePrefixStats(), true)
    } catch (err) {
      await e.reply(`读取缓存前缀统计失败：${err?.message || err}`, true)
    }
    return true
  }

  async reset (e) {
    if (!e.isMaster) return false
    try {
      const { resetCachePrefixStats } = await import('../utils/cachePrefixStats.js')
      if (typeof resetCachePrefixStats !== 'function') {
        await e.reply('当前版本不支持重置缓存前缀统计。', true)
        return true
      }
      resetCachePrefixStats()
      await e.reply('缓存前缀统计已重置。', true)
    } catch (err) {
      await e.reply(`重置缓存前缀统计失败：${err?.message || err}`, true)
    }
    return true
  }
}
