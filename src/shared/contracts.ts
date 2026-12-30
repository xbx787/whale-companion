import type { LibraryItem } from './libraries'
import type { InputActivity } from './input-activity'
import type { AgentActivity } from './agent-activity'

export type AvatarState = 'idle' | 'thinking' | 'listening' | 'speaking' | 'acting' | 'success' | 'error'
/** 会话的执行模式：`dsh` 是小鲸引擎（DeepSeek Harness），`live` 是 DeepSeek 直连。
 *  旧记录里的 `demo`、`claude_code` 在读取时统一迁移为 `dsh`。 */
export type ModelMode = 'live' | 'dsh'
export function normalizeModelMode(value: unknown): ModelMode | null {
  if (value === 'live') return value
  if (value === 'dsh' || value === 'claude_code' || value === 'demo') return 'dsh'
  return null
}
export function isModelMode(value: unknown): value is ModelMode {
  return value === 'live' || value === 'dsh'
}
export type BubbleLayout = 'empty' | 'composer' | 'composer_attachments' | 'composer_models' | 'full'
/** 展开方向：人物在上半屏时窗口向下，在下半屏时窗口向上（跟随人物）。 */
export type PanelDirection = 'up' | 'down'

/** 聊天面板相对人物的位置；默认上方。 */
export type PanelPlacement = 'top' | 'bottom' | 'left' | 'right'

/** 聊天面板配色；状态色不随它变化。 */
export type PanelTheme = 'dark' | 'light'
/** 当前只有 DSH 内核。旧设置里的 `claude_code` 在读取时归一为 `dsh`。 */
export type AgentKernelKind = 'dsh'
export function normalizeAgentKernelKind(value: unknown): AgentKernelKind | null {
  if (value === 'dsh' || value === 'claude_code') return 'dsh'
  return null
}
export function isAgentKernelKind(value: unknown): value is AgentKernelKind {
  return value === 'dsh'
}

/** Thinking depth: DeepSeek's Anthropic-format effort values plus "off".
 *  Their docs map medium→high, xhigh→high, so we offer only real stops. */
export type EffortLevel = 'off' | 'low' | 'high' | 'max'

/** 采样参数默认值：写进 DSH 请求体的 temperature / top_p。
 *  0.4 + 0.01 是 0.0.166 起沿用的保守组合；菜单里的「严谨」「活泼」预设
 *  就是这两组数的快捷方式。 */
export const DEFAULT_TEMPERATURE = 0.4
export const DEFAULT_TOP_P = 0.01
/** 采样参数可调范围，设置校验和菜单滑条共用。 */
export const TEMPERATURE_RANGE = { min: 0, max: 2 } as const
export const TOP_P_RANGE = { min: 0.01, max: 1 } as const

/** 角色右上角状态点的显示方式：关闭、浮动展开（逐个从角色内部浮出）、常驻。 */
export type StatusDotMode = 'off' | 'float' | 'always'
export const DEFAULT_STATUS_DOT_MODE: StatusDotMode = 'always'



/** Overall UI size: one step up from "small" (the shipped look) is "medium",
 *  then "large". Every window derives its type scale from this. */
export type UiSize = 'small' | 'medium' | 'large'

/** 桌面人物的大小档：小 = 当前 128px 长边，中 = 之前的 139.5px，大 = 152px。 */
export type AvatarSize = 'small' | 'medium' | 'large'

/** 工具行右侧信息的详细程度：full = 参数/改动行数都显示；brief = 只留很短
 *  的参数预览；name = 只显示工具名和状态。 */
export type ToolRowDetail = 'full' | 'brief' | 'name'

/** The desktop portrait implementation. `live2d-preview` is deliberately a
 * fixed technical preview rather than an arbitrary model URL. */
export type AvatarRenderer = 'sprite' | 'live2d-preview'

export function isAvatarRenderer(value: unknown): value is AvatarRenderer {
  return value === 'sprite' || value === 'live2d-preview'
}

/** The portrait's visible rectangle inside the avatar window, in window
 *  coordinates. The renderer measures the trimmed artwork and reports it so
 *  the window hit shape covers the character and nothing else. */
export interface AvatarBox {
  x: number
  y: number
  width: number
  height: number
}

/** The CLI's /goal state: a condition it re-checks before every stop. */
export interface AgentGoal {
  condition: string
  phase: 'requested' | 'confirmed' | 'stopping' | 'unverified'
  /** 暂停后对话停下时不再自动发继续消息；当前回合不受影响。 */
  paused?: boolean
  /** Only SDK active_goal events can confirm an iteration count. */
  iterations?: number
  startedAt: string
  statusMessage?: string
  /** Why the goal's own stop hook did not consider it met last round. */
  lastReason?: string
}

export type TaskStatus =
  | 'idle'
  | 'planning'
  | 'awaiting_approval'
  | 'executing'
  | 'verifying'
  | 'done'
  | 'failed'
  | 'cancelled'

export interface TimelineEntry {
  id: string
  time: string
  kind: 'user' | 'assistant' | 'system' | 'tool' | 'thinking' | 'subagent'
  text: string
  /** System notices only: `error` renders as a warning, apart from the
   *  ordinary muted notice line. */
  tone?: 'error' | 'success'
  /** 失败的系统消息可带上一轮用户原文，面板据此显示“重试”。 */
  retryText?: string
  /** 系统事件的小标签，例如“上下文压缩”“重启恢复”。 */
  tag?: string
  endedAt?: string
  /** Settled usage and price of the task this user message started. Kept with
   *  the turn so past footers survive switching conversations or restarting. */
  metrics?: TaskMetrics
  /** A message steered into a turn that was already running: it belongs to
   *  that turn in place — no second avatar, no rail mark — instead of
   *  opening a block of its own. */
  interrupted?: boolean
  /** A restart boundary: render as a line with the text in the middle and
   *  start a new segment instead of showing a user bubble. */
  divider?: boolean
  /** 这一轮在模型开始产出之前就被停止/退出打断了：消息留在时间线上，但
   *  没有回答。面板据此写明“没有发出”，不再留下一个「用时 00:00」的空回合。 */
  halted?: boolean
  /** Image attachments the message carried, so the panel can show the pictures
   *  themselves instead of a file list. */
  images?: Array<{ name: string; path: string }>
  /** Present when another local conversation/agent injected this message.
   *  The badge is shown where the user's avatar normally sits. */
  sender?: {
    name: string
    badge: string
    /** true 时只显示名字标签，头像仍用当前用户头像。 */
    keepAvatar?: boolean
    /** 目标端名字。有值时这一行渲染成「来源框 → 目标框」的双圆角矩形。 */
    target?: string
    /** 来源端：phone 手机端、pc 电脑端、internal 电脑端内部转发；缺省按旧单标签渲染。 */
    side?: 'pc' | 'phone' | 'internal'
  }
  tool?: {
    toolUseId: string
    name: string
    status: 'running' | 'done' | 'error'
    input?: string
    output?: string
    /** 开始时刻与耗时，给工具行右侧显示「这条命令跑了多久」。 */
    startedAt?: string
    durationMs?: number
    /** Stable animation semantic derived from the adapter's tool kind/name. */
    activity?: AgentActivity
    /** Image files returned by the tool, opened with the system viewer on demand. */
    images?: Array<{ name: string; path: string }>
  }
  /** 对话内的子代理条目：名字、状态、步骤都挂在这里，和消息一起滚动。 */
  subagent?: SubagentTask
}

export type SubagentStatus = 'running' | 'completed' | 'failed' | 'stopped'

/**
 * One Task-tool subagent as the SDK reports it. Read-only: the panel draws a
 * robot head per task and expands the row into these fields plus the child's
 * own timeline. `timeline` is capped by the main process; it is a snapshot,
 * not a second full transcript.
 */
export interface SubagentTask {
  taskId: string
  /** The Task tool_use block that started this subagent. */
  toolUseId?: string
  description: string
  subagentType?: string
  status: SubagentStatus
  /** Progress and notification usage, as the SDK counted them. */
  toolUses?: number
  totalTokens?: number
  durationMs?: number
  lastToolName?: string
  /** One-line progress summary, when the SDK supplies one. */
  summary?: string
  /** True once the task runs without blocking the main turn. */
  isBackgrounded?: boolean
  /** Set when this subagent was spawned from inside another one. */
  parentTaskId?: string
  /** Local receive time, used for the live elapsed label and retention. */
  startedAt?: string
  endedAt?: string
  timeline?: TimelineEntry[]
}

export interface ProposedAction {
  id: string
  tool: 'write_test_note'
  description: string
  target: string
  content: string
  risk: 'read' | 'write' | 'execute'
}

export interface UserAttachment {
  name: string
  content: string
  /** Canonical absolute path of a file explicitly dropped by the user. */
  path?: string
}

export interface BalanceLine {
  currency: 'CNY' | 'USD'
  total: string
  granted: string
  toppedUp: string
}

export interface BalanceSnapshot {
  available: boolean
  balances: BalanceLine[]
  checkedAt: string
}

/** 展开面板的最小尺寸：拖拽手柄与窗口布局共用同一套钳制。 */
export const PANEL_MIN_WIDTH = 420
export const PANEL_MIN_HEIGHT = 420

/** 自动压缩上下文的百分比阈值：默认 80，可在 50–90 之间用滚轮调整。 */
export const AUTO_COMPACT_DEFAULT_PERCENT = 80
export const AUTO_COMPACT_MIN_PERCENT = 50
export const AUTO_COMPACT_MAX_PERCENT = 90

export function isAutoCompactPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) &&
    value >= AUTO_COMPACT_MIN_PERCENT && value <= AUTO_COMPACT_MAX_PERCENT
}

/** 面板闲置多久后自动收起，单位分钟。只允许这几档，默认 10 分钟。 */
export const PANEL_AUTO_COLLAPSE_CHOICES = [1, 5, 10, 20, 30, 60] as const
export const PANEL_AUTO_COLLAPSE_DEFAULT_MINUTES = 10

export function isPanelAutoCollapseMinutes(value: unknown): value is number {
  return typeof value === 'number' && (PANEL_AUTO_COLLAPSE_CHOICES as readonly number[]).includes(value)
}

/** 吐槽模式的几档参数。 */
export const ROAST_INTERVAL_CHOICES = [1, 3, 5, 8, 10, 15] as const
export const ROAST_IDLE_CHOICES = [5, 10, 15, 30] as const
export const ROAST_BURST_CHOICES = [3, 5, 8] as const

export function isRoastInterval(value: unknown): value is number {
  return typeof value === 'number' && (ROAST_INTERVAL_CHOICES as readonly number[]).includes(value)
}

export function isRoastIdlePause(value: unknown): value is number {
  return typeof value === 'number' && (ROAST_IDLE_CHOICES as readonly number[]).includes(value)
}

export function isRoastBurstLimit(value: unknown): value is number {
  return typeof value === 'number' && (ROAST_BURST_CHOICES as readonly number[]).includes(value)
}

/** 偷窥模式的读屏间隔，单位秒：30 秒到 5 分钟。 */
export const PEEK_INTERVAL_CHOICES = [30, 60, 90, 120, 180, 240, 300] as const

export function isPeekInterval(value: unknown): value is number {
  return typeof value === 'number' && (PEEK_INTERVAL_CHOICES as readonly number[]).includes(value)
}

export interface ConversationSettings {
  visibleConversationTabs: number
  /** 手动关掉的顶部标签：会话仍在未归档列表，只是不占顶部槽位。 */
  hiddenTabIds?: string[]
  autoArchiveAfterDays: 0 | 7 | 14 | 30
  goalMaxIterations: number
  goalMaxMinutes: number
  memoryEnabled: boolean
  /** How deep the model thinks. Values are exactly what DeepSeek accepts on
   *  both wire formats; the app rewrites every outgoing request to match. */
  effort: EffortLevel
  /** 采样参数：内核补丁会写进请求体，设置页可调。 */
  temperature?: number
  topP?: number
  /** 角色右上角状态点：关闭 / 浮动展开 / 常驻。 */
  statusDotMode?: StatusDotMode
  /** Named Anthropic-compatible endpoints the model menu can switch between. */
  modelProfiles: ModelProfile[]
  /** The profile in use; null falls back to the launch environment. */
  activeModelProfileId: string | null
  /** Whether finished conversations get a model-refined title (the first-line
   *  fallback title is always written). */
  enableAutoTitleGeneration: boolean
  /** Whether message rows show their clock time. */
  showMessageTimestamps: boolean
  /** 是否在消息头部显示来源/目标标签；默认显示。 */
  showSenderBadges?: boolean
  /** 跨对话传话的来源/目标样式：chip 是与输入框同款的圆角胶囊，card 是旧的双框卡片。 */
  senderRouteStyle?: 'chip' | 'card'
  /** 时间线使用紧凑行距；默认关闭。 */
  compactTimeline?: boolean
  /** What the assistant calls the user, and what the user calls it. */
  userName: string
  assistantName: string
  /** File name inside the avatars directory, or null for the glyph default. */
  userAvatar: string | null
  assistantAvatar: string | null
  /** The quick tabs' arrangement, by conversation id. The store keeps every
   *  conversation in the list — dragging rewrites it, deletions prune it, and
   *  ids the user never placed simply follow by recency. */
  tabOrder: string[]
  /** The expanded panel's size, as the user dragged it. Absent means "use the
   *  default full-height panel". The compact bubble keeps its fixed size. */
  panelSize?: { width: number; height: number }
  /** 聊天面板贴在人物的哪一侧；缺省按“上方”。 */
  panelPlacement?: PanelPlacement
  /** 聊天面板的配色；缺省深色。状态色两套共用。 */
  panelTheme?: PanelTheme
  /** The whole interface's type scale. "small" is the original look. */
  uiSize: UiSize
  /** 桌面人物的显示大小；命中区和窗口都跟着它走。 */
  avatarSize: AvatarSize
  /** 聊天面板的不透明度 0-100；100 完全不透明。 */
  windowOpacity?: number
  /** 桌面人物本体的不透明度 0-100；100 完全不透明，与面板分开控制。 */
  avatarOpacity?: number
  /** 工具行显示多少细节。缺省按 brief 处理。 */
  toolRowDetail?: ToolRowDetail
  /** 桌面人物的渲染实现。缺失或无效的旧数据回退到标准插画。 */
  avatarRenderer?: AvatarRenderer
  /** 是否允许模型联网搜索/抓取。关闭时工具直接从工具列表移除，并在
   *  人设里明确告知不可搜索，避免模型反复尝试。 */
  webSearchEnabled?: boolean
  /** 技能市场启用的来源 id；缺省为 Anthropic 官方 + Superpowers。 */
  skillMarketSources?: string[]
  /** 当前人设预设（xiaojing / rin / rem / yui / yukino），同时决定人设文字、
   *  对话头像和桌面主角色。 */
  personaId?: string
  /** Agent 内核；缺失表示 Claude Code。切换只影响之后创建的运行时。 */
  agentKernel?: AgentKernelKind
  /** 上下文用到多少百分比时自动压缩，50–90，默认 80。 */
  autoCompactPercent?: number
  /** 面板闲置多少分钟且没有任务运行时自动收起；缺省 10，只允许指定几档。 */
  panelAutoCollapseMinutes?: number
  /** 吐槽模式：开启后在余额位置常驻轮换吐槽卡。 */
  roastEnabled?: boolean
  /** 自动轮换间隔，分钟；缺省 8，只允许指定几档。 */
  roastIntervalMinutes?: number
  /** 超过这么多分钟没有交互就暂停自动轮换；缺省 10。 */
  roastIdlePauseMinutes?: number
  /** 连续自动轮换多少次后间隔翻倍；缺省 5。 */
  roastBurstLimit?: number
  /** 吐槽提示词；留空使用内置提示词。 */
  roastPrompt?: string
  /** 眼睛模式：定时截屏交给模型分析，默认关。 */
  eyeEnabled?: boolean
  /** 偷窥模式多久看一次屏幕，秒；缺省 60，30 秒到 5 分钟。 */
  eyeIntervalSeconds?: number
  /** Claude Code 的回答风格；空值表示跟随 CLI 默认。 */
  outputStyle?: string
  /** 追加在人设之后的额外指令，留空表示不加。 */
  appendSystemPrompt?: string
  /** 新内容到达时是否自动跟随到底部。默认开启。 */
  autoScroll?: boolean
  /** 文件编辑类工具行是否默认展开。默认关闭。 */
  expandFileEditsByDefault?: boolean
  /** 会话库排序：最近更新或创建时间。默认最近更新。 */
  sessionSort?: 'updated' | 'created'
  /** 自动生成标题时使用的语言；auto 跟随对话语言。 */
  titleLocale?: 'auto' | 'zh' | 'en'
  /** 自动生成标题使用的 DeepSeek 模型。 */
  titleModel?: string
  /** 是否加载 ~/.claude 的用户设置（权限、hooks、输出风格等）。默认开启。 */
  loadUserSettings?: boolean
}

/** One named model endpoint. Main-process storage encrypts credentials;
 *  renderer snapshots contain only configured flags, never secret values. */
export interface ModelProfile {
  id: string
  /** Display name, e.g. 深度求索. */
  name: string
  /** Anthropic-compatible base URL; requests go to `${baseUrl}/v1/messages`. */
  baseUrl: string
  apiKey: string
  /** Public settings snapshots carry these flags and never the stored secret. */
  apiKeyConfigured?: boolean
  extraEnvConfigured?: boolean
  needsKeyReentry?: boolean
  /** Main model id, e.g. deepseek-chat. */
  model: string
  /** Small/fast model for background work; falls back to `model`. */
  smallModel?: string
  /** Extra KEY=VALUE lines merged into the CLI environment (advanced). */
  extraEnv?: string
  /** 停用的配置仍保留在列表里，但不会被选中或出现在模型切换菜单。 */
  enabled?: boolean
}

export interface ConversationSummary {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  /** Last real message activity; listing order and date groups use this so a
   *  rename or pin does not move the row. Older records fall back to updatedAt. */
  lastActivityAt: string
  archivedAt: string | null
  pinnedAt: string | null
  mode: ModelMode
  taskStatus: TaskStatus
  messageCount: number
  preview: string
}

export interface ConversationLibraryState {
  settings: ConversationSettings
  activeConversationId: string | null
  conversations: ConversationSummary[]
}

export type ConversationBatchAction = 'archive' | 'restore' | 'delete' | 'pin' | 'unpin'
export type ConversationBatchSkipReason =
  | 'not_found' | 'busy' | 'already_archived' | 'not_archived'
  | 'archived' | 'already_pinned' | 'not_pinned'
export interface ConversationBatchResult {
  action: ConversationBatchAction
  /** One outcome per distinct requested ID, in selection order. */
  outcomes: Array<
    { id: string; status: 'updated' } |
    { id: string; status: 'skipped'; reason: ConversationBatchSkipReason }
  >
}

export interface PendingMessage {
  id: string
  text: string
  attachments: UserAttachment[]
  createdAt: string
  /** A restart divider: opens a new segment but renders as a cut line. */
  divider?: boolean
  /** 跨端/内部转发的来源与目标；发送时落到用户条目上。 */
  sender?: TimelineEntry['sender']
}

export interface ContextUsageSnapshot {
  status: 'available' | 'unavailable'
  /** 这是上次保存的读数，运行时刷新失败时不清空，只标记为旧值。 */
  stale?: boolean
  compactionOutcome?: 'compacted' | 'not_needed'
  usedTokens?: number
  maxTokens?: number
  usedPercent?: number
  remainingTokens?: number
  remainingPercent?: number
  autoCompactThresholdTokens?: number
  autoCompactThresholdPercent?: number
  checkedAt?: string
}

/**
 * Main-model token throughput, split the way the endpoint billed it: cache hits
 * cost a fraction of fresh input, and output is priced on its own. The split is
 * optional — the direct DeepSeek path only reports a total.
 */
export interface TaskUsage {
  total: number
  input?: number
  output?: number
  cacheRead?: number
  cacheCreate?: number
}

/** Real usage for the current task. Token count covers the main model loop only. */
export interface TaskMetrics {
  startedAt: string
  finishedAt?: string
  usedTokens?: number
  usage?: TaskUsage
  /** Mark recovered historical usage separately from live SDK accounting. */
  usageSource?: 'transcript_estimate'
  /** This turn's charge at the price tier in force when it finished. Absent
   *  when token buckets or the applicable price are unknown. */
  spentYuan?: number
  /** 记账时（这一轮结束那一刻）所落的峰谷档，随记录一起持久化。账单的乘数
   *  展示按它走：峰时跑的轮永远按峰时看，不看「此刻几点」。 */
  priceTier?: 'peak' | 'off_peak'
  /** 连续生成的累计时长（毫秒）——token/s 的分母，不含工具执行与等待。
   *  旧记录没有这个字段，展示时回退到整轮墙钟。 */
  generationMs?: number
}

/** DSH's sandbox presets, plus the app's own self-evolution tier.
 *
 *  `read-only` forbids writes, `workspace-write` allows changes inside the
 *  workspace and asks when DSH requests consent, `danger-full-access` runs
 *  without sandbox prompts, and `selfEvolve` is full access plus app-level
 *  source editing, packaging, restart, and cross-restart continuation. */
export type ApprovalMode = 'read-only' | 'workspace-write' | 'danger-full-access' | 'selfEvolve'

export function isApprovalMode(value: unknown): value is ApprovalMode {
  return value === 'read-only' || value === 'workspace-write' ||
    value === 'danger-full-access' || value === 'selfEvolve'
}

/** Old records used Claude's names. Map them onto the DSH presets so a
 *  conversation saved before the migration keeps its effective permission. */
export function normalizeApprovalMode(value: unknown): ApprovalMode {
  if (value === 'read-only' || value === 'workspace-write' ||
      value === 'danger-full-access' || value === 'selfEvolve') return value
  if (value === 'plan') return 'read-only'
  if (value === 'default' || value === 'acceptEdits') return 'workspace-write'
  if (value === 'bypassPermissions') return 'danger-full-access'
  return 'workspace-write'
}

/** A compaction in progress: `auto` marks the CLI's own threshold-triggered
 *  one, as opposed to the app's pre-send compact or a manual /compact. */
export interface CompactionState {
  active: boolean
  auto: boolean
}

/** One tool call parked until the user allows or denies it. */
export interface ToolPermissionRequest {
  id: string
  tool: string
  /** One human-readable line: what it wants to do. */
  summary: string
  /** The call's input, pretty-printed and capped, for the expanded view. */
  input: string
}

/** 插件市场里一个本地插件的摘要。 */
 export interface PluginSummary {
  id: string
  name: string
  version: string
  description?: string
  skills: number
  connectors: number
  agents: number
  hooks: number
}

/** One choice inside an ask-user question; the description shows under the label. */
export interface AskQuestionOption {
  label: string
  description?: string
}

/** One question the assistant parked and the panel is showing. `key` is the
 *  answer map's key: the CLI's question id when present, the question text
 *  otherwise — the same key the CLI matches answers back with. */
export interface AskQuestion {
  key: string
  question: string
  header?: string
  options: AskQuestionOption[]
  multiSelect: boolean
}

/** The AskUserQuestion call waiting for the user; answered in the composer's place. */
export interface AskQuestionRequest {
  id: string
  questions: AskQuestion[]
}

/** The ExitPlanMode call waiting for the user; the plan text comes from the
 *  call's own input, and approving it is what lets the CLI leave plan mode. */
export interface PlanApprovalRequest {
  id: string
  plan: string
}

/** 手机 DSH Go 的一个会话；只存在于手机，不并进本机库。 */
export interface PhoneSession {
  sessionId: string
  title: string
  running: boolean
  updatedAt?: string
}

/** 局域网扫描到的一台手机。 */
export interface PhoneCandidate {
  host: string
  address: string
  source: 'adb' | 'scan'
}

/** 更新检查结果：当前版本、最新版本与下载入口。 */
export interface UpdateStatus {
  current: string
  latest: string
  url: string
  updateAvailable: boolean
  checkedAt: string
  message: string
}

export interface UpdateDownloadProgress {
  receivedBytes: number
  totalBytes: number
}

export interface UpdateDownloadResult {
  ok: boolean
  message: string
  path?: string
  sha256?: string
  bytes?: number
}

/** 本地语音模型：包内只带引擎，模型按需下载。 */
export interface VoiceModelStatus {
  state: 'missing' | 'downloading' | 'ready' | 'error'
  receivedBytes: number
  totalBytes: number
  file: string
  error?: string
}

export interface PhoneLinkStatus {
  state: 'idle' | 'scanning' | 'connecting' | 'connected' | 'error'
  host?: string
  error?: string
  autoConnect: boolean
}

/** 设置页「进程」的一行：任务管理器里所有 Electron 进程都叫小鲸，
 *  这里按 PID 换回实际功能。 */
export interface ProcessInfo {
  pid: number
  role: string
  kind: 'main' | 'gpu' | 'renderer' | 'utility' | 'engine' | 'other'
  memoryMB: number | null
}

export interface ProcessSnapshot {
  at: string
  totalMB: number
  processes: ProcessInfo[]
}

export interface PhoneMessageRecord {
  role: 'user' | 'assistant'
  text: string
}

/** Question key → chosen label (labels array for multiSelect); free text allowed. */
export type AskAnswers = Record<string, string | string[]>

export interface AppCommandOption {
  name: string
  description: string
  kind: 'command' | 'skill'
  source: 'user' | 'project' | 'builtin'
}

export type SlashUiAction = 'sessions' | 'model' | 'help'

export interface WorkspaceFileOption {
  relativePath: string
  name: string
  /** Older renderer mocks omit this; new search results distinguish folders. */
  kind?: 'file' | 'directory'
}

/** 当前内核在握手后能确认的能力；缺省字段表示还不知道。 */
export interface AgentCapabilities {
  /** 模型是否声明了图片输入（true 才会把图片内联发给模型）。 */
  imageInput?: boolean
}

export interface AppSnapshot {
  mode: ModelMode
  avatarState: AvatarState
  taskStatus: TaskStatus
  /** Current foreground tool semantic. It clears when no tool is running. */
  agentActivity?: AgentActivity
  timeline: TimelineEntry[]
  /** Monotonic timeline version. When `timelinePartial` is set, `timeline`
   *  carries only the entries changed since the renderer's last applied
   *  revision (upsert by id); otherwise it is the full history. */
  timelineRevision: number
  /** True when `timeline` is an incremental update, not the whole history. */
  timelinePartial?: boolean
  /** 主进程只下发尾部一段时，这里是整段对话的总条数；渲染层据此决定还要不要往前拉。 */
  timelineTotal?: number
  proposal?: ProposedAction
  currentTask?: string
  modelReady: boolean
  dshReady: boolean
  /** Which conversation this snapshot describes (the displayed one). The
   *  renderer resets its timeline-revision bookkeeping when it changes. */
  conversationId?: string
  /** 工作区绝对路径；时间线用它把长路径缩成 `~/…`。 */
  workspace?: string
  conversationLibrary?: ConversationLibraryState
  pendingMessages?: PendingMessage[]
  /** 插话已投递给模型、还没轮到显示时，队列区用它提示“正在插话”。 */
  steering?: { text: string; startedAt: string }
  contextUsage?: ContextUsageSnapshot
  contextCompacting?: boolean
  /** True while the CLI compacts on its own at the auto threshold; the status
   *  row then says "正在自动压缩上下文" instead of staying silent. */
  contextCompactingAuto?: boolean
  taskMetrics?: TaskMetrics
  /** What this conversation has cost so far, in yuan, priced by the DeepSeek
   *  peak/off-peak tier each turn settled in. */
  conversationSpentYuan?: number
  effort?: EffortLevel
  /** Planned-first mode: the session researches and proposes, then implements. */
  planMode?: boolean
  /** null or absent means no goal is active. */
  goal?: AgentGoal | null
  /** The inline question waiting for an answer; absent or null means none. */
  question?: AskQuestionRequest | null
  /** The plan waiting for approval; absent or null means none. */
  plan?: PlanApprovalRequest | null
  /** The tool call waiting for the user's allow/deny; absent or null means none. */
  permission?: ToolPermissionRequest | null
  /** The conversation's permission mode; absent matches the old auto-approve. */
  approvalMode?: ApprovalMode
  /** Live Task-tool subagents; absent or empty means none. */
  subagents?: SubagentTask[]
  /** 当前内核是否支持后台运行/停止/转达子代理；缺省视为支持。DSH 只有
   *  子代理工具调用，宿主没有这些控制，托盘据此隐藏按钮。 */
  subagentControls?: boolean
  /** The last approved plan, kept after plan mode ends for the task strip. */
  approvedPlan?: string
  /** Why the queued messages stopped draining (goal budget, stop, persona). */
  queuePauseReason?: string
}

/** An in-memory side conversation attached to the currently displayed chat.
 * The model state is public UI data; its history and credentials stay in main. */
export interface SideChatSnapshot {
  sessionId: string | null
  parentConversationId: string | null
  expanded: boolean
  queuePaused: boolean
  pauseReason?: string
  snapshot: AppSnapshot | null
  pendingMessages: PendingMessage[]
}

export interface VoiceConfig {
  siliconFlowAvailable?: boolean
  siliconFlowModel?: string
  siliconFlowBaseUrl?: string
  ttsAvailable?: boolean
  ttsModel?: string
  voice?: string
  speed?: number
  autoSpeak?: boolean
  needsKeyReentry?: boolean
}

/** Renderer-facing voice settings. It never carries the API key itself. */
export interface VoiceSettingsPublic {
  keyConfigured: boolean
  envKeyAvailable: boolean
  needsKeyReentry: boolean
  protectionUnavailable: boolean
  loadError: boolean
  voice: string
  speed: number
  autoSpeak: boolean
  baseUrl: string
  sttModel: string
  ttsModel: string
  lastDocumentJob?: VoiceJobProgress
}

export interface VoiceSettingsPatch {
  apiKey?: string
  clearKey?: boolean
  importEnvKey?: boolean
  voice?: string
  speed?: number
  autoSpeak?: boolean
  baseUrl?: string
}

export interface VoiceJobProgress {
  jobId: string
  phase: 'preparing' | 'synthesizing' | 'finalizing' | 'done' | 'cancelled' | 'failed'
  completed: number
  total: number
  outputDir?: string
  message?: string
}

export interface PetAPI {
  getSnapshot(): Promise<AppSnapshot>
  getSideChat(): Promise<SideChatSnapshot>
  openSideChat(): Promise<SideChatSnapshot>
  setSideChatExpanded(sessionId: string, expanded: boolean): Promise<SideChatSnapshot>
  discardSideChat(sessionId: string): Promise<void>
  sendSideChatMessage(sessionId: string, text: string, attachments?: UserAttachment[], strategy?: 'queue' | 'steer'): Promise<void>
  stopSideChat(sessionId: string): Promise<void>
  interruptSideChat(sessionId: string): Promise<void>
  removeSideQueuedMessage(sessionId: string, messageId: string): Promise<void>
  /** 把临时会话的待发送消息移到 beforeId 之前；beforeId 为 null 表示移到末尾。 */
  moveSideQueuedMessage(sessionId: string, messageId: string, beforeId: string | null): Promise<void>
  steerSideQueuedMessage(sessionId: string, messageId: string): Promise<void>
  approveSideChatAction(sessionId: string, id: string): Promise<void>
  rejectSideChatAction(sessionId: string, id: string): Promise<void>
  answerSideChatQuestion(sessionId: string, id: string, answers: AskAnswers | null): Promise<void>
  answerSideChatPlan(sessionId: string, id: string, approved: boolean): Promise<void>
  getSideChatContextUsage(sessionId: string): Promise<ContextUsageSnapshot>
  compactSideChat(sessionId: string): Promise<void>
  setSideChatModelMode(sessionId: string, mode: ModelMode): Promise<void>
  setSideChatPlanMode(sessionId: string, on: boolean): Promise<void>
  onSideChatSnapshot(callback: (snapshot: SideChatSnapshot) => void): () => void
  /** `conversationId` targets a specific conversation; omitted = the one
   *  currently displayed. Every turn-scoped call below follows that rule. */
  sendMessage(text: string, attachments?: UserAttachment[], strategy?: 'queue' | 'steer', conversationId?: string): Promise<void>
  getPathForFile(file: File): string
  prepareDroppedFile(filePath: string): Promise<UserAttachment>
  preparePastedFile(request: { name: string; data: string }): Promise<UserAttachment>
  readImagePreview(filePath: string): Promise<string | null>
  createConversation(title?: string): Promise<void>
  selectConversation(id: string): Promise<void>
  renameConversation(id: string, title: string): Promise<void>
  setConversationPinned(id: string, pinned: boolean): Promise<void>
  setConversationTabOrder(ids: string[]): Promise<void>
  /** 关掉顶部标签（会话保留在未归档列表）。 */
  setHiddenTabs(ids: string[]): Promise<void>
  archiveConversation(id: string): Promise<void>
  restoreConversation(id: string): Promise<void>
  deleteConversation(id: string): Promise<void>
  /** Destructive actions are confirmed by the caller before this method is invoked. */
  batchManageConversations(action: ConversationBatchAction, ids: string[]): Promise<ConversationBatchResult>
  deleteTurn(conversationId: string, userEntryId: string): Promise<void>
  getContextUsage(conversationId?: string): Promise<ContextUsageSnapshot>
  /** 取 `before` 之前的 `limit` 条历史；分页窗口之外的旧消息靠它补齐。 */
  timelinePage(conversationId: string, before: number, limit: number): Promise<TimelineEntry[]>
  compactConversation(conversationId?: string): Promise<void>
  /** 把当前对话的摘要和最近几轮带进一个新会话，原对话保留。 */
  carryConversation(conversationId?: string): Promise<void>
  /** 本地语音识别：模型状态、按需下载、PCM 识别。 */
  voiceModelStatus(): Promise<VoiceModelStatus>
  downloadVoiceModel(): Promise<VoiceModelStatus>
  cancelVoiceModelDownload(): Promise<void>
  transcribeLocalAudio(samples: Float32Array, sampleRate: number): Promise<{ available: boolean; text: string }>
  /** 手机 DSH Go：状态、局域网扫描、连接、断开、会话列表、读记录、发消息。 */
  phoneStatus(): Promise<PhoneLinkStatus>
  phoneScan(): Promise<PhoneCandidate[]>
  phoneConnect(host: string, password?: string): Promise<PhoneSession[]>
  phoneDisconnect(): Promise<void>
  phoneSessions(): Promise<PhoneSession[]>
  phoneRead(sessionId: string, limit?: number): Promise<PhoneMessageRecord[]>
  phoneSend(sessionId: string, text: string, mode?: 'queue' | 'steer'): Promise<void>
  phoneSetAutoConnect(on: boolean): Promise<void>
  listAppCommands(): Promise<AppCommandOption[]>
  onSlashUiAction(callback: (action: SlashUiAction) => void): () => void
  searchWorkspaceFiles(query: string): Promise<WorkspaceFileOption[]>
  searchConversations(query: string, archived?: boolean): Promise<ConversationSummary[]>
  /** Installed MCP, skill, and plugin entries for the composer's @ picker. */
  listLibraries(): Promise<LibraryItem[]>
  removeQueuedMessage(id: string): Promise<void>
  /** 把待发送消息移到 beforeId 之前；beforeId 为 null 表示移到末尾。 */
  moveQueuedMessage(id: string, beforeId: string | null): Promise<void>
  /** Delivers a queued message into the running turn right now (native steer);
   *  when steering is unavailable it jumps to the front of the queue instead. */
  steerQueuedMessage(id: string): Promise<void>
  approveAction(id: string, conversationId?: string): Promise<void>
  rejectAction(id: string, conversationId?: string): Promise<void>
  /** Submits the inline answer for a parked question; null skips (declines) it. */
  answerQuestion(id: string, answers: AskAnswers | null, conversationId?: string): Promise<void>
  /** Approves (true) or rejects (false) a parked plan; a rejection keeps the
   *  model in plan mode so it can revise and propose again. */
  answerPlan(id: string, approved: boolean, conversationId?: string): Promise<void>
  /** Allows (true) or denies (false) the parked tool call. */
  answerPermission(id: string, decision: 'once' | 'always' | 'deny', conversationId?: string): Promise<void>
  previewFile(path: string): Promise<{ path: string; text: string; truncated: boolean }>
  listPlugins(): Promise<PluginSummary[]>
  installPlugin(id: string): Promise<unknown>
  listAlwaysAllowed(conversationId?: string): Promise<string[]>
  clearAlwaysAllowed(kind?: string, conversationId?: string): Promise<void>
  setApprovalMode(mode: ApprovalMode, conversationId?: string): Promise<void>
  /** The composer text as typed, kept per conversation so closing the window
   *  or the app never loses a half-written message. */
  saveDraft(conversationId: string, text: string): Promise<void>
  getDraft(conversationId: string): Promise<string>
  /** Ends a running goal the only way the CLI accepts: its own /goal clear
   *  command, sent as a turn of its own behind an interrupt of the loop's
   *  current turn. Steered text never reaches it as a command. */
  clearGoal(conversationId?: string): Promise<void>
  /** 暂停/恢复目标：只决定对话停下后是否自动继续。 */
  setGoalPaused(paused: boolean, conversationId?: string): Promise<void>
  stop(conversationId?: string): Promise<void>
  /** 只结束当前正在跑的命令进程，回合和思考继续；找不到进程时返回 false。 */
  stopCommand(conversationId?: string): Promise<boolean>
  /** Aborts what the running turn is executing (a stuck command) while the
   *  session and any queued messages survive. */
  interruptTurn(conversationId?: string): Promise<void>
  /** Moves a blocking foreground subagent into the background so the main turn
   *  continues; false when the SDK matched no foreground task. */
  backgroundTask(toolUseId: string, conversationId?: string): Promise<boolean>
  /** Stops one subagent; the SDK emits task_notification with status stopped. */
  stopTask(taskId: string, conversationId?: string): Promise<void>
  /** Sends a message into one running subagent's own stream. */
  messageSubagent(toolUseId: string, text: string, conversationId?: string): Promise<boolean>
  /** Resumes a queue paused by a stop, a goal budget or a persona switch. */
  resumeQueue(conversationId?: string): Promise<void>
  showPanel(): Promise<void>
  hidePanel(): Promise<void>
  getPanelOpen(): Promise<boolean>
  onPanelOpen(callback: (open: boolean) => void): () => void
  /** 面板相对人物展开的方向；人物越过屏幕中线时会变化。 */
  getPanelDirection(): Promise<PanelDirection>
  onPanelDirection(callback: (direction: PanelDirection) => void): () => void
  /** 面板贴在人物的哪一侧（上/下/左/右）。 */
  getPanelPlacement(): Promise<PanelPlacement>
  onPanelPlacement(callback: (placement: PanelPlacement) => void): () => void
  /** 尾巴应指向的人物中心，相对面板窗口左缘的像素。 */
  onPanelTailX(callback: (x: number) => void): () => void
  /** 全局键鼠活动（用于提示框里的实时按键/鼠标指示）。 */
  onInputActivity(callback: (activity: InputActivity) => void): () => void
  showContextMenu(): Promise<void>
  /** 选中消息文字后右键弹出系统菜单，返回用户选择的动作。 */
  showTextMenu(payload: { text: string }): Promise<'quote' | 'copy' | null>
  setBalanceOpen(open: boolean): Promise<void>
  /** Flips the balance card from the main process, where the real state lives. */
  toggleBalance(): Promise<void>
  onBalanceOpen(callback: (open: boolean) => void): () => void
  getBalance(): Promise<BalanceSnapshot>
  openExternal(url: string): Promise<void>
  /** Opens an app-owned file (such as a tool's image result) in the system viewer. */
  openPath(path: string): Promise<void>
  setBubbleLayout(layout: BubbleLayout, height?: number): Promise<void>
  setBubbleExpanded(expanded: boolean): Promise<void>
  /** Resizes the expanded panel (the window follows on the main process). */
  setPanelSize(width: number, height: number): Promise<void>
  /** 拖拽缩放手柄时，把全局悬浮手柄移到鼠标位置；null 表示收起。 */
  resizeGhost(pos: { x: number; y: number } | null): void
  /** 角色旁的小批准卡：打包/重启等请示用它，绿勾批准、红叉拒绝。 */
  onApprovalRequest(callback: (request: { id: string; title: string; detail?: string }) => void): () => void
  answerApproval(id: string, approved: boolean): void
  /** 退出重启前让立绘做一个告别表情；宿主没提供时界面照常工作。 */
  onFarewell?(callback: () => void): () => void
  /** Reports the trimmed portrait's rectangle so the hit shape follows it. */
  setAvatarBox(box: AvatarBox): Promise<void>
  /** 状态点的实际矩形：人物窗口的命中形状只圈住这些小点，不再用一整块
   *  右上角矩形，否则会盖住面板右下角的按钮。 */
  setStatusDotShapes(rects: Array<{ x: number; y: number; width: number; height: number }>): void
  setModelMode(mode: ModelMode): Promise<void>
  setEffort(level: EffortLevel): Promise<void>
  /** 采样参数：下一次模型回合会重启引擎进程让新值生效。 */
  setSampling(temperature: number, topP: number): Promise<void>
  /** Turns web search/fetch on or off for every new turn. */
  setWebSearchEnabled(on: boolean): Promise<void>
  /** Sets the auto-compaction threshold (50–90 percent). */
  setAutoCompactPercent(percent: number): Promise<void>
  setPlanMode(on: boolean): Promise<void>
  /** Switches the conversation's permission mode (default / acceptEdits /
   *  plan / bypassPermissions). Side chats keep the main conversation's. */
  setApprovalMode(mode: ApprovalMode, conversationId?: string): Promise<void>
  /** Allows (true) or denies (false) the parked tool call. */
  answerPermission(id: string, decision: 'once' | 'always' | 'deny', conversationId?: string): Promise<void>
  previewFile(path: string): Promise<{ path: string; text: string; truncated: boolean }>
  listPlugins(): Promise<PluginSummary[]>
  installPlugin(id: string): Promise<unknown>
  listAlwaysAllowed(conversationId?: string): Promise<string[]>
  clearAlwaysAllowed(kind?: string, conversationId?: string): Promise<void>
  /** Creates or updates one model profile; the first one becomes active. */
  saveModelProfile(profile: ModelProfile): Promise<void>
  deleteModelProfile(id: string): Promise<void>
  /** Activates a profile (null returns to the launch environment). */
  setModelProfile(id: string | null): Promise<void>
  /** Sends one tiny request to the endpoint and reports what came back. */
  testModelProfile(profile: ModelProfile): Promise<{ ok: boolean; message: string }>
  /** 导出会话到用户选择的文件；取消时返回 null。 */
  exportConversation?(conversationId: string): Promise<string | null>
  /** 从文件导入会话并切过去。 */
  importConversation?(): Promise<ConversationLibraryState>
  setEnableAutoTitleGeneration(on: boolean): Promise<void>
  setShowMessageTimestamps(on: boolean): Promise<void>
  setUserNames(userName: string, assistantName: string): Promise<void>
  /** Stores an image as the avatar for `user` or `assistant` (bytes = png/jpeg). */
  setAvatar(kind: 'user' | 'assistant', bytes: number[]): Promise<void>
  /** Data URL of the stored avatar, or null when none is set. */
  readAvatar(kind: 'user' | 'assistant'): Promise<string | null>
  /** Brings the settings window to the front (model management lives there). */
  openSettings(tab?: string): Promise<void>
  /** 上次自动或手动检查到的更新状态；还没检查过时为 null。 */
  updateStatus(): Promise<UpdateStatus | null>
  /** 吐槽卡：手动换一条；主进程推新内容时回调。 */
  refreshRoast(): Promise<string | null>
  onRoastText(callback: (roast: { text: string; at: number } | null) => void): () => void
  /** 偷窥模式截屏时短暂换成探头偷看的表情。 */
  onPeekFace?(callback: (active: boolean) => void): () => void
  /** Opens the first-run configuration wizard (DeepSeek setup). */
  openOnboarding(): Promise<void>
  setAvatarState(state: AvatarState): Promise<void>
  getVoiceConfig(): Promise<VoiceConfig>
  transcribeAudio(request: { bytes: number[]; mimeType: string }): Promise<{ text: string }>
  /** Synthesizes one short segment; cached audio returns without a request. */
  synthesizeSpeech(request: { text: string; voice?: string; speed?: number }): Promise<{
    audioBase64: string
    mimeType: string
    cached: boolean
  }>
  onVoiceConfigChanged(callback: (config: VoiceConfig) => void): () => void
  voiceLog(level: 'info' | 'error', message: string, data?: unknown): Promise<void>
  quit(): Promise<void>
  beginDrag(position: { x: number; y: number }): Promise<void>
  dragMove(position: { x: number; y: number }): Promise<void>
  endDrag(): Promise<void>
  onSnapshot(callback: (snapshot: AppSnapshot) => void): () => void
}

declare global {
  interface Window {
    pet: PetAPI
  }
}
