import { normalizeApprovalMode, normalizeModelMode, type AgentCapabilities, type AgentGoal, type ApprovalMode, type AppSnapshot, type AskAnswers, type AskQuestion, type ContextUsageSnapshot, type EffortLevel, type ModelMode, type ModelProfile, type ProposedAction, type SubagentTask, type TimelineEntry, type ToolPermissionRequest, type UserAttachment } from '../shared/contracts'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { AgentKernel } from './agent-kernel'
import type { EvolveBridge } from './evolve-tools'
import { isImageAttachmentName } from '../shared/image-preview'
import { publicErrorText } from '../shared/error-copy'
import { getPeakStatus, usageSpendYuan } from '../shared/deepseek-pricing'
import { toolLabel } from '../shared/tool-labels'
import { AgentTurnError } from './agent-errors'
import type { DialogueLine, ModelClient, ModelImage, ModelReply, ModelToolEvent } from './deepseek'
import { agentActivityForTool, type AgentActivity } from '../shared/agent-activity'
import type { ConversationRecord } from './conversation-store'
import { NoteStore, type NoteDraft } from './note-store'
import { attachmentContext, expandFileMentions, validAttachmentList } from './local-context'
import { memoryDocumentBlock } from './memory-document'
import type { ConversationBridge, ConversationTarget } from './conversation-tools'
import { killToolProcess } from './tool-process'

const MODE_SWITCH_TEXT: Record<ModelMode, string> = {
  dsh: '已切换到小鲸引擎 + DeepSeek。',
  live: '已切换到 DeepSeek Flash。'
}

/** 图片输入的格式与上限；超过上限或读不到时退化为“路径提示”，不阻断发送。 */
const PROMPT_IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
}
const MAX_PROMPT_IMAGES = 4
const MAX_PROMPT_IMAGE_BYTES = 4 * 1024 * 1024

async function readPromptImages(attachments: readonly UserAttachment[]): Promise<ModelImage[]> {
  const images: ModelImage[] = []
  for (const item of attachments) {
    if (images.length >= MAX_PROMPT_IMAGES) break
    if (!item.path || !isImageAttachmentName(item.name)) continue
    const mimeType = PROMPT_IMAGE_MIME[path.extname(item.name).toLowerCase()]
    if (!mimeType) continue
    try {
      const stat = await fs.stat(item.path)
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_PROMPT_IMAGE_BYTES) continue
      const data = (await fs.readFile(item.path)).toString('base64')
      images.push({ name: item.name, mimeType, data })
    } catch {
      // 读不到就当没有这张图；附件路径仍会出现在文本提示里。
    }
  }
  return images
}

/** The pictures among a message's attachments, ready for the timeline. */
function messageImages(attachments: readonly UserAttachment[]): Array<{ name: string; path: string }> | undefined {
  const images = attachments
    .filter((item) => item.path && isImageAttachmentName(item.name))
    .map(({ name, path }) => ({ name, path: path! }))
  return images.length ? images : undefined
}

/** 错误提示在面板上的上限与存活时间：最多 5 条，最多 20 秒。 */
const ERROR_NOTICE_LIMIT = 5
const ERROR_NOTICE_TTL_MS = 20_000

/** Deletes one turn from a timeline and the history that mirrors it — the
 *  user's message through to the entry before the next user line. The Nth
 *  user entry maps to the Nth history user line: the send and steer paths
 *  write both in lockstep. Returns new arrays; throws when the pair cannot be
 *  aligned rather than guessing at a partial delete. */
export function deleteTurnEntries(timeline: TimelineEntry[], history: DialogueLine[],
  userEntryId: string): { timeline: TimelineEntry[]; history: DialogueLine[] } {
  const index = timeline.findIndex((entry) => entry.id === userEntryId && entry.kind === 'user')
  if (index < 0) throw new Error('这轮对话已经找不到了。')
  let end = index + 1
  while (end < timeline.length && timeline[end].kind !== 'user') end += 1
  const ordinal = timeline.slice(0, index).filter((entry) => entry.kind === 'user').length
  const userStarts = history.map((line, at) => (line.role === 'user' ? at : -1)).filter((at) => at >= 0)
  const start = userStarts[ordinal]
  if (start === undefined) throw new Error('历史记录与消息对不上，未做删除。')
  const nextStart = userStarts[ordinal + 1] ?? history.length
  return {
    timeline: [...timeline.slice(0, index), ...timeline.slice(end)],
    history: [...history.slice(0, start), ...history.slice(nextStart)]
  }
}

export class AgentRuntime {
  private readonly state: AppSnapshot
  private readonly history: DialogueLine[] = []
  private readonly configuredModel: ModelClient | undefined
  private readonly dshKernel: ModelClient | undefined
  private model: ModelClient | undefined
  private draft?: NoteDraft
  private activeRequest?: AbortController
  private currentTurnUserId?: string
  /** 上一轮的用户消息 id：停止后补到的用量要写回它。 */
  private lastTurnUserId?: string
  /** 停止（含静默退出）后 DSH 仍可能把最后一笔用量落盘；窗口内允许补到那一轮。 */
  private lateUsageUntil = 0
  private lateUsageUserId?: string
  /** 宿主侧提问（ask_user 工具）正在等待的用户回答。 */
  private hostAsk?: { id: string; resolve: (answers: AskAnswers | null) => void }
  /** 宿主侧计划（submit_plan 工具）正在等待的批准。 */
  private hostPlan?: { id: string; resolve: (approved: boolean) => void }
  private generation = 0
  private contextGeneration = 0
  private sdkSessionId: string | null = null
  private personaId = 'xiaojing'
  private outputStyle?: string
  private appendSystemPrompt?: string
  private loadUserSettings = true
  private personaRevision = 0
  private thinkingOpen = false
  private goalMaxIterations = 30
  /** Deprecated: goals no longer stop on a wall-clock budget. Kept only so old
   *  records and settings still parse. */
  private goalMaxMinutes = 0
  private goalTimer?: ReturnType<typeof setTimeout>
  /** 每条错误提示的清理定时器，按条目 id 记。 */
  private readonly errorTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private queuePauseReason: string | null = null
  private goalSessionInvalidated = false
  /** Kernels without a native goal driver (DSH) run the loop here. */
  private readonly localGoalKernel: boolean
  /** Set when a local goal round ended with work left; send after the turn. */
  private pendingGoalContinuation = false
  /** 插队发送用：DSH 没有原生 steer，只能打断当前回合，队列里的消息随后接上。 */
  private steerInterruptPending = false
  /** 插队消息先压着，等下一次思考开始时再贴到时间线。允许多条依次排队：
   *  一条插话没贴出来之前不能再插，会让 Ctrl+Enter 时灵时不灵。 */
  private deferredSteers: Array<{ text: string; attachments: UserAttachment[]; sender?: TimelineEntry['sender'] }> = []
  /** 最近一条插话的回显凭据，只用于结束“正在插话”的显示，不阻塞下一条。 */
  private pendingSteer?: { text: string; messageId?: string; startedAt: string }
  /** The controller's own goal-clear path (interrupt + /goal clear turn). */
  private goalClearHandler?: () => void
  private memoryContextProvider?: () => Promise<string>
  /** Remembers which asking mode to return to when plan mode ends. */
  private lastNonPlanApproval: ApprovalMode = 'workspace-write'
  /** Which conversation this runtime owns; assigned by the controller at creation. */
  conversationId = ''
  /** Entries changed since the publisher's last take (upsert by id). */
  private timelineDirty = new Map<string, TimelineEntry>()
  /** The timeline revision the publisher last reported; -1 = never. */
  private timelineSentRevision = -1

  constructor(
    private readonly store: NoteStore,
    model: AgentKernel | undefined,
    private readonly onChange: () => void = () => {},
    dshKernel?: AgentKernel,
    private readonly workspaceRoot?: string,
    evolveHooks?: Omit<EvolveBridge, 'enabled'>
  ) {
    this.configuredModel = model
    this.dshKernel = dshKernel
    this.model = dshKernel ?? model
    this.localGoalKernel = (dshKernel as { goalMode?: string } | undefined)?.goalMode === 'local'
    dshKernel?.setGoalListener?.((goal) => this.observeGoal(goal))
    dshKernel?.setSteerEchoListener?.((messageId) => this.settleSteerEcho(messageId))
    dshKernel?.setPlanModeListener?.((on) => {
      this.state.planMode = on
      this.emit()
    })
    // The CLI can enter/leave plan mode on its own (EnterPlanMode); mirror it.
    dshKernel?.setApprovalModeListener?.((mode) => {
      this.state.approvalMode = normalizeApprovalMode(mode)
      this.state.planMode = this.state.approvalMode === 'read-only'
      this.emit()
    })
    // A tool call parked in default/acceptEdits mode. While any interaction
    // waits on the user the task is awaiting approval, not executing.
    dshKernel?.setPermissionListener?.((permission) => {
      this.state.permission = permission
      this.syncApprovalWait()
      this.emit()
    })
    // Automatic compaction: the CLI decides by itself at the threshold. Only
    // the auto flag is handled here; a manual compact owns the same state via
    // compactContext().
    dshKernel?.setCompactingListener?.((state) => {
      this.state.contextCompacting = state.active
      this.state.contextCompactingAuto = state.active && state.auto
      this.emit()
    })
    // A parked AskUserQuestion lives in the snapshot while the panel shows it.
    dshKernel?.setQuestionListener?.((question) => {
      this.state.question = question;
      this.syncApprovalWait();
      this.emit();
    });
    // A parked ExitPlanMode lives there too until the plan is approved or sent back.
    dshKernel?.setPlanListener?.((plan) => {
      this.state.plan = plan;
      if (plan) this.state.approvedPlan = undefined;
      this.syncApprovalWait();
      this.emit();
    });
    // Task-tool subagents; the SDK client throttles progress to 2 s.
    dshKernel?.setSubagentTasksListener?.((tasks) => {
      this.state.subagents = tasks;
      this.syncSubagentEntries(tasks);
      this.emit();
    });
    this.state = {
      mode: dshKernel ? 'dsh' : 'live',
      modelReady: Boolean(model),
      dshReady: Boolean(dshKernel),
      avatarState: 'idle',
      taskStatus: 'idle',
      effort: 'max',
      approvalMode: 'workspace-write',
      permission: null,
      contextCompactingAuto: false,
      timeline: [],
      subagents: [],
      subagentControls: Boolean(dshKernel && (
        typeof (dshKernel as { backgroundTask?: unknown }).backgroundTask === 'function' ||
        typeof (dshKernel as { stopTask?: unknown }).stopTask === 'function' ||
        typeof (dshKernel as { stopSubagent?: unknown }).stopSubagent === 'function'
      )),
      timelineRevision: 0
    }
    // The tools stay registered for the runtime's lifetime; only the approval
    // tier decides whether they do anything.
    if (dshKernel && evolveHooks) {
      dshKernel.setEvolveBridge?.({
        ...evolveHooks,
        enabled: () => this.state.approvalMode === 'selfEvolve',
        // status 只查“有没有跨重启任务”，不查模式开关；把模式一起带出去，
        // 免得「模式开着但没有任务」被读成 false。
        status: async () => {
          const base = await evolveHooks.status()
          return { ...(base as Record<string, unknown>), mode: this.state.approvalMode }
        }
      })
    }
  }

  setModelMode(mode: ModelMode, silent = false): void {
    const next = normalizeModelMode(mode)
    if (!next) throw new Error('模型选项无效。')
    if (this.isRunning()) throw new Error('任务进行中时不能切换模型。')
    if (next === 'live' && !this.configuredModel) throw new Error('尚未配置 DeepSeek API Key。')
    if (next === 'dsh' && !this.dshKernel) throw new Error('小鲸引擎或 DeepSeek API Key 尚未就绪。')
    if (this.state.mode === next) return
    this.contextGeneration += 1
    if (this.state.mode === 'dsh') this.disposeAgentQuery()
    this.clearGoalTimer()
    this.state.goal = null
    this.queuePauseReason = null
    // A resumed SDK session would otherwise miss turns handled by another model.
    this.sdkSessionId = null
    this.model = next === 'dsh' ? this.dshKernel : next === 'live' ? this.configuredModel : undefined
    this.state.mode = next
    this.markContextUsageStale()
    this.state.taskMetrics = undefined
    this.state.modelReady = Boolean(this.configuredModel)
    if (silent) this.emit()
    else this.add('system', MODE_SWITCH_TEXT[next])
  }

  /** Memory is added only to the model request copy, never to the visible or saved history. */
  setMemoryContextProvider(provider?: () => Promise<string>): void {
    this.memoryContextProvider = provider
  }

  /** Starts an ephemeral child with a copy of settled model dialogue only.
   * Visible entries and, crucially, the parent's SDK session ID are not copied. */
  seedHistory(history: readonly DialogueLine[]): void {
    if (this.isRunning() || this.state.timeline.length || this.history.length) {
      throw new Error('只能给新的临时对话设置历史。')
    }
    this.history.push(...structuredClone(history))
    this.sdkSessionId = null
  }

  /** Planned-first sessions: research and propose before touching anything. */
  async setPlanMode(on: boolean): Promise<void> {
    await this.setApprovalMode(on ? 'read-only' : this.lastNonPlanApproval)
  }

  /** Claude Code's permission modes, switched through the query's control
   *  channel. A cold query records the choice for the next session. */
  async setApprovalMode(mode: ApprovalMode): Promise<void> {
    if ((this.state.approvalMode ?? 'workspace-write') === mode) return
    const client = this.dshKernel
    // Older clients (and test doubles) only know the plan switch.
    const fallbackToPlan = !client?.setApprovalMode && Boolean(client?.setPlanMode) &&
      (mode === 'read-only' || mode === 'danger-full-access')
    if (this.state.mode !== 'dsh' || !client || (!client.setApprovalMode && !fallbackToPlan)) {
      throw new Error('当前模型不支持审批模式。')
    }
    try {
      const confirmed = client.setApprovalMode ? await client.setApprovalMode(mode) : await client.setPlanMode?.(mode === 'read-only')
      if (confirmed === false) {
        // Cold query: the choice only shows once the SDK's init confirms it.
        return
      }
    } catch {
      this.addSystem('审批模式切换失败，SDK 未确认。', 'error')
      throw new Error('审批模式切换失败，SDK 未确认。')
    }
    // Switch silently: the button already shows the new mode, and a system
    // line for every flip buried the conversation it was supposed to explain.
    this.state.approvalMode = mode
    this.state.planMode = mode === 'read-only'
    if (mode !== 'read-only') this.lastNonPlanApproval = mode
    this.emit()
  }

  /** 只结束当前正在跑的命令进程，不取消整个回合。找不到对应进程时返回
   *  false，调用方退回整轮取消。 */
  async stopRunningCommand(): Promise<boolean> {
    const running = [...this.state.timeline].reverse().find((entry) =>
      entry.kind === 'tool' && entry.tool?.status === 'running')
    // tool.input 是 JSON 字符串，不是已经解析好的对象。
    let command = ''
    if (typeof running?.tool?.input === 'string') {
      try {
        const parsed: unknown = JSON.parse(running.tool.input)
        const value = parsed && typeof parsed === 'object' ? (parsed as { command?: unknown }).command : undefined
        if (typeof value === 'string') command = value
      } catch { /* 不是命令工具或输入不是 JSON。 */ }
    }
    const pid = (this.dshKernel as { runtimePid?: () => number | undefined } | undefined)?.runtimePid?.()
    if (!command || !pid) return false
    return killToolProcess(pid, command)
  }

  /** 当前 DSH 内核进程的 PID；引擎未启动时为空。设置页的进程列表用它标注。 */
  kernelPid(): number | undefined {
    return (this.dshKernel as { runtimePid?: () => number | undefined } | undefined)?.runtimePid?.()
  }

  /** Forwards the panel's allow/deny to the model that parked the call. */
  async answerPermission(id: string, decision: 'once' | 'always' | 'deny'): Promise<void> {
    const model = this.model as (ModelClient & { answerPermission?: (id: string, decision: 'once' | 'always' | 'deny') => boolean }) | undefined
    if (!model?.answerPermission) throw new Error('当前没有等待批准的操作。')
    if (!model.answerPermission(id, decision)) throw new Error('这次操作已经失效。')
  }

  /** 当前「始终允许」的工具类别，面板展示与撤销用。 */
  listAlwaysAllowed(): string[] {
    const model = this.model as (ModelClient & { listAlwaysAllowed?: () => string[] }) | undefined
    return model?.listAlwaysAllowed?.() ?? []
  }

  clearAlwaysAllowed(kind?: string): void {
    const model = this.model as (ModelClient & { clearAlwaysAllowed?: (kind?: string) => void }) | undefined
    model?.clearAlwaysAllowed?.(kind)
  }

  /** The controller owns the only path that clears a goal: interrupt the loop
   *  turn, then send /goal clear as a queued turn of its own. */
  setGoalClearHandler(handler?: () => void): void {
    this.goalClearHandler = handler
  }

  /** Wires the conversations MCP tools; the source id is this runtime's own. */
  setConversationBridge(bridge?: {
    list: () => ConversationTarget[]
    send: (target: string, text: string, sourceConversationId: string, options?: { silent?: boolean }) => Promise<{ id: string; title: string }>
    create: () => Promise<{ id: string; title: string }>
    rename: (target: string, title: string) => Promise<{ id: string; title: string }>
    setPinned: (target: string, pinned: boolean) => Promise<{ id: string; title: string; pinned: boolean }>
    move: (target: string, position: 'first' | 'last' | 'before' | 'after', anchor?: string) =>
      Promise<{ id: string; title: string; order: string[] }>
    archive: (target: string) => Promise<{ id: string; title: string }>
    restore: (target: string) => Promise<{ id: string; title: string }>
    remove: (target: string) => Promise<{ id: string; title: string }>
  }): void {
    const model = this.dshKernel as (ModelClient & { setConversationBridge?: (bridge?: ConversationBridge) => void }) | undefined
    if (!model?.setConversationBridge) return
    model.setConversationBridge(bridge ? {
      list: bridge.list,
      send: (target, text, options) => bridge.send(target, text, this.conversationId, options),
      create: bridge.create,
      rename: bridge.rename,
      setPinned: bridge.setPinned,
      move: bridge.move,
      archive: bridge.archive,
      restore: bridge.restore,
      remove: bridge.remove
    } : undefined)
  }

  /** Moves a blocking subagent to the background so the main turn continues. */
  async backgroundSubagent(toolUseId: string): Promise<boolean> {
    const model = this.model as (ModelClient & { backgroundTask?: (toolUseId?: string) => Promise<boolean> }) | undefined
    if (!model?.backgroundTask) throw new Error('当前模型不支持后台运行子代理。')
    return model.backgroundTask(toolUseId)
  }

  /** A foreground subagent blocks the main turn. When the user sends
   *  anything, move every foreground subagent to the background first so the
   *  message is handled now instead of waiting for the child to finish. */
  async releaseForegroundSubagents(): Promise<void> {
    const blocked = (this.state.subagents ?? []).some((task) => task.status === 'running' && !task.isBackgrounded)
    if (!blocked) return
    const model = this.model as (ModelClient & { backgroundTask?: (toolUseId?: string) => Promise<boolean> }) | undefined
    if (!model?.backgroundTask) return
    // No tool id means "all foreground tasks", the SDK's Ctrl+B.
    await model.backgroundTask()
  }

  /** Stops one Task-tool subagent. */
  async stopSubagent(taskId: string): Promise<void> {
    const model = this.model as (ModelClient & { stopTask?: (taskId: string) => Promise<void> }) | undefined
    if (!model?.stopTask) throw new Error('当前模型不支持停止子代理。')
    await model.stopTask(taskId)
  }

  /** The SDK has no host-side send-to-child control (live-tested: a message
   *  tagged with parent_tool_use_id is consumed by the main turn). The honest
   *  path is a steer to the main turn: it can relay via SendMessage when the
   *  tool is available, or act on the information itself. */
  async messageSubagent(toolUseId: string, text: string): Promise<boolean> {
    const clean = text.trim()
    if (!clean) return false
    const task = (this.state.subagents ?? []).find((item) => item.toolUseId === toolUseId)
    // A foreground child blocks the turn; release it before the steer.
    await this.releaseForegroundSubagents().catch(() => undefined)
    const instruction = [
      `用户要转达给正在运行的子代理「${task?.description ?? toolUseId}」：`,
      clean,
      '如果 SendMessage 工具可用，请把这条内容发给该子代理；否则在当前任务里处理这条信息。'
    ].join('\n')
    return this.steerMessage(instruction)
  }

  setGoalBudget(maxIterations: number, maxMinutes: number): void {
    if (!Number.isSafeInteger(maxIterations) || maxIterations < 1 || maxIterations > 300 ||
        !Number.isSafeInteger(maxMinutes) || maxMinutes < 0 || maxMinutes > 1440) {
      throw new Error('目标预算必须在允许范围内。')
    }
    if (this.goalMaxIterations === maxIterations && this.goalMaxMinutes === maxMinutes) return
    this.goalMaxIterations = maxIterations
    this.goalMaxMinutes = maxMinutes
    // Time limits are no longer enforced; the iteration budget remains.
    this.clearGoalTimer()
    this.checkGoalBudget()
  }

  /** The goal alone, without cloning a snapshot — the controller checks it on
   *  every change tick and a full clone is far too heavy for that. */
  getGoal(): AgentGoal | null { return this.state.goal ?? null }

  getQueuePauseReason(): string | null { return this.queuePauseReason }

  resumeQueue(): void { this.queuePauseReason = null }

  /** A requested goal is only a local request until an SDK event confirms it. */
  private trackGoal(text: string): void {
    const match = /^\/goal(?:\s+([\s\S]+))?$/iu.exec(text.trim())
    if (!match) return
    // A new explicit goal query belongs to the replacement SDK session.
    this.goalSessionInvalidated = false
    const condition = match?.[1]?.trim() ?? ''
    if (!condition) return // Bare /goal just asks the CLI for its state.
    if (/^clear$/iu.test(condition)) {
      if (this.state.goal) {
        this.state.goal = { ...this.state.goal, phase: 'stopping', statusMessage: '已请求清除目标，等待 CLI 确认。' }
      }
    } else {
      this.state.goal = { condition, phase: 'requested', startedAt: new Date().toISOString() }
      this.armGoalTimer()
    }
    this.emit()
  }

  /** DSH has no native goal driver, so `/goal` becomes a local loop: the
   *  first prompt carries the objective, each finished round increments the
   *  counter, and the model ends the goal with a `[[GOAL_DONE]]` marker. */
  private trackLocalGoal(text: string): string | 'handled' | null {
    const match = /^\/goal(?:\s+([\s\S]+))?$/iu.exec(text.trim())
    if (!match) return null
    const condition = match[1]?.trim() ?? ''
    if (!condition) {
      this.add('system', this.state.goal
        ? `当前目标：${this.state.goal.condition}\n已推进 ${this.state.goal.iterations ?? 0} 轮，没有轮数上限。`
        : '当前没有目标。用法：/goal 目标条件。')
      return 'handled'
    }
    if (/^clear$/iu.test(condition)) {
      this.state.goal = null
      this.pendingGoalContinuation = false
      this.queuePauseReason = null
      this.add('system', '已清除目标。')
      this.emit()
      return 'handled'
    }
    this.goalSessionInvalidated = false
    this.state.goal = {
      condition,
      phase: 'confirmed',
      startedAt: new Date().toISOString(),
      iterations: 0
    }
    this.emit()
    return this.goalPrompt(condition, false)
  }

  private goalPrompt(condition: string, continuation: boolean): string {
    const lead = continuation ? `继续执行目标：${condition}` : `目标：${condition}`
    return [
      lead,
      '',
      '（目标模式：持续执行直到目标完成。每轮结束时，如果目标已经完成，在最终回复的最后单独一行写 [[GOAL_DONE]]；否则继续执行下一步，不要停下来询问确认。目标未完成时不要写这个标记。）'
    ].join('\n')
  }

  private observeGoal(goal: AgentGoal | null): void {
    if (this.goalSessionInvalidated) return
    if (goal === null) {
      this.state.goal = null
      this.clearGoalTimer()
      this.emit()
      return
    }
    const previous = this.state.goal
    const startedAt = previous?.condition === goal.condition ? previous.startedAt : goal.startedAt
    this.state.goal = { condition: goal.condition, phase: 'confirmed', startedAt,
      ...(goal.iterations !== undefined ? { iterations: goal.iterations } : {}),
      ...(goal.lastReason ? { lastReason: goal.lastReason } : {}),
      ...(goal.iterations === undefined ? { statusMessage: 'CLI 未提供轮数。' } : {}) }
    this.emit()
    this.checkGoalBudget()
  }

  private clearGoalTimer(): void {
    if (this.goalTimer) clearTimeout(this.goalTimer)
    this.goalTimer = undefined
  }

  private armGoalTimer(): void {
    // Goals are bounded by iterations, not wall-clock time. Keep the method so
    // old call sites remain, but never arm a stop timer.
    this.clearGoalTimer()
  }

  private checkGoalBudget(): void {
    // 目标没有轮数或时间上限：只以模型的 [[GOAL_DONE]] 或用户停止结束。
    const goal = this.state.goal
    if (!goal || this.queuePauseReason) return
  }

  /** Stop alone leaves the CLI's goal armed, so the next message would resume
   *  the same loop. Budget exhaustion also clears the goal through the
   *  controller's own /goal clear path. */
  private exceedGoalBudget(reason: string): void {
    if (this.localGoalKernel) {
      this.state.goal = null
      this.pendingGoalContinuation = false
      this.add('system', reason)
      this.stop()
      this.emit()
      return
    }
    this.stop(reason)
    try { this.goalClearHandler?.() } catch { /* stop already paused the queue */ }
  }

  /** Thinking depth is a plain model-layer knob: it goes to every client and
   *  nothing else changes. Persistence belongs to the conversation store. */
  setEffort(level: EffortLevel): void {
    if (this.state.effort === level) return
    this.state.effort = level
    this.configuredModel?.setEffort?.(level)
    this.dshKernel?.setEffort?.(level)
    this.onChange()
  }

  /** 采样参数：只影响小鲸引擎的请求体，下一轮进程重启后生效。 */
  setSampling(temperature: number, topP: number): void {
    this.dshKernel?.setSampling?.(temperature, topP)
  }

  /** 当前时间线总条数。分页窗口之外的旧条目要按它算偏移，不能读被截断的数组。 */
  timelineLength(): number {
    return this.state.timeline.length
  }

  getSnapshot(): AppSnapshot {    // `timeline` rides along by reference — it is the one big field, the
    // publisher keeps its payload down to the changed entries
    // (takeTimelineDelta), and every consumer treats it as read-only. The
    // rest keeps the old deep-copy semantics (snapshot in time), which is
    // what lets callers observe intermediate states like a running task's
    // metrics without them mutating underfoot.
    const { timeline, ...rest } = this.state
    const capabilities = this.getCapabilities()
    return {
      ...structuredClone(rest),
      ...(Object.keys(capabilities).length ? { capabilities } : {}),
      ...(this.workspaceRoot ? { workspace: this.workspaceRoot } : {}),
      timeline,
      // Pause state lives outside the cloned snapshot: it changes with the
      // controller's queue, not with the conversation record.
      ...(this.queuePauseReason ? { queuePauseReason: this.queuePauseReason } : {})
    }
  }

  /** 当前内核握手后确认的能力；还不知道时返回空对象。 */
  getCapabilities(): AgentCapabilities {
    const model = this.model as (ModelClient & { imageInputSupport?: () => boolean | undefined }) | undefined
    const imageInput = model?.imageInputSupport?.()
    return imageInput === undefined ? {} : { imageInput }
  }

  /** 会话上下文要重建时，不把上一次真实读数抹掉，只标成旧值。 */
  private markContextUsageStale(): void {    const current = this.state.contextUsage
    this.state.contextUsage = current?.status === 'available'
      ? { ...current, stale: true }
      : { status: 'unavailable' }
  }

  async getContextUsage(): Promise<ContextUsageSnapshot> {
    const model = this.model as (ModelClient & { getContextUsage?: (sessionId?: string | null) => Promise<ContextUsageSnapshot> }) | undefined
    const current = this.state.contextUsage
    if (this.state.mode !== 'dsh' || !model?.getContextUsage) {
      return current?.status === 'available'
        ? { ...structuredClone(current), stale: true }
        : { status: 'unavailable' }
    }
    const generation = this.contextGeneration
    const sessionId = this.sdkSessionId
    let usage: ContextUsageSnapshot
    try {
      usage = await model.getContextUsage(sessionId)
    } catch {
      usage = { status: 'unavailable' }
    }
    if (generation !== this.contextGeneration || this.state.mode !== 'dsh' || sessionId !== this.sdkSessionId) {
      return current?.status === 'available'
        ? { ...structuredClone(current), stale: true }
        : { status: 'unavailable' }
    }
    // A cold DSH session has no live usage yet; keep the persisted reading
    // instead of replacing it with "unknown". It is marked stale so the UI can
    // say it is the last known value.
    if (usage.status !== 'available' && current?.status === 'available') {
      this.state.contextUsage = { ...current, stale: true }
      this.emit()
      return structuredClone(this.state.contextUsage)
    }
    this.state.contextUsage = { ...usage, stale: false, checkedAt: new Date().toISOString() }
    this.emit()
    return structuredClone(this.state.contextUsage)
  }

  async compactConversation(): Promise<void> {
    if (this.isRunning()) throw new Error('当前任务完成后才能手动压缩上下文。')
    const model = this.model as (ModelClient & { compact?: (sessionId?: string | null) => Promise<ContextUsageSnapshot> }) | undefined
    if (this.state.mode !== 'dsh' || !model?.compact) throw new Error('当前模型不支持手动压缩。')
    this.state.contextCompacting = true
    this.state.contextCompactingAuto = false
    this.emit()
    const generation = this.contextGeneration
    const sessionId = this.sdkSessionId
    try {
      const usage = await model.compact(sessionId)
      if (generation !== this.contextGeneration || sessionId !== this.sdkSessionId) return
      this.state.contextUsage = { ...usage, checkedAt: new Date().toISOString() }
      const compacted = usage.compactionOutcome !== 'not_needed'
      this.addSystem(compacted
        ? '上下文已压缩，可以继续当前对话。'
        : '当前对话较短，暂不需要压缩。', compacted ? 'success' : undefined, undefined, '上下文压缩')
    } catch (error) {
      if (generation === this.contextGeneration && sessionId === this.sdkSessionId) {
        const message = error instanceof Error ? publicErrorText(error.message) : '上下文压缩失败。'
        this.addSystem(`上下文压缩失败：${message}`, 'error', this.lastUserPrompt(), '上下文压缩')
      }
      throw error
    } finally {
      this.state.contextCompacting = false
      this.state.contextCompactingAuto = false
      this.emit()
    }
  }

  isRunning(): boolean {
    return this.isBusy() || Boolean(this.state.contextCompacting)
  }

  /** Adds guidance to the active SDK turn at its next native execution boundary. */
  async steerMessage(rawText: string, attachments: UserAttachment[] = [], sessionContext = '',
    sender?: TimelineEntry['sender']): Promise<boolean> {
    if (!this.isBusy() || this.state.mode !== 'dsh') return false
    const generation = this.generation
    if (!validAttachmentList(attachments)) return false
    const text = rawText.trim()
    const context = attachmentContext(attachments)
    const prompt = [text, context].filter(Boolean).join('\n\n')
    if (!prompt || prompt.length > 32_000) return false
    const model = this.model as (ModelClient & {
      steer?: (text: string) => Promise<boolean | { accepted: boolean; messageId?: string; idle?: boolean }> | boolean | { accepted: boolean; messageId?: string; idle?: boolean }
    }) | undefined
    if (!model?.steer) return false
    const expandedText = this.workspaceRoot
      ? await expandFileMentions(text, this.workspaceRoot, { maxFileBytes: 32 * 1024, maxTotalBytes: 48 * 1024 })
      : { prompt: text }
    if (generation !== this.generation || !this.isBusy()) return false
    const expandedPrompt = [expandedText.prompt, context, sessionContext].filter(Boolean).join('\n\n')
    let outcome: boolean | { accepted: boolean; messageId?: string; idle?: boolean }
    try {
      outcome = await model.steer(expandedPrompt)
    } catch {
      // 无法确认投递：不重发，交给调用方退回队列。
      this.addSystem('插话投递未能确认，消息已退回待发送队列。', 'error')
      return false
    }
    if (generation !== this.generation || !this.isBusy()) return false
    const accepted = typeof outcome === 'boolean' ? outcome : outcome.accepted
    if (!accepted) {
      // 回合已经收尾：消息退回队列会被接着发出去，这不是错误，不弹提示。
      if (typeof outcome === 'object' && outcome.idle) return false
      this.addSystem('插话未能投递，消息已退回待发送队列。', 'error')
      return false
    }
    this.history.push({ role: 'user', content: prompt, ...(sessionContext ? { sessionContext } : {}) })
    // 插队消息先压着：等模型下一次思考开始时再贴到时间线，视觉上就是
    // “用户说完，第二条思考马上接上”。投递本身仍然是即时的。
    this.deferredSteers.push({ text, attachments, ...(sender ? { sender } : {}) })
    // 消息已投递给模型、还没轮到显示：队列区先挂一条“正在插话”。
    const startedAt = new Date().toISOString()
    this.pendingSteer = {
      text,
      startedAt,
      ...(typeof outcome === 'object' && outcome.messageId ? { messageId: outcome.messageId } : {})
    }
    this.state.steering = { text: text.slice(0, 80), startedAt }
    this.emit()
    return true
  }

  /** DSH 把 steer 的用户消息写进会话后回显；收到后结束待确认状态。 */
  private settleSteerEcho(messageId: string): void {
    const pending = this.pendingSteer
    if (!pending) return
    if (pending.messageId !== undefined && messageId !== undefined && pending.messageId !== messageId) return
    this.pendingSteer = undefined
    // 插话已写入会话：先结束当前思考段，再贴出插话。等下一段思考开始才贴，
    // 下一段思考往往仍是模型收到插话前的旧内容，看起来就是插话后第二条才处理。
    if (this.deferredSteers.length) {
      this.closeThinkingEntries()
      this.flushDeferredSteer()
    }
    this.emit()
  }

  /** 把压着的插队消息按顺序贴回时间线（在下一段思考开始之前）。 */
  private flushDeferredSteer(): void {
    const pending = this.deferredSteers
    if (!pending.length) return
    this.deferredSteers = []
    this.pendingSteer = undefined
    this.state.steering = undefined
    for (const { text, attachments, sender } of pending) {
      const steered = this.add('user', attachments.length ? `${text || '请阅读附件并帮助我。'}\n附件：${attachments.map(({ name }) => name).join('、')}` : text, messageImages(attachments), sender)
      steered.interrupted = true
      this.markTimelineDirty(steered)
    }
  }

  /** DSH 内核没有“往当前任务里注入一句话”的能力，插队只能取消这一轮：
   *  调用方先把消息插到队列最前，这里发出打断，回合结束后 drain 立刻发它。
   *  返回 true 表示打断已发出；没有可打断的回合时返回 false。 */
  async steerInterrupt(): Promise<boolean> {
    if (!this.isBusy()) return false
    const model = this.model as (ModelClient & { interrupt?: () => Promise<void> | void }) | undefined
    if (!model?.interrupt) return false
    this.steerInterruptPending = true
    try {
      await model.interrupt()
    } catch {
      this.steerInterruptPending = false
      return false
    }
    return true
  }

  restoreConversation(record: ConversationRecord): void {
    if (this.isRunning()) throw new Error('任务进行中时不能切换会话。')
    this.contextGeneration += 1
    if (this.state.mode === 'dsh') this.disposeAgentQuery()
    this.generation += 1
    // record 是刚从磁盘读出的新对象，没有别处持有，直接接管即可。
    // 以前这里再 structuredClone 一遍，长会话会有一次整段翻倍的内存峰值。
    this.history.splice(0, this.history.length, ...record.history)
    // A restore replaces the whole history; the next publish sends it in full.
    this.state.timeline = record.timeline
    this.trimStaleErrors()
    this.state.timelineRevision += 1
    this.timelineDirty.clear()
    this.timelineSentRevision = -1
    this.state.taskStatus = record.taskStatus
    // 审批模式跟着会话走：切会话、归档再恢复、重启都不能把它打回默认。
    this.state.approvalMode = normalizeApprovalMode(record.approvalMode)
    this.state.planMode = this.state.approvalMode === 'read-only'
    if (this.state.approvalMode !== 'read-only') this.lastNonPlanApproval = this.state.approvalMode
    this.state.avatarState = 'idle'
    this.state.currentTask = undefined
    this.state.proposal = undefined
    this.state.question = null
    this.state.plan = null
    this.state.subagents = (record.subagents ?? []).map((task) => task.status === 'running'
      ? { ...task, status: 'stopped', summary: '应用重启，任务未恢复' }
      : task)
    this.state.approvedPlan = undefined
    // 重开应用/切换会话时先显示上次真实读到的用量；下一次 usage_update
    // 会覆盖它，不会把“未记录”一直挂在界面上。
    this.state.contextUsage = record.contextUsage ?? { status: 'unavailable' }
    this.state.contextCompacting = false
    this.state.contextCompactingAuto = false
    this.state.taskMetrics = undefined
    this.state.conversationSpentYuan = typeof record.spentYuan === 'number' && Number.isFinite(record.spentYuan) && record.spentYuan >= 0
      ? record.spentYuan : undefined
    this.currentTurnUserId = undefined
    // A restored CLI goal is visible, but its state must be confirmed again by
    // an SDK event before we call it active or count another iteration.
    this.clearGoalTimer()
    this.state.goal = record.goal
      ? this.localGoalKernel
        ? { ...record.goal, phase: 'confirmed' }
        : { ...record.goal, phase: 'unverified', statusMessage: '会话恢复后尚未收到 CLI 目标状态确认。' }
      : null
    this.queuePauseReason = null
    this.draft = undefined
    this.thinkingOpen = false
    const recordMode = normalizeModelMode(record.mode)
    const mode: ModelMode = recordMode === 'live' && this.configuredModel ? 'live' : 'dsh'
    this.state.mode = mode
    this.model = mode === 'dsh' ? this.dshKernel : mode === 'live' ? this.configuredModel : undefined
    // The CLI keeps the whole transcript on disk, so a saved session is always
    // the best context source — even when the last stored turn is an unanswered
    // user message (that turn simply continues inside the resumed session).
    this.sdkSessionId = mode === 'dsh' ? record.sdkSessionId : null
    // The approval mode survives the restart: the client records the preference
    // and builds the next query with it; the CLI re-reports the real state on
    // init. Records written before the mode existed fall back to planMode.
    const savedMode: ApprovalMode = normalizeApprovalMode(
      record.approvalMode ?? (record.planMode ? 'plan' : undefined)
    )
    this.state.approvalMode = savedMode
    this.state.planMode = savedMode === 'read-only'
    if (savedMode !== 'read-only') this.lastNonPlanApproval = savedMode
    // 所有模式都要交还给内核。以前 danger-full-access 被排除在外，记录里
    // 恢复了、按钮也显示对了，但内核仍是 workspace-write，重启后实际权限
    // 就丢了。审批模式是用户明确保留的偏好，不属于自动升权。
    if (mode === 'dsh') {
      void Promise.resolve(this.dshKernel?.setApprovalMode?.(savedMode)).catch(() => undefined)
    }

    if (mode !== 'dsh') this.state.goal = null
    else this.armGoalTimer()
    this.emit()
  }

  exportConversationState(): Pick<ConversationRecord, 'mode' | 'timeline' | 'history' | 'sdkSessionId' | 'spentYuan' | 'contextUsage' | 'goal' | 'planMode' | 'approvalMode'> {
    return {
      mode: this.state.mode,
      timeline: structuredClone(this.state.timeline),
      history: structuredClone(this.history),
      sdkSessionId: this.sdkSessionId,
      spentYuan: this.state.conversationSpentYuan,
      // 上下文用量随会话保存：打开已有会话时先显示上次的真实读数。
      contextUsage: this.state.contextUsage,
      // All three survive a restart: the goal comes back as "unverified" until
      // the CLI re-confirms it; the approval mode is what the next query is
      // built with, and planMode stays for records from before it existed.
      goal: this.state.goal,
      planMode: this.state.planMode,
      approvalMode: this.state.approvalMode ?? 'workspace-write'
    }
  }

  /** ACP 崩溃后用户往往会把同一条消息再发一次。若上一轮在用户消息后
   *  没有产生任何助手内容，就把那条失败的用户消息替换掉，避免时间线里
   *  出现两个一模一样的请求。 */
  private dropRepeatedFailedUser(prompt: string): void {
    if (this.state.taskStatus !== 'failed') return
    let lastUserIndex = -1
    for (let index = this.history.length - 1; index >= 0; index -= 1) {
      if (this.history[index].role === 'user') { lastUserIndex = index; break }
    }
    if (lastUserIndex < 0 || this.history[lastUserIndex].content !== prompt) return
    if (this.history.slice(lastUserIndex + 1).some((line) => line.role === 'assistant')) return
    let timelineUserIndex = -1
    for (let index = this.state.timeline.length - 1; index >= 0; index -= 1) {
      if (this.state.timeline[index].kind === 'user') { timelineUserIndex = index; break }
    }
    if (timelineUserIndex < 0) return
    const timelineUser = this.state.timeline[timelineUserIndex]
    if (timelineUser.text !== prompt.trim()) return
    if (this.state.timeline.slice(timelineUserIndex + 1).some((entry) => entry.kind === 'assistant')) return
    this.history.splice(lastUserIndex, 1)
    this.state.timeline.splice(timelineUserIndex, 1)
  }

  /** 同一轮里模型可能先流出一段临时回答，工具结束后又把同样的话作为
   *  最终回答再发一次。最终回答已经包含前一段时，删掉前一段，避免界面
   *  出现两个内容相同的助手气泡。 */
  private dropSupersededAssistant(text: string): void {
    const finalText = text.trim()
    if (finalText.length < 20) return
    let userIndex = -1
    for (let index = this.state.timeline.length - 1; index >= 0; index -= 1) {
      if (this.state.timeline[index].kind === 'user') { userIndex = index; break }
    }
    for (let index = this.state.timeline.length - 1; index > userIndex; index -= 1) {
      const entry = this.state.timeline[index]
      if (entry.kind !== 'assistant') continue
      const partial = entry.text.trim()
      if (partial.length < 20) continue
      if (finalText.includes(partial) || partial.includes(finalText)) {
        this.state.timeline.splice(index, 1)
      }
    }
  }

  /** 启动时预热内核：把 DSH 子进程拉起来，第一次发言不用再等冷启动。
   *  带上已保存的会话 id，预热阶段就 resume 原会话，而不是新建一个空的。 */
  async warmup(): Promise<void> {
    const kernel = this.dshKernel as { warmup?: (sdkSessionId?: string | null) => Promise<void> } | undefined
    await kernel?.warmup?.(this.sdkSessionId)
  }

  async sendMessage(rawText: string, attachments: UserAttachment[] = [], sessionContext = '', displayText?: string, hiddenUser = false, divider = false,
    sender?: TimelineEntry['sender']): Promise<void> {
    const text = rawText.trim()
    if (!validAttachmentList(attachments)) {
      this.addSystem('附件数量或大小超过限制。', 'error')
      return
    }
    if (this.state.mode !== 'dsh' && attachments.some((item) => item.path && !item.content)) {
      this.addSystem('当前模型没有本地文件读取工具。请切换到小鲸引擎模式后再发送此文件。', 'error')
      return
    }
    const context = attachmentContext(attachments)
    let prompt = [text, context].filter(Boolean).join('\n\n')
    if (!prompt) return
    if (this.state.mode === 'dsh' && this.localGoalKernel) {
      const localGoal = this.trackLocalGoal(text)
      if (localGoal === 'handled') return
      if (localGoal) prompt = [localGoal, context].filter(Boolean).join('\n\n')
    }
    if (prompt.length > 32_000) {
      this.addSystem('单条消息目前最多 32000 字。', 'error')
      return
    }
    if (this.isRunning()) {
      this.add('system', '当前任务尚未结束；请先处理待批准操作，或按“停止”。')
      return
    }
    if (!hiddenUser && !divider) this.dropRepeatedFailedUser(prompt)

    const goalBeforeRef = this.state.goal
    const goalBefore = goalBeforeRef ? structuredClone(goalBeforeRef) : null
    if (this.state.mode === 'dsh' && !this.localGoalKernel) this.trackGoal(text)
    const goalChanged = this.state.goal !== goalBeforeRef
    const goalTracked = this.state.goal
    this.generation += 1
    const currentGeneration = this.generation
    this.draft = undefined
    this.state.proposal = undefined
    this.state.approvedPlan = undefined
    this.state.currentTask = (text || `阅读附件：${attachments.map(({ name }) => name).join('、')}`).slice(0, 140)
    this.state.taskMetrics = { startedAt: new Date().toISOString() }
    this.state.taskStatus = 'planning'
    this.state.avatarState = 'thinking'
    this.state.agentActivity = undefined
    this.history.push({ role: 'user', content: prompt, ...(sessionContext ? { sessionContext } : {}) })
    this.currentTurnUserId = hiddenUser
      // 目标续轮不新增可见条目：挂到最近一次用户轮次下，整段连续工作只保留
      // 重启恢复时的那一条「继续执行目标」，它会随着后续消息自然上移。
      ? (() => {
        const timeline = this.state.timeline
        for (let index = timeline.length - 1; index >= 0; index -= 1) {
          if (timeline[index].kind === 'user') return timeline[index].id
        }
        return this.addSystem('已重启，继续执行目标', undefined, undefined, '重启恢复').id
      })()
      : (() => {
        const entry = this.add('user', displayText ?? (attachments.length ? `${text || '请阅读附件并帮助我。'}\n附件：${attachments.map(({ name }) => name).join('、')}` : text), messageImages(attachments), sender)
        if (divider) {
          entry.divider = true
          this.markTimelineDirty(entry)
        }
        return entry.id
      })()

    if (!this.model) {
      this.finishWithText('当前没有可用的模型。请在设置里选择模型，或检查小鲸引擎是否正常启动。')
      return
    }

    const abort = new AbortController()
    this.activeRequest = abort
    let progressEntryId: string | undefined
    let progressSegment: number | undefined
    let thinkingEntryId: string | undefined
    let thinkingSegment: number | undefined
    try {
      // Persist the frozen source separately from visible user text. Rebuild
      // the model's transcript on every turn, including after app restart.
      // DeepSeek's own last-20-line window naturally ages old references out.
      const modelHistory = this.history.map((line) => ({
        ...line,
        content: line.sessionContext ? `${line.content}\n\n${line.sessionContext}` : line.content
      }))
      if (this.workspaceRoot) {
        const expanded = await expandFileMentions(text, this.workspaceRoot, { maxFileBytes: 32 * 1024, maxTotalBytes: 48 * 1024 })
        modelHistory[modelHistory.length - 1] = {
          ...modelHistory[modelHistory.length - 1],
          content: [expanded.prompt, context, sessionContext].filter(Boolean).join('\n\n')
        }
      }
      if (this.memoryContextProvider) {
        const memory = await this.memoryContextProvider().catch(() => '')
        if (memory) {
          const last = modelHistory[modelHistory.length - 1]
          modelHistory[modelHistory.length - 1] = { ...last, content: `${last.content}\n\n<user_memory>\n${memory}\n</user_memory>` }
        }
      }
      // 长期记忆放在用户原文之前：它是硬性要求，不是可以忽略的背景事实。
      // 文件在每轮开始时重新读盘（按 mtime 缓存），所以主人改完下一轮就生效，
      // 新开的对话同样从头带上。
      const memoryDocument = memoryDocumentBlock()
      if (memoryDocument) {
        const last = modelHistory[modelHistory.length - 1]
        modelHistory[modelHistory.length - 1] = { ...last, content: `${memoryDocument}\n\n${last.content}` }
      }
      if (abort.signal.aborted || currentGeneration !== this.generation) return
      const personaRevision = this.personaRevision
      // 没有图片附件时不要多一个 await，保持原本的同步时序。
      const hasImageAttachment = attachments.some((item) => item.path && isImageAttachmentName(item.name))
      const promptImages = hasImageAttachment ? await readPromptImages(attachments) : []
      const reply = await this.model.respond(modelHistory, abort.signal, (partial, segment) => {
        if (segment !== undefined && segment !== progressSegment) {
          progressSegment = segment
          progressEntryId = undefined
        }
        if (currentGeneration !== this.generation || !partial) return
        this.closeThinkingEntries()
        if (!progressEntryId) {
          progressEntryId = crypto.randomUUID()
          const entry: TimelineEntry = { id: progressEntryId, time: new Date().toISOString(), kind: 'assistant', text: partial }
          this.state.timeline.push(entry)
          this.markTimelineDirty(entry)
        } else {
          const entry = this.state.timeline.find((item) => item.id === progressEntryId)
          if (entry) {
            entry.text = partial
            this.markTimelineDirty(entry)
          }
        }
        this.emit()
      }, this.state.mode === 'dsh' ? this.sdkSessionId : null,
      (event) => {
        if (event.phase === 'start') progressEntryId = undefined
        this.recordToolEvent(event, currentGeneration)
      }, (usage) => {
        const live = currentGeneration === this.generation
        const late = !live && Date.now() <= this.lateUsageUntil
        // 停止之后 DSH 才把最后一笔用量落盘：也要补到刚结束的那一轮，
        // 否则界面会一直显示“用量未记录”。静默退出（idle）同样适用。
        if (!live && this.state.taskStatus !== 'cancelled' && !late) return
        if (live) {
          if (!this.state.taskMetrics) return
          this.state.taskMetrics.usedTokens = usage.total
          this.state.taskMetrics.usage = usage
          this.emit()
          return
        }
        // 停止后的迟到读数：只补到刚结束那条用户消息上，不碰可能已经开始的新轮。
        if (!late) return
        const user = this.state.timeline.find((entry) =>
          entry.id === (this.lateUsageUserId ?? this.lastTurnUserId) && entry.kind === 'user')
        if (!user) return
        const base = user.metrics ?? this.state.taskMetrics
        if (!base) return
        user.metrics = { ...structuredClone(base), usedTokens: usage.total, usage: { ...usage } }
        this.markTimelineDirty(user)
        this.emit()
      }, (partial, segment) => {
        if (currentGeneration !== this.generation || !partial) return
        if (segment !== thinkingSegment) {
          thinkingSegment = segment
          thinkingEntryId = undefined
        }
        if (!thinkingEntryId) {
          // 先把上一段思考收尾，再把插话贴回时间线，最后开新思考。
          // 反过来会把旧思考的结束时间拖到插话之后，看起来像插话后又接了一段旧思考。
          this.closeThinkingEntries()
          if (this.deferredSteers.length) this.flushDeferredSteer()
          thinkingEntryId = crypto.randomUUID()
          // 第一段思考从回合开始（还在“正在理解你的需求”那一刻）算起，
          // 把理解需求的时间也计入思考时长；之后的思考段各从自己开始。
          const firstThought = !this.state.timeline.some((item) => item.kind === 'thinking')
          const startedAt = firstThought ? (this.state.taskMetrics?.startedAt ?? new Date().toISOString()) : new Date().toISOString()
          const entry: TimelineEntry = { id: thinkingEntryId, time: startedAt, kind: 'thinking', text: partial }
          this.state.timeline.push(entry)
          this.markTimelineDirty(entry)
        } else {
          const entry = this.state.timeline.find((item) => item.id === thinkingEntryId)
          if (entry) {
            entry.text = partial
            this.markTimelineDirty(entry)
          }
        }
        this.thinkingOpen = true
        this.emit()
      }, promptImages)
      if (currentGeneration !== this.generation) return
      this.handleModelReply(reply, progressEntryId)
      // A persona changed during this turn. Its result belongs to the old
      // query, so never resume that SDK session under the new persona.
      if (personaRevision !== this.personaRevision) this.sdkSessionId = null
      else if (this.state.mode === 'dsh') await this.getContextUsage().catch(() => undefined)
    } catch (error) {
      if (currentGeneration !== this.generation) return
      // A goal typed into this failed send never reached the CLI: restore the
      // previous goal instead of leaving a ghost the user never set.
      if (goalChanged && this.state.goal === goalTracked) this.state.goal = goalBefore
      // A failure that invalidates the resume id must not be remembered for
      // the next turn; the local history replays it into a fresh session.
      const failure = error instanceof AgentTurnError ? error.failure : undefined
      if (failure?.invalidatesSession) this.sdkSessionId = null
      this.state.taskStatus = 'failed'
      this.state.avatarState = 'error'
      this.closeThinkingEntries()
      this.finishRunningTools('未完成')
      this.addSystem(error instanceof Error ? publicErrorText(error.message) : '模型请求失败。', 'error', this.lastUserPrompt())
    } finally {
      if (currentGeneration === this.generation) this.activeRequest = undefined
    }
    if (currentGeneration === this.generation && this.pendingGoalContinuation) {
      this.pendingGoalContinuation = false
      this.scheduleGoalContinuation()
    }
  }

  /** 暂停/恢复目标：只决定对话停下后要不要自动发继续消息。 */
  setGoalPaused(paused: boolean): void {
    const goal = this.state.goal
    if (!goal || Boolean(goal.paused) === paused) return
    this.state.goal = { ...goal, paused }
    this.emit()
  }

  /** Sends the next local goal round after the current turn has fully settled.
   *  A zero-delay timer keeps the recursive send off this call stack. */
  private scheduleGoalContinuation(): void {
    const goal = this.state.goal
    if (!goal || goal.phase === 'stopping' || goal.paused || this.queuePauseReason) return
    setTimeout(() => {
      const current = this.state.goal
      if (!current || current.phase === 'stopping' || current.paused || this.queuePauseReason) return
      if (this.isBusy()) return
      void this.sendMessage(this.goalPrompt(current.condition, true), [], '', undefined, true)
        .catch((error: unknown) => {
          this.addSystem(error instanceof Error ? error.message : '目标继续失败。', 'error')
        })
    }, 0)
  }

  async approveAction(id: string): Promise<void> {
    if (this.state.taskStatus !== 'awaiting_approval' || !this.draft || this.draft.id !== id) {
      this.addSystem('这项操作已经失效，未执行写入。', 'error')
      return
    }
    const draft = this.draft
    this.draft = undefined
    this.state.proposal = undefined
    this.state.taskStatus = 'executing'
    this.state.avatarState = 'acting'
    this.add('system', '已批准，正在创建新的测试笔记。')

    try {
      const target = await this.store.createAndVerify(draft)
      this.state.taskStatus = 'verifying'
      this.emit()
      const message = `已创建并读回核验：${target}`
      this.state.taskStatus = 'done'
      this.state.avatarState = 'success'
      this.history.push({ role: 'assistant', content: message })
      this.add('tool', message)
    } catch (error) {
      this.state.taskStatus = 'failed'
      this.state.avatarState = 'error'
      this.addSystem(error instanceof Error ? publicErrorText(error.message) : '测试笔记写入失败。', 'error')
    }
  }

  rejectAction(id: string): void {
    if (this.state.taskStatus !== 'awaiting_approval' || this.draft?.id !== id) return
    this.draft = undefined
    this.state.proposal = undefined
    this.state.taskStatus = 'cancelled'
    this.state.avatarState = 'idle'
    this.add('system', '已拒绝，本次没有写入文件。')
  }

  /** 宿主侧提问：把问题挂到快照上，面板用同一张提问卡渲染；等用户回答或跳过。 */
  async askHost(questions: AskQuestion[]): Promise<AskAnswers | null> {
    if (!questions.length) return null
    const id = crypto.randomUUID()
    this.state.question = { id, questions }
    this.syncApprovalWait()
    this.emit()
    return await new Promise<AskAnswers | null>((resolve) => { this.hostAsk = { id, resolve } })
  }

  /** Forwards the panel's answer (or skip) to the model that parked the question. */
  async answerQuestion(id: string, answers: AskAnswers | null): Promise<void> {
    if (this.hostAsk && this.hostAsk.id === id) {
      const pending = this.hostAsk
      this.hostAsk = undefined
      this.state.question = null
      this.syncApprovalWait()
      this.emit()
      pending.resolve(answers)
      return
    }
    const model = this.model as (ModelClient & { answerQuestion?: (id: string, answers: AskAnswers | null) => boolean | Promise<boolean> }) | undefined
    if (!model?.answerQuestion) throw new Error('当前没有等待回答的问题。')
    if (!await model.answerQuestion(id, answers)) throw new Error('这个问题已经失效。')
  }

  /** 宿主侧计划：把计划挂到快照上，面板用计划批准卡渲染；等批准或退回。 */
  async askHostPlan(plan: string): Promise<boolean> {
    const id = crypto.randomUUID()
    this.state.plan = { id, plan }
    this.emit()
    return await new Promise<boolean>((resolve) => { this.hostPlan = { id, resolve } })
  }

  /** Forwards the panel's verdict on a parked plan to the model that asked. */
  async answerPlan(id: string, approved: boolean): Promise<void> {
    if (this.hostPlan && this.hostPlan.id === id) {
      const pending = this.hostPlan
      const planText = this.state.plan?.plan
      this.hostPlan = undefined
      this.state.plan = null
      this.state.approvedPlan = approved ? planText?.slice(0, 4_000) : undefined
      if (approved) {
        // 批准后就离开计划模式，下一步直接执行。
        await this.setPlanMode(false).catch(() => undefined)
      }
      this.emit()
      pending.resolve(approved)
      return
    }
    const model = this.model as (ModelClient & { answerPlan?: (id: string, approved: boolean) => boolean }) | undefined
    if (!model?.answerPlan) throw new Error('当前没有等待批准的计划。')
    const parked = this.state.plan
    if (!model.answerPlan(id, approved)) throw new Error('这个计划已经失效。')
    // Keep the approved plan for the task strip: the SDK's task list is the
    // live view, but a plan approved without TaskCreate still has steps worth
    // showing while it is implemented.
    if (approved && parked?.id === id) {
      this.state.approvedPlan = parked.plan.slice(0, 4_000)
      this.emit()
    }
  }

  /** Ask the current model to abort what this turn is doing — the panel's
   *  kill switch for a runaway command. Only the SDK client has such an
   *  operation; every other model has no local tool to stop. */
  async interruptTurn(): Promise<void> {
    if (this.model !== this.dshKernel) return
    await this.dshKernel?.interrupt?.()
  }

  /** Points the SDK client at a saved model profile (null = launch
   *  environment). A cloud session from the old endpoint resolves itself
   *  through the session-missing path on the next send. */
  setModelProfile(profile: ModelProfile | null): void {
    this.dshKernel?.setProvider?.(profile ?? undefined)
  }

  /** The names the persona addresses, applied to every client. */
  /** 开关联网搜索。关闭时 Claude 客户端会把搜索/抓取工具从工具列表移除，
   *  并在人设里明确写明不可搜索。 */
  setWebSearch(on: boolean): void {
    this.dshKernel?.setWebSearchEnabled?.(on)
  }

  /** 自动压缩阈值（百分比）；随下一次 query 与发送前的预算检查生效。 */
  setAutoCompactPercent(percent: number): void {
    this.dshKernel?.setAutoCompactPercent?.(percent)
  }

  /** 本对话用 @ 添加的库；下一次 query 生效。 */
  setLibraries(mcpServers: Record<string, unknown>, plugins: string[]): void {
    const clients = new Set([this.model, this.dshKernel, this.configuredModel])
    for (const client of clients) client?.setLibraries?.(mcpServers, plugins)
  }

  /** Switch the instructions on both model paths. An old SDK transcript also
   * carries its old system prompt, so the next turn must start a fresh query
   * with bounded dialogue replay instead of resuming that transcript. */
  setPersona(id: string): void {
    if (this.personaId === id) return
    this.personaId = id
    this.personaRevision += 1
    this.dshKernel?.setPersonaId?.(id)
    this.configuredModel?.setPersonaId?.(id)
    this.contextGeneration += 1
    this.sdkSessionId = null
    this.markContextUsageStale()
    if (this.state.goal) {
      this.goalSessionInvalidated = true
      this.state.goal = { ...this.state.goal, phase: 'unverified',
        statusMessage: '已切换人设；原模型会话的目标状态无法继承，请重新设定目标。' }
      this.clearGoalTimer()
      this.queuePauseReason = '已切换人设；待发送消息保留，请重新设定目标后继续。'
    }
    this.emit()
  }

  setIdentity(identity: { userName: string; assistantName: string }): void {
    this.dshKernel?.setIdentity?.(identity)
    this.configuredModel?.setIdentity?.(identity)
  }

  /** Prompt-shaping settings restored with a runtime. They update the client
   *  but must not discard a resumed SDK session. */
  syncPromptSettings(outputStyle?: string, appendSystemPrompt?: string, loadUserSettings = true): void {
    this.outputStyle = outputStyle?.trim() || undefined
    this.appendSystemPrompt = appendSystemPrompt?.trim() || undefined
    this.loadUserSettings = loadUserSettings
    this.dshKernel?.setOutputStyle?.(this.outputStyle)
    this.dshKernel?.setAppendSystemPrompt?.(this.appendSystemPrompt)
    this.dshKernel?.setLoadUserSettings?.(loadUserSettings)
  }

  /** Whether the CLI reads ~/.claude settings. No session invalidation: the
   *  client rebuilds its next query on its own. */
  setLoadUserSettings(on: boolean): void {
    if (this.loadUserSettings === on) return
    this.loadUserSettings = on
    this.dshKernel?.setLoadUserSettings?.(on)
  }

  /** A user change to the response style or extra instructions. The CLI
   *  records the system prompt on a session's first request and keeps it on
   *  resume, so the next turn must start a fresh session to see the change. */
  setOutputStyle(style?: string): void {
    const next = style?.trim() || undefined
    if (this.outputStyle === next) return
    this.outputStyle = next
    this.dshKernel?.setOutputStyle?.(next)
    this.invalidateSdkPrompt()
  }

  setAppendSystemPrompt(text?: string): void {
    const next = text?.trim() || undefined
    if (this.appendSystemPrompt === next) return
    this.appendSystemPrompt = next
    this.dshKernel?.setAppendSystemPrompt?.(next)
    this.invalidateSdkPrompt()
  }

  private invalidateSdkPrompt(): void {
    this.contextGeneration += 1
    this.sdkSessionId = null
    this.markContextUsageStale()
    this.emit()
  }

  /** 这一轮在最后一条用户消息之后有没有产出（思考、回答、工具行）。 */
  private turnProducedOutput(): boolean {
    const timeline = this.state.timeline
    let lastUserIndex = -1
    for (let index = timeline.length - 1; index >= 0; index -= 1) {
      if (timeline[index].kind === 'user') { lastUserIndex = index; break }
    }
    return timeline.slice(lastUserIndex + 1).some((entry) => entry.kind !== 'user')
  }

  /** 这一轮在模型开始产出之前就被停止：给用户消息打上标记。
   *  没有这个标记，界面只剩一个「用时 00:00」的空回合，看不出消息其实没被处理。 */
  private markHaltedTurn(): void {
    const timeline = this.state.timeline
    let lastUserIndex = -1
    for (let index = timeline.length - 1; index >= 0; index -= 1) {
      if (timeline[index].kind === 'user') { lastUserIndex = index; break }
    }
    if (lastUserIndex < 0) return
    const user = timeline[lastUserIndex]
    if (user.halted) return
    // 已经有思考、回答或工具行，说明这一轮真的开始了；那属于“被中止”，
    // 不是“没发出”，保持原来的中止语义。
    if (this.turnProducedOutput()) return
    user.halted = true
    this.markTimelineDirty(user)
  }

  /** `silent` is for app quit/restart: it stops the turn and keeps the
   *  transcript, but writes no "已停止思考" notice — closing the app should
   *  not look like the user stopped the task. */
  stop(reason?: string, silent = false): void {
    if (this.state.mode !== 'dsh' && (this.state.taskStatus === 'executing' || this.state.taskStatus === 'verifying')) {
      if (!silent) this.add('system', '写入已经开始，当前步骤会完成读回验证；不会继续执行其他动作。')
      return
    }
    if (!this.isBusy() && !this.state.goal) return
    // 先标记空回合，再改 generation：之后 sendMessage 的收尾检查会直接返回，
    // 没有这一步就没人再给这条消息补状态。
    this.markHaltedTurn()
    // 停止时把还没露面的插话消息贴出来，别让它悄悄丢掉。
    this.flushDeferredSteer()
    this.pendingSteer = undefined
    if (this.state.goal) {
      this.pendingGoalContinuation = false
      this.state.goal = this.localGoalKernel
        ? { ...this.state.goal, phase: 'confirmed', statusMessage: reason ?? '目标已暂停；发送新消息可继续。' }
        : { ...this.state.goal, phase: 'unverified',
            statusMessage: reason ?? '已请求停止，但 CLI 尚未确认目标清除；可用 /goal 查询。' }
      this.clearGoalTimer()
      if (!silent) this.queuePauseReason = reason ?? '任务已停止；待发送消息仍保留，发送新消息可继续。'
    }
    if (!this.isBusy()) {
      if (!silent) this.add('system', reason ?? '已请求停止目标；CLI 状态尚未确认。')
      return
    }
    this.generation += 1
    // 停止前把已经建好的模型会话记下来：否则这条记录没有 session id，
    // 下一条消息会新开一个空会话，模型就丢了上下文。
    const liveSession = (this.model as (ModelClient & { currentSessionId?: () => string | null }) | undefined)?.currentSessionId?.()
    if (liveSession) this.sdkSessionId = liveSession
    this.activeRequest?.abort()
    this.activeRequest = undefined
    // Stop interrupts the running turn only; the CLI session stays resumable
    // so the next message still remembers the conversation so far.
    this.draft = undefined
    this.state.proposal = undefined
    this.state.question = null
    this.state.plan = null
    this.state.taskStatus = silent ? 'idle' : 'cancelled'
    this.state.avatarState = 'idle'
    this.closeThinkingEntries()
    if (silent) this.dropRunningTools()
    else this.finishRunningTools('已停止')
    if (!silent) {
      // 不再写「已停止思考」：停止本身就是结果，不需要再补一句解释。
      const notice = reason ?? (this.state.mode === 'dsh' ? '' : '任务已停止，待批准的操作已取消。')
      if (notice) this.add('system', notice)
    }
    // 静默停止（退出/重启）也要落终：否则重启后这轮没有 metrics，界面显示
    // “用量未记录”。同时开一个迟到窗口，等 DSH 把最后一笔用量补上。
    this.lateUsageUserId = this.currentTurnUserId ?? this.lastTurnUserId
    this.lateUsageUntil = Date.now() + 30_000
    this.settleTurn()
  }

  /** Releases the SDK query as well as cancelling the current turn. Closing a
   * temporary conversation needs this; stop alone deliberately keeps a main
   * conversation's SDK session resumable. */
  async dispose(): Promise<void> {
    this.stop()
    for (const timer of this.errorTimers.values()) clearTimeout(timer)
    this.errorTimers.clear()
    this.contextGeneration += 1
    const client = this.dshKernel as (ModelClient & { dispose?: () => Promise<void> | void }) | undefined
    await client?.dispose?.()
  }

  /** Removes one turn from the timeline and the model history, and drops the
   *  SDK session so the trimmed history replays into a fresh one — a deleted
   *  turn must not survive inside the old session. Refused while the target
   *  turn is the one still running. */
  deleteTurn(userEntryId: string): void {
    const index = this.state.timeline.findIndex((entry) => entry.id === userEntryId && entry.kind === 'user')
    if (index < 0) throw new Error('这轮对话已经找不到了。')
    let end = index + 1
    while (end < this.state.timeline.length && this.state.timeline[end].kind !== 'user') end += 1
    if (end >= this.state.timeline.length && this.isRunning()) {
      throw new Error('这一轮还在运行，结束后才能删除。')
    }
    const next = deleteTurnEntries(this.state.timeline, this.history, userEntryId)
    this.state.timeline = next.timeline
    this.history.splice(0, this.history.length, ...next.history)
    // Deletions have no delta form: republish the timeline in full.
    this.state.timelineRevision += 1
    this.timelineDirty.clear()
    this.timelineSentRevision = -1
    this.sdkSessionId = null
    this.emit()
  }

  private isBusy(): boolean {
    return ['planning', 'awaiting_approval', 'executing', 'verifying'].includes(this.state.taskStatus)
  }

  private hasRunningTool(): boolean {
    return this.state.timeline.some((entry) => entry.kind === 'tool' && entry.tool?.status === 'running')
  }

  private runningAgentActivity(): AgentActivity | undefined {
    for (let index = this.state.timeline.length - 1; index >= 0; index -= 1) {
      const tool = this.state.timeline[index].tool
      if (tool?.status === 'running') return tool.activity ?? agentActivityForTool(tool.name)
    }
    return undefined
  }

  /**
   * A parked question, plan or permission means the turn is waiting on the
   * user, not executing. Once the last one settles, fall back to what the
   * turn was doing: a running tool, or planning the next move.
   */
  private syncApprovalWait(): void {
    if (this.state.proposal || this.state.question || this.state.plan || this.state.permission) {
      this.state.taskStatus = 'awaiting_approval'
      return
    }
    if (this.state.taskStatus !== 'awaiting_approval' || this.state.mode !== 'dsh' || !this.isBusy()) return
    this.state.taskStatus = this.hasRunningTool() ? 'executing' : 'planning'
    this.state.avatarState = this.state.taskStatus === 'executing' ? 'acting' : 'thinking'
  }

  private disposeAgentQuery(): void {
    const client = this.dshKernel as (ModelClient & { dispose?: () => Promise<void> | void }) | undefined
    if (!client?.dispose) return
    try {
      void Promise.resolve(client.dispose()).catch(() => undefined)
    } catch { /* The next SDK request will open a fresh query. */ }
  }

  private handleModelReply(reply: ModelReply, progressEntryId?: string): void {
    // 回合直接收尾、没有第二条思考时，插队消息在最终回复前补上。
    this.flushDeferredSteer()
    // 回合结束还没等到回显的插话，视为已完成，别把下一条插话卡住。
    this.pendingSteer = undefined
    this.state.agentActivity = undefined
    this.closeThinkingEntries()
    // 生成时长随本轮记录落盘：账单的 token/s 按它算（不含工具执行与等待）。
    if (reply.generationMs !== undefined && this.state.taskMetrics) {
      this.state.taskMetrics.generationMs = reply.generationMs
    }
    if (this.localGoalKernel && this.state.goal && !reply.interrupted) {
      const raw = reply.text ?? ''
      const done = /\[\[GOAL_DONE\]\]/u.test(raw)
      if (done) reply.text = raw.replace(/\[\[GOAL_DONE\]\]/gu, '').trimEnd()
      const goal = this.state.goal
      const iterations = (goal.iterations ?? 0) + 1
      if (done) {
        this.state.goal = null
        this.pendingGoalContinuation = false
        this.add('system', `目标已完成（${iterations} 轮）。`)
      } else {
        // 没有轮数上限：只要没写 [[GOAL_DONE]] 就继续下一轮。
        this.state.goal = { ...goal, phase: 'confirmed', iterations }
        this.pendingGoalContinuation = true
      }
      this.emit()
    }
    if (this.state.mode === 'dsh' && reply.sdkSessionId) this.sdkSessionId = reply.sdkSessionId
    if (reply.compacted) this.addSystem('上下文已自动压缩，可继续当前会话。', 'success', undefined, '上下文压缩')
    if (reply.text) {
      this.history.push({ role: 'assistant', content: reply.text })
      if (!reply.timelineHandled) {
        const progressEntry = this.state.timeline.find((entry) => entry.id === progressEntryId)
        if (progressEntry) {
          progressEntry.text = reply.text
          this.markTimelineDirty(progressEntry)
          this.emit()
        } else {
          this.dropSupersededAssistant(reply.text)
          // 流式输出已经把这句话写进最后一条助手气泡时不再补一条：
          // 同一条回答出现两次，就是界面上那段重复的来路。
          const last = this.state.timeline.at(-1)
          const alreadyShown = last?.kind === 'assistant' && last.text.trim() === reply.text.trim()
          if (!alreadyShown) this.add('assistant', reply.text)
        }
      }
    }
    if (reply.note) {
      this.offerNote(reply.note.title, reply.note.content)
    } else if (reply.interrupted) {
      // The panel's kill switch did this. Show a hand-back, not a failure:
      // the SDK's own Esc would otherwise surface as "运行失败".
      this.state.taskStatus = 'cancelled'
      this.state.avatarState = 'idle'
      if (this.steerInterruptPending) {
        // 插队：这不是人工中止，队列里的那条消息马上接上，不写中止提示。
        this.steerInterruptPending = false
        this.finishRunningTools('已打断')
        this.emit()
      } else {
        this.add('system', '已由人工中止；会话和待发送消息都保留。')
      }
    } else {
      this.state.taskStatus = 'done'
      // 'success', not 'idle': the portrait reads it as "the reply just
      // landed" and raises a smile for a beat. The next turn's sendMessage
      // flips it back to 'thinking'.
      this.state.avatarState = 'success'
      // 模型正常收尾但一个字段都没产出：不能静默显示成空回合。给一条可重试的
      // 提示，让用户知道这次没有回答，而不是以为消息丢了。这里不用 error 色：
      // 错误提示 20 秒后会自动消失，空回合的说明要跟着消息留在时间线上。
      if (!reply.text && !this.turnProducedOutput()) {
        this.addSystem('模型这次没有返回内容，这条消息没有得到回答。可以重试一次。', undefined, this.lastUserPrompt())
      }
      // An ordinary reply does not prove a /goal iteration or a clear.
      if (this.state.goal && (this.state.goal.phase === 'requested' || this.state.goal.phase === 'stopping')) {
        this.state.goal = { ...this.state.goal, phase: 'unverified',
          statusMessage: 'CLI 尚未确认目标状态；可用 /goal 查询或重试清除。' }
      }
      this.emit()
    }
  }

  private recordToolEvent(event: ModelToolEvent, generation: number): void {
    if (generation !== this.generation || !event.toolUseId || !event.toolName) return
    const existing = this.state.timeline.find((entry) => entry.tool?.toolUseId === event.toolUseId)
    const turnSettled = ['done', 'failed', 'cancelled'].includes(this.state.taskStatus)
    // Some adapters flush a final result after the assistant reply. It may
    // complete an existing row, but it must not append a new tool after the
    // answer or move a settled conversation back into planning/executing.
    if (turnSettled && (event.phase === 'start' || existing?.tool?.status !== 'running')) return
    if (event.phase === 'start') this.closeThinkingEntries()
    const status = event.phase === 'start' ? 'running' : event.isError ? 'error' : 'done'
    // A result whose start was missed (resumed session, late background task)
    // keeps the name if the row already knows it; otherwise it is honestly a
    // generic tool result, never the old literal "未知工具".
    const toolName = event.toolName === 'unknown_tool' && existing?.tool?.name
      ? existing.tool.name
      : event.toolName
    const activity = existing?.tool?.activity ?? agentActivityForTool(toolName, event.kind)
    const text = `${toolLabel(toolName)}${status === 'running' ? '（执行中）' : status === 'error' ? '（失败）' : '（已完成）'}`
    if (existing) {
      existing.text = text
      const startedAt = existing.tool?.startedAt
      const startedMs = startedAt ? Date.parse(startedAt) : NaN
      const durationMs = status !== 'running' && Number.isFinite(startedMs)
        ? Math.max(0, Date.now() - startedMs) : undefined
      existing.tool = { ...existing.tool!, status, input: event.input ?? existing.tool?.input, output: event.output ?? existing.tool?.output,
        activity,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(event.images?.length ? { images: event.images } : {}) }
      this.markTimelineDirty(existing)
    } else {
      const entry: TimelineEntry = {
        id: crypto.randomUUID(), time: new Date().toISOString(), kind: 'tool', text,
        tool: { toolUseId: event.toolUseId, name: toolName, status, input: event.input, output: event.output, activity,
          startedAt: new Date().toISOString(),
          ...(event.images?.length ? { images: event.images } : {}) }
      }
      this.state.timeline.push(entry)
      this.markTimelineDirty(entry)
    }
    if (!turnSettled) {
      if (event.phase === 'start') {
        this.state.taskStatus = 'executing'
        this.state.avatarState = 'acting'
        this.state.agentActivity = activity
      } else if (!this.hasRunningTool()) {
        this.state.taskStatus = 'planning'
        this.state.avatarState = 'thinking'
        this.state.agentActivity = undefined
      } else {
        this.state.agentActivity = this.runningAgentActivity()
      }
      // A parked question/permission keeps the turn in awaiting_approval even
      // while tool results trickle in.
      this.syncApprovalWait()
    }
    this.emit()
  }

  private closeThinkingEntries(): void {
    if (!this.thinkingOpen) return
    this.thinkingOpen = false
    const now = new Date().toISOString()
    for (const entry of this.state.timeline) {
      if (entry.kind === 'thinking' && !entry.endedAt) {
        entry.endedAt = now
        this.markTimelineDirty(entry)
      }
    }
  }

  /** Quit/restart has no result for a tool that was still running. Drop those
   *  rows instead of leaving a red "interrupted" failure in the transcript. */
  private dropRunningTools(): void {
    const before = this.state.timeline.length
    this.state.timeline = this.state.timeline.filter((entry) =>
      !(entry.kind === 'tool' && entry.tool?.status === 'running'))
    this.state.agentActivity = undefined
    if (this.state.timeline.length === before) return
    this.state.timelineRevision += 1
    this.timelineDirty.clear()
    this.timelineSentRevision = -1
  }

  private finishRunningTools(reason: string): void {
    for (const entry of this.state.timeline) {
      if (entry.kind !== 'tool' || entry.tool?.status !== 'running') continue
      entry.tool.status = 'error'
      entry.tool.output ??= reason
      entry.text = `${toolLabel(entry.tool.name)}（${reason}）`
      this.markTimelineDirty(entry)
    }
    this.state.agentActivity = undefined
  }

  private offerNote(title: string, content: string): void {
    try {
      const draft = this.store.makeDraft(title, content)
      this.draft = draft
      const proposal: ProposedAction = {
        id: draft.id,
        tool: 'write_test_note',
        description: '在项目测试目录创建一份新的 Markdown 笔记',
        target: draft.target,
        content: draft.content,
        risk: 'write'
      }
      this.state.proposal = proposal
      this.state.taskStatus = 'awaiting_approval'
      this.state.avatarState = 'thinking'
      this.add('system', '笔记草稿已准备好，请查看路径和内容后决定是否写入。')
    } catch (error) {
      this.state.taskStatus = 'failed'
      this.state.avatarState = 'error'
      this.addSystem(error instanceof Error ? publicErrorText(error.message) : '无法准备笔记草稿。', 'error')
    }
  }

  private finishWithText(text: string): void {
    this.history.push({ role: 'assistant', content: text })
    this.state.taskStatus = 'done'
    this.state.avatarState = 'idle'
    this.state.agentActivity = undefined
    this.add('assistant', text)
  }

  private add(kind: TimelineEntry['kind'], text: string, images?: TimelineEntry['images'],
    sender?: TimelineEntry['sender'], tone?: TimelineEntry['tone'], insertByTime = false): TimelineEntry {
    const entry: TimelineEntry = {
      id: crypto.randomUUID(),
      time: new Date().toISOString(),
      kind,
      text,
      ...(images?.length ? { images } : {}),
      ...(sender ? { sender } : {}),
      ...(tone ? { tone } : {})
    }
    if (insertByTime) {
      // 跨会话转达可能在晚些时候才到达，但它的时间戳更早：按时间插回原位，
      // 否则会追加到末尾，分组时被塞进后面的 turn 里，看起来像记录错乱。
      const index = this.state.timeline.findIndex((item) => item.time > entry.time)
      if (index < 0) this.state.timeline.push(entry)
      else this.state.timeline.splice(index, 0, entry)
    } else {
      this.state.timeline.push(entry)
    }
    this.markTimelineDirty(entry)
    this.emit()
    return entry
  }

  /** A notice occupies its own row in the panel; `error` switches it to the
   *  warning treatment instead of the quiet centered line. */
  private lastUserPrompt(): string | undefined {
    for (let index = this.state.timeline.length - 1; index >= 0; index -= 1) {
      const entry = this.state.timeline[index]
      if (entry.kind === 'user' && !entry.interrupted) return entry.text
    }
    return undefined
  }

  private addSystem(text: string, tone?: TimelineEntry['tone'], retryText?: string, tag?: string): TimelineEntry {
    const entry = this.add('system', text, undefined, undefined, tone)
    if (retryText) entry.retryText = retryText
    if (tag) entry.tag = tag
    if (tone === 'error') {
      this.pruneErrorNotices(ERROR_NOTICE_LIMIT)
      this.armErrorNotice(entry.id)
    }
    return entry
  }

  /** 每次进入对话都清一遍：历史里积压的错误提示只留最后 5 条。 */
  private trimStaleErrors(): void {
    const errors = this.state.timeline.filter((entry) => entry.kind === 'system' && entry.tone === 'error')
    if (errors.length <= ERROR_NOTICE_LIMIT) return
    const drop = new Set(errors.slice(0, errors.length - ERROR_NOTICE_LIMIT).map((entry) => entry.id))
    this.state.timeline = this.state.timeline.filter((entry) => !drop.has(entry.id))
  }

  /** 错误提示最多在面板上叠 5 条；再多了从最旧的开始丢，避免一次连发刷屏。 */
  private pruneErrorNotices(keep: number): void {
    const errors = this.state.timeline.filter((entry) => entry.kind === 'system' && entry.tone === 'error')
    for (const entry of errors.slice(0, Math.max(0, errors.length - keep))) {
      const timer = this.errorTimers.get(entry.id)
      if (timer) { clearTimeout(timer); this.errorTimers.delete(entry.id) }
      const at = this.state.timeline.indexOf(entry)
      if (at >= 0) this.state.timeline.splice(at, 1)
    }
  }

  /** 每条错误提示只留 20 秒，过时自己消失。 */
  private armErrorNotice(id: string): void {
    const timer = setTimeout(() => {
      this.errorTimers.delete(id)
      const at = this.state.timeline.findIndex((entry) => entry.id === id)
      if (at < 0) return
      this.state.timeline.splice(at, 1)
      this.emit()
    }, ERROR_NOTICE_TTL_MS)
    this.errorTimers.set(id, timer)
  }

  /** Shows a message from another local conversation/agent without starting a
   *  model turn. It is a visible notice, not part of the dialogue history. */
  appendExternalMessage(from: TimelineEntry['sender'], text: string): void {
    if (!text.trim()) return
    this.add('user', text.trim().slice(0, 32_000), undefined, from, undefined, true)
  }

  /** Records that an entry changed since the last publisher take; the id-keyed
   *  map keeps one (latest) copy per entry. */
  /** 子代理既是状态行卡片，也是对话内的一条稿：任务变化时同步到时间线，
   *  结束的条目保留，切换会话后仍能看到它是谁、做了什么。 */
  private syncSubagentEntries(tasks: SubagentTask[]): void {
    for (const task of tasks) {
      const id = `subagent:${task.taskId}`
      const index = this.state.timeline.findIndex((entry) => entry.id === id)
      if (index >= 0) {
        const next: TimelineEntry = { ...this.state.timeline[index], text: task.description, subagent: task, endedAt: task.endedAt }
        this.state.timeline[index] = next
        this.markTimelineDirty(next)
      } else {
        const entry: TimelineEntry = {
          id,
          time: task.startedAt ?? new Date().toISOString(),
          kind: 'subagent',
          text: task.description,
          subagent: task,
          endedAt: task.endedAt
        }
        this.state.timeline.push(entry)
        this.markTimelineDirty(entry)
      }
    }
    this.state.timelineRevision += 1
  }

  private markTimelineDirty(entry: TimelineEntry): void {
    this.state.timelineRevision += 1
    this.timelineDirty.set(entry.id, entry)
  }

  /**
   * The timeline changes since the publisher last took them. `reset` asks for
   * one full send (first publish of the process, or right after a restore);
   * afterwards only changed entries travel and the renderer upserts them by
   * id. Entries that never changed keep their identity across publishes, which
   * is what lets every memoized row in the panel skip re-rendering.
   */
  takeTimelineDelta(): { reset: boolean; baseRevision: number; revision: number; entries: TimelineEntry[] } {
    const reset = this.timelineSentRevision < 0
    const baseRevision = this.timelineSentRevision
    const entries = reset ? [] : [...this.timelineDirty.values()]
    this.timelineDirty.clear()
    this.timelineSentRevision = this.state.timelineRevision
    return { reset, baseRevision, revision: this.state.timelineRevision, entries }
  }

  /** The publisher's next take must carry the whole timeline — used when a
   *  runtime that has been running (or sitting) in the background becomes the
   *  displayed conversation again. */
  forceFullTimeline(): void {
    this.timelineSentRevision = -1
  }

  /** The CLI's command/skill catalog, when the engine backs this runtime. */
  getCommandCatalog(): { commands: string[]; skills: string[] } | undefined {
    const model = this.dshKernel as (ModelClient & { getCommandCatalog?: () => { commands: string[]; skills: string[] } }) | undefined
    return model?.getCommandCatalog?.()
  }

  /** 停止/退出时把当前轮落终：时间戳、费用、用户消息上的 metrics。
   *  emit() 只在 done/failed/cancelled 时做同样的事；静默停止是 idle，
   *  不单独收尾就会在重启后显示“用量未记录”。 */
  private settleTurn(): void {
    const metrics = this.state.taskMetrics
    if (!metrics) return
    if (!metrics.finishedAt) metrics.finishedAt = new Date().toISOString()
    // 已有价格说明这一轮结算过；再算一次会把花费重复累加到会话总额。
    if (metrics.spentYuan === undefined) this.accrueSpend()
    const userId = this.currentTurnUserId ?? this.lastTurnUserId
    if (userId) {
      const user = this.state.timeline.find((entry) => entry.id === userId && entry.kind === 'user')
      if (user) {
        user.metrics = structuredClone(metrics)
        this.markTimelineDirty(user)
      }
    }
    this.lastTurnUserId = userId
    this.currentTurnUserId = undefined
    this.emit()
  }

  /** Charge only when both billed token buckets are known. A bare total is a
   *  real token count but cannot determine the price, so leave it unknown. */
  private accrueSpend(): void {
    const usage = this.state.taskMetrics?.usage
    const finishedAt = this.state.taskMetrics?.finishedAt
    if (!usage || usage.input === undefined || usage.output === undefined || !finishedAt) return
    if (![usage.input, usage.output, usage.cacheRead ?? 0, usage.cacheCreate ?? 0]
      .every((tokens) => Number.isSafeInteger(tokens) && tokens >= 0)) return
    const billedAt = Date.parse(finishedAt)
    const yuan = usageSpendYuan(usage, billedAt)
    if (yuan === null || !Number.isFinite(yuan)) return
    const charge = Number(yuan.toFixed(9))
    // 记账时刻的档位一并存下：账单展示跟着它走（峰时的轮永远按峰时看），
    // 而不是按「打开账单时几点」重新判档。
    const tier = getPeakStatus(billedAt).tier
    if (tier !== 'unknown') this.state.taskMetrics!.priceTier = tier
    this.state.taskMetrics!.spentYuan = charge
    this.state.conversationSpentYuan = Number(((this.state.conversationSpentYuan ?? 0) + charge).toFixed(9))
  }

  private emit(): void {
    if (this.state.taskMetrics && !this.state.taskMetrics.finishedAt &&
      ['done', 'failed', 'cancelled'].includes(this.state.taskStatus)) {
      this.state.taskMetrics.finishedAt = new Date().toISOString()
      this.accrueSpend()
      const user = this.state.timeline.find((entry) => entry.id === this.currentTurnUserId && entry.kind === 'user')
      if (user) {
        user.metrics = structuredClone(this.state.taskMetrics)
        this.markTimelineDirty(user)
      }
      this.lastTurnUserId = this.currentTurnUserId
      this.currentTurnUserId = undefined
    }
    // The consumer pulls a snapshot when it is ready to publish one; building one here
    // would clone the whole timeline on every streaming delta for nothing.
    this.onChange()
  }
}
