import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { flushStartupTiming, markStartup, measureStartup, measureStartupSync } from '../src/main/startup-timing'

describe('启动耗时内部统计', () => {
  it('记录同步/异步加载项的时间点与自身耗时，并写入内部文件', async () => {
    const suffix = randomUUID()
    measureStartupSync(`sync-${suffix}`, () => undefined)
    await measureStartup(`async-${suffix}`, async () => {
      await new Promise((resolve) => setTimeout(resolve, 15))
    })
    markStartup(`mark-${suffix}`)
    const root = path.join(process.cwd(), '.cache', 'tests', `startup-timing-${suffix}`)
    try {
      const snapshot = flushStartupTiming(root, '0.0.0-test')
      const syncItem = snapshot.items.find((item) => item.name === `sync-${suffix}`)
      const asyncItem = snapshot.items.find((item) => item.name === `async-${suffix}`)
      const markItem = snapshot.items.find((item) => item.name === `mark-${suffix}`)
      expect(syncItem?.durationMs).toBeGreaterThanOrEqual(0)
      expect(asyncItem?.durationMs).toBeGreaterThanOrEqual(10)
      expect(markItem?.durationMs).toBeUndefined()
      expect(snapshot.totalMs).toBeGreaterThanOrEqual(0)
      const file = JSON.parse(await fs.readFile(path.join(root, 'startup-timing.json'), 'utf8'))
      expect(file.version).toBe('0.0.0-test')
      expect(file.items.some((item: { name: string }) => item.name === `async-${suffix}`)).toBe(true)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})
