import { describe, expect, it } from 'vitest'
import type { AppSnapshot } from '../src/shared/contracts'
import { createTrayBlinker, hasWaitingConversation, TRAY_WAIT_BLINK_MS } from '../src/main/tray-wait-blink'

function snapshot(overrides: Partial<AppSnapshot> = {}): AppSnapshot {
  return {
    mode: 'dsh', avatarState: 'idle', taskStatus: 'idle', timeline: [], timelineRevision: 1,
    modelReady: true, dshReady: true, conversationId: 'a',
    conversationLibrary: {
      settings: {} as never, activeConversationId: 'a',
      conversations: [
        { id: 'a', title: 'A', createdAt: '', updatedAt: '', lastActivityAt: '', archivedAt: null, pinnedAt: null, mode: 'dsh', taskStatus: 'executing', messageCount: 0, preview: '' },
        { id: 'b', title: 'B', createdAt: '', updatedAt: '', lastActivityAt: '', archivedAt: null, pinnedAt: null, mode: 'dsh', taskStatus: 'idle', messageCount: 0, preview: '' }
      ]
    },
    ...overrides
  }
}

describe('hasWaitingConversation', () => {
  it('detects the displayed conversation waiting', () => {
    expect(hasWaitingConversation(snapshot({ taskStatus: 'awaiting_approval' }))).toBe(true)
    expect(hasWaitingConversation(snapshot({ proposal: { id: 'p', toolName: 'x', input: {}, description: '' } as never }))).toBe(true)
    expect(hasWaitingConversation(snapshot({ question: { id: 'q', questions: [] } as never }))).toBe(true)
  })

  it('detects any background conversation waiting', () => {
    const base = snapshot()
    base.conversationLibrary!.conversations[1]!.taskStatus = 'awaiting_approval'
    expect(hasWaitingConversation(base)).toBe(true)
  })

  it('stays quiet while conversations are only working or idle', () => {
    expect(hasWaitingConversation(snapshot())).toBe(false)
  })
})

describe('createTrayBlinker', () => {
  function harness() {
    const applied: string[] = []
    let tick: (() => void) | undefined
    let cleared = 0
    const blinker = createTrayBlinker<string>({
      base: 'base',
      dim: 'dim',
      apply: (image) => applied.push(image),
      setInterval: (fn) => { tick = fn; return 1 },
      clearInterval: () => { cleared += 1; tick = undefined }
    })
    return { blinker, applied, clearedCount: () => cleared, tick: () => tick?.() }
  }

  it('alternates between the base and dim frames while waiting', () => {
    const { blinker, applied, tick } = harness()
    blinker.update(true)
    expect(blinker.blinking).toBe(true)
    expect(applied).toEqual(['base'])
    tick()
    expect(applied).toEqual(['base', 'dim'])
    tick()
    expect(applied).toEqual(['base', 'dim', 'base'])
    // 重复上报同一状态不会重复启动。
    blinker.update(true)
    expect(blinker.blinking).toBe(true)
  })

  it('restores the base frame and stops when waiting ends', () => {
    const { blinker, applied, clearedCount, tick } = harness()
    blinker.update(true)
    tick()
    blinker.update(false)
    expect(blinker.blinking).toBe(false)
    expect(applied.at(-1)).toBe('base')
    expect(clearedCount()).toBe(1)
    // 状态稳定后重复调用不再改动图标。
    const before = applied.length
    blinker.update(false)
    expect(applied.length).toBe(before)
  })

  it('uses the same blink cadence as the purple status dot', () => {
    expect(TRAY_WAIT_BLINK_MS).toBe(500)
  })
})
