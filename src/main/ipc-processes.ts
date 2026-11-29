import { app, ipcMain } from 'electron'
import type { ProcessInfo, ProcessSnapshot } from '../shared/contracts'
import type { ProcessesIpcDeps } from './index'

/** Windows 任务管理器按 exe 文件信息显示进程名，同一个 exe 的所有实例
 *  都叫「小鲸」。设置页这张表把 PID 映射回实际功能，至少应用内能分清
 *  谁是主进程、谁是角色窗口、谁是引擎。 */
export function registerProcessesIpc(deps: ProcessesIpcDeps): void {
  ipcMain.handle('pet:processes', (event): ProcessSnapshot => {
    if (!deps.trusted(event)) throw new Error('无效的界面请求。')
    return collectProcesses(deps)
  })
}

/** Chromium utility 进程的 serviceName 是英文，换成用户看得懂的角色。 */
const UTILITY_ROLES: Record<string, string> = {
  'Network Service': '网络服务',
  'Audio Service': '音频服务',
  'Storage Service': '存储服务',
  'Video Capture': '摄像头服务',
  'Node Service': '工具服务'
}

function collectProcesses(deps: ProcessesIpcDeps): ProcessSnapshot {
  const known = new Map<number, string>()
  known.set(process.pid, '主进程')
  const markWindow = (win: Electron.BrowserWindow | undefined, role: string): void => {
    if (!win || win.isDestroyed()) return
    const pid = win.webContents.getOSProcessId()
    if (pid > 0) known.set(pid, role)
  }
  markWindow(deps.avatarWindow, '角色窗口')
  markWindow(deps.panelWindow, '面板窗口')
  markWindow(deps.settingsWindow, '设置窗口')
  markWindow(deps.onboardingWindow, '配置向导')
  markWindow(deps.balanceWindow, '余额卡')

  const enginePid = deps.kernelPid()
  if (enginePid) known.set(enginePid, 'DSH 引擎')

  const processes: ProcessInfo[] = []
  for (const metric of app.getAppMetrics()) {
    const kind = kindForMetric(metric)
    processes.push({
      pid: metric.pid,
      role: known.get(metric.pid) ?? roleForMetric(metric),
      kind,
      memoryMB: Math.round((metric.memory?.workingSetSize ?? 0) / 1024)
    })
  }
  // 引擎用 ELECTRON_RUN_AS_NODE 跑 bin.js，不注册到 Chromium 的 metrics，
  // 所以单独补一行；拿不到内存，显示为 —。
  if (enginePid && !processes.some((item) => item.pid === enginePid)) {
    processes.push({ pid: enginePid, role: 'DSH 引擎', kind: 'engine', memoryMB: null })
  }
  processes.sort((a, b) => (b.memoryMB ?? 0) - (a.memoryMB ?? 0))
  const totalMB = processes.reduce((sum, item) => sum + (item.memoryMB ?? 0), 0)
  return { at: new Date().toISOString(), totalMB, processes }
}

function roleForMetric(metric: Electron.ProcessMetric): string {
  switch (metric.type) {
    case 'Browser': return '主进程'
    case 'GPU': return 'GPU 进程'
    case 'Tab': return '渲染进程'
    case 'Utility': return UTILITY_ROLES[metric.serviceName ?? ''] ?? metric.serviceName ?? '工具服务'
    case 'Zygote': return 'Zygote'
    case 'Sandbox helper': return '沙箱助手'
    case 'Pepper Plugin':
    case 'Pepper Plugin Broker': return '插件进程'
    default: return '其他进程'
  }
}

function kindForMetric(metric: Electron.ProcessMetric): ProcessInfo['kind'] {
  switch (metric.type) {
    case 'Browser': return 'main'
    case 'GPU': return 'gpu'
    case 'Tab': return 'renderer'
    case 'Utility': return 'utility'
    default: return 'other'
  }
}
