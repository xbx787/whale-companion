import { describe, expect, it } from 'vitest'
import { hasRestartTarget, parseRestartVersion } from '../src/main/restart-args'

describe('restart target arguments', () => {
  it('reads the version right after the flag', () => {
    expect(parseRestartVersion(['app.exe', '--restart-to', '0.0.176'])).toBe('0.0.176')
  })

  it('reads the inline version', () => {
    expect(parseRestartVersion(['app.exe', '--restart-to=0.0.176'])).toBe('0.0.176')
  })

  it('skips chromium switches between the flag and the version', () => {
    expect(parseRestartVersion(['app.exe', '--restart-to', '--allow-file-access-from-files', '0.0.176'])).toBe('0.0.176')
  })

  it('returns undefined when the flag carries no version', () => {
    expect(parseRestartVersion(['app.exe', '--restart-to', '--allow-file-access-from-files'])).toBeUndefined()
    expect(parseRestartVersion(['app.exe', '--restart-to='])).toBeUndefined()
  })

  it('does not mistake a path for a version', () => {
    expect(parseRestartVersion(['app.exe', '--restart-to', 'D:\\release\\whale-companion-v0.0.176\\app.exe'])).toBeUndefined()
  })

  it('has no target without the flag', () => {
    expect(hasRestartTarget(['app.exe', '--restart'])).toBe(false)
    expect(hasRestartTarget(['app.exe', '--restart-to'])).toBe(true)
    expect(hasRestartTarget(['app.exe', '--restart-to='])).toBe(true)
  })
})
