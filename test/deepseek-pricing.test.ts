import { describe, expect, it } from 'vitest'
import { formatYuan, getPeakStatus, usageSpendYuan } from '../src/shared/deepseek-pricing'

const beijing = (value: string): number => Date.parse(`${value}+08:00`)

describe('DeepSeek peak and off-peak time', () => {
  it('excludes public holidays and weekend make-up workdays', () => {
    expect(getPeakStatus(beijing('2026-10-01T10:00:00')).tier).toBe('off_peak')
    expect(getPeakStatus(beijing('2026-10-10T15:00:00')).tier).toBe('off_peak')
  })

  it('switches at the two weekday windows in Beijing time', () => {
    expect(getPeakStatus(beijing('2026-10-08T08:59:59')).tier).toBe('off_peak')
    expect(getPeakStatus(beijing('2026-10-08T09:00:00')).tier).toBe('peak')
    expect(getPeakStatus(beijing('2026-10-08T12:00:00')).tier).toBe('off_peak')
    expect(getPeakStatus(beijing('2026-10-08T14:00:00')).tier).toBe('peak')
    expect(getPeakStatus(beijing('2026-10-08T18:00:00')).tier).toBe('off_peak')
  })

  it('finds the next real transition across holidays and keeps pricing after 2026', () => {
    expect(getPeakStatus(beijing('2026-10-07T15:00:00')).nextChangeAt).toBe(beijing('2026-10-08T09:00:00'))
    // 2027-01-04 is a Monday, no longer rejected as an unknown year.
    expect(getPeakStatus(beijing('2027-01-04T10:00:00')).tier).toBe('peak')
    expect(getPeakStatus(beijing('2027-01-01T10:00:00')).tier).toBe('off_peak')
    expect(getPeakStatus(beijing('2027-02-08T10:00:00')).tier).toBe('off_peak')
    expect(getPeakStatus(beijing('2027-05-04T10:00:00')).tier).toBe('off_peak')
    expect(getPeakStatus(beijing('2027-06-09T10:00:00')).tier).toBe('off_peak')
    expect(getPeakStatus(beijing('2027-09-15T10:00:00')).tier).toBe('off_peak')
    expect(getPeakStatus(beijing('2027-10-04T10:00:00')).tier).toBe('off_peak')
    expect(getPeakStatus(beijing('2027-03-01T10:00:00')).tier).toBe('peak')
  })
})

describe('usage spend', () => {
  it('prices each bucket by the tier in force', () => {
    // 2026-10-08 is a Thursday: 10:00 is peak, 19:00 is off-peak.
    const peak = beijing('2026-10-08T10:00:00')
    const off = beijing('2026-10-08T19:00:00')
    const tokens = { input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 }
    expect(usageSpendYuan(tokens, peak)).toBeCloseTo(0.04 + 2 + 8, 6)
    expect(usageSpendYuan(tokens, off)).toBeCloseTo(0.02 + 1 + 4, 6)
  })

  it('bills cache writes as misses and keeps billing in 2027', () => {
    const off = beijing('2026-10-08T19:00:00')
    expect(usageSpendYuan({ cacheCreate: 1_000_000 }, off)).toBeCloseTo(1, 6)
    // 2027-03-01 is a Monday at 10:00 (peak).
    expect(usageSpendYuan({ output: 1_000_000 }, beijing('2027-03-01T10:00:00'))).toBeCloseTo(8, 6)
  })

  it('falls back to the fixed weekday/weekend rule for years without a holiday table', () => {
    // 2028-03-01 is a Wednesday: 10:00 peak, 19:00 off-peak; Saturday is off-peak.
    expect(getPeakStatus(beijing('2028-03-01T10:00:00')).tier).toBe('peak')
    expect(getPeakStatus(beijing('2028-03-01T19:00:00')).tier).toBe('off_peak')
    expect(getPeakStatus(beijing('2028-03-04T10:00:00')).tier).toBe('off_peak')
    expect(usageSpendYuan({ output: 1_000_000 }, beijing('2028-03-01T10:00:00'))).toBeCloseTo(8, 6)
    // No year is ever rejected as unknown again.
    expect(getPeakStatus(beijing('2030-01-01T10:00:00')).tier).not.toBe('unknown')
  })

  it('recognizes fixed Gregorian holidays every year, while lunar holidays stay weekday-estimated', () => {
    // 2028-05-01 is a Monday (Labor Day) and 2028-10-02 a Monday (National Day week).
    expect(getPeakStatus(beijing('2028-05-01T10:00:00')).tier).toBe('off_peak')
    expect(getPeakStatus(beijing('2028-10-02T10:00:00')).tier).toBe('off_peak')
    // 2029-01-01 is a Monday (New Year's Day).
    expect(getPeakStatus(beijing('2029-01-01T10:00:00')).tier).toBe('off_peak')
    // 2028-02-08 is a Tuesday during Spring Festival: lunar date is not predictable, so it bills as a weekday.
    expect(getPeakStatus(beijing('2028-02-08T10:00:00')).tier).toBe('peak')
    // A weekday after the fixed National Day week is back to peak.
    expect(getPeakStatus(beijing('2028-10-09T10:00:00')).tier).toBe('peak')
  })
})

describe('formatYuan', () => {
  it('keeps small amounts readable', () => {
    expect(formatYuan(0.4212)).toBe('¥0.42')
    expect(formatYuan(0.0042)).toBe('¥0.0042')
    expect(formatYuan(0.0000042)).toBe('¥0.000004')
    expect(formatYuan(0.00000002)).toBe('¥0.00000002')
  })
})
