import fs from 'fs'
import path from 'node:path'
import { PROVIDER_FIELDS, emptyProviders, findProvider, normalizeProviders, migrateProviders } from './providerProfiles.js'
import lodash from 'lodash'
import { normalizeGroupReplyConfig } from './groupReplyConfig.js'
import { normalizeAvatarReplyConfig } from './avatar/config.js'
// Reverse proxy of https://api.openai.com
export const defaultOpenAIReverseProxy = 'https://api.openai.com/v1'
export const pureSydneyInstruction = 'You\'re an AI assistant named [name]. Answer using the same language as the user.'

// TODO: 2个月后（2027年1月） 移除 commit 29b84264a67e9bd1ff71f652efdd290cf8ccbd65 新增的 toolGroupAdminArr 配置迁移配套函数
/**
 * `toolGroupAdminArr` 的配置迁移版本。
 *
 * 这个数组是「整体采用用户保存值」的（见 useWholeArray），默认值补不进已保存的配置，
 * 所以新增 GroupNotice / GroupTodo 之后，保存过该数组的老实例升级后拿不到这两项。
 * 迁移只做「追加缺失项」：保留用户已有顺序与勾选，已存在的项不重复加。
 *
 * 判定「是否已迁移」只看下面这个持久化标记，不看数组里缺不缺这两项——后者会把用户在锅巴里
 * 主动取消的选项在每次重启时重新追加回去，正是 useWholeArray 修掉的那个 bug 的翻版。
 * 标记值定义在 defaultConfig 里（与 providerConfigVersion 同处），由 saveDiff 显式落盘。
 */
const TOOL_GROUP_ADMIN_ARR_MIGRATION = 1
/** 本次迁移要确保存在的项，顺序即追加顺序 */
const TOOL_GROUP_ADMIN_ARR_ADDITIONS = ['GroupNotice', 'GroupTodo']

const defaultConfig = {
  blockWords: ['屏蔽词1', '屏蔽词b'],
  promptBlockWords: ['屏蔽词1', '屏蔽词b'],
  imgOcr: false,
  defaultUsePicture: false,
  defaultUseTTS: false,
  defaultTTSRole: '派蒙_ZH',
  alsoSendText: false,
  autoUsePicture: false,
  autoUsePictureThreshold: 1200,
  ttsAutoFallbackThreshold: 299,
  conversationPreserveTime: 0,
  toggleMode: 'at',
  groupMerge: false,
  quoteReply: true,
  showQRCode: false,
  apiKey: '',
  openAiBaseUrl: defaultOpenAIReverseProxy,
  OpenAiPlatformRefreshToken: '',
  openAiForceUseReverse: false,
  apiStream: false,
  model: '',
  temperature: 0.8,
  responsesApiKey: '',
  responsesApiBaseUrl: 'https://api.deepseek.com/v1',
  responsesModel: '',
  responsesSystemPrompt: 'Your answer shouldn\'t be too verbose. Prefer to answer in Chinese.',
  responsesReasoningEffort: '',
  responsesTemperature: 0.8,
  responsesApiMaxToken: 65536,
  responsesMaxModelTokens: 128000,
  responsesStore: false,
  enableHostedBuiltinTools: true,
  responsesFileSearchVectorStoreIds: [],
  responsesFileSearchMaxNumResults: 10,
  /**
   * @type {'Precise' | 'Balanced' | 'Creative'}
   */
  toneStyle: 'Creative',
  // sydney: pureSydneyInstruction,
  // sydneyReverseProxy: 'https://666102.201666.xyz',
  // sydneyForceUseReverse: false,
  // sydneyWebsocketUseProxy: true,
  // sydneyBrainWash: true,
  // sydneyBrainWashStrength: 15,
  // sydneyBrainWashName: 'Sydney',
  // sydneyMood: false,
  // sydneyGPTs: 'Copilot',
  // sydneyImageRecognition: false,
  // sydneyMoodTip: 'Your response should be divided into two parts, namely, the text and your mood. The mood available to you can only include: blandness, happy, shy, frustrated, disgusted, and frightened.All content should be replied in this format {"text": "", "mood": ""}.All content except mood should be placed in text, It is important to ensure that the content you reply to can be parsed by json.',
  // chatExampleUser1: '',
  // chatExampleUser2: '',
  // chatExampleUser3: '',
  // chatExampleBot1: '',
  // chatExampleBot2: '',
  // chatExampleBot3: '',
  enableSuggestedResponses: false,
  // sydneyEnableSearch: false,
  // api: defaultChatGPTAPI,
  // apiBaseUrl: 'https://chat3.avocado.wiki/backend-api',
  // apiForceUseReverse: false,
  // plus: false,
  // useGPT4: false,
  promptPrefixOverride: 'Your answer shouldn\'t be too verbose. Prefer to answer in Chinese.',
  chromePath: '',
  proxy: '',
  debug: true,
  // sydneyFirstMessageTimeout: 40000,
  sunoApiTimeout: 60,
  ttsSpace: '',
  // https://114514.201666.xyz
  huggingFaceReverseProxy: '',
  tts_First_person: '派蒙',
  chat_for_First_person: true,
  isReplacePromptForSenderMsg: false,
  // paimon_globalLimitBreak: "",
  paimon_globalInnerOs: "",
  drawByJsonToPlugin: false,
  drawToolsArr: [],
  sf_markdownPic: false,
  disable_sendMessage_tool: true,
  change_handleMsg_tool: true,
  nai3PluginToPaintPrefix: "artist:ciloranko, [artist:tianliang duohe fangdongye], [artist:sho_(sho_lwlw)], [artist:baku-p], [artist:tsubasa_tsubasa],",
  sfPluginToPaintPrefix: "",
  // geminiModelsByFetch: [], // 可用模型通过指令即时查询，不再缓存目录。
  draw_PluginCharactersList: '',
  doNotCheckPaintPluginSuccess: true,
  paimon_chuoyichuo_open: true,
  // paimon_chuoyichuo_ByMsgGroups: [],
  // paimon_chuoyichuo_Probability_ByMsgGroups: 5,
  paimon_chou_cd: 14,
  paimon_chou_reply_text: 0.455,
  paimon_chou_reply_img: 0.12,
  paimon_chou_reply_voice: 0.12,
  paimon_chou_mutepick: 0.03,
  paimon_chou_paimonChuoMeme: 0.05,
  paimon_chou_randowLocalPic: 0.12,
  paimon_chou_dailyEnglish: 0.005,
  paimon_chou_Fighting_Back: "",
  paimon_chou_custom_text: "",
  paimon_chou_IsSendLocalpic: true,
  paimon_chou_IsUseLoliconApi: false,
  paimon_chou_text_generateAndSendAudio: false,
  vits_emotion: 'Happy',
  vits_auto_emotion: false,
  style_text: '',
  style_text_weights: 0.7,
  vits_emotion_locker: true,
  sdp_ratio: 0.2,
  noiseScale: 0.6,
  noiseScaleW: 0.8,
  lengthScale: 1.0,
  tts_language: 'zh',
  tts_slice_is_slice_generation: true,
  tts_slice_is_Split_by_sentence: false,
  tts_slice_pause_between_paragraphs_seconds: 0.2,
  tts_slice_pause_between_sentences_seconds: 0.2,
  hailuoApiKey: "",
  // exampleAudio: "",
  // Fish_Iterative_Prompt_Length: 90,
  // Fish_Maximum_tokens_per_batch: 0,
  // Fish_Top_P: 0.7,
  // Fish_Repetition_Penalty: 1.5,
  // Fish_Temperature: 0.7,
  // api_fish_audio_model: "efc1ce3726a64bbc947d53a1465204aa",
  // api_fish_audio_account_ID: "",
  // api_fish_token_quota: 49,
  // api_fish_control_defaultUseTTS: false,
  siliconflow_Voice_ApiKey: "",
  siliconflow_VoiceApi: [{ siliconflow_Voice_Model: "FunAudioLLM/CosyVoice2-0.5B", siliconflow_Voice_ReferenceId: "FunAudioLLM/CosyVoice2-0.5B:alex", remark: "alex(系统预置音色)" }, { siliconflow_Voice_Model: "FunAudioLLM/CosyVoice2-0.5B", siliconflow_Voice_ReferenceId: "FunAudioLLM/CosyVoice2-0.5B:anna", remark: "anna(系统预置音色)" }],
  siliconflow_Voice_Current_Index: 1,
  fish_base_url: "",
  fishApiKey: "",
  fish_reference_id: "efc1ce3726a64bbc947d53a1465204aa",
  meme_turnOff: false,
  meme_baseUrl: "https://qwqcc-meme.hf.space",
  meme_reply: true,
  meme_forceSharp: true,
  meme_masterProtectDo: true,
  meme_maxFileSize: 10,
  meme_CD: 19,
  isConvertSentenceToArrayReply: false,
  geminiModel: 'gemini-flash-latest',
  gemini_vqa_model: "gemini-flash-lite-latest",
  geminiSearchModel: "gemini-flash-lite-latest",
  gemini_vqa_needMaster: true,
  initiativeChatGroups: [],
  helloPrompt: '写一段话让大家来找我聊天。类似于“有人找我聊天吗？"这种风格，轻松随意一点控制在20个字以内',
  helloInterval: 3,
  helloProbability: 50,
  chatglmBaseUrl: 'http://localhost:8080',
  allowOtherMode: true,
  // sydneyContext: '',
  emojiBaseURL: 'https://www.gstatic.com/android/keyboard/emojikitchen',
  emojiBaseSwitch: true,
  enableGroupContext: false,
  // 措辞是「可参考」而不是「必须按记录回答」：群记录是一份可能滞后的旁证（B2 允许滞后
  // ≤4 条 / ≤180 秒），把它当权威会让人误以为「记录里没写就等于没发生」。
  // 真正要守住的是「别把别人的话当成对你说的」，所以落点在发言人识别上。
  groupContextTip: '下面是群里的聊天记录，可以拿来参考上下文。注意看清发言人是谁，不要把别人说的话当成对你说的，也不要把自己当成对话的另一方。',
  groupContextLength: 20,
  enableRobotAt: false,
  maxNumUserMessagesInConversation: 20,
  // sydneyApologyIgnored: true,
  // enforceMaster: false,
  bingAPDraw: false,
  bingSuno: 'bing',
  bingSunoApi: '',
  serverPort: 3321,
  serverHost: '',
  viewHost: '',
  chatViewWidth: 1280,
  chatViewBotName: '',
  live2d: false,
  live2dModel: '/live2d/Murasame/Murasame.model3.json',
  live2dOption_scale: 0.1,
  live2dOption_positionX: 0,
  live2dOption_positionY: 0,
  live2dOption_rotation: 0,
  live2dOption_alpha: 1,
  groupAdminPage: false,
  enablePrivateChat: false,
  whitelist: [],
  blacklist: [],
  // Bot 响应白名单：按账号（self_id）决定哪个 Bot 响应对话触发，多开 QQ / 多适配器时防重复答话。
  // 空数组=不启用（所有账号都响应）。与上面的 whitelist / blacklist 不是一层：那两项管提问者与群。
  botReplyWhitelist: [],
  ttsRegex: '/匹配规则/匹配模式',
  slackUserToken: '',
  slackBotUserToken: '',
  // slackChannelId: '',
  slackSigningSecret: '',
  slackClaudeUserId: '',
  slackClaudeEnableGlobalPreset: true,
  slackClaudeGlobalPreset: '',
  slackClaudeSpecifiedChannel: '',
  // slackCozeUserId: '',
  // slackCozeEnableGlobalPreset: true,
  // slackCozeGlobalPreset: '',
  // slackCozeSpecifiedChannel: '',
  cloudTranscode: 'https://silk.201666.xyz',
  cloudRender: false,
  cloudDPR: 1,
  ttsMode: 'vits-uma-genshin-honkai', // or azure
  azureTTSKey: '',
  azureTTSRegion: '',
  azureTTSSpeaker: 'zh-CN-XiaochenNeural',
  azureTTSEmotion: false,
  enhanceAzureTTSEmotion: false,
  autoJapanese: false,
  enableGenerateContents: false,
  enableGenerateSuno: false,
  amapKey: '',
  azSerpKey: '',
  tavilyKey: '',
  exaApiKey: '', // 可选，OpenCode联网搜索的 Exa Key；不填走免费额度
  parallelApiKey: '', // 可选，OpenCode联网搜索的 Parallel Key；不填走免费额度
  serpSourceArr: ["SerpImageTool_Baidu", "Bilibili_SearchVideoTool", "Send163_MusicTool", "Weather_Tool", "geminiSearchTool", "SendQQ_MusicTool", "GithubAPI"],
  toolDefaultArr: ["SendPicture", "SendVideo", "QueryUserinfo", "BlockUser"],
  toolGameQueryArr: ["QueryStarRail", "QueryGenshin"],
  toolGroupAdminArr: ["EditCard", "Jinyan", "KickOut", "SetTitle", "HandleMsg", "GroupNotice", "GroupTodo"],
  extraUrl: '',
  smartMode: false,
  forwardToolCallResult: false,
  forwardToolRoundText: true,
  llm_maxToolRounds: 3,
  // 工具按需激活（取值 'off' | 'on'）：开启后非核心工具要等模型先在当前会话按组激活才注册，
  // 减少每轮随请求发送的工具 schema token；激活表只在进程内存，最多 500 条会话 / 30 分钟过期。
  toolActivationMode: 'off',
  trssBotUin: '',
  geminiKey: '',
  // geminiKeyArr: '',
  geminiPrompt: 'You are Gemini. Your answer shouldn\'t be too verbose. Prefer to answer in Chinese.',
  // origin: https://generativelanguage.googleapis.com
  geminiBaseUrl: 'https://gemini-proxy1.588686.xyz/',
  geminiTemperature: 0.9,
  geminiMaxOutputTokens: 65536,
  sunoSessToken: '',
  sunoClientToken: '',
  enableChatSuno: false,
  SunoModel: 'local',

  claudeApiKey: '',
  claudeApiBaseUrl: 'http://claude-api.xiaodaimao.com',
  claudeApiMaxToken: 65536,
  claudeApiTemperature: 0.8,
  claudeApiModel: '', // claude-3-opus-20240229 claude-3-sonnet-20240229
  claudeSystemPrompt: '', // claude api 设定
  translateSource: 'openai',
  baiduTranslateKey: '',
  enableMd: false, // 第三方md，非QQBot。需要适配器实现segment.markdown和segment.button方可使用，否则不建议开启，会造成各种错误
  enableToolbox: false, // 默认关闭工具箱节省占用和加速启动
  groupReply: normalizeGroupReplyConfig(),
  // 群聊自主回复的全局判定参数（每群的 debounceSeconds / enthusiasm 仍在 groupReply.groupTuning 里）。
  // 默认值都与原先行为等价，单独改其中一项不会影响其它判断逻辑。
  groupReplyReplyProbability: 1, // 0~1，每轮判断前掷骰，小于该值才评估；1 = 总是评估（保持现状）
  groupReplyMaxDebt: 2, // 欠债上限：连续跳过评估的次数上限，达到后强制评估一次并清零
  groupReplySilentCheckMinutes: 30, // 静默查看间隔（分钟）：仅 probability < 1 时生效，长时间无 Bot 发言时触发一次低优先级判断
  groupReplyColdStreak: 2, // 连续冷场次数阈值：Bot 发言后连续多少个周期无人接话，就跳过下一轮判断
  groupReplyMergeWindowMs: 10000, // 同人连续消息合并窗口（毫秒），0 = 关闭合并
  avatarReply: normalizeAvatarReplyConfig(),
  // 思考过程转发
  forwardReasoning: true,
  geminiEnableGoogleSearch: false,
  geminiEnableCodeExecution: false,
  apiMaxToken: 65536,
  maxModelTokens: 128000,
  enableToolPrivateSend: false, // 是否允许智能模式下私聊骚扰其他群友。主人不受影响。
  enableForceToolKeywords: true,
  geminiForceToolKeywords: [],
  githubAPI: 'https://api.github.com',
  githubAPIKey: '',
  version: 'v2.8.6',

  // turnOnBilitv: false,
  // bilitv_max_duration_min: 10

  is_recallMsg: true,
  removeCQCodeFocus: true,
  switch_atOtherUserTool: false,
  isProcessCQAtCode: true,
  getCurrentTime: true,
  poke_userIDs: true,
  agent_MarkmapToolSwitch: false,
  agent_SandboxSwitch: false,
  // 三种系统沙箱共用的执行规划子模型；current 表示跟随当前对话模型
  sandboxSubAgentProvider: 'current',
  agent_LocalSandboxSwitch: false,
  // localSandboxMasterOnly: true,
  // localSandboxSendCallForward: true,
  // localSandboxNetworkEnabled: false,
  // localSandboxRetentionMinutes: 30,
  // localSandboxChromePath: '',
  agent_RemoteSandboxSwitch: false,
  remoteSandboxMasterOnly: true,
  remoteSandboxSendCallForward: true,
  remoteSandboxApiUrl: '',
  remoteSandboxToken: '',
  agent_VercelSandboxSwitch: false,
  vercelSandboxMasterOnly: true,
  vercelSandboxSendCallForward: true,
  sandboxApiUrl: '',
  sandboxToken: '',
  // Prompt Gallery 画图记录
  enablePromptGallery: false, // 是否启用画图记录（含 tag 标注，推送到 GitHub 仓库）
  promptGalleryRepo: '', // GitHub 仓库地址，如 'user/repo'（建议使用私有仓库）
  promptGalleryBranch: 'main', // 推送到的分支
  promptGalleryToken: '', // GitHub Personal Access Token
  promptGalleryFilePath: 'gallery.json', // JSON 文件在仓库中的路径
  promptGalleryPassword: '', // 画廊访问密码，设置后 gallery.json 将被 AES-256 加密，查看页面需输入密码
  auto_makeForwardMsg: 2000,
  getPixivTool: false,
  getPixiv18Tool: false,
  switch_EmojiTool: false,
  switch_ChatCooldown: true,
  gemini_temperature: 0.9,
  mediaMaxSizeInMB: 5,
  enableEmojiLikeTool: true,
  disable_SendAvatarTool: true,
  generateMathRender_ToolSwitch: false,
  generateHtml_ToolSwitch: false,
  generateGraphCalculator_ToolSwitch: false,
  enableGroupMemberSkillTool: true,
  enableDefaultMessageTriggerTool: false,

  // 指令地图：把外部维护的「每个插件有哪些指令」同步到本地，供 AI 查询与代执行
  enableCommandMapSync: true, // 启动后与每日各同步一次；关掉后不再联网，只用手上已有的缓存
  enableCommandMapDelegate: false, // 让 AI 替用户把指令发出去；默认关，执行的是真指令、会有副作用
  commandMapIndexUrl: '', // 地图索引地址；留空即用内置默认源（见 utils/capability/map.js 的 DEFAULT_INDEX_URL）
  mediaRecognitionSource: "Orignal",
  mediaRecognitionGeminiTool: true,
  viewForwardMsgTool: false,
  ScheduleTask_Tool: true,
  ScheduleTask_MaxPerUser: 1,
  ScheduleTask_CronMaxPerUser: 0,
  ScheduleTask_CronMinInterval: 60,
  ScheduleTask_CronTasks: [],
  rateLimiting: 0,
  // 绘图：密钥与地址复用 modelProviders 里的某一行，这里只管「用哪行、画什么模型、怎么限」。
  // 主人全程不受张数与冷却限制（接口熔断除外，那是上游真的坏了）。
  imageDrawEnable: false,
  imageDrawOnlyMaster: false, // 开了就只有主人能画；和 #识图 的 gemini_vqa_needMaster 同一套口径
  imageDrawProviderId: '',
  imageDrawModel: 'gpt-image-2',
  imageDrawDailyLimit: 0, // 每人每天张数，0 表示不限；主人不受限
  imageDrawCooldownMinutes: 1, // 出图成功后多少分钟内不能再画，0 表示不冷却
  imageDrawSize: '1024x1024',
  imageDrawQuality: 'medium',
  imageDrawTimeoutSeconds: 180, // 同步出图实测 40-100 秒，留够余量
  imageDrawFailStreakLimit: 5, // 接口连续失败多少次触发全员停画，0 表示不熔断
  imageDrawGlobalCooldownHours: 5, // 熔断停画时长
  // 默认取保守值：四条通道共用这一个条数，token 预算兜底又按 128k 上下文的默认
  // 口径估算（provider 行没填 maxModelTokens 时），对 Claude / Gemini 的真实窗口偏保守。
  // 需要更长历史的实例自行调大（本项目生产为 500）。
  chatgptBlockCount: 50,
  // prompt_cache_retention：交给支持的上游把前缀缓存保留更久（OpenAI 取值 in_memory / 24h）。
  // 默认 24h，避免「隔几分钟才有人说话」的群每次都重新写缓存；填 "" 可关闭。
  promptCacheRetention: '24h',
  // Claude 历史断点的 TTL：5m 默认；1h 写入费更贵（2x），适合群聊间隔常超过 5 分钟的场景。
  // 第三方 Anthropic 兼容端点不认 ttl 时，客户端会自动去掉 ttl 重试并记住该通道。
  claudePromptCacheTtl: '5m',
  // 缓存前缀统计：默认关闭；仅进程内存统计（不落盘、不写 Redis），最多 200 个前缀键 / 6 小时过期，
  // 常驻约 40KB。开启后可用 #缓存统计 查看命中率，详情见 utils/cachePrefixStats.js。
  cachePrefixStatsEnabled: false,
  // 工具结果回填给模型的字符上限：超限保留头 70% + 尾 30%，中间写明截断信息；
  // 只影响回填模型的内容，合并转发与落库仍用原始结果。0 表示不限制。
  toolResultMaxChars: 12000,
  reasoningEffort: "",
  geminiThinkingLevel: "",
  TTSAudio_Tool: false,
  enableManualSendTTSAudio: false,
  replyConfirmType: 111,
  baiduAppBuilderKey: "",

  // 智能模式 V2 记忆系统配置（群聊采集须由 Bot 主人在锅巴或当前群显式授权）
  enableMemory: false, // 是否启用记忆系统（唯一总开关，同时开放 Memory_Tool 与 userProfile）
  enableAtGraph: true, // 是否开放 #at图谱 指令；仍需启用记忆系统并授权当前群
  maxMemoriesPerUser: 100, // 每用户每作用域（跨群 user / 每群 user_group）各自独立，默认 100；Guoba 最低 50
  maxMemoriesPerGroup: 50, // 每群公共 group 记忆的独立整理容量目标，默认 50；Guoba 最低 20（>95% 夜间压缩可按 Token 预算分片）
  memoryContextLimit: 8, // 每次对话注入的最大记忆条数
  memoryRecallProvider: '', // 空值=仅文字匹配；all=按权重导入（按个人:群公共 9:1 填满上限，不调模型）；current 或已配置 Provider ID=子模型筛选
  allowMemberDeleteOwnMemory: true, // 允许成员删除自己的记忆（默认开启）
  memoryGroupCapture: {
    groups: [], // 授权采集的群列表 [{groupId, switchOn}]，锅巴 GSubForm 管理或 #群记忆开启
    cronTime: '0 0 4 * * ? *', // 每日提炼 EasyCron，修改后重启生效
    provider: 'current', // 提炼使用的模型供应商条目 ID 或 'current'（跟随全局对话模型）；锅巴「提炼模型来源」，保存后即时生效
    rawRetentionDays: 30, // 群原文保留天数（0 = 永久保留；redis 与文件后端同口径）
    closedGroupRetentionDays: 90, // 关闭采集的群，其记忆保留天数（0 = 永不自动清理）
    eventRetentionDays: 90,
  },
  // 群消息原文存储后端：redis（默认）/ file（data/chatgpt/memory/raw，按群按天 NDJSON）
  memoryStorage: 'redis',
  // 面板切到文件后端时的「尾窗未补完」标记（时间戳，0 表示没有待办）。
  // 非 0 说明已经切成 file，但最后一段只存在于 Redis 的新原文还没补进文件；
  // 进程若在补迁途中被杀，就靠这个标记在下次启动时自愈，否则那批消息会随 Redis TTL 无声消失。
  memoryStorageTailPendingAt: 0,

  // ===== Batch 2（P1-A）：情感 / 记忆增强 / 群聊黑话与风格 / 表情池 =====
  // 情感：跨轮情绪状态写 Redis（每轮 1 读 1 写，TTL 1800s，约 60B）；准则/提示为纯常量或纯规则
  emotionStateEnabled: true, // 跨轮情绪状态与隐藏情绪标签协议（稳定 system 提示 + Redis 状态）
  emotionGuidelineEnabled: true, // 人设层情绪回应准则（稳定 system 常量，无动态内容）
  adaptiveReplyDelayEnabled: true, // 分段回复按情绪/段长调整间隔（纯函数，无额外资源）
  userEmotionHintEnabled: true, // 用户情绪轻量规则识别（纯词表，无 LLM、无 IO）
  // 记忆：增量提炼/摘要/embedding 均默认关闭，开启后会产生 LLM 或外部 HTTP 调用
  memoryIncrementalExtractEnabled: false, // 当天增量提炼；开启后每个已结束时间段产生 LLM 提炼调用
  memoryIncrementalIntervalMinutes: 120, // 增量窗口分钟数（对齐当日时间段）
  memoryIncrementalMinRows: 200, // 窗口内原文行数低于该值且未到间隔时跳过
  memoryHistorySummaryEnabled: false, // 对话历史 LLM 摘要压缩；开启后每超过 30 条触发一次 LLM 摘要
  memoryHistorySummaryMaxChars: 1200, // 摘要最大字符数
  memoryEmbeddingEnabled: false, // 向量混合召回；需要外部 embedding 服务（内存缓存默认约 1.8MB / 上限 3MB）
  memoryEmbeddingBaseUrl: '', // embedding 服务地址；留空时不发起请求
  memoryEmbeddingApiKey: '', // embedding 服务密钥（可空）
  memoryEmbeddingModel: 'text-embedding-3-small', // embedding 模型名
  memoryEmbeddingTimeoutMs: 8000, // 单批 embedding 请求超时毫秒
  memoryEmbeddingCacheMax: 300, // 向量缓存条数上限（按 1536 维 float32 估算约 6KB/条，300 条约 1.8MB，硬上限 500 约 3MB）
  // 群聊：黑话学习（LLM 提炼）与女娲风格运行时（只读蒸馏产物），持久化 Redis TTL 30 天
  groupJargonEnabled: false, // 群黑话/新词学习与注入；开启后按间隔产生 LLM 提炼调用
  groupJargonLearnIntervalMessages: 100, // 群消息计数达到该值触发一次黑话学习（默认 100）
  groupStyleRuntimeEnabled: false, // 女娲蒸馏风格运行时注入（只读磁盘产物，无 LLM 调用）
  // 表情池：自动收集写磁盘（上限 50MB / 单图 5MB / 每情绪 100 张），无常驻内存
  stickerAutoCollectEnabled: false, // 群图片自动收进表情池；开启后注册 sendSticker 工具
  stickerPoolMaxPerEmotion: 100, // 每个情绪目录最大张数（硬上限 100）
  stickerPoolVlmLabelEnabled: false, // 高资源：每张新图一次外部视觉模型调用，默认关闭

  // ===== Batch 3（P1-B）：群聊增强 / 知识库自动召回 =====
  // 群规则常驻：随群记录快照一起冻结/缓存（最多 3 条且 ≤300 字），仅在快照重建时查一次，
  // 不新增常驻大对象；需要记忆总开关 enableMemory 开启且有本群公共规则记忆。
  groupRulesResident: true,
  // 群触发收紧：@了别人且未叫 bot 名字/别名时不触发；默认关，行为与原先一致。
  groupStrictTrigger: false,
  // Bot 别名表（≤10 个）：空数组 = 只用 tts_First_person；纯配置无额外内存。
  groupTriggerAliases: [],
  // 群聊同人连发合并窗口（毫秒）：0 = 关闭；开启后单例去抖器 ≤200 key、每批 ≤5 条、
  // 最大等待 2500ms、定时器 unref，无定时器泄漏。
  messageDebounceMs: 0,
  // 引用消息补前一条上下文：默认关；开启后有 reply_id 时按原文存储读最近 1 条（≤120 字）。
  quoteContextPrevEnabled: false,
  // 会话忙时新消息排队：默认关；开启后每 scope ≤5 条、TTL 300s、最多 200 会话，纯内存，
  // 最坏约 1.6MB，随下一位持锁者释放后处理一次。
  queuedMessagesEnabled: false,
  // 全局并发（不同会话之间可同时请求模型）：默认 4 路；2 核 2G 下配合单次 2–18 秒响应约 13–40 轮/分钟。
  // 同会话仍严格单飞（会话锁 + 排队合并），不会并发写同一份历史。1 = 退回原串行行为。
  chatMaxConcurrentRequests: 4,
  // 正常回复抢不到并发名额时的等待上限（毫秒）：默认 30s；超时回一句「消息有点多」并放弃本轮。
  // 自主回复（群聊自发插话）不等待，抢不到直接跳过；排队消息重放同样最多等这么久以免被丢。
  chatConcurrencyWaitMs: 30000,
  // AnythingLLM 自动召回：默认关；开启后每条触发消息最多 1 次外部 HTTP（超时 5000ms），
  // 结果只进本轮请求（≤1200 字），高资源。
  anythingllm_autoRecall: false,
  knowledgeAutoRecallTimeoutMs: 5000,

  // ===== Batch 4（P2）：全部默认关闭，高资源项在注释标明 =====
  // M7 跨群复现提升：只响应主人指令「#跨群记忆提升」（dry-run）/「#跨群记忆提升 确认」，
  // 无后台扫描、无定时器；读该主人 user_group 记忆（有界 ≤1000 条）做分组比较。
  crossGroupPromotionMinGroups: 2, // 同一条事实至少在几个不同群的 user_group 记忆里出现才建议升级（最小 2）
  // M12+E8 关系画像 / 关系温度：纯规则，无 LLM；开启后每轮按用户读 ≤20 条 user 事实并拼 ≤160 字提示
  // （只进本轮请求临时块，不写历史）；关闭时零读零调用。
  relationshipProfileEnabled: false,
  // E9 语音转文字（高资源：外部 ASR HTTP）：默认关闭；需同时填 sttBaseUrl 与 sttApiKey；
  // 音频 ≤5MB（模块默认上限），单次超时 20s；关闭时零 import 零调用。
  sttEnabled: false,
  sttBaseUrl: '', // OpenAI 兼容的 /audio/transcriptions 服务基址，留空不发起请求
  sttApiKey: '', // 语音转写服务密钥
  sttModel: 'whisper-1', // 转写模型名
  sttTimeoutMs: 20000, // 单次转写/下载超时毫秒（上限 120000）
  // G11 等对方说完 / mid-wake 软唤醒：默认 0/false 与现状逐毫秒等价；复用 groupReply 现有调度，不新增定时器。
  groupReplyWaitForMoreMs: 0, // 同一人连续发言时在静默窗口外再多等多久（毫秒）；0 = 关闭
  groupReplyMidWakeEnabled: false, // Bot 刚发过言、对方在其后发新消息（非 @）时允许软唤醒一次判断（每分钟 1 次）
  // G12 群观察笔记：开启后注册 groupNotes 工具并在群聊本轮临时块注入（≤600 字）；
  // Redis 每群 ≤10 条、单条 ≤200 字、总 ≤1200 字、TTL 30 天。
  groupNotesEnabled: false,
  // G14 群话题检索：开启后注册 searchGroupTopics 工具（仅群聊可用）；按需读最近 ≤300 条原文与 ≤200 条群记忆，无常驻缓存。
  groupTopicSearchEnabled: false,
  // X3 模型负载均衡：开启后同协议同模型有 ≥2 个健康条目时按占用/健康选路并占位；
  // 进程内租约表上限 500 条、TTL 2 分钟，无定时器；关闭时请求路径与原先一致。
  providerLoadBalanceEnabled: false,

  // 工作代理（仅 Bot 主人；原「服务器运维智能体」升级版：服务器运维 + 办公干活 + 文件/网页/脚本）
  // 入口：主人在对话里直接提需求，主 bot 调用 work_agent 工具转交给工作代理自主执行。
  // 可用条件：总开关 + 智能模式 + 主人身份 + 场景（群聊需单独放开）；固定全权执行，仅硬拒命令会被拒绝。
  enableServerOps: false, // 总开关：关闭时主模型看不到 work_agent 工具，子代理也会拒绝执行
  serverOpsAllowGroup: false, // 是否允许主人在群聊中使用工作代理（默认仅私聊，避免群内误触与工具前缀分叉）
  workAgentProviderId: '', // 工作代理使用的模型供应商 ID（锅巴里选）；留空跟随全局默认对话模型
  workAgentMaxSteps: 10, // 工作代理单次任务最多执行步数（1–20；步数越多消耗的 token 越多）
  serverOpsWorkdir: '', // 默认工作目录，空 = 进程当前目录
  serverOpsTimeoutSeconds: 30, // 单条 shell 命令默认超时秒数（1–300）
  serverOpsMaxOutputChars: 16000, // 回填模型与网页抓取的输出字符上限（≥1000）
  serverOpsAuditRetentionDays: 30, // 审计日志保留天数（≥1）
  serverOpsRedactSecrets: true, // 输出/命令/审计统一脱敏

  // MCP 协议配置
  enableMcp: false, // 是否启用通用的 MCP 协议
  mcpServers: `{
  "mcpServers": {
    "nocturne_memory": {
      "enabled": false,
      "command": "python",
      "args": ["/root/nocturne_memory/backend/mcp_server.py"],
      "env": {
        "NAMESPACE": "default"
      }
    }
  }
}`, // 通用 MCP 服务器的配置列表，JSON 格式

  // 上下文注入（Context Injection）：每轮/会话首轮把 hookServers 条目的响应追加进 system 末尾（docs/adr/0016）
  enableHooks: false, // 是否启用上下文注入；条目列表见 hookServers，修改后需重启生效
  hookServers: `{
  "hookServers": []
}`, // 上下文注入条目列表，JSON 格式；条目字段 enabled/url(或 server 引用)/headers/timeout/maxChars/when，面板可编辑

  // AnythingLLM 知识库配置
  anythingllm_enable: false, // 是否启用 AnythingLLM 知识库功能
  anythingllm_baseUrl: 'http://localhost:3001', // AnythingLLM 服务地址
  anythingllm_apiKey: '', // AnythingLLM API 密钥（在 AnythingLLM 设置中获取）
  anythingllm_defaultWorkspace: 'general-knowledge', // 默认工作区 slug
  anythingllm_timeout: 30000, // 请求超时时间（毫秒）
  anythingllm_maxRetries: 3, // 最大重试次数
  anythingllm_mode: 'query', // 查询模式: chat(带上下文对话) 或 query(仅检索)
  anythingllm_includeSources: true, // 是否在回复中包含引用来源
  anythingllm_cacheEnable: true, // 是否启用查询结果缓存
  anythingllm_cacheTTL: 300000, // 缓存有效期（毫秒，默认 5 分钟）

}
export const providerDefaults = Object.fromEntries(Object.entries(PROVIDER_FIELDS).map(([type, fields]) => [type,
  Object.fromEntries(fields.map(field => [field, lodash.cloneDeep(defaultConfig[field])]))
]))
const legacyDefaults = lodash.cloneDeep(defaultConfig)
for (const field of Object.values(PROVIDER_FIELDS).flat()) delete defaultConfig[field]
for (const field of ['gemini_fallbackModel', 'gemini_vqa_model', 'geminiSearchModel', 'geminiTemperature']) delete defaultConfig[field]
Object.assign(defaultConfig, {
  providerConfigVersion: 1, modelProviders: emptyProviders(), defaultProviderId: '', fallbackProviderId: '',
  // 会话分流：按群/私聊覆盖默认提供商。`providerId` 为空即停用本槽；
  // 面板只可视化前 5 条，第 6 条起靠手改 config.json，面板保存时原样保留。
  enableSessionProviderRule: false, sessionProviderRules: [],
  imageProviderId: '', videoProviderId: '', geminiSearchProviderId: '', translateSource: '',
  // 刻意与 providerConfigVersion 一起放在 legacyDefaults 快照之后：迁移判定要能区分
  // 「用户文件里没有这个键」（老配置，需要迁移）与「默认值」（新装实例，无需迁移）
  toolGroupAdminArrMigration: TOOL_GROUP_ADMIN_ARR_MIGRATION
})

const _path = process.cwd()
let config = {}
let hadConfigFile = false
if (fs.existsSync(`${_path}/plugins/chatgpt-plugin/config/config.json`)) {
  const fullPath = fs.realpathSync(`${_path}/plugins/chatgpt-plugin/config/config.json`)
  const data = fs.readFileSync(fullPath)
  if (data) {
    try {
      config = JSON.parse(data)
      hadConfigFile = true
    } catch (e) {
      logger.error('chatgpt插件读取配置文件出错，请检查config/config.json格式，将忽略用户配置转为使用默认配置', e)
      logger.warn('chatgpt插件即将使用默认配置')
    }
  }
}
/**
 * 数组整体采用用户的值，不按下标合并。
 * lodash.merge 会把数组当成对象按下标合并：用户保存的数组比默认值短时，默认数组末尾的元素会被补回来——
 * 多选工具列表里取消勾选的默认项重启后又出现（或与已选项重复）、清空的列表变回默认值、删掉的预置音色又回来。
 * saveDiff 保存数组时一向整只写入，所以用户配置里的数组总是完整的，整体采用不会丢信息。
 * 必须返回副本：用户没保存过的键会直接拿到 defaultConfig 的数组，而 ScheduleTaskTool 等处是原地 push 后
 * 再 saveDiff——共用同一个数组时默认值被一起改掉，比较结果相等，新增内容就不会写盘。
 */
function useWholeArray(objValue, srcValue) {
  if (Array.isArray(srcValue)) return lodash.cloneDeep(srcValue)
}

/**
 * 向用户保存的 toolGroupAdminArr 追加缺失的项，返回数组是否真的被改动。
 * 只追加、不重排、不覆盖：用户已有的顺序与勾选原样保留，已存在的项不重复加。
 * 返回 false 只表示「这个数组不用改」，**不表示「这次不用迁移」**——标记照样要落盘。
 */
function appendMissingToolGroupAdminArr(rawConfig) {
  const saved = rawConfig.toolGroupAdminArr
  // 没保存过这一项 → 合并时整体采用默认值，新增项本来就在，数组无需追加
  if (!Array.isArray(saved)) return false
  const missing = TOOL_GROUP_ADMIN_ARR_ADDITIONS.filter(key => !saved.includes(key))
  if (!missing.length) return false
  rawConfig.toolGroupAdminArr = [...saved, ...missing]
  return true
}

const configPath = `${_path}/plugins/chatgpt-plugin/config/config.json`
let migrated = false
if (hadConfigFile && config.providerConfigVersion !== 1) {
  const raw = config
  const legacy = raw.modelProviders ? lodash.cloneDeep(raw) : lodash.mergeWith({}, legacyDefaults, raw, useWholeArray)
  // Redis 只在一次迁移时读取，失败则停止加载，避免错误地换成其他账号。
  const oldUse = raw.modelProviders ? 'api' : await globalThis.redis?.get?.('CHATGPT:USE') || 'api'
  migrated = migrateProviders(legacy, providerDefaults, oldUse)
  config = legacy
}

/**
 * toolGroupAdminArr 的一次性迁移，必须在下面与 defaultConfig 合并**之前**执行：
 * 此刻 config 仍持有用户保存的原值，追加进去的项才会被 useWholeArray 整体采用。
 *
 * 两个标记各管一件事，别合并：`migratedToolGroupAdminArr` 决定数组本身要不要显式写盘；
 * `pendingToolGroupAdminArrMarker` 决定这次启动要不要落盘——**只要进过这个分支就必须落盘**。
 * 数组无需追加（用户已经手动勾选过这两项，或本就没保存过这个键）时若因此跳过保存，
 * 标记就永远留不下来，每次启动都重判为「未迁移」，迁移的「首次更新执行一次」也就无从谈起。
 */
let migratedToolGroupAdminArr = false
let pendingToolGroupAdminArrMarker = false
if (hadConfigFile && config.toolGroupAdminArrMigration !== TOOL_GROUP_ADMIN_ARR_MIGRATION) {
  migratedToolGroupAdminArr = appendMissingToolGroupAdminArr(config)
  config.toolGroupAdminArrMigration = TOOL_GROUP_ADMIN_ARR_MIGRATION
  pendingToolGroupAdminArrMarker = true
}

config = lodash.mergeWith({}, defaultConfig, config, useWholeArray)
config.groupReply = normalizeGroupReplyConfig(config.groupReply)
config.avatarReply = normalizeAvatarReplyConfig(config.avatarReply)
normalizeProviders(config, providerDefaults)
config.version = defaultConfig.version

/** 递归清理从本地读取但 defaultConfig 中已经不存在的多余键 */
function removeExtraKeys(target, base) {
  for (const key in target) {
    // 如果 defaultConfig 中没有这个键，则直接从内存中删除
    if (!Object.prototype.hasOwnProperty.call(base, key)) {
      delete target[key];
    } else if (lodash.isPlainObject(target[key]) && lodash.isPlainObject(base[key])) {
      // 如果都是普通对象，则递归往下清理嵌套的多余键
      removeExtraKeys(target[key], base[key]);
    }
  }
}
removeExtraKeys(config, defaultConfig);

// ===================
// 重启后强制设置的选项，不会立刻写入硬盘的 config.json
config.doNotCheckPaintPluginSuccess = true
config.agent_LocalSandboxSwitch = false
config.live2d = false
// ===================

function saveDiff(target) {
  /** 递归判断Diff */
  function deepDiff(obj, base) {
    function changes(object, base) {
      return lodash.transform(object, function (result, value, key) {
        if (!Object.prototype.hasOwnProperty.call(base, key)) {
          return;
        }
        if (!lodash.isEqual(value, base[key])) {
          result[key] = (lodash.isPlainObject(value) && lodash.isPlainObject(base[key]))
            ? changes(value, base[key])
            : value;
        }
      });
    }
    return changes(obj, base);
  }

  try {
    const candidate = lodash.cloneDeep(target)
    candidate.groupReply = normalizeGroupReplyConfig(candidate.groupReply)
    candidate.avatarReply = normalizeAvatarReplyConfig(candidate.avatarReply)
    normalizeProviders(candidate, providerDefaults)
    const nestedChange = deepDiff(candidate, defaultConfig)
    // 版本与空表单必须显式持久化，不能被差量保存省略后再次触发旧配置迁移。
    // TODO: 2个月后(2027年1月8日)移除 commit 5bb9f8a61d68982f97ac8d52afbca2979c9fbe11 及之前初代的配置文件迁移源码
    nestedChange.providerConfigVersion = 1
    nestedChange.modelProviders = candidate.modelProviders
    // 迁移标记同理必须显式落盘：它的值恰好等于 defaultConfig 里的值，差量保存会把它整条略过，
    // 于是下次启动又判定为「未迁移」，用户在锅巴里取消掉的项会被重新追加回来
    nestedChange.toolGroupAdminArrMigration = TOOL_GROUP_ADMIN_ARR_MIGRATION
    // 迁移当次数组本身也要显式落盘：追加后可能与默认值完全相同，差量保存会整条略过，
    // 结果标记写成「已迁移」而文件里还是旧数组，两项工具再也补不上（同 modelProviders 的理由）
    if (migratedToolGroupAdminArr) nestedChange.toolGroupAdminArr = candidate.toolGroupAdminArr
    fs.mkdirSync(path.dirname(configPath), { recursive: true })
    const temporary = `${configPath}.${process.pid}.tmp`
    try {
      fs.writeFileSync(temporary, JSON.stringify(nestedChange, null, 2), { mode: 0o600 })
      fs.renameSync(temporary, configPath)
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary)
    }
    Object.assign(target, candidate)
    return true
  } catch (err) {
    logger.error(err)
    return false
  }
}

if (migrated) {
  const backup = `${configPath}.providers-backup-${Date.now()}`
  fs.copyFileSync(configPath, backup, fs.constants.COPYFILE_EXCL)
  fs.chmodSync(backup, 0o600)
  if (!saveDiff(config)) throw new Error('[ChatGPT] 模型提供商迁移保存失败，原配置备份已保留')
  logger.info('[ChatGPT] 模型提供商配置迁移完成，原配置已备份')
}

if (pendingToolGroupAdminArrMarker) {
  if (!saveDiff(config)) {
    // 值已在内存里（本次运行正常），下次启动标记仍未落盘，会重试一次
    logger.error('[ChatGPT] 群管理工具配置迁移保存失败，将在下次启动时重试')
  } else {
    if (migratedToolGroupAdminArr) {
      logger.info(`[ChatGPT] 群管理工具配置迁移完成：已向 toolGroupAdminArr 追加 ${TOOL_GROUP_ADMIN_ARR_ADDITIONS.join(' / ')}`)
    }
    // 已经落盘，之后的保存（如锅巴）走正常差量逻辑，不再无条件写这个数组
    migratedToolGroupAdminArr = false
    pendingToolGroupAdminArrMarker = false
  }
}

/**
 * @description: 随机英文逗号分割的字符串的一个元素
 * @param {*} str 英文逗号分割的字符串
 * @param {*} funcName
 * @return {*}
 */
function randomKeyStr(str, funcName) {
  if (str?.length === 0) return '';
  const keyArr = str?.trim().split(/[,，]/)
  const randomIndex = Math.floor(Math.random() * keyArr.length)
  logger.info(`[chatgpt][${funcName}]随机使用第${randomIndex + 1}个 Key: ${keyArr[randomIndex].replace(/(.{7}).*(.{10})/, '$1****$2')}`)
  return keyArr[randomIndex];
}

/** Config对象 */
export const Config = new Proxy(config, {
  get(target, property) {
    if (property === 'commit') {
      return candidate => {
        const next = lodash.cloneDeep(candidate)
        normalizeProviders(next, providerDefaults)
        if (!saveDiff(next)) throw new Error('配置保存失败')
        Object.assign(target, next)
        return true
      }
    }
    if (property === 'save') { // 对于 config 中对象/对象数组 的修改 Proxy 对象不会执行 set() 所以要手动保存
      return function () {
        return saveDiff(target);
      }
    }
    else if (property === 'getConfig') {
      return function () {
        return config;
      }
    }
    else if (property === 'getGeminiKey')
      return randomKeyStr(findProvider(target, target.defaultProviderId)?.geminiKey || '', property);
    else if (property === 'getTavilyKey')
      return randomKeyStr(target.tavilyKey, property);
    else if (property === 'getBaiduAppBuilderKey')
      return randomKeyStr(target.baiduAppBuilderKey, property);
    else if (property === 'getFishApiKey')
      return randomKeyStr(target.fishApiKey, property);
    else if (property === 'get_draw_PluginCharactersList') {
      return function () {
        const defaultJson = { "nahida": "nahida (genshin impact), toddler", "klee": "klee (genshin impact), toddler", "paimon": "paimon (genshin impact), toddler", "bailu": "bailu (honkai: star rail), toddler", "clara": "clara (honkai: star rail), toddler", "last(_|\\s)order|misaka": "last order(Toaru Majutsu no Index), toddler", "sayu": "sayu (genshin impact), toddler", "diona": "diona (genshin impact), toddler", "yaoyao": "yaoyao (genshin impact), toddler", "qiqi": "qiqi (genshin impact), toddler", "furina": "furina (genshin impact), toddler", "Mahiro": "Oyama Mahiro(Onichanhaoshimai), toddler", "arona": "arona (blue archive), toddler", "sora": "sora (blue archive), toddler", "kokona": "kokona (blue archive), toddler", "hoshino": "hoshino (blue archive), toddler", "Koharu": "Shimoe Koharu (Blue archive), toddler", "Gura": "Gawr Gura (Hololive), toddler", "suzuran": "suzuran (arknights), toddler", "Anya": "Anya Forger(SPY×FAMILY), light pink hair, toddler", "AzusaNya": "nakano Azusa(K-ON), toddler", "Azusa": "azusa (blue archive), toddler", "laffey": "laffey (azur lane), toddler", "nachoneko": "nachoneko (indie virtual youtuber), toddler", "ibuki": "tanga ibuki (blue archive), blond hair, toddler", "shun": "shun (small) (blue archive), toddler", "hu(_|\\s)tao": "hu tao (genshin impact), toddler", "Platelet": "girl Platelet (Hataraku Saibou), toddler", "chino": "kafuu chino (gochuumon wa usagi desu ka?), toddler", "shuvi": "shuvi (no game no life), purple hair, long hair, hair_ornament, toddler", "plana": "plana (blue archive), toddler", "kinako": "kinako (40hara), cat girl, cat ear, toddler", "kanna(_|\\s)kamui": "kanna kamui (maidragon), toddler" }
        let userJson = {};
        if (target.draw_PluginCharactersList && target.draw_PluginCharactersList.trim()) {
          try {
            userJson = JSON.parse(target.draw_PluginCharactersList);
          } catch (e) {
            logger.error(`[chatgpt]解析“绘画添加作品名”失败，请重新配置: ${e.message}`);
          }
        }
        return { ...defaultJson, ...userJson };
      }
    }
    else if (property === 'paimon_chou_Fighting_Back') {
      return (1 - target.paimon_chou_reply_text - target.paimon_chou_reply_img - target.paimon_chou_reply_voice - target.paimon_chou_mutepick - target.paimon_chou_paimonChuoMeme - target.paimon_chou_randowLocalPic - target.paimon_chou_dailyEnglish).toFixed(3)
    }

    const type = Object.keys(PROVIDER_FIELDS).find(type => PROVIDER_FIELDS[type].includes(property))
    if (type) {
      const row = findProvider(target, target.defaultProviderId)
      return row?.type === type ? row[property] : undefined
    }
    return target[property]
  },
  set(target, property, value) {
    const candidate = lodash.cloneDeep(target)
    const type = Object.keys(PROVIDER_FIELDS).find(type => PROVIDER_FIELDS[type].includes(property))
    if (type) {
      const row = candidate.modelProviders[type].find(row => row.id === candidate.defaultProviderId)
      if (!row) throw new Error('请先切换到对应协议的模型提供商')
      row[property] = value
    } else candidate[property] = value
    normalizeProviders(candidate, providerDefaults)
    if (!saveDiff(candidate)) throw new Error('配置保存失败')
    Object.assign(target, candidate)
    return true
  }
})
