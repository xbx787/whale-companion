// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsProcessesSection } from '../src/renderer/settings-processes'
import type { SettingsAPI } from '../src/preload/settings'
import type { ProcessSnapshot } from '../src/shared/contracts'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | undefined
let container: HTMLDivElement | undefined

afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  container?.remove()
  root = undefined
  container = undefined
})

const snapshot: ProcessSnapshot = {
  at: '2026-11-19T22:00:00.000Z',
  totalMB: 900,
  processes: [
    { pid: 100, role: '主进程', kind: 'main', memoryMB: 300 },
    { pid: 200, role: '角色窗口', kind: 'renderer', memoryMB: 200 },
    { pid: 300, role: 'DSH 引擎', kind: 'engine', memoryMB: null }
  ]
}

describe('settings processes page', () => {
  it('lists each process with its role and memory', async () => {
    const api = { processes: async () => snapshot } as unknown as SettingsAPI
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => root!.render(<SettingsProcessesSection api={api} />))
    await act(async () => { await Promise.resolve() })
    const text = container.textContent ?? ''
    expect(text).toContain('主进程')
    expect(text).toContain('角色窗口')
    expect(text).toContain('DSH 引擎')
    expect(text).toContain('300 MB')
    expect(text).toContain('900 MB')
    expect(text).toContain('3 个进程')
  })

  it('shows the unsupported notice when the bridge has no process list', async () => {
    const api = {} as SettingsAPI
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => root!.render(<SettingsProcessesSection api={api} />))
    await act(async () => { await Promise.resolve() })
    expect(container.textContent).toContain('当前版本不支持进程列表')
  })
})
