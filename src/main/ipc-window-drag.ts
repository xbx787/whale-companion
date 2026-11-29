import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { ipcMain, screen } from 'electron'
import { AVATAR_BOTTOM_SLACK, AVATAR_RIGHT_SLACK } from './window-metrics'
import type { WindowDragIpcDeps } from './index'

/** 拖动轨迹：只在一次拖动内累积，松手时写到工作树的 .tmp，方便定位抖动。 */
const dragTrace: string[] = []

/** 拖动人物窗口：起手、移动、收手。依赖由 index.ts 的 buildWindowDragIpcDeps 注入。 */
export function registerWindowDragIpc(deps: WindowDragIpcDeps): void {
  ipcMain.handle('pet:begin-drag', (event, cursor: unknown) => {
    if ((event.sender.id !== deps.avatarWindow?.webContents.id && event.sender.id !== deps.panelWindow?.webContents.id) || !deps.avatarWindow || !deps.isScreenPoint(cursor)) return
    const content = deps.avatarWindow.getContentBounds()
    // 起点用系统光标，不用渲染层的 screenX：窗口一动，渲染层的 screenX 会跟着
    // 窗口位置重算，和主进程写回的位置互相追，人物就会来回抖。
    deps.dragOrigin = { cursor: screen.getCursorScreenPoint(), bounds: deps.avatarWindow.getBounds(), content: { width: content.width, height: content.height } }
    deps.avatarDragging = true
  })
  ipcMain.handle('pet:drag-move', (event, current: unknown) => {
    if ((event.sender.id !== deps.avatarWindow?.webContents.id && event.sender.id !== deps.panelWindow?.webContents.id) || !deps.avatarWindow || !deps.dragOrigin || !deps.isScreenPoint(current)) return
    const width = deps.dragOrigin.bounds.width
    const height = deps.dragOrigin.bounds.height
    // 位置只认系统光标，不认渲染层传的坐标，杜绝“窗口追鼠标、坐标又追窗口”的反馈。
    const cursor = screen.getCursorScreenPoint()
    const x = Math.round(deps.dragOrigin.bounds.x + cursor.x - deps.dragOrigin.cursor.x)
    const y = Math.round(deps.dragOrigin.bounds.y + cursor.y - deps.dragOrigin.cursor.y)
    // 头像窗口必须留在当前显示器的工作区内：一旦允许它掉到工作区下面，
    // 展开面板时舞台会被拉回工作区，人物就会“向上跳”，底部小三角也会
    // 被屏幕边缘削掉。坐标都是 DIP，系统缩放不同的显示器同样适用。
    const work = screen.getDisplayNearestPoint({ x: x + Math.round(width / 2), y: y + Math.round(height / 2) }).workArea
    // 右侧允许伸出窗口右缘的透明余量：人物能贴到屏幕右缘，本体不出屏。
    const RIGHT_SLACK = AVATAR_RIGHT_SLACK[deps.currentAvatarSize] ?? 37
    const nextX = Math.min(Math.max(x, work.x), Math.max(work.x, work.x + work.width - width + RIGHT_SLACK))
    // 窗口底部允许伸出工作区，幅度正好等于人物脚底到窗口底的透明余量。
    const BOTTOM_SLACK = AVATAR_BOTTOM_SLACK[deps.currentAvatarSize] ?? 60
    const nextY = Math.min(Math.max(y, work.y), Math.max(work.y, work.y + work.height - height + BOTTOM_SLACK))
    // 位置和尺寸一次写死：Windows 在 125% 缩放下会把窗口的物理矩形按像素
    // 取整，setPosition 只写位置时宽高会跟着在 200/201、224/225 之间来回跳，
    // 人物在窗口里的相对位置每帧变一次，看起来就是抖。用开始拖动时的固定
    // 宽高一起写，尺寸就不会被取整带着走。
    deps.avatarWindow.setBounds({
      x: nextX,
      y: nextY,
      width: deps.dragOrigin.bounds.width,
      height: deps.dragOrigin.bounds.height
    }, false)
    // 拖动中不每帧重算舞台与命中形状：win.on('move') 已经按位移平移舞台，
    // 面板和余额卡也在那里跟着人物走。这里再 syncStageBounds 会每帧 setShape，
    // 和移动互相追着重绘。松手时 end-drag 统一重算一次，方向切换也在那时落定。
    if (dragTrace.length < 900) {
      const bounds = deps.avatarWindow.getBounds()
      dragTrace.push(`${cursor.x},${cursor.y},${nextX},${nextY},${bounds.x},${bounds.y},${bounds.width},${bounds.height}`)
    }
  })
  ipcMain.handle('pet:end-drag', (event) => {
    if (deps.trusted(event)) {
      if (dragTrace.length) {
        try {
          writeFileSync(path.join(process.cwd(), '.tmp', 'drag-trace.log'), dragTrace.join('\n') + '\n', 'utf8')
        } catch {
          // 正式版工作目录没有 .tmp，跳过。
        }
        dragTrace.length = 0
      }
      deps.dragOrigin = undefined
      deps.avatarDragging = false
      deps.syncStageBounds()
    }
  })
}
