import { useEffect, useState } from 'react'
import type { ProcessInfo, ProcessSnapshot } from '../shared/contracts'
import type { SettingsAPI } from '../preload/settings'

/** 设置里的进程页：任务管理器里所有 Electron 进程都叫「小鲸」，
 *  因为它们是同一个 exe 的实例；这里按 PID 把功能标出来。 */
export function SettingsProcessesSection({ api }: { api: SettingsAPI }) {
  const [snapshot, setSnapshot] = useState<ProcessSnapshot | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function refresh(): Promise<void> {
    if (!api.processes) {
      setError('当前版本不支持进程列表。')
      return
    }
    setBusy(true)
    setError(null)
    try {
      setSnapshot(await api.processes())
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => { void refresh() }, [])

  return <>
    <div className="settings-row">
      <div className="settings-copy">
        <label>小鲸的进程</label>
        <p>任务管理器里这些进程都叫「小鲸」，因为它们是同一个 exe 的实例，Windows 按 exe 文件信息显示名称。这里按 PID 标出实际功能。内存是系统工作集，引擎进程由系统单独管理，这里只标 PID。</p>
      </div>
      <button type="button" disabled={busy} onClick={() => { void refresh() }}>{busy ? '刷新中…' : '刷新'}</button>
    </div>
    {snapshot && <>
      <div className="settings-process-summary">
        <span>{snapshot.processes.length} 个进程</span>
        <span>合计约 {snapshot.totalMB} MB</span>
        <span>读取于 {new Date(snapshot.at).toLocaleTimeString('zh-CN', { hour12: false })}</span>
      </div>
      <table className="settings-process-table">
        <thead><tr><th>PID</th><th>功能</th><th>类型</th><th>内存</th></tr></thead>
        <tbody>
          {snapshot.processes.map((item) => <tr key={item.pid}>
            <td className="settings-process-pid">{item.pid}</td>
            <td>{item.role}</td>
            <td>{kindLabel(item.kind)}</td>
            <td className="settings-process-memory">{item.memoryMB === null ? '—' : `${item.memoryMB} MB`}</td>
          </tr>)}
        </tbody>
      </table>
    </>}
    {error && <p className="settings-phone-error" role="status">{error}</p>}
  </>
}

function kindLabel(kind: ProcessInfo['kind']): string {
  switch (kind) {
    case 'main': return '主进程'
    case 'gpu': return 'GPU'
    case 'renderer': return '渲染'
    case 'utility': return '服务'
    case 'engine': return '引擎'
    default: return '其他'
  }
}
