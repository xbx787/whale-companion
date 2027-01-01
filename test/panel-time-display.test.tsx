// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, ConversationSettings, ConversationSummary, PetAPI } from '../src/shared/contracts'
import { PanelBubble } from '../src/renderer/panel'
import { turnTimeText } from '../src/renderer/panel-message'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const localIso = (year: number, month: number, day: number, hour: number, minute: number): string =>
  new Date(year, month - 1, day, hour, minute, 0).toISOString()

const settings: ConversationSettings = {
  visibleConversationTabs: 5, autoArchiveAfterDays: 0, goalMaxIterations: 5, goalMaxMinutes: 30,
  memoryEnabled: true, effort: 'high', modelProfiles: [], activeModelProfileId: null,
  enableAutoTitleGeneration: true, showMessageTimestamps: true, userName: '主人', assistantName: '小鲸',
  userAvatar: null, assistantAvatar: null, tabOrder: [], uiSize: 'small', avatarSize: 'small'
}

const conversation: ConversationSummary = {
  id: 'a', title: '会话 a', createdAt: '2026-10-15T00:00:00.000Z', updatedAt: '2026-10-15T00:00:00.000Z',
  lastActivityAt: '2026-10-15T00:00:00.000Z', archivedAt: null, pinnedAt: null, mode: 'dsh',
  taskStatus: 'idle', messageCount: 2, preview: ''
}

function snapshot(showMessageTimestamps = true, userTime = localIso(new Date().getFullYear(), 12, 31, 14, 32)): AppSnapshot {
  return {
    mode: 'dsh', avatarState: 'idle', taskStatus: 'idle',
    timeline: [
      { id: 'u1', kind: 'user', time: userTime, text: '你好' },
      { id: 'a1', kind: 'assistant', time: localIso(new Date().getFullYear(), 12, 31, 14, 33), text: '你好呀' }
    ],
    timelineRevision: 1, modelReady: true, dshReady: true, conversationId: 'a',
    approvalMode: 'workspace-write',
    conversationLibrary: { settings: { ...settings, showMessageTimestamps }, activeConversationId: 'a', conversations: [conversation] }
  }
}

describe('turn time text', () => {
  it('shows 24-hour HH:MM in clock form', () => {
    expect(turnTimeText(localIso(2026, 12, 31, 14, 32), 'clock', Date.parse(localIso(2026, 12, 31, 20, 0)))).toBe('14:32')
    expect(turnTimeText(localIso(2026, 1, 2, 9, 5), 'clock', Date.parse(localIso(2026, 1, 2, 20, 0)))).toBe('09:05')
    expect(turnTimeText(localIso(2026, 1, 2, 0, 5), 'clock', Date.parse(localIso(2026, 1, 2, 20, 0)))).toBe('00:05')
  })

  it('shows month and day in the same year, and the year once it has passed', () => {
    const at = localIso(2026, 12, 31, 14, 32)
    expect(turnTimeText(at, 'date', Date.parse(localIso(2026, 12, 31, 20, 0)))).toBe('12月31日 14:32')
    expect(turnTimeText(at, 'date', Date.parse(localIso(2027, 1, 1, 0, 10)))).toBe('2026年12月31日 14:32')
    expect(turnTimeText(localIso(2025, 3, 4, 8, 7), 'date', Date.parse(localIso(2026, 3, 4, 8, 7)))).toBe('2025年3月4日 08:07')
  })

  it('keeps an unparseable time as-is', () => {
    expect(turnTimeText('not-a-time', 'clock')).toBe('not-a-time')
  })
})

describe('turn time placement and toggle', () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class {
      observe(): void {}
      disconnect(): void {}
    })
    const bridge = new Proxy({} as Record<string, unknown>, {
      get(_target, prop: string) {
        if (String(prop).startsWith('on')) return () => () => {}
        if (prop === 'getDraft') return () => Promise.resolve('')
        if (prop === 'getContextUsage') return () => Promise.resolve({ status: 'unavailable' })
        if (prop === 'readAvatar') return () => Promise.resolve(null)
        if (prop === 'listAppCommands') return () => Promise.resolve([])
        if (prop === 'searchWorkspaceFiles') return () => Promise.resolve([])
        if (prop === 'listLibraries' || prop === 'listPlugins' || prop === 'listAlwaysAllowed') return () => Promise.resolve([])
        if (prop === 'previewFile') return () => Promise.resolve({ path: '', text: '', truncated: false })
        return () => Promise.resolve(true)
      }
    }) as unknown as PetAPI
    ;(window as unknown as { pet: PetAPI }).pet = bridge
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  })

  async function render(value: AppSnapshot): Promise<void> {
    await act(async () => {
      root.render(<PanelBubble visible snapshot={value} error={null} run={async (action) => { await action(window.pet); return true }} />)
    })
  }

  it('puts one time above the user message, centered, and drops the old avatar time', async () => {
    await render(snapshot())
    const times = host.querySelectorAll('.panel-turn-time')
    expect(times.length).toBe(1)
    const time = times[0]
    expect(time.textContent).toBe('14:32')
    // 在用户消息上方。
    const user = host.querySelector('.panel-event-user')!
    expect(time.compareDocumentPosition(user) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // 头像下方的时间已经删除，助手回复不另带时间。
    expect(host.querySelector('.panel-event-time')).toBeNull()
    // 单击切换到微信式日期形态。
    await act(async () => { (time as HTMLElement).click() })
    expect(host.querySelector('.panel-turn-time')?.textContent).toMatch(/^\d+月\d+日 \d{2}:\d{2}$/)
    // 再点一次切回时分。
    await act(async () => { (host.querySelector('.panel-turn-time') as HTMLElement).click() })
    expect(host.querySelector('.panel-turn-time')?.textContent).toBe('14:32')
  })

  it('hides the time when timestamps are switched off', async () => {
    await render(snapshot(false))
    expect(host.querySelector('.panel-turn-time')).toBeNull()
  })
})
