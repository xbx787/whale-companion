import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { relinkDshRuntime, resolveDshRuntimeBin } from '../src/main/dsh-runtime-archive'

describe('DSH 运行时压缩包', () => {
  it('按清单重建 junction，跳过解压产生的空目录', async () => {
    const root = path.join(process.cwd(), '.cache', 'tests', `dsh-archive-${randomUUID()}`)
    try {
      const real = path.join(root, 'node_modules', '.pnpm', 'pkg@1.0.0', 'node_modules', 'pkg')
      await fs.mkdir(real, { recursive: true })
      await fs.writeFile(path.join(real, 'index.js'), 'module.exports = 1\n', 'utf8')
      // 7z 把链接解压成空目录，重建时应被替换为指向真实目录的 junction。
      const link = path.join(root, 'node_modules', 'pkg')
      await fs.mkdir(link, { recursive: true })

      const result = relinkDshRuntime(root, [
        { path: 'node_modules/pkg', target: 'node_modules/.pnpm/pkg@1.0.0/node_modules/pkg' }
      ])
      expect(result).toEqual({ made: 1, skipped: 0, failed: 0 })
      const text = await fs.readFile(path.join(link, 'index.js'), 'utf8')
      expect(text).toContain('module.exports')
    } finally {
      await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 })
    }
  })

  it('没有 resources/dsh 与 dsh.7z 时返回 null', async () => {
    const root = path.join(process.cwd(), '.cache', 'tests', `dsh-archive-empty-${randomUUID()}`)
    await fs.mkdir(root, { recursive: true })
    try {
      expect(await resolveDshRuntimeBin(root, path.join(root, 'data'), '0.0.0')).toBeNull()
    } finally {
      await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 })
    }
  })
})
