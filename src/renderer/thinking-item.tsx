import { memo, useEffect, useRef, useState } from 'react'
import type { TimelineEntry } from '../shared/contracts'
import { formatDuration } from './duration'
import { MessageMarkdown } from './message-markdown'

/** Seconds a thinking block has been running; null when the timestamps are unusable. */
export function thinkingElapsedSeconds(entry: Pick<TimelineEntry, 'time' | 'endedAt'>, nowMs: number): number | null {
  const started = Date.parse(entry.time)
  if (!Number.isFinite(started)) return null
  const ended = entry.endedAt ? Date.parse(entry.endedAt) : nowMs
  if (!Number.isFinite(ended)) return null
  return Math.max(0, Math.floor((ended - started) / 1000))
}

export function thinkingDurationText(seconds: number): string {
  // 不足一分钟按秒显示（45s），满一分钟再走 mm:ss。
  const value = Math.max(0, Math.floor(seconds))
  return value < 60 ? `${value}s` : formatDuration(value)
}

/** 思考中显示最近的一行思考内容（太长时只留末尾）。 */
export function recentThoughtText(text?: string): string {
  if (!text) return ''
  const lines = text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean)
  const last = lines[lines.length - 1] ?? ''
  return last.length > 80 ? `…${last.slice(-80)}` : last
}

function ThoughtIcon() {
  return <svg className="panel-thought-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M9.5 3.2c.9 3.1 1.7 3.9 4.8 4.8-3.1.9-3.9 1.7-4.8 4.8-.9-3.1-1.7-3.9-4.8-4.8 3.1-.9 3.9-1.7 4.8-4.8Z" /><path d="M15 12.3c.4 1.5.8 1.9 2.3 2.3-1.5.4-1.9.8-2.3 2.3-.4-1.5-.8-1.9-2.3-2.3 1.5-.4 1.9-.8 2.3-2.3Z" /></svg>
}

/**
 * One thinking block, rendered like the tool rows: a summary you click open
 * (collapsed by default). While the model is still thinking the elapsed
 * seconds tick in real time on the summary and the text grows with the stream
 * behind a click; once the block closes it folds and freezes at its mm:ss.
 */
export const ThinkingItem = memo(function ThinkingItem({ entry, running }: { entry: TimelineEntry; running: boolean }) {
  // 是否“思考中”只由数据决定：只要这一条还没写 endedAt，它就是在流式。
  // 之前还要求 running，导致任务运行中最后一段思考有时被标成「已思考」，
  // 而底部的工作指示同时显示「正在思考」。
  const streaming = !entry.endedAt
  const [open, setOpen] = useState(false)
  // 思考内容逐字呈现：快照每 200ms 才更新一次，这里用 rAF 把新到的文字按帧补上，
  // 看起来是逐字打出来，而不是每 200ms 跳一段。文本被替换（不是追加）时直接对齐。
  const [shown, setShown] = useState(entry.text)
  const shownRef = useRef(entry.text)
  useEffect(() => {
    if (!streaming) {
      shownRef.current = entry.text
      setShown(entry.text)
      return
    }
    if (!entry.text.startsWith(shownRef.current)) {
      shownRef.current = entry.text
      setShown(entry.text)
      return
    }
    if (shownRef.current.length >= entry.text.length) return
    let frame = 0
    let cancelled = false
    const tick = (): void => {
      if (cancelled) return
      const target = entry.text
      const current = shownRef.current
      if (current.length >= target.length) return
      const remaining = target.length - current.length
      const step = Math.max(1, Math.min(6, Math.ceil(remaining / 10)))
      const next = target.slice(0, current.length + step)
      shownRef.current = next
      setShown(next)
      frame = window.requestAnimationFrame(tick)
    }
    frame = window.requestAnimationFrame(tick)
    return () => {
      cancelled = true
      window.cancelAnimationFrame(frame)
    }
  }, [entry.text, streaming])
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!streaming) {
      setOpen(false)
      return
    }
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [streaming])
  const elapsed = entry.endedAt || streaming ? thinkingElapsedSeconds(entry, now) : null
  // 时长统一用 mm:ss；不足一秒就是 00:00。
  const duration = elapsed === null ? null : thinkingDurationText(elapsed)
  const label = streaming ? '思考中' : '已思考'
  return <details className={`panel-thought${streaming ? ' is-streaming' : ''}`} open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary aria-label={`${label}${duration ? ` ${duration}` : ''}，单击${open ? '收起' : '展开'}思考内容`}>
      <ThoughtIcon />
      <span className={`panel-thought-label${streaming ? ' panel-live-label' : ''}`}>{label}</span>
      <span className="panel-thought-recent">{recentThoughtText(entry.text)}</span>
      {duration && <span className="panel-thought-time">{duration}</span>}
      <span className={`panel-thought-state${streaming ? ' is-running' : ''}`} aria-hidden="true">{streaming ? null : '✓'}</span>
    </summary>
    {streaming
      ? <div className="panel-thought-text">{shown}</div>
      : <MessageMarkdown text={entry.text} streaming={false} />}
  </details>
}, (prev, next) => prev.running === next.running && prev.entry.text === next.entry.text &&
  prev.entry.time === next.entry.time && prev.entry.endedAt === next.entry.endedAt)
