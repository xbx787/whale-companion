import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildPersona, setPersonaDirectory } from '../src/main/persona'

const created: string[] = []

function makeDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-persona-'))
  created.push(dir)
  return dir
}

afterEach(() => {
  setPersonaDirectory(null)
  while (created.length) rmSync(created.pop()!, { recursive: true, force: true })
})

describe('persona files', () => {
  it('reads data/persona/<id>.md and substitutes placeholders', () => {
    const dir = makeDir()
    writeFileSync(path.join(dir, 'xiaojing.md'), '你是{{name}}，称呼他{{address}}。\n', 'utf8')
    setPersonaDirectory(dir)
    expect(buildPersona('xiaojing', { userAddress: '老板', assistantName: '阿鲸' })).toBe('你是阿鲸，称呼他老板。')
  })

  it('falls back to the built-in preset when the file is missing', () => {
    setPersonaDirectory(makeDir())
    expect(buildPersona('xiaojing')).toContain('你叫小鲸')
  })

  it('ignores an empty persona file', () => {
    const dir = makeDir()
    writeFileSync(path.join(dir, 'xiaojing.md'), '   \n', 'utf8')
    setPersonaDirectory(dir)
    expect(buildPersona('xiaojing')).toContain('你叫小鲸')
  })

  it('defaults to the normal assistant persona and keeps the maid persona switchable', () => {
    const normal = buildPersona('normal', { userAddress: '主人', assistantName: '小鲸' })
    expect(normal).toContain('AI 助手')
    expect(normal).not.toContain('主人')
    expect(normal).not.toContain('鲸鱼娘')
    const maid = buildPersona('xiaojing')
    expect(maid).toContain('鲸鱼娘')
    expect(maid).toContain('主人')
    // 未知或已下线的动漫预设回退到默认正常版。
    expect(buildPersona('rin')).toContain('AI 助手')
  })

  it('keeps a custom user address in the normal persona', () => {
    expect(buildPersona('normal', { userAddress: '张先生' })).toContain('张先生')
  })
})
