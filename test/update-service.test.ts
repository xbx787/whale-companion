import { describe, expect, it } from 'vitest'
import { isNewer, pickInstallerAsset } from '../src/main/update-service'

describe('isNewer', () => {
  it('compares numeric segments', () => {
    expect(isNewer('0.0.152', '0.0.151')).toBe(true)
    expect(isNewer('0.0.151', '0.0.151')).toBe(false)
    expect(isNewer('0.1.0', '0.0.99')).toBe(true)
  })

  it('ignores a leading v and compares 9 before 10', () => {
    expect(isNewer('v0.0.152', '0.0.151')).toBe(true)
    expect(isNewer('v0.0.9', 'v0.0.10')).toBe(false)
  })
})

describe('pickInstallerAsset', () => {
  it('picks the Windows installer exe and skips portable archives', () => {
    const asset = pickInstallerAsset([
      { name: '小鲸 Setup 0.0.194.exe', browser_download_url: 'https://example.com/setup.exe', size: 123 },
      { name: 'whale-companion-v0.0.194-portable.7z', browser_download_url: 'https://example.com/portable.7z', size: 456 }
    ])
    expect(asset).toEqual({ name: '小鲸 Setup 0.0.194.exe', url: 'https://example.com/setup.exe', size: 123 })
    expect(pickInstallerAsset([{ name: 'portable.exe', browser_download_url: 'https://example.com/p.exe' }])).toBeNull()
  })
})
