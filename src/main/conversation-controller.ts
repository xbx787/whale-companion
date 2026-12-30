import { randomUUID } from 'node:crypto'
import type { AgentCapabilities, AppSnapshot, ApprovalMode, AskAnswers, ContextUsageSnapshot, ConversationBatchAction, ConversationBatchResult, ModelMode, ModelProfile, PhoneMessageRecord, TimelineEntry, UserAttachment } from '../shared/contracts'
import { AUTO_COMPACT_DEFAULT_PERCENT, DEFAULT_TEMPERATURE, DEFAULT_TOP_P, PANEL_AUTO_COLLAPSE_DEFAULT_MINUTES, normalizeApprovalMode, normalizeModelMode } from '../shared/contracts'
import { DEEPSEEK_ANTHROPIC_BASE_URL, DEEPSEEK_DEFAULT_MODEL } from './deepseek-endpoint'
import { deleteTurnEntries, type AgentRuntime } from './agent-runtime'
import type { DialogueLine } from './deepseek'
import { containsSensitiveData } from './memory-service'
import { attachmentContext, validAttachmentList } from './local-context'
import { snapshotSessionMentions } from './session-context'
import { snapshotPhoneMentions } from './phone-context'
import { composeCarriedContext, recentTurnText } from './carry-context'
import { parseLibraryMentions, stripLibraryMentions } from '../shared/libraries'
import type { ConversationTarget } from './conversation-tools'
import {
  ConversationStore,
  ConversationStoreError,
  type ConversationLibraryState,
  type ConversationRecord,
  type ConversationSearchOptions,
  type ConversationSettings,
  type ConversationSummary,
  type PendingMessage
} from './conversation-store'

export type SendStrategy = 'queue' | 'steer'

export interface ConversationExport {
  format: 'dsh-conversation'
  version: 1
  exportedAt: string
  conversation: ConversationRecord
}

/** A draft longer than one message could ever be is capped instead of rejected
 *  — the panel saves on a debounce and must never fail loudly mid-typing. */
/** 未归档会话上限：第 9 个不允许创建或恢复。 */
const UNARCHIVED_LIMIT = 8
const MAX_DRAFT_CHARS = 32_000

export interface CompletedTurn {
  conversationId: string
  userText: string
  finalReply: string
  mode: ModelMode
  timeline: TimelineEntry[]
}

/** Resolves installed library keys (`kind:id`) into what the engine accepts.
 *  Unknown or uninstalled keys are dropped from `resolved`. */
export type LibraryLaunchResolver = (keys: string[]) => Promise<{
  resolved: string[]
  mcp: Record<string, unknown>
  plugins: string[]
}>

export interface ConversationTurnHooks {
  memoryContext?: () => Promise<string>
  afterSuccessfulTurn?: (turn: CompletedTurn) => Promise<void>
}

export type ControllerSnapshot = AppSnapshot & {
  conversationLibrary: ConversationLibraryState
  pendingMessages: PendingMessage[]
}

function validateMessage(text: string, attachments: UserAttachment[]): string {
  if (typeof text !== 'string' || !validAttachmentList(attachments)) {
    throw new ConversationStoreError('INVALID_INPUT', '消息格式无效。')
  }
  const clean = text.trim()
  const prompt = [clean, attachmentContext(attachments)].filter(Boolean).join('\n\n')
  if (!prompt || prompt.length > 32_000) {
    throw new ConversationStoreError('INVALID_INPUT', '消息不能为空，且单条消息最多 32000 字。')
  }
  return clean
}

/** The renderer needs the queue controls, never another conversation's frozen
 * source text that was captured for a model request. */
function visiblePending(message: PendingMessage): PendingMessage {
  const { sessionContext: _context, ...visible } = message
  return structuredClone(visible)
}

/**
 * Keeps one AgentRuntime per conversation that has actually run, plus the
 * queue and drain state of each. `activeId` is the *displayed* conversation —
 * switching it never touches a runtime, so any number of conversations can be
 * working in parallel while the panel shows whichever one the user picked.
 */
/** 后台会话空闲多久释放 ACP 子进程。0 或负数关闭回收。
 *  与面板自动收起共用同一个设置：闲置多久收面板，就闲置多久释放进程。
 *  环境变量 DESKTOP_PET_IDLE_DISPOSE_MS 仍可覆盖（测试用）。 */
function idleDisposeMs(settings: ConversationSettings | null | undefined): number {
  const raw = process.env.DESKTOP_PET_IDLE_DISPOSE_MS
  if (raw !== undefined) {
    const value = Number(raw)
    return Number.isFinite(value) ? value : PANEL_AUTO_COLLAPSE_DEFAULT_MINUTES * 60_000
  }
  const minutes = settings?.panelAutoCollapseMinutes ?? PANEL_AUTO_COLLAPSE_DEFAULT_MINUTES
  return minutes * 60_000
}

export class ConversationController {
  private initialized = false
  private initialization: Promise<void> | null = null
  private library: ConversationLibraryState | null = null
  /** The displayed conversation — what every snapshot describes. */
  private activeId: string | null = null
  /** One live runtime per conversation that has sent or been restored. */
  private readonly runtimes = new Map<string, AgentRuntime>()
  /** 空闲回收定时器：按会话分别计时，活跃会话不断续期。 */
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Queue + drain bookkeeping, per conversation. */
  private readonly pending = new Map<string, PendingMessage[]>()
  private readonly drains = new Map<string, { promise: Promise<void>; generation: number }>()
  private readonly drainGenerations = new Map<string, number>()
  /** Explicit stop and goal budget pauses retain the pending queue on disk. */
  private readonly pausedQueues = new Map<string, string>()
  /** A displayed conversation without a runtime is served from this record. */
  private displayedRecord: ConversationRecord | null = null
  /** The last goal key written per conversation (see persistGoalChange). */
  private readonly writtenGoals = new Map<string, string>()
  /** Last subagent task list written per conversation (see persistSubagents). */
  private readonly writtenSubagents = new Map<string, string>()
  private operations: Promise<void> = Promise.resolve()
  /** Last seen readiness flags — a cold snapshot still has to answer them. */
  private readiness = { modelReady: false, dshReady: false }
  private turnHooks: ConversationTurnHooks = {}
  private onDisplayedConversationChange?: (id: string | null) => void
  private onRuntimeConfigurationChange?: (conversationId?: string) => void
  private isSideBusy: (conversationId: string) => boolean = () => false
  private displayEpoch = 0
  /** 退出/重启流程已经开始：不再接受新消息。否则消息只进了内存，回合被
   *  stopAll 静默打断，界面上就剩一条没有回答的用户消息。 */
  private closing = false

  constructor(
    private readonly store: ConversationStore,
    private readonly createRuntime: (conversationId: string, onChange: () => void) => AgentRuntime,
    private readonly onChange: () => void = () => {},
    private readonly onBackgroundError: (error: unknown) => void = () => {},
    private readonly generateTitle?: (source: string, locale?: 'auto' | 'zh' | 'en', model?: string) => Promise<string | null>,
    /** Materialized on first load when no profile exists yet — the launch
     *  environment's own setup, so the model menu never starts empty. */
    private readonly seedProfile?: ModelProfile,
    /** Installed-library lookups for @ references. */
    private readonly resolveLibraries?: LibraryLaunchResolver,
    /** 手机 DSH Go 的会话读取：@手机会话 引用时用。 */
    private readonly loadPhoneSession?: (sessionId: string) => Promise<PhoneMessageRecord[]>,
    /** 承接摘要：为“在新对话中继续”生成一段上下文摘要。失败时应返回 null。 */
    private readonly summarize?: (source: string, model?: string) => Promise<string | null>
  ) {}

  setTurnHooks(hooks: ConversationTurnHooks): void {
    this.turnHooks = hooks
    for (const runtime of this.runtimes.values()) runtime.setMemoryContextProvider(hooks.memoryContext)
  }

  /** Side chats are owned by their main conversation. All paths that change
   * the displayed ID go through setDisplayed or followActive. */
  setDisplayChangeListener(listener: (id: string | null) => void): void {
    this.onDisplayedConversationChange = listener
  }

  setRuntimeConfigurationChangeListener(listener: (conversationId?: string) => void): void {
    this.onRuntimeConfigurationChange = listener
  }

  setSideBusyPredicate(predicate: (conversationId: string) => boolean): void {
    this.isSideBusy = predicate
  }

  displayedConversationId(): string | null { return this.activeId }
  displayedConversationEpoch(): number { return this.displayEpoch }

  /** Cheap parent guard for hot side-stream callbacks: avoid cloning the
   * entire main timeline just to check the displayed tab's membership. */
  displayedLiveConversationId(): string | null {
    const id = this.activeId
    if (!id || this.library?.activeConversationId !== id) return null
    return this.library.conversations.some((record) => record.id === id && record.archivedAt === null) ? id : null
  }

  liveConversationIds(): ReadonlySet<string> {
    return new Set(this.library?.conversations.filter((record) => record.archivedAt === null)
      .map((record) => record.id) ?? [])
  }

  currentSettings(): ConversationSettings {
    if (!this.library) throw new Error('会话库尚未就绪。')
    return this.library.settings
  }

  /** A bounded cold copy of visible, settled dialogue for a temporary child.
   * It excludes tool output, expanded attachments, hidden session context and
   * the parent's SDK session ID. The child will never display these seed lines. */
  captureSideChatHistory(): DialogueLine[] {
    const id = this.activeId
    if (!id) return []
    const runtime = this.runtimes.get(id)
    const runtimeSnapshot = runtime?.getSnapshot()
    const timeline = runtimeSnapshot?.timeline ??
      (this.displayedRecord?.id === id ? this.displayedRecord.timeline : [])
    const status = runtimeSnapshot?.taskStatus ?? this.displayedRecord?.taskStatus
    const history = runtime?.exportConversationState().history ??
      (this.displayedRecord?.id === id ? this.displayedRecord.history : [])
    const historyUsers = history.map((line, at) => line.role === 'user' ? at : -1).filter((at) => at >= 0)
    const settled: DialogueLine[] = []
    let turn: DialogueLine[] = []
    let sensitiveTurn = false
    let turnStart = 0
    let seenUsers = 0
    const flush = (complete: boolean): void => {
      const start = historyUsers[turnStart]
      const end = historyUsers[seenUsers] ?? history.length
      // Streaming assistant fragments can remain visible after a failed or
      // stopped turn. Only a final assistant committed to model history proves
      // the turn actually settled.
      const committedReply = start !== undefined && history.slice(start, end).some((line) => line.role === 'assistant')
      if (complete && committedReply && !sensitiveTurn && turn.some((line) => line.role === 'user') &&
          turn.some((line) => line.role === 'assistant')) settled.push(...turn)
      turn = []
      sensitiveTurn = false
      turnStart = seenUsers
    }
    for (const entry of timeline) {
      if (entry.kind === 'user' && !entry.interrupted) flush(true)
      if (entry.kind !== 'user' && entry.kind !== 'assistant') continue
      if (entry.kind === 'user') seenUsers += 1
      const content = entry.text.trim()
      if (containsSensitiveData(content)) sensitiveTurn = true
      if (!content || sensitiveTurn) continue
      turn.push({ role: entry.kind, content })
    }
    flush(status === 'done')
    const result: DialogueLine[] = []
    let remaining = 16_000
    for (const line of settled.slice(-20).reverse()) {
      if (line.content.length > remaining) break
      result.unshift(line)
      remaining -= line.content.length
    }
    return result
  }

  allConversationsIdle(): boolean {
    return this.drains.size === 0 && [...this.runtimes.values()].every((runtime) => !runtime.isRunning()) &&
      [...this.pending.values()].every((queue) => queue.length === 0)
  }

  /** 退出/重启前调用：此后到达的发送立刻失败，渲染层会恢复草稿并提示，
   *  不会留下一条永远等不到回答的消息。 */
  beginShutdown(): void {
    this.closing = true
  }

  /** 除 exceptId 之外，是否还有对话在跑：回合、排队消息、临时会话或 drain。
   *  重启请示用它判断“还有没有别人的任务”，不把请求者自己的回合算成别人。 */
  hasRunningWorkExcept(exceptId?: string): boolean {
    const ids = new Set<string>([...this.runtimes.keys(), ...this.pending.keys(), ...this.drains.keys()])
    for (const id of ids) {
      if (id === exceptId) continue
      if (this.drains.has(id) || (this.pending.get(id)?.length ?? 0) > 0) return true
      if (this.runtimes.get(id)?.isRunning()) return true
      if (this.isSideBusy(id)) return true
    }
    return false
  }

  /** Drops every live runtime after the workspace changed. Each conversation
   *  rebuilds its client on the next send, against the new cwd. Callers must
   *  check allConversationsIdle first. */
  async resetForWorkspace(): Promise<void> {
    await this.initialize()
    await this.serialize(async () => {
      for (const id of [...this.runtimes.keys()]) this.releaseRuntime(id)
      this.onRuntimeConfigurationChange?.()
      this.emit()
    })
  }

  initialize(): Promise<void> {
    if (!this.initialization) {
      this.initialization = this.load().catch((error: unknown) => {
        this.initialization = null
        throw error
      })
    }
    return this.initialization
  }

  private async load(): Promise<void> {
    await this.store.initialize()
    await this.store.archiveInactiveConversations()
    let state = await this.store.getState()
    let record = state.activeConversationId ? await this.store.getConversation(state.activeConversationId) : null
    if (!record) {
      record = await this.store.createConversation('新对话', 'dsh')
      state = await this.store.getState()
    }
    this.activeId = record.id
    this.pending.set(record.id, structuredClone(record.pendingMessages))
    this.library = state
    this.initialized = true
    const runtime = await this.ensureRuntime(record.id, record)
    // 预热内核：在这里就发起，不等窗口、托盘、快捷方式这些启动工作做完。
    // 排在 index 的启动流程末尾时，引擎会被拖到启动后几十秒才起来。
    // 失败静默，首条发送会重试并给出真实错误。
    void runtime.warmup().catch(() => undefined)
    // A saved model profile is the launch configuration from here on. A fresh
    // (or freshly upgraded) install has none yet — materialize the launch
    // environment as one editable profile so the model menu has something to
    // show instead of an empty list.
    if (!this.library.settings.modelProfiles.length && this.seedProfile) {
      const settings = await this.store.updateSettings({
        modelProfiles: [structuredClone(this.seedProfile)],
        activeModelProfileId: this.seedProfile.id
      })
      this.library = { ...this.library, settings }
      this.applyModelProfile(this.activeProfile())
    }
    this.emit()
  }

  /** The runtime for `id`, created (and restored from its record) on first
   *  use — first send, or the initial load. Displaying a conversation never
   *  comes through here. */
  private async ensureRuntime(id: string, record?: ConversationRecord): Promise<AgentRuntime> {
    const existing = this.runtimes.get(id)
    if (existing) return existing
    const rec = record ?? (await this.store.getConversation(id))
    if (!rec) throw new ConversationStoreError('NOT_FOUND', '这个对话可能已被删除或归档。回会话库看看，或新建一个。')
    const runtime = this.createRuntime(id, () => this.handleRuntimeChange())
    runtime.conversationId = id
    runtime.restoreConversation(rec)
    runtime.setModelProfile(this.activeProfile())
    runtime.setMemoryContextProvider(this.turnHooks.memoryContext)
    if (this.library) {
      runtime.setIdentity({ userName: this.library.settings.userName, assistantName: this.library.settings.assistantName })
      runtime.setEffort(this.library.settings.effort)
      runtime.setSampling(this.library.settings.temperature ?? DEFAULT_TEMPERATURE, this.library.settings.topP ?? DEFAULT_TOP_P)
      runtime.setWebSearch(this.library.settings.webSearchEnabled !== false)
      runtime.setPersona(this.library.settings.personaId ?? 'xiaojing')
      runtime.setAutoCompactPercent(this.library.settings.autoCompactPercent ?? AUTO_COMPACT_DEFAULT_PERCENT)
      runtime.syncPromptSettings(this.library.settings.outputStyle, this.library.settings.appendSystemPrompt, this.library.settings.loadUserSettings !== false)
      runtime.setGoalBudget(this.library.settings.goalMaxIterations, this.library.settings.goalMaxMinutes)
    }
    // A budget-exceeded goal is cleared through the same /goal clear path the
    // banner uses; stop() alone would leave the CLI's loop armed.
    runtime.setGoalClearHandler(() => {
      void this.clearGoal(id).catch((error: unknown) => {
        console.error('Goal budget clear failed:', error)
      })
    })
    // Conversation-to-conversation messaging, exposed to the model as the
    // conversations MCP tools.
    runtime.setConversationBridge({
      list: () => this.listConversationTargets(),
      send: (target, text, sourceId, options) => this.sendToConversation(target, text, sourceId, options),
      // 和面板「+」同一个动作：新建空会话并切过去。
      create: async () => {
        const record = await this.createConversation()
        return { id: record.id, title: record.title }
      },
      rename: async (target, title) => {
        const record = await this.renameConversation(this.resolveConversation(target).id, title)
        return { id: record.id, title: record.title }
      },
      setPinned: async (target, pinned) => {
        const record = this.resolveConversation(target)
        const state = await this.setConversationPinned(record.id, pinned)
        const updated = state.conversations.find((item) => item.id === record.id)
        return {
          id: record.id,
          title: updated?.title ?? record.title,
          pinned: updated?.pinnedAt !== null && updated?.pinnedAt !== undefined
        }
      },
      move: (target, position, anchor) => this.moveConversationTab(target, position, anchor),
      archive: async (target) => {
        const record = this.resolveConversation(target)
        await this.archiveConversation(record.id)
        return { id: record.id, title: record.title }
      },
      restore: async (target) => {
        const record = this.resolveConversation(target)
        await this.restoreConversation(record.id)
        return { id: record.id, title: record.title }
      },
      remove: async (target) => {
        const record = this.resolveConversation(target)
        await this.deleteConversation(record.id)
        return { id: record.id, title: record.title }
      }
    })
    // A conversation keeps the entries added with @ across restarts.
    if (this.resolveLibraries && rec.activeLibraries?.length) {
      try {
        const launch = await this.resolveLibraries(rec.activeLibraries)
        runtime.setLibraries(launch.mcp, launch.plugins)
      } catch {
        // A broken library index must not block the conversation; the next
        // send resolves it again.
      }
    }
    this.runtimes.set(id, runtime)
    if (!this.pending.has(id)) this.pending.set(id, structuredClone(rec.pendingMessages))
    const snap = runtime.getSnapshot()
    this.readiness = { modelReady: snap.modelReady, dshReady: snap.dshReady }
    this.scheduleIdleDisposal(id)
    return runtime
  }

  private runtimeIfAny(id: string | null | undefined): AgentRuntime | undefined {
    return id ? this.runtimes.get(id) : undefined
  }

  /** The publishing chain's handle on the displayed runtime (null for a cold
   *  conversation; the snapshot then comes straight from the stored record). */
  displayedRuntime(): AgentRuntime | null {
    return this.runtimeIfAny(this.activeId) ?? null
  }

  /** The first live runtime's command/skill catalog (the catalog is a
   *  property of the engine, identical across conversations). */
  commandCatalog(): { commands: string[]; skills: string[] } | undefined {
    for (const runtime of this.runtimes.values()) {
      const catalog = runtime.getCommandCatalog()
      if (catalog) return catalog
    }
    return undefined
  }

  /** Stops every live runtime — used when the app is quitting. Pass
   *  `silent=true` on quit/restart so closing the app writes no stop notice. */
  stopAll(silent = false): void {
    for (const runtime of this.runtimes.values()) runtime.stop(undefined, silent)
  }

  /** Closes model processes (DSH runtimes, SDK queries) after the final save.
   *  Keep this separate from stopAll: stopping preserves the transcript, while
   *  disposal releases the child processes and loopback servers. */
  async disposeAll(): Promise<void> {
    for (const timer of this.idleTimers.values()) clearTimeout(timer)
    this.idleTimers.clear()
    const runtimes = [...this.runtimes.values()]
    this.runtimes.clear()
    await Promise.allSettled(runtimes.map((runtime) => runtime.dispose()))
  }

  /** 分页取历史：热会话读运行时，冷会话读记录，都不改内存里的窗口。 */
  async timelinePage(id: string, before: number, limit: number): Promise<TimelineEntry[]> {
    const all = this.runtimes.get(id)?.exportConversationState().timeline
      ?? (await this.store.getConversation(id))?.timeline
      ?? []
    const end = Math.max(0, Math.min(Math.floor(before), all.length))
    const start = Math.max(0, end - Math.max(1, Math.floor(limit)))
    return structuredClone(all.slice(start, end))
  }

  /** Writes every live conversation's current timeline before the app exits.
   *  A turn persists when it finishes; without this, whatever happened since
   *  the last save vanished on restart. */
  async flushAll(): Promise<void> {
    if (!this.initialized) return
    for (const id of [...this.runtimes.keys()]) {
      try {
        await this.persistConversation(id)
      } catch (error) {
        this.onBackgroundError(error)
      }
    }
  }

  /** 设置窗口要显示的内核能力。 */
  getCapabilities(): AgentCapabilities {
    return this.displayedRuntime()?.getCapabilities() ?? {}
  }

  getSnapshot(): ControllerSnapshot {
    if (!this.initialized || !this.library) throw new Error('会话库尚未就绪。')
    const id = this.activeId!
    const library = structuredClone(this.library)
    // Every live runtime reports its status into the library so the tab dots
    // are truthful for background conversations too.
    for (const [rid, runtime] of this.runtimes) {
      const summary = library.conversations.find((item) => item.id === rid)
      if (summary) summary.taskStatus = runtime.getSnapshot().taskStatus
    }
    const runtime = this.runtimes.get(id)
    if (runtime) {
      return {
        ...runtime.getSnapshot(),
        conversationId: id,
        conversationLibrary: library,
        pendingMessages: (this.pending.get(id) ?? []).map(visiblePending)
      }
    }
    // Cold conversation: served from its record, full timeline, idle.
    const record = this.displayedRecord?.id === id ? this.displayedRecord : null
    const savedMode = normalizeModelMode(record?.mode) ?? 'dsh'
    const availableMode = savedMode === 'live' && this.readiness.modelReady ? 'live' : 'dsh'
    return {
      mode: availableMode,
      // 冷会话还没建 runtime，但审批模式必须从记录里带出来；否则启动第一帧
      // 会显示默认的 workspace-write，直到第一次发消息才被 runtime 纠正。
      approvalMode: normalizeApprovalMode(record?.approvalMode),
      avatarState: 'idle',
      taskStatus: record?.taskStatus ?? 'idle',
      timeline: structuredClone(record?.timeline ?? []),
      timelineRevision: 0,
      conversationSpentYuan: typeof record?.spentYuan === 'number' && Number.isFinite(record.spentYuan) && record.spentYuan >= 0
        ? record.spentYuan : undefined,
      // 冷会话不建 runtime 也要先显示上次保存的用量；否则大历史的会话
      // 首帧会停在“暂不可读取”，直到运行时重新查询。
      contextUsage: record?.contextUsage ?? { status: 'unavailable' },
      modelReady: this.readiness.modelReady,
      dshReady: this.readiness.dshReady,
      conversationId: id,
      conversationLibrary: library,
      pendingMessages: (this.pending.get(id) ?? []).map(visiblePending)
    }
  }

  handleRuntimeChange(): void {
    for (const [id, runtime] of this.runtimes) {
      const reason = runtime.getQueuePauseReason()
      if (reason) this.pausedQueues.set(id, reason)
      this.persistGoalChange(id, runtime)
      this.persistSubagents(id, runtime)
    }
    // 正在显示的会话算活跃；后台会话靠到期时的 isRunning 检查兜底。
    if (this.activeId) this.scheduleIdleDisposal(this.activeId)
    this.emit()
  }

  /** 空闲到期后释放运行时。会话记录里保留了 sdkSessionId，下次发送时
   *  ensureRuntime 会重建进程并恢复同一会话，上下文不丢。 */
  private scheduleIdleDisposal(id: string): void {
    const threshold = idleDisposeMs(this.library?.settings)
    if (threshold <= 0) return
    const existing = this.idleTimers.get(id)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.idleTimers.delete(id)
      void this.disposeIdleRuntime(id)
    }, threshold)
    timer.unref?.()
    this.idleTimers.set(id, timer)
  }

  private async disposeIdleRuntime(id: string): Promise<void> {
    const runtime = this.runtimes.get(id)
    if (!runtime) return
    if (runtime.isRunning() || (this.pending.get(id)?.length ?? 0) > 0 || this.drains.has(id)) {
      this.scheduleIdleDisposal(id)
      return
    }
    this.runtimes.delete(id)
    await runtime.dispose().catch(() => undefined)
    // 释放的是当前显示的会话时，快照必须立刻退回磁盘记录：有 runtime 时
    // displayedRecord 是 null，不补这一下，面板会读到空时间线，像是对话被清空。
    // 不能只在 displayedRecord 为空时补：它可能还停在上一个切走的会话上，
    // 那样当前会话的快照仍然会读到 null 记录、时间线全空。
    if (this.activeId === id) {
      this.displayedRecord = await this.store.getConversation(id).catch(() => null)
    }
    this.emit()
  }

  /** 子代理托盘跨重启保留最后状态；只在任务集合真的变化时落盘。 */
  private persistSubagents(id: string, runtime: AgentRuntime): void {
    const tasks = runtime.getSnapshot().subagents ?? []
    if (!tasks.length) return
    const key = JSON.stringify(tasks.map((task) => [task.taskId, task.status, task.summary, task.toolUses, task.endedAt]))
    if (this.writtenSubagents.get(id) === key) return
    this.writtenSubagents.set(id, key)
    void this.serialize(async () => {
      await this.store.updateConversation(id, { subagents: structuredClone(tasks) })
    }).catch((error: unknown) => this.onBackgroundError(error))
  }

  /** A goal is durable state, not turn state. Writing it only when a turn ends
   *  loses it whenever the window closes while the loop is mid-run — so every
   *  change goes to disk right away. The change check is a string compare
   *  against what was last written, because this runs on every runtime tick. */
  private persistGoalChange(id: string, runtime: AgentRuntime): void {
    const goal = runtime.getGoal()
    const key = goal ? `${goal.condition}\u0000${goal.phase}\u0000${goal.iterations ?? ''}` : ''
    if (this.writtenGoals.get(id) === key) return
    this.writtenGoals.set(id, key)
    void this.serialize(async () => {
      const record = await this.store.getConversation(id)
      if (!record || record.archivedAt !== null) return
      await this.store.updateConversation(id, { goal })
    }).catch((error: unknown) => this.onBackgroundError(error))
  }

  private emit(): void {
    // The publisher decides when to clone a snapshot (it coalesces streaming bursts),
    // so emitting is just a signal here.
    if (this.initialized) this.onChange()
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const result = this.operations.then(task, task)
    this.operations = result.then(() => undefined, () => undefined)
    return result
  }

  private assertIdle(id: string): void {
    const runtime = this.runtimes.get(id)
    if ((runtime?.isRunning() ?? false) || (this.pending.get(id)?.length ?? 0) > 0 ||
        this.drains.has(id) || this.isSideBusy(id)) {
      throw new Error('这个会话仍有任务或待发送消息，请先等待完成或停止。')
    }
  }

  private isBusyForAutoArchive(id: string): boolean {
    return this.isSideBusy(id) || (this.runtimes.get(id)?.isRunning() ?? false) ||
      this.drains.has(id) || (this.pending.get(id)?.length ?? 0) > 0
  }

  private async autoArchiveInactive(now?: Date): Promise<void> {
    const state = await this.store.archiveInactiveConversations(now, (id) => this.isBusyForAutoArchive(id))
    for (const record of state.conversations) {
      if (record.archivedAt !== null) this.releaseRuntime(record.id)
    }
  }

  private async refreshLibrary(): Promise<void> {
    this.library = await this.store.getState()
    // Model clients track the current depth; setting it repeatedly is a no-op.
    for (const runtime of this.runtimes.values()) {
      runtime.setEffort(this.library.settings.effort)
      runtime.setSampling(this.library.settings.temperature ?? DEFAULT_TEMPERATURE, this.library.settings.topP ?? DEFAULT_TOP_P)
      runtime.setWebSearch(this.library.settings.webSearchEnabled !== false)
      runtime.setPersona(this.library.settings.personaId ?? 'xiaojing')
      runtime.setAutoCompactPercent(this.library.settings.autoCompactPercent ?? AUTO_COMPACT_DEFAULT_PERCENT)
      runtime.syncPromptSettings(this.library.settings.outputStyle, this.library.settings.appendSystemPrompt, this.library.settings.loadUserSettings !== false)
      runtime.setGoalBudget(this.library.settings.goalMaxIterations, this.library.settings.goalMaxMinutes)
    }
    this.emit()
  }

  private async persistConversation(id: string, title?: string): Promise<void> {
    const pending = structuredClone(this.pending.get(id) ?? [])
    const runtime = this.runtimes.get(id)
    const providerId = this.library?.settings.activeModelProfileId
    if (!runtime) {
      await this.store.updateConversation(id, {
        taskStatus: this.displayedRecord?.id === id ? this.displayedRecord.taskStatus : 'idle',
        pendingMessages: pending,
        ...(providerId ? { providerId } : {}),
        ...(title ? { title } : {})
      })
      await this.refreshLibrary()
      return
    }
    await this.store.updateConversation(id, {
      ...runtime.exportConversationState(),
      approvalMode: runtime.getSnapshot().approvalMode ?? 'workspace-write',
      taskStatus: runtime.getSnapshot().taskStatus,
      pendingMessages: pending,
      ...(providerId ? { providerId } : {}),
      ...(title ? { title } : {})
    })
    await this.refreshLibrary()
  }

  /** Background nicety: ask the model for a tighter title once the first-line
   *  fallback has been written. The write-back only lands while the
   *  conversation still carries that exact fallback — a manual rename (or any
   *  later message) wins silently. Failures are ignored on purpose. */
  private async refineTitle(id: string, source: string, fallback: string): Promise<void> {
    const generate = this.generateTitle
    if (!generate) return
    // The first-line fallback title is always written; only the model pass
    // behind it is optional.
    if (!this.library?.settings.enableAutoTitleGeneration) return
    const locale = this.library?.settings.titleLocale ?? 'auto'
    const model = this.library?.settings.titleModel ?? 'deepseek-flash'
    const clean = await generate(source, locale, model).then((title) => title?.trim() ?? null, () => null)
    if (!clean || clean === fallback) return
    try {
      await this.serialize(async () => {
        if (this.library?.conversations.find((item) => item.id === id)?.title !== fallback) return
        await this.store.updateConversation(id, { title: clean })
        await this.refreshLibrary()
      })
    } catch (error) {
      this.onBackgroundError(error)
    }
  }

  /** Makes `id` the displayed conversation. No runtime is created or touched:
   *  a running conversation keeps running in the background. */
  private async setDisplayed(id: string): Promise<ConversationRecord> {
    let record = await this.store.getConversationRef(id)
    if (!record) {
      record = await this.store.createConversation('新对话', 'dsh')
    }
    const nextLibrary = await this.store.getState()
    // active 的持久化在 selectConversation 里异步做；这里先让本轮的 snapshot 正确。
    nextLibrary.activeConversationId = record.id
    const previousId = this.activeId
    this.activeId = record.id
    if (previousId !== record.id) {
      this.displayEpoch += 1
    }
    if (!this.pending.has(record.id)) this.pending.set(record.id, structuredClone(record.pendingMessages))
    this.library = nextLibrary
    const runtime = this.runtimes.get(record.id)
    if (runtime) {
      // Coming back to a live conversation: the publisher owes a full timeline.
      runtime.forceFullTimeline()
      this.displayedRecord = null
    } else {
      this.displayedRecord = record
    }
    if (previousId !== record.id) this.onDisplayedConversationChange?.(record.id)
    this.emit()
    return record
  }

  /** The visible identity of a conversation, used when it sends a message. */
  conversationSender(id: string): { name: string; badge: string } | undefined {
    const found = this.library?.conversations.find((item) => item.id === id)
    const name = found?.title.trim().slice(0, 40)
    if (!name) return undefined
    return { name, badge: name.slice(0, 1) }
  }

  /** Records a message from another local conversation without starting a
   *  model turn in this one. */
  async appendExternalMessage(text: string, from: TimelineEntry['sender'],
    conversationId?: string): Promise<void> {
    await this.initialize()
    const id = conversationId ?? this.activeId
    if (!id) throw new ConversationStoreError('NOT_FOUND', '这个对话可能已被删除或归档。回会话库看看，或新建一个。')
    const clean = text.trim()
    if (!clean) return
    if (!from) throw new ConversationStoreError('INVALID_INPUT', '消息来源无效。')
    const name = from.name.trim().slice(0, 40)
    const badge = from.badge.trim().slice(0, 2)
    if (!name || !badge) throw new ConversationStoreError('INVALID_INPUT', '消息来源无效。')
    const stamped = { ...from, name, badge }
    await this.serialize(async () => {
      const target = await this.store.getConversation(id)
      if (!target) throw new ConversationStoreError('NOT_FOUND', '这个对话可能已被删除或归档。回会话库看看，或新建一个。')
      const runtime = await this.ensureRuntime(id, target)
      runtime.appendExternalMessage(stamped, clean.slice(0, 32_000))
      await this.persistConversation(id)
    })
  }

  async getLibraryState(): Promise<ConversationLibraryState> {
    await this.initialize()
    return this.getSnapshot().conversationLibrary
  }

  async listConversations(options: ConversationSearchOptions = {}): Promise<ConversationSummary[]> {
    await this.initialize()
    const summaries = await this.store.listConversations(options)
    return summaries.map((summary) => {
      const runtime = this.runtimes.get(summary.id)
      return runtime ? { ...summary, taskStatus: runtime.getSnapshot().taskStatus } : summary
    })
  }

  /** Acknowledges once safely queued on disk; it never waits for the model. */
  /** 系统提示不冒充用户：进模型上下文和时间线，但不出用户头像和发言框。 */
  async sendSystemMessage(text: string, conversationId?: string): Promise<void> {
    await this.initialize()
    if (this.closing) throw new ConversationStoreError('INVALID_INPUT', '应用正在退出或重启，这条系统消息没有发出。')
    const id = conversationId ?? this.activeId
    if (!id) throw new ConversationStoreError('NOT_FOUND', '这个对话可能已被删除或归档。回会话库看看，或新建一个。')
    const target = await this.store.getConversation(id)
    if (!target) throw new ConversationStoreError('NOT_FOUND', '这个对话可能已被删除或归档。回会话库看看，或新建一个。')
    const runtime = await this.ensureRuntime(id, target)
    await runtime.sendMessage(text, [], '', undefined, true)
  }

  async sendMessage(text: string, attachments: UserAttachment[] = [], strategy: SendStrategy = 'queue', conversationId?: string, divider = false,
    sender?: TimelineEntry['sender']): Promise<PendingMessage> {
    await this.initialize()
    if (this.closing) throw new ConversationStoreError('INVALID_INPUT', '应用正在退出或重启，这条消息没有发出。请等重启完成后再发。')
    const id = conversationId ?? this.activeId
    if (!id) throw new ConversationStoreError('NOT_FOUND', '这个对话可能已被删除或归档。回会话库看看，或新建一个。')
    if (strategy !== 'queue' && strategy !== 'steer') {
      throw new ConversationStoreError('INVALID_INPUT', '不支持的发送方式。')
    }
    const clean = validateMessage(text, attachments)
    // 库引用的 token 只用于解析出条目，不交给内核：DSH 会把 @skill:... 当
    // 文件引用去找，报“找不到引用文件”。正文里剔除，空正文给一句兜底。
    const libraryRefs = parseLibraryMentions(clean)
    const messageText = libraryRefs.length ? (stripLibraryMentions(clean) || '使用已选技能。') : clean
    // 从上一段对话承接来的会话：第一条消息把承接背景带进内核；之后历史里
    // 已经有一份，不再重复注入。
    const ref = await this.store.getConversationRef(id)
    const carriedContext = ref && ref.history.length === 0 ? ref.compactionSummary?.trim() ?? '' : ''
    const sessionContext = [carriedContext, ...(await Promise.all([
      snapshotSessionMentions(clean, id, async (sourceId) => {
        const record = await this.store.getConversation(sourceId)
        if (!record) return null
        const sourceRuntime = this.runtimes.get(sourceId)
        if (!sourceRuntime) return record
        if (sourceRuntime.isRunning()) throw new ConversationStoreError('INVALID_INPUT', '引用会话仍在运行，请等它回复完成后再发送。')
        return { ...record, ...sourceRuntime.exportConversationState() }
      }),
      this.loadPhoneSession ? snapshotPhoneMentions(clean, this.loadPhoneSession) : Promise.resolve('')
    ]))].filter(Boolean).join('\n\n')
    const message: PendingMessage = {
      id: randomUUID(), text: messageText, attachments: structuredClone(attachments), createdAt: new Date().toISOString(),
      ...(divider ? { divider: true } : {}),
      ...(sender ? { sender } : {}),
      ...(sessionContext ? { sessionContext } : {})
    }
    return this.serialize(async () => {
      // initialize 和排进串行队列之间可能已经开始退出；在真正入队前再确认一次。
      if (this.closing) throw new ConversationStoreError('INVALID_INPUT', '应用正在退出或重启，这条消息没有发出。请等重启完成后再发。')
      // A slow @ reference can finish after a bulk archive/delete. Check the
      // destination inside the same controller operation that queues the turn.
      const target = await this.store.getConversation(id)
      if (!target) throw new ConversationStoreError('NOT_FOUND', '这个对话可能已被删除或归档。回会话库看看，或新建一个。')
      if (target.archivedAt !== null) throw new ConversationStoreError('ARCHIVED_CONVERSATION', '请先恢复归档会话。')
      const runtime = await this.ensureRuntime(id, target)
      // A foreground subagent blocks the running turn. The user just sent
      // something, so release those tasks to the background and let the main
      // turn take the message now.
      await runtime.releaseForegroundSubagents().catch(() => undefined)
      // @ references add library entries to this conversation. Installed keys
      // persist; unknown ones are ignored rather than failing the send.
      const mentioned = libraryRefs.map((ref) => `${ref.kind}:${ref.id}`)
      if (this.resolveLibraries && (mentioned.length || target.activeLibraries?.length)) {
        const launch = await this.resolveLibraries([...new Set([...(target.activeLibraries ?? []), ...mentioned])])
        const previous = target.activeLibraries ?? []
        if (launch.resolved.length !== previous.length || launch.resolved.some((key) => !previous.includes(key))) {
          target.activeLibraries = launch.resolved
          await this.store.updateConversation(id, { activeLibraries: launch.resolved })
        }
        runtime.setLibraries(launch.mcp, launch.plugins)
      }
      if (runtime.getSnapshot().mode !== 'dsh' && attachments.some((item) => item.path && !item.content)) {
        throw new ConversationStoreError('INVALID_INPUT', '当前模型没有本地文件读取工具。请切换到小鲸引擎模式后再发送此文件。')
      }
      const queue = this.queueOf(id)
      if (this.pausedQueues.has(id) || runtime.getQueuePauseReason()) {
        if (clean === '/goal clear' && runtime.getSnapshot().mode === 'dsh') {
          // Allow a goal-clear command through without releasing older work.
          this.scheduleDrain(id, message, true)
          return visiblePending(message)
        }
        this.pausedQueues.delete(id)
        runtime.resumeQueue()
        queue.unshift(message)
        await this.persistConversation(id)
        this.scheduleDrain(id)
        return visiblePending(message)
      }
      if (strategy === 'steer') {
        if (await runtime.steerMessage(message.text, message.attachments, message.sessionContext, message.sender)) {
          await this.persistConversation(id)
          return visiblePending(message)
        }
        // 已有一条待确认的插话，或投递失败：消息留在队列，不覆盖、不打断当前回合。
        queue.unshift(message)
      } else if (!runtime.isRunning() && !queue.length && !this.drains.has(id)) {
        // Idle with an empty queue: hand the message to the drain as its seed
        // instead of queueing it first — going through the waiting strip made
        // it flash there for one snapshot before the drain moved it out, and
        // an idle send should just appear as a message. The drain still runs
        // its usual loop, so anything queued while this turn runs is picked
        // up the moment it ends.
        this.scheduleDrain(id, message)
        return visiblePending(message)
      } else {
        queue.push(message)
      }
      await this.persistConversation(id)
      this.scheduleDrain(id)
      return visiblePending(message)
    })
  }

  private queueOf(id: string): PendingMessage[] {
    let queue = this.pending.get(id)
    if (!queue) {
      queue = []
      this.pending.set(id, queue)
    }
    return queue
  }

  private generationOf(id: string): number {
    return this.drainGenerations.get(id) ?? 0
  }

  private scheduleDrain(id: string, seed?: PendingMessage, allowPausedSeed = false): void {
    const runtime = this.runtimes.get(id)
    if (!runtime || this.drains.has(id) || (!this.queueOf(id).length && !seed) || runtime.isRunning() ||
        (this.pausedQueues.has(id) && !allowPausedSeed)) return
    const generation = this.generationOf(id)
    const work = Promise.resolve().then(() => this.drain(id, generation, seed, allowPausedSeed))
    this.drains.set(id, { promise: work, generation })
    void work.then(
      () => undefined,
      (error: unknown) => {
        try { this.onBackgroundError(error) } catch { /* Keep the queue recoverable. */ }
      }
    ).finally(() => {
      const current = this.drains.get(id)
      if (current?.promise === work) this.drains.delete(id)
      const rt = this.runtimes.get(id)
      if (this.queueOf(id).length && rt && !rt.isRunning() && !this.pausedQueues.has(id)) this.scheduleDrain(id)
    })
  }

  private async drain(id: string, generation: number, seed?: PendingMessage, allowPausedSeed = false): Promise<void> {
    const runtime = this.runtimes.get(id)
    if (!runtime) return
    // The seed rides the first iteration without ever touching `pending`; from
    // the second iteration on this is the plain queue drain it always was.
    let seeded: PendingMessage | null = seed ?? null
    while (generation === this.generationOf(id) && !runtime.isRunning() &&
           (!this.pausedQueues.has(id) || (allowPausedSeed && seeded)) && (seeded || this.queueOf(id).length)) {
      const prepared = await this.serialize(async () => {
        if (generation !== this.generationOf(id)) return null
        const next = seeded ?? this.queueOf(id).shift()
        seeded = null
        if (!next) return null
        const source = next.text.trim() || next.attachments.map((item) => item.name).join('、')
        const title = this.library?.conversations.find((item) => item.id === id)?.title === '新对话'
          ? (next.text.split(/\r?\n/u, 1)[0].trim() || `附件：${next.attachments[0]?.name ?? '对话'}`).slice(0, 60)
          : undefined
        const beforeCount = runtime.exportConversationState().timeline.length
        const run = runtime.sendMessage(next.text, next.attachments, next.sessionContext, undefined, false, next.divider === true, next.sender)
        try {
          await this.persistConversation(id, title)
        } catch (error) {
          runtime.stop()
          throw error
        }
        return { run, title, source, beforeCount, userText: next.text }
      })
      if (!prepared) return
      if (prepared.title) void this.refineTitle(id, prepared.source, prepared.title)
      try {
        await prepared.run
        const snapshot = runtime.getSnapshot()
        if (snapshot.taskStatus === 'done' && this.turnHooks.afterSuccessfulTurn) {
          const history = runtime.exportConversationState().history
          const last = history.at(-1)
          const turn: CompletedTurn = {
            conversationId: id, userText: prepared.userText,
            finalReply: last?.role === 'assistant' ? last.content : '',
            mode: snapshot.mode, timeline: snapshot.timeline.slice(prepared.beforeCount)
          }
          try { await this.turnHooks.afterSuccessfulTurn(turn) } catch (error) { this.onBackgroundError(error) }
        }
      } finally {
        if (generation === this.generationOf(id)) {
          await this.serialize(async () => {
            if (generation === this.generationOf(id)) await this.persistConversation(id)
          })
        }
      }
    }
  }

  /** The panel's kill switch for a runaway tool: hands the interrupt straight
   *  to the client; the turn ends through its normal path and queued work
   *  stays queued. */
  async interruptTurn(conversationId?: string): Promise<void> {
    await this.initialize()
    const id = conversationId ?? this.activeId
    if (!id) return
    const generation = this.generationOf(id)
    const runtime = this.runtimes.get(id)
    if (runtime) await runtime.interruptTurn()
    // ESC 只打断当前回合，不等于放弃队列：还有待发送就接着发。
    this.scheduleResumeAfterHalt(id, generation)
  }

  /** Ends a running goal. The CLI only clears one through its own /goal clear
   *  command, and that command has to travel as a turn of its own: steered
   *  into the running turn it arrived as plain conversation, the CLI never
   *  executed it, and the goal stayed — the panel's stop button looked dead.
   *  So the loop's current turn is interrupted first (queue and pause state
   *  untouched), then the command is queued behind it; the drain already
   *  waiting on that turn sends it the moment the turn winds down. */
  async clearGoal(conversationId?: string): Promise<void> {
    await this.initialize()
    const id = conversationId ?? this.activeId
    if (!id) return
    const runtime = this.runtimes.get(id)
    if (!runtime || runtime.getSnapshot().mode !== 'dsh') return
    if (runtime.isRunning()) await runtime.interruptTurn()
    await this.sendMessage('/goal clear', [], 'queue', id)
  }

  /** The composer text as typed, kept per conversation so closing the window
   *  never loses a half-written message. The panel saves on a debounce; the
   *  write publishes nothing — the draft is renderer state and the list
   *  summaries do not carry it. */
  async saveDraft(id: string, text: string): Promise<void> {
    await this.initialize()
    if (typeof text !== 'string') throw new ConversationStoreError('INVALID_INPUT', '草稿格式无效。')
    return this.serialize(async () => {
      const record = await this.store.getConversation(id)
      if (!record || record.archivedAt !== null) return
      if ((record.draft ?? '') === text) return
      await this.store.updateConversation(id, { draft: text.slice(0, MAX_DRAFT_CHARS) })
    })
  }

  async getDraft(id: string): Promise<string> {
    await this.initialize()
    const record = await this.store.getConversation(id)
    return record?.draft ?? ''
  }

  async stop(conversationId?: string): Promise<void> {
    await this.initialize()
    const id = conversationId ?? this.activeId
    if (!id) return
    const generation = this.generationOf(id) + 1
    await this.serialize(async () => {
      this.drainGenerations.set(id, generation)
      this.drains.delete(id)
      this.runtimes.get(id)?.stop()
      await this.persistConversation(id)
    })
    // 停下不等于把队列丢掉：还有待发送内容就接着发，不让任务停在半路。
    this.scheduleResumeAfterHalt(id, generation)
  }

  /** 一轮结束或被打断后统一走这里：队列非空、且没有新回合抢跑时，
   *  解掉暂停状态并把下一条发出去。回合收尾有先后，所以等它真正停稳。 */
  private scheduleResumeAfterHalt(id: string, generation: number): void {
    if (!this.queueOf(id).length) return
    const deadline = Date.now() + 8000
    const tick = (): void => {
      if (this.generationOf(id) !== generation) return
      if (!this.queueOf(id).length) return
      const runtime = this.runtimes.get(id)
      if (!runtime) return
      if (runtime.isRunning()) {
        if (Date.now() < deadline) setTimeout(tick, 200)
        return
      }
      this.pausedQueues.delete(id)
      runtime.resumeQueue()
      this.scheduleDrain(id)
      this.emit()
    }
    setTimeout(tick, 1200)
  }

  async removeQueued(id: string): Promise<void> {
    await this.initialize()
    return this.serialize(async () => {
      const owner = this.ownerOfQueued(id)
      if (!owner) throw new ConversationStoreError('NOT_FOUND', '找不到这条待发送消息。')
      this.pending.set(owner, this.queueOf(owner).filter((message) => message.id !== id))
      await this.persistConversation(owner)
    })
  }

  /** 拖拽排序：把一条待发送消息移到 beforeId 之前，beforeId 为 null 时移到末尾。 */
  async moveQueued(id: string, beforeId: string | null): Promise<void> {
    await this.initialize()
    return this.serialize(async () => {
      const owner = this.ownerOfQueued(id)
      if (!owner) throw new ConversationStoreError('NOT_FOUND', '找不到这条待发送消息。')
      const queue = this.queueOf(owner)
      const from = queue.findIndex((message) => message.id === id)
      if (from < 0) return
      const [message] = queue.splice(from, 1)
      const to = beforeId === null ? queue.length : queue.findIndex((entry) => entry.id === beforeId)
      queue.splice(to < 0 ? queue.length : to, 0, message)
      await this.persistConversation(owner)
    })
  }

  /** Delivers a queued message into the running turn right now (native steer).
   *  When the turn cannot take it, the message jumps to the front of the queue
   *  instead — it is never dropped. */
  async steerQueued(id: string): Promise<void> {
    await this.initialize()
    return this.serialize(async () => {
      const owner = this.ownerOfQueued(id)
      if (!owner) throw new ConversationStoreError('NOT_FOUND', '找不到这条待发送消息。')
      const queue = this.queueOf(owner)
      const index = queue.findIndex((message) => message.id === id)
      const message = queue.splice(index, 1)[0]
      const runtime = this.runtimes.get(owner)
      if (!runtime || !await runtime.steerMessage(message.text, message.attachments, message.sessionContext)) {
        // 已有待确认的插话或投递失败：退回队列，不覆盖也不打断。
        queue.unshift(message)
      }
      await this.persistConversation(owner)
      this.scheduleDrain(owner)
    })
  }

  private ownerOfQueued(messageId: string): string | null {
    for (const [id, queue] of this.pending) {
      if (queue.some((message) => message.id === messageId)) return id
    }
    return null
  }

  /** 启动后预热当前对话的内核进程，避免第一次发言等冷启动。 */
  async warmup(): Promise<void> {
    const id = this.activeId
    if (!id) return
    const record = await this.store.getConversation(id)
    if (!record) return
    const runtime = await this.ensureRuntime(id, record)
    await runtime.warmup()
  }

  async createConversation(title = '新对话'): Promise<ConversationRecord> {
    await this.initialize()
    return this.serialize(async () => {
      const activeCount = this.library?.conversations.filter((item) => !item.archivedAt).length ?? 0
      if (activeCount >= UNARCHIVED_LIMIT) {
        throw new Error(`同时打开的对话最多 ${UNARCHIVED_LIMIT} 个。先在会话库归档一个不用的，再回来新建。`)
      }
      const mode = this.displayedRuntime()?.getSnapshot().mode
        ?? this.library?.conversations.find((item) => item.id === this.activeId)?.mode
        ?? 'dsh'
      const record = await this.store.createConversation(title, mode)
      return this.setDisplayed(record.id).then(() => record)
    })
  }

  /** 从一段对话派生新会话：摘要 + 最近几轮原文作为承接背景，原对话不动。
   *  摘要失败时只带最近几轮，不让整个功能失败。 */
  async carryConversation(conversationId?: string): Promise<ConversationRecord> {
    await this.initialize()
    const sourceId = conversationId ?? this.activeId
    if (!sourceId) throw new ConversationStoreError('NOT_FOUND', '这个对话可能已被删除或归档。回会话库看看，或新建一个。')
    if (this.runtimes.get(sourceId)?.isRunning()) {
      throw new ConversationStoreError('INVALID_INPUT', '这段对话还在回复。可以先点停止，或者等它结束再试。')
    }
    const source = await this.store.getConversationRef(sourceId)
    if (!source) throw new ConversationStoreError('NOT_FOUND', '这个对话可能已被删除或归档。回会话库看看，或新建一个。')
    const turns = recentTurnText(source.history)
    if (!turns) throw new ConversationStoreError('INVALID_INPUT', '这段对话还没聊过内容。先聊几轮，再开新对话。')
    const summary = this.summarize
      ? await this.summarize(turns).then((value) => value?.trim() || null, () => null)
      : null
    const carried = composeCarriedContext(source.title, summary, turns)
    return this.serialize(async () => {
      const activeCount = this.library?.conversations.filter((item) => !item.archivedAt).length ?? 0
      if (activeCount >= UNARCHIVED_LIMIT) {
        throw new Error(`同时打开的对话最多 ${UNARCHIVED_LIMIT} 个。先在会话库归档一个不用的，再回来新建。`)
      }
      const created = await this.store.createConversation(`${source.title}（续）`, source.mode)
      await this.store.updateConversation(created.id, {
        compactionSummary: carried,
        ...(source.approvalMode ? { approvalMode: source.approvalMode } : {})
      })
      return this.setDisplayed(created.id)
    })
  }

  async selectConversation(id: string): Promise<ConversationRecord> {    await this.initialize()
    return this.serialize(async () => {
      // 先切显示，active 标记异步落盘：切换的体感不能被写 library.json 拖住。
      const record = await this.setDisplayed(id)
      void this.store.setActiveConversation(id).catch(() => undefined)
      // 切换后异步预热目标会话的内核：首次发送不用再等 DSH 进程和 MCP 服务冷启动。
      void this.warmupConversation(id, record)
      return record
    })
  }

  /** 切换会话后异步预热：失败静默，发送时会重试并给出真实错误。 */
  private async warmupConversation(id: string, record?: ConversationRecord): Promise<void> {
    try {
      const runtime = await this.ensureRuntime(id, record)
      if (runtime.isRunning()) return
      await runtime.warmup()
    } catch {
      // 预热失败不阻断切换。
    }
  }

  async renameConversation(id: string, title: string): Promise<ConversationRecord> {
    await this.initialize()
    return this.serialize(async () => {
      const record = await this.store.updateConversation(id, { title })
      await this.refreshLibrary()
      return record
    })
  }

  async archiveConversation(id: string): Promise<ConversationLibraryState> {
    await this.initialize()
    return this.serialize(async () => {
      this.assertIdle(id)
      await this.store.archiveConversation(id)
      this.releaseRuntime(id)
      await this.followActive()
      return structuredClone(this.library!)
    })
  }

  async restoreConversation(id: string): Promise<ConversationLibraryState> {
    await this.initialize()
    return this.serialize(async () => {
      const activeCount = this.library?.conversations.filter((item) => !item.archivedAt).length ?? 0
      if (activeCount >= UNARCHIVED_LIMIT) {
        throw new Error(`同时打开的对话最多 ${UNARCHIVED_LIMIT} 个。先归档一个不用的，再回来恢复。`)
      }
      await this.store.restoreConversation(id)
      await this.setDisplayed(id)
      return structuredClone(this.library!)
    })
  }

  async deleteConversation(id: string): Promise<ConversationLibraryState> {
    await this.initialize()
    return this.serialize(async () => {
      this.assertIdle(id)
      await this.store.deleteConversation(id)
      this.releaseRuntime(id)
      this.pending.delete(id)
      await this.followActive()
      return structuredClone(this.library!)
    })
  }

  async batchManageConversations(action: ConversationBatchAction, ids: string[]): Promise<ConversationBatchResult> {
    await this.initialize()
    return this.serialize(async () => {
      const blocked = new Set<string>()
      for (const [id, runtime] of this.runtimes) {
        if (runtime.isRunning()) blocked.add(id)
      }
      for (const [id, queue] of this.pending) {
        if (queue.length) blocked.add(id)
      }
      for (const id of this.drains.keys()) blocked.add(id)
      if (action === 'archive' || action === 'delete') {
        for (const id of ids) if (this.isSideBusy(id)) blocked.add(id)
      }
      const result = await this.store.batchManageConversations(action, ids, blocked)
      for (const outcome of result.outcomes) {
        if (outcome.status !== 'updated' || (action !== 'archive' && action !== 'delete')) continue
        this.releaseRuntime(outcome.id)
        this.pending.delete(outcome.id)
      }
      await this.followActive()
      return result
    })
  }

  /** Deletes one turn — its message through every entry up to the next user
   *  line, plus the history behind it — from a conversation. Unlike
   *  deleteConversation this works while other turns run; only the target
   *  turn itself must be settled (the runtime refuses otherwise). */
  async deleteTurn(id: string, userEntryId: string): Promise<ConversationLibraryState> {
    await this.initialize()
    return this.serialize(async () => {
      const runtime = this.runtimes.get(id)
      if (runtime) {
        runtime.deleteTurn(userEntryId)
      } else {
        const record = await this.store.getConversation(id)
        if (!record) throw new Error('会话不存在。')
        const next = deleteTurnEntries(record.timeline, record.history, userEntryId)
        // No live runtime: edit the stored record directly. The session id is
        // dropped there too — the model must forget the turn as well.
        await this.store.updateConversation(id, { timeline: next.timeline, history: next.history, sdkSessionId: null })
      }
      await this.persistConversation(id)
      return structuredClone(this.library!)
    })
  }

  /** After a conversation leaves the list (or a restored one arrives): show
   *  whatever the store now calls active, or refresh the library in place when
   *  nothing is left. The second half is the whole point — closing the last
   *  tab has to publish the empty list. Emitting the old copy instead left the
   *  renderer drawing a tab strip that no longer exists, and the panel stayed
   *  stuck on it until some other action refreshed the library. */
  private async followActive(): Promise<void> {
    const state = await this.store.getState()
    const nextId = state.activeConversationId
    if (nextId && nextId !== this.activeId) await this.setDisplayed(nextId)
    else {
      if (!nextId && this.activeId) {
        this.displayEpoch += 1
        await this.refreshLibrary()
        this.onDisplayedConversationChange?.(null)
      } else {
        await this.refreshLibrary()
      }
    }
  }

  /** A conversation that leaves the list lets its runtime (and SDK query) go. */
  private releaseRuntime(id: string): void {
    const runtime = this.runtimes.get(id)
    if (!runtime) return
    runtime.stop()
    void runtime.dispose().catch(() => undefined)
    this.runtimes.delete(id)
    this.drains.delete(id)
    this.drainGenerations.delete(id)
    this.pausedQueues.delete(id)
    this.writtenGoals.delete(id)
    if (this.displayedRecord?.id === id) this.displayedRecord = null
  }

  async updateSettings(patch: Partial<ConversationSettings>): Promise<ConversationSettings> {
    await this.initialize()
    return this.serialize(async () => {
      const settings = await this.store.updateSettings(patch)
      if (patch.autoArchiveAfterDays !== undefined) await this.autoArchiveInactive()
      if (patch.userName !== undefined || patch.assistantName !== undefined) {
        const identity = { userName: settings.userName, assistantName: settings.assistantName }
        for (const runtime of this.runtimes.values()) runtime.setIdentity(identity)
      }
      // Prompt-shaping changes must reach runtimes before refreshLibrary's
      // quiet sync, so each runtime can discard a transcript that recorded
      // the old system prompt.
      if (patch.outputStyle !== undefined || patch.appendSystemPrompt !== undefined || patch.loadUserSettings !== undefined) {
        for (const runtime of this.runtimes.values()) {
          if (patch.outputStyle !== undefined) runtime.setOutputStyle(patch.outputStyle)
          if (patch.appendSystemPrompt !== undefined) runtime.setAppendSystemPrompt(patch.appendSystemPrompt)
          if (patch.loadUserSettings !== undefined) runtime.setLoadUserSettings(patch.loadUserSettings)
        }
      }
      // 采样参数是进程级环境变量：先告诉每个 runtime，下一轮由它重启进程。
      if (patch.temperature !== undefined || patch.topP !== undefined) {
        for (const runtime of this.runtimes.values()) {
          runtime.setSampling(settings.temperature ?? DEFAULT_TEMPERATURE, settings.topP ?? DEFAULT_TOP_P)
        }
      }
      await this.refreshLibrary()
      // 阈值改小要立刻生效：已有 runtime 的空闲计时还按旧值排着，重排一次。
      if (patch.panelAutoCollapseMinutes !== undefined) {
        for (const id of this.runtimes.keys()) this.scheduleIdleDisposal(id)
      }
      if (patch.modelProfiles !== undefined || patch.activeModelProfileId !== undefined ||
          patch.userName !== undefined || patch.assistantName !== undefined || patch.effort !== undefined) {
        this.onRuntimeConfigurationChange?.()
      }
      return settings
    })
  }

  async setConversationPinned(id: string, pinned: boolean): Promise<ConversationLibraryState> {
    await this.initialize()
    return this.serialize(async () => {
      await this.store.setConversationPinned(id, pinned)
      await this.refreshLibrary()
      return structuredClone(this.library!)
    })
  }

  async setTabOrder(ids: string[]): Promise<ConversationLibraryState> {
    await this.initialize()
    return this.serialize(async () => {
      await this.store.setTabOrder(ids)
      await this.refreshLibrary()
      return structuredClone(this.library!)
    })
  }

  /** 调整顶栏标签顺序；左栏列表仍按置顶和最近活动排，两者互不覆盖。 */
  async moveConversationTab(
    target: string,
    position: 'first' | 'last' | 'before' | 'after',
    anchor?: string
  ): Promise<{ id: string; title: string; order: string[] }> {
    await this.initialize()
    return this.serialize(async () => {
      const library = this.library
      if (!library) throw new ConversationStoreError('NOT_FOUND', '会话库尚未就绪。')
      const record = this.resolveConversation(target)
      if (record.archivedAt !== null) {
        throw new ConversationStoreError('ARCHIVED_CONVERSATION', '请先恢复归档会话。')
      }
      const order = [...library.settings.tabOrder]
      for (const item of library.conversations) {
        if (!order.includes(item.id)) order.push(item.id)
      }
      const current = order.indexOf(record.id)
      if (current >= 0) order.splice(current, 1)
      let insertAt: number
      if (position === 'first') insertAt = 0
      else if (position === 'last') insertAt = order.length
      else {
        if (!anchor) throw new ConversationStoreError('INVALID_INPUT', '移到 before/after 时需要指定参照对话。')
        const anchorIndex = order.indexOf(this.resolveConversation(anchor).id)
        if (anchorIndex < 0) throw new ConversationStoreError('NOT_FOUND', '参照对话不在标签顺序里。')
        insertAt = position === 'before' ? anchorIndex : anchorIndex + 1
      }
      order.splice(insertAt, 0, record.id)
      const state = await this.store.setTabOrder(order)
      await this.refreshLibrary()
      const titles = new Map(state.conversations.map((item) => [item.id, item.title]))
      const visible = new Set(state.conversations.filter((item) => item.archivedAt === null).map((item) => item.id))
      return {
        id: record.id,
        title: record.title,
        order: order.filter((id) => visible.has(id)).map((id) => titles.get(id) ?? id)
      }
    })
  }

  async archiveInactiveConversations(now?: Date): Promise<ConversationLibraryState> {
    await this.initialize()
    return this.serialize(async () => {
      await this.autoArchiveInactive(now)
      await this.refreshLibrary()
      return structuredClone(this.library!)
    })
  }

  async setModelMode(mode: ModelMode, conversationId?: string): Promise<void> {
    await this.initialize()
    const id = conversationId ?? this.activeId
    if (!id) return
    await this.serialize(async () => {
      if (this.queueOf(id).length) throw new Error('待发送消息未处理完，不能切换模型。')
      const runtime = await this.ensureRuntime(id)
      runtime.setModelMode(mode)
      await this.persistConversation(id)
      this.onRuntimeConfigurationChange?.(id)
    })
  }

  async setPlanMode(on: boolean, conversationId?: string): Promise<void> {
    await this.initialize()
    const id = conversationId ?? this.activeId
    if (!id) return
    await this.serialize(async () => {
      const runtime = await this.ensureRuntime(id)
      await runtime.setPlanMode(on)
      // The switch itself is state worth keeping: closing the window right
      // after flipping it must not lose it.
      await this.persistConversation(id)
    })
  }

  async setApprovalMode(mode: ApprovalMode, conversationId?: string): Promise<void> {
    await this.initialize()
    const id = conversationId ?? this.activeId
    if (!id) return
    await this.serialize(async () => {
      const runtime = await this.ensureRuntime(id)
      await runtime.setApprovalMode(mode)
      await this.persistConversation(id)
    })
  }

  /** 只结束当前会话正在跑的命令进程，不取消回合；没有命令或匹配不到时返回 false。 */
  async stopRunningCommand(conversationId?: string): Promise<boolean> {
    await this.initialize()
    const id = conversationId ?? this.activeId
    if (!id) return false
    return this.serialize(async () => {
      const runtime = await this.ensureRuntime(id)
      return runtime.stopRunningCommand()
    })
  }

  /** 暂停/恢复目标：只影响对话停下后是否自动发继续消息。 */
  async setGoalPaused(paused: boolean, conversationId?: string): Promise<void> {
    await this.initialize()
    const id = conversationId ?? this.activeId
    if (!id) return
    await this.serialize(async () => {
      const runtime = await this.ensureRuntime(id)
      runtime.setGoalPaused(paused)
      await this.persistConversation(id)
    })
  }

  /** Creates or updates a model profile; the first one becomes active. */
  async saveModelProfile(profile: ModelProfile): Promise<void> {
    await this.initialize()
    await this.serialize(async () => {
      const settings = this.library!.settings
      const previous = settings.modelProfiles.find((item) => item.id === profile.id)
      if (previous && previous.baseUrl !== profile.baseUrl && !profile.apiKey) {
        throw new Error('更改端点时，请重新输入 API Key。')
      }
      const resolved: ModelProfile = {
        ...profile,
        apiKey: profile.apiKey || previous?.apiKey || '',
        extraEnv: profile.extraEnv === undefined ? previous?.extraEnv : profile.extraEnv,
        enabled: profile.enabled ?? previous?.enabled ?? true,
        needsKeyReentry: false,
        apiKeyConfigured: undefined,
        extraEnvConfigured: undefined
      }
      if (!resolved.apiKey) throw new Error('请重新输入 API Key。')
      if (resolved.enabled === false && settings.activeModelProfileId === resolved.id) {
        throw new Error('正在使用的模型不能停用，请先切换到别的模型。')
      }
      const modelProfiles = previous
        ? settings.modelProfiles.map((item) => item.id === resolved.id ? resolved : item)
        : [...settings.modelProfiles, resolved]
      const activeModelProfileId = settings.activeModelProfileId ?? profile.id
      await this.store.updateSettings({ modelProfiles, activeModelProfileId })
      await this.refreshLibrary()
      if (activeModelProfileId === resolved.id) this.applyModelProfile(resolved)
      this.onRuntimeConfigurationChange?.()
    })
  }

  async deleteModelProfile(id: string): Promise<void> {
    await this.initialize()
    await this.serialize(async () => {
      const modelProfiles = this.library!.settings.modelProfiles.filter((item) => item.id !== id)
      // A dangling active id degrades to null inside the store.
      await this.store.updateSettings({ modelProfiles })
      await this.refreshLibrary()
      this.applyModelProfile(this.activeProfile())
      this.onRuntimeConfigurationChange?.()
    })
  }

  /** Switches the model profile in use; null returns to the launch environment.
   *  A cloud session that belonged to the old endpoint resolves itself through
   *  the session-missing path on the next send. */
  async setModelProfile(id: string | null): Promise<void> {
    await this.initialize()
    await this.serialize(async () => {
      const settings = this.library!.settings
      const target = id === null ? null : settings.modelProfiles.find((profile) => profile.id === id)
      if (id !== null && !target) throw new Error('找不到这个模型配置。')
      if (target?.enabled === false) throw new Error('这个模型配置已停用，启用后才能切换。')
      await this.store.updateSettings({ activeModelProfileId: id })
      await this.refreshLibrary()
      this.applyModelProfile(this.activeProfile())
      this.onRuntimeConfigurationChange?.()
    })
  }

  /** 只改启用状态，不删除配置；停用当前配置会被拒绝，避免把界面切到空模型。 */
  async setModelProfileEnabled(id: string, enabled: boolean): Promise<void> {
    await this.initialize()
    await this.serialize(async () => {
      const settings = this.library!.settings
      const profile = settings.modelProfiles.find((item) => item.id === id)
      if (!profile) throw new Error('找不到这个模型配置。')
      if (!enabled && settings.activeModelProfileId === id) {
        throw new Error('正在使用的模型不能停用，请先切换到别的模型。')
      }
      const modelProfiles = settings.modelProfiles.map((item) =>
        item.id === id ? { ...item, enabled } : item)
      await this.store.updateSettings({ modelProfiles })
      await this.refreshLibrary()
      this.onRuntimeConfigurationChange?.()
    })
  }

  /** 当前端点不可达时的一键回退：优先复用已有官方配置，没有就新建一个。 */
  async useOfficialEndpoint(): Promise<void> {
    await this.initialize()
    const settings = this.library!.settings
    const active = this.activeProfile()
    const apiKey = active?.apiKey?.trim() ?? ''
    if (!apiKey) throw new Error('当前模型配置没有可用的 API Key，无法直接切换；请先重新输入 Key。')
    const existing = settings.modelProfiles.find((profile) => profile.baseUrl === DEEPSEEK_ANTHROPIC_BASE_URL)
    const profile: ModelProfile = existing
      ? { ...existing, apiKey: existing.apiKey || apiKey }
      : {
        id: randomUUID(),
        name: 'DeepSeek 官方',
        baseUrl: DEEPSEEK_ANTHROPIC_BASE_URL,
        apiKey,
        model: DEEPSEEK_DEFAULT_MODEL
      }
    await this.saveModelProfile(profile)
    if (this.library!.settings.activeModelProfileId !== profile.id) await this.setModelProfile(profile.id)
  }

  /** Applies a profile to every live runtime; only the displayed conversation
   *  surfaces a refusal (a running session keeps its old client silently). */
  private applyModelProfile(profile: ModelProfile | null): void {
    for (const [id, runtime] of this.runtimes) {
      try {
        runtime.setModelProfile(profile)
      } catch (error) {
        if (id === this.activeId) throw error
      }
    }
  }

  private activeProfile(): ModelProfile | null {
    const settings = this.library?.settings
    if (!settings) return null
    return settings.modelProfiles.find((item) =>
      item.id === settings.activeModelProfileId && item.enabled !== false) ?? null
  }

  async getContextUsage(conversationId?: string): Promise<ContextUsageSnapshot> {
    await this.initialize()
    const id = conversationId ?? this.activeId
    const runtime = this.runtimeIfAny(id)
    if (runtime) return runtime.getContextUsage()
    // 没有 runtime 的冷会话：直接回持久化读数，不要回“不可读取”。
    const record = await this.store.getConversation(id ?? '')
    return record?.contextUsage ?? { status: 'unavailable' }
  }

  /** 导出前先落盘一次，确保导出的就是界面当前看到的内容。 */
  async exportConversation(conversationId?: string): Promise<ConversationExport> {
    await this.initialize()
    const id = conversationId ?? this.activeId
    if (!id) throw new ConversationStoreError('NOT_FOUND', '这个对话可能已被删除或归档。回会话库看看，或新建一个。')
    await this.persistConversation(id)
    const conversation = await this.store.getConversation(id)
    if (!conversation) throw new ConversationStoreError('NOT_FOUND', '这个对话可能已被删除或归档。回会话库看看，或新建一个。')
    return {
      format: 'dsh-conversation',
      version: 1,
      exportedAt: new Date().toISOString(),
      conversation
    }
  }

  /** 导入后立即切到新会话；云端会话 id、目标和审批档已由存储层清掉。 */
  async importConversation(payload: unknown): Promise<ConversationLibraryState> {
    await this.initialize()
    if (!payload || typeof payload !== 'object') throw new Error('导入文件格式无效。')
    const wrapper = payload as Record<string, unknown>
    if (wrapper.format !== 'dsh-conversation' || wrapper.version !== 1 || !wrapper.conversation) {
      throw new Error('这不是 DeepSeek Harness Desktop 的会话导出文件。')
    }
    return this.serialize(async () => {
      const record = await this.store.importConversation(wrapper.conversation as ConversationRecord)
      await this.setDisplayed(record.id)
      return structuredClone(this.library!)
    })
  }

  async compactConversation(conversationId?: string): Promise<void> {
    await this.initialize()
    const id = conversationId ?? this.activeId
    if (!id) return
    await this.serialize(async () => {
      this.assertIdle(id)
      // 冷会话还没有 runtime：先按记录恢复出来，再压缩，不能直接说“没有上下文”。
      const runtime = await this.ensureRuntime(id)
      await runtime.compactConversation()
      await this.persistConversation(id)
    })
  }

  async approveAction(id: string, conversationId?: string): Promise<void> {
    await this.initialize()
    const cid = conversationId ?? this.activeId
    const runtime = this.runtimeIfAny(cid)
    if (!runtime) throw new Error('这个对话可能已被删除或归档。回会话库看看，或新建一个。')
    await runtime.approveAction(id)
    await this.serialize(async () => this.persistConversation(cid!))
    this.scheduleDrain(cid!)
  }

  async rejectAction(id: string, conversationId?: string): Promise<void> {
    await this.initialize()
    const cid = conversationId ?? this.activeId
    const runtime = this.runtimeIfAny(cid)
    if (!runtime) throw new Error('这个对话可能已被删除或归档。回会话库看看，或新建一个。')
    runtime.rejectAction(id)
    await this.serialize(async () => this.persistConversation(cid!))
    this.scheduleDrain(cid!)
  }

  async answerQuestion(id: string, answers: AskAnswers | null, conversationId?: string): Promise<void> {
    await this.initialize()
    const runtime = this.runtimeIfAny(conversationId ?? this.activeId)
    if (!runtime) throw new Error('这个对话可能已被删除或归档。回会话库看看，或新建一个。')
    await runtime.answerQuestion(id, answers)
  }

  async answerPlan(id: string, approved: boolean, conversationId?: string): Promise<void> {
    await this.initialize()
    const runtime = this.runtimeIfAny(conversationId ?? this.activeId)
    if (!runtime) throw new Error('这个对话可能已被删除或归档。回会话库看看，或新建一个。')
    await runtime.answerPlan(id, approved)
  }

  async answerPermission(id: string, decision: 'once' | 'always' | 'deny', conversationId?: string): Promise<void> {
    await this.initialize()
    const runtime = this.runtimeIfAny(conversationId ?? this.activeId)
    if (!runtime) throw new Error('这个对话可能已被删除或归档。回会话库看看，或新建一个。')
    await runtime.answerPermission(id, decision)
  }

  async listAlwaysAllowed(conversationId?: string): Promise<string[]> {
    await this.initialize()
    const runtime = this.runtimeIfAny(conversationId ?? this.activeId)
    return runtime?.listAlwaysAllowed() ?? []
  }

  async clearAlwaysAllowed(kind?: string, conversationId?: string): Promise<void> {
    await this.initialize()
    const runtime = this.runtimeIfAny(conversationId ?? this.activeId)
    runtime?.clearAlwaysAllowed(kind)
  }

  /** Moves one foreground subagent to the background; the main turn resumes. */
  async backgroundTask(toolUseId: string, conversationId?: string): Promise<boolean> {
    await this.initialize()
    const runtime = this.runtimeIfAny(conversationId ?? this.activeId)
    if (!runtime) throw new Error('这个对话可能已被删除或归档。回会话库看看，或新建一个。')
    return runtime.backgroundSubagent(toolUseId)
  }

  /** Stops one Task-tool subagent without touching the main turn. */
  async stopTask(taskId: string, conversationId?: string): Promise<void> {
    await this.initialize()
    const runtime = this.runtimeIfAny(conversationId ?? this.activeId)
    if (!runtime) throw new Error('这个对话可能已被删除或归档。回会话库看看，或新建一个。')
    await runtime.stopSubagent(taskId)
  }

  /** Sends a message into one running subagent's own stream. */
  async messageSubagent(toolUseId: string, text: string, conversationId?: string): Promise<boolean> {
    await this.initialize()
    const runtime = this.runtimeIfAny(conversationId ?? this.activeId)
    if (!runtime) throw new Error('这个对话可能已被删除或归档。回会话库看看，或新建一个。')
    return runtime.messageSubagent(toolUseId, text)
  }

  /** Conversations the model may address, with live running state. */
  private listConversationTargets(): ConversationTarget[] {
    return (this.library?.conversations ?? []).map((item) => ({
      id: item.id,
      title: item.title,
      running: this.runtimes.get(item.id)?.isRunning() ?? false,
      archived: item.archivedAt !== null
    }))
  }

  /** One conversation handing a message to another. The body carries its
   *  source, so the receiving model and the reader both know where it came
   *  from. A small rate limit stops two models from volleying forever. */
  /** 按 id 或唯一标题找会话；重命名/归档这些工具共用。 */
  private resolveConversation(target: string): ConversationSummary {
    const library = this.library
    if (!library) throw new ConversationStoreError('NOT_FOUND', '会话库尚未就绪。')
    const matches = library.conversations.filter((item) => item.id === target || item.title === target)
    if (matches.length === 0) throw new ConversationStoreError('NOT_FOUND', '找不到目标对话。')
    if (matches.length > 1) throw new ConversationStoreError('INVALID_INPUT', '对话标题不唯一，请改用 id。')
    return matches[0]
  }

  async sendToConversation(target: string, text: string, sourceConversationId?: string, options?: { silent?: boolean }): Promise<{ id: string; title: string }> {
    await this.initialize()
    const library = this.library
    if (!library) throw new ConversationStoreError('NOT_FOUND', '会话库尚未就绪。')
    const clean = text.trim()
    if (!clean) throw new ConversationStoreError('INVALID_INPUT', '消息不能为空。')
    const matches = library.conversations.filter((item) => item.id === target || item.title === target)
    if (matches.length === 0) throw new ConversationStoreError('NOT_FOUND', '找不到目标对话。')
    if (matches.length > 1) throw new ConversationStoreError('INVALID_INPUT', '对话标题不唯一，请改用 id。')
    const destination = matches[0]
    if (destination.archivedAt !== null) throw new ConversationStoreError('ARCHIVED_CONVERSATION', '目标对话已归档，请先恢复。')
    const sourceId = sourceConversationId ?? this.activeId ?? undefined
    if (sourceId === destination.id) throw new ConversationStoreError('INVALID_INPUT', '不能给当前对话自己发消息。')
    // 转达限流已按主人要求解除：不再按每分钟 3 条拦截。
    const source = sourceId ? library.conversations.find((item) => item.id === sourceId) : undefined
    // 接收方要看到「来源 → 目标」两个色块，所以正文头和 sender 一起带过去。
    const sender = source
      ? { name: source.title, badge: source.title.slice(0, 1), target: destination.title, side: 'internal' as const }
      : undefined
    const body = source ? `[${source.title} → ${destination.title}]\n${clean}` : clean
    // 移交场景只要背景，不要让目标对话立刻跑一轮：它会在空会话里
    // 自己去找上下文，看起来像在继续原对话。
    if (options?.silent) {
      await this.appendExternalMessage(body, sender, destination.id)
      return { id: destination.id, title: destination.title }
    }
    await this.sendMessage(body, [], 'queue', destination.id, false, sender)
    return { id: destination.id, title: destination.title }
  }

  /** Explicit resume for a queue paused by a stop, a goal budget or a persona
   *  switch. The next send would resume it anyway; this lets the goal banner
   *  do it without inventing a message. */
  async resumeQueue(conversationId?: string): Promise<void> {
    await this.initialize()
    const id = conversationId ?? this.activeId
    if (!id) return
    const runtime = this.runtimes.get(id)
    if (!this.pausedQueues.has(id) && !runtime?.getQueuePauseReason()) return
    this.pausedQueues.delete(id)
    runtime?.resumeQueue()
    this.scheduleDrain(id)
    this.emit()
    await this.persistConversation(id)
  }
}
