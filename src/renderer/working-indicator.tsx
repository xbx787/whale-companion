import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { TaskStatus } from '../shared/contracts'
import { formatDuration } from './duration'
import { IconDownload } from './icons'
import { toolLabel } from '../shared/tool-labels'

/** 下载类任务：工具名直接是下载，或命令里有明确的下载动作。
 *  curl 不带输出文件参数常用来探端口/调接口，不算下载。 */
export function isDownloadTask(tool?: string, detail?: string): boolean {
  const name = (tool ?? '').toLowerCase()
  if (/download|wget|curl|aria2|bits/.test(name)) return true
  const input = (detail ?? '').toLowerCase()
  return /\bwget\b|\baria2c\b|start-bitstransfer|\bcurl\b[^\n]*\s(?:-o|--output|--remote-name)\b|invoke-webrequest[^\n]*-outfile\b|\bpip3?\s+install\b|\bnpm\s+install\b|\bpnpm\s+add\b|\bgit\s+clone\b/.test(input)
}

/** 从工具输出里取最近一条下载速度。 */
export function downloadSpeedText(output?: string): string | null {
  if (!output) return null
  const matches = [...output.matchAll(/(\d+(?:\.\d+)?)\s*(B|KB|MB|GB)\s*\/\s*s\b/giu)]
  if (!matches.length) return null
  const last = matches[matches.length - 1]
  return `${last[1]} ${last[2].toUpperCase()}/s`
}

/** What the assistant is busy with right now, in the user's words. The point is
 *  that the panel says something during the gaps — while the message is still
 *  travelling, while the model thinks between tool calls, while a command runs —
 *  instead of leaving the timeline unchanged until the next token arrives. */
export function workingPhrase(input: { sending: boolean; thinking: boolean; status: TaskStatus; tool?: string; toolDetail?: string; compacting?: boolean; compactingAuto?: boolean }): string | null {
  // Compaction outranks thinking and tools: while it runs, nothing else moves.
  if (input.compacting) return input.compactingAuto ? '正在自动压缩上下文' : '正在压缩上下文'
  if (input.sending) return '正在发送消息'
  if (input.thinking) return '正在思考'
  switch (input.status) {
    // 规划阶段本身就是模型在理解需求，属于思考流程；状态条保留这句话，
    // 这段耗时由第一段思考行计入（见 agent-runtime 的 onThinking）。
    case 'planning': return '正在理解你的需求'
    case 'awaiting_approval': return null
    case 'executing': {
      if (!input.tool) return '正在执行工具'
      if (isDownloadTask(input.tool, input.toolDetail)) return '正在下载'
      const label = toolLabel(input.tool)
      // Chinese labels are verb phrases — "正在读取", not "正在执行 读取". Tools
      // without a label keep their own name and the wordier wording.
      if (label === '子代理') return '正在执行子代理'
      // 命令类工具的标签是「命令」，状态条读成完整的「正在执行命令」。
      if (label === '命令') return '正在执行命令'
      if (label === '外部工具' || label === '工具') return `正在使用${label}`
      return label === input.tool ? `正在执行 ${input.tool}` : `正在${label}`
    }
    case 'verifying': return '正在整理结果'
    default: return null
  }
}

export function WorkingIndicator({ sending, thinking, status, tool, toolDetail, toolOutput, compacting, compactingAuto, startedAt, avatar }: {
  sending: boolean
  thinking: boolean
  status: TaskStatus
  tool?: string
  toolDetail?: string
  toolOutput?: string
  compacting?: boolean
  compactingAuto?: boolean
  startedAt?: string
  /** 响应中的小鲸头像：有回复就要有脸，不能只剩三个点和一句话。 */
  avatar?: ReactNode
}) {
  const phrase = workingPhrase({ sending, thinking, status, tool, toolDetail, compacting, compactingAuto })
  const downloading = status === 'executing' && isDownloadTask(tool, toolDetail)
  const speed = downloading ? downloadSpeedText(toolOutput) : null
  const mountedAt = useRef(Date.now())
  const [now, setNow] = useState(mountedAt.current)
  useEffect(() => {
    if (!phrase) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [phrase])
  if (!phrase) return null
  const parsed = startedAt ? Date.parse(startedAt) : NaN
  const since = Number.isFinite(parsed) ? parsed : mountedAt.current
  const elapsed = Math.max(0, Math.floor((now - since) / 1000))
  return <div className="panel-working" role="status" aria-live="polite" aria-label={`${phrase}${elapsed >= 1 ? `，已进行 ${elapsed} 秒` : ''}`}>
    {avatar}
    {downloading
      ? <IconDownload className="panel-working-icon" />
      : <span className="panel-working-dots" aria-hidden="true"><i /><i /><i /></span>}
    <span className="panel-working-text">{phrase}</span>
    {speed && <span className="panel-working-speed">{speed}</span>}
    {elapsed >= 1 && <span className="panel-working-time">{formatDuration(elapsed)}</span>}
  </div>
}
