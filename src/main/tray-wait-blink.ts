import type { AppSnapshot } from '../shared/contracts'

type TrayWaitSnapshot = Pick<AppSnapshot, 'taskStatus' | 'proposal' | 'question' | 'plan' | 'permission' | 'conversationLibrary'>

/** 任意对话在等用户回应（紫色等待状态）时返回 true。 */
export function hasWaitingConversation(snapshot: TrayWaitSnapshot): boolean {
  if (snapshot.taskStatus === 'awaiting_approval') return true
  if (snapshot.proposal || snapshot.question || snapshot.plan || snapshot.permission) return true
  return (snapshot.conversationLibrary?.conversations ?? []).some((item) => item.taskStatus === 'awaiting_approval')
}

/** 等待回应时托盘图标在正常帧和变暗帧之间切换的间隔，跟紫色状态点的快闪同一节奏。 */
export const TRAY_WAIT_BLINK_MS = 500

export interface TrayBlinkerOptions<Image> {
  base: Image
  dim: Image
  apply: (image: Image) => void
  intervalMs?: number
  setInterval?: (fn: () => void, ms: number) => unknown
  clearInterval?: (handle: unknown) => void
}

/** 任务栏托盘图标闪烁：等待回应时在正常帧与变暗帧之间交替，结束后恢复原图标。 */
export function createTrayBlinker<Image>(options: TrayBlinkerOptions<Image>) {
  const intervalMs = options.intervalMs ?? TRAY_WAIT_BLINK_MS
  const schedule = options.setInterval ?? ((fn: () => void, ms: number) => globalThis.setInterval(fn, ms))
  const cancel = options.clearInterval ?? ((handle: unknown) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>))
  let timer: unknown
  let blinking = false
  let dimmed = false
  const stop = (): void => {
    if (!blinking) return
    blinking = false
    if (timer !== undefined) cancel(timer)
    timer = undefined
    dimmed = false
    options.apply(options.base)
  }
  const start = (): void => {
    if (blinking) return
    blinking = true
    dimmed = false
    options.apply(options.base)
    timer = schedule(() => {
      dimmed = !dimmed
      options.apply(dimmed ? options.dim : options.base)
    }, intervalMs)
  }
  return {
    /** 每次快照刷新调用；状态没变时是空操作。 */
    update(waiting: boolean): void {
      if (waiting) start()
      else stop()
    },
    get blinking(): boolean { return blinking }
  }
}
