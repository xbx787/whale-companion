/** 启动耗时内部统计：记录进程启动到各加载项完成的时间点与自身耗时。
 *  只写 data/startup-timing.json（内部文件），不在界面显示。 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export interface StartupTimingItem {
  /** 加载项名称，例如 window-avatar、dsh-warmup。 */
  name: string
  /** 从进程启动到该项完成的毫秒数。 */
  atMs: number
  /** 该项自身耗时（毫秒）；没有单独计时的阶段省略。 */
  durationMs?: number
}

export interface StartupTimingSnapshot {
  version: string
  startedAt: string
  finishedAt: string
  /** 从进程启动到这次落盘的毫秒数。 */
  totalMs: number
  items: StartupTimingItem[]
}

const processStartedAt = Date.now() - Math.round(process.uptime() * 1000)
const items: StartupTimingItem[] = []
const durations = new Map<string, number>()

/** 记录一个启动时间点（不带自身耗时）。 */
export function markStartup(name: string): void {
  const durationMs = durations.get(name)
  durations.delete(name)
  items.push({
    name,
    atMs: Math.max(0, Date.now() - processStartedAt),
    ...(durationMs === undefined ? {} : { durationMs })
  })
}

/** 记录某项自身的耗时，供随后的 markStartup 或下次写入带上。 */
export function recordStartupDuration(name: string, durationMs: number): void {
  durations.set(name, Math.max(0, Math.round(durationMs)))
}

/** 包装一个异步加载项：记录自身耗时，并在完成时落一个时间点。 */
export async function measureStartup<T>(name: string, task: () => Promise<T>): Promise<T> {
  const started = Date.now()
  try {
    return await task()
  } finally {
    durations.set(name, Date.now() - started)
    markStartup(name)
  }
}

/** 包装一个同步加载项：记录自身耗时，并在完成时落一个时间点。 */
export function measureStartupSync<T>(name: string, task: () => T): T {
  const started = Date.now()
  try {
    return task()
  } finally {
    durations.set(name, Date.now() - started)
    markStartup(name)
  }
}

export function startupTimingSnapshot(version: string): StartupTimingSnapshot {
  const now = Date.now()
  return {
    version,
    startedAt: new Date(processStartedAt).toISOString(),
    finishedAt: new Date(now).toISOString(),
    totalMs: Math.max(0, now - processStartedAt),
    items: items.map((item) => ({ ...item }))
  }
}

/** 把当前累计的启动统计覆盖写入内部文件；写盘失败不影响启动。 */
export function flushStartupTiming(dataRoot: string, version: string): StartupTimingSnapshot {
  const snapshot = startupTimingSnapshot(version)
  try {
    mkdirSync(dataRoot, { recursive: true })
    writeFileSync(path.join(dataRoot, 'startup-timing.json'), JSON.stringify(snapshot, null, 2), 'utf8')
  } catch {
    // 内部统计写盘失败不影响启动。
  }
  return snapshot
}
