export type PriceTier = 'peak' | 'off_peak' | 'unknown'

export interface PeakStatus {
  tier: PriceTier
  nextChangeAt?: number
  nextTier?: Exclude<PriceTier, 'unknown'>
  holiday: boolean
}

// 长期策略：默认按固定规则计费——周一至周五 09:00-12:00、14:00-18:00 为峰，
// 其余时段和周末为谷；不依赖联网，也不按年份拒绝计费，任何年份都能算出费用。
// 每年固定的公历节假日（元旦 1/1、劳动节 5/1、国庆 10/1-10/7）写进规则；
// 农历节日（春节、清明、端午、中秋）和调休无法提前固定，按工作日/周末估算。
// HOLIDAYS_BY_YEAR 只是已公布年份的可选补充（来源：国务院办公厅公告）；未收录
// 的年份（例如 2028 起）按固定规则估算，法定节假日白天按工作日峰价计算，不会
// 再出现“本轮费用未统计”。新一年公告发布后可把区间加进表里，不加也不会失效。
// 2026: https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm
// 2027: https://www.gov.cn/zhengce/content/202611/content_7085101.htm
const HOLIDAYS_BY_YEAR: Record<number, ReadonlyArray<readonly [string, string]>> = {
  2026: [
    ['2026-01-01', '2026-01-03'],
    ['2026-02-15', '2026-02-23'],
    ['2026-04-04', '2026-04-06'],
    ['2026-05-01', '2026-05-05'],
    ['2026-06-19', '2026-06-21'],
    ['2026-09-25', '2026-09-27'],
    ['2026-10-01', '2026-10-07']
  ],
  2027: [
    ['2027-01-01', '2027-01-03'],
    ['2027-02-05', '2027-02-13'],
    ['2027-04-03', '2027-04-05'],
    ['2027-05-01', '2027-05-05'],
    ['2027-06-09', '2027-06-09'],
    ['2027-09-15', '2027-09-15'],
    ['2027-10-01', '2027-10-07']
  ]
}

// 每年固定公历节假日（MM-DD，含首尾），不随年份变化。
const FIXED_HOLIDAYS: ReadonlyArray<readonly [string, string]> = [
  ['01-01', '01-01'], // 元旦
  ['05-01', '05-01'], // 劳动节
  ['10-01', '10-07'] // 国庆节
]

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000

function beijingParts(at: number): { date: string; day: number; hour: number; year: number; dayStartUtc: number } {
  const local = new Date(at + BEIJING_OFFSET_MS)
  const year = local.getUTCFullYear()
  const month = local.getUTCMonth()
  const date = local.getUTCDate()
  return {
    date: `${year}-${String(month + 1).padStart(2, '0')}-${String(date).padStart(2, '0')}`,
    day: local.getUTCDay(),
    hour: local.getUTCHours(),
    year,
    dayStartUtc: Date.UTC(year, month, date) - BEIJING_OFFSET_MS
  }
}

function tierAt(at: number): { tier: PriceTier; holiday: boolean } {
  const local = beijingParts(at)
  // 没有节假日表的年份直接走固定的工作日/周末规则。
  const holidays = HOLIDAYS_BY_YEAR[local.year] ?? []
  const monthDay = local.date.slice(5)
  const holiday = holidays.some(([start, end]) => local.date >= start && local.date <= end) ||
    FIXED_HOLIDAYS.some(([start, end]) => monthDay >= start && monthDay <= end)
  if (holiday || local.day === 0 || local.day === 6) return { tier: 'off_peak', holiday }
  return { tier: local.hour >= 9 && local.hour < 12 || local.hour >= 14 && local.hour < 18 ? 'peak' : 'off_peak', holiday: false }
}

export function getPeakStatus(now = Date.now()): PeakStatus {
  const current = tierAt(now)
  if (current.tier === 'unknown') return current
  const start = beijingParts(now).dayStartUtc
  for (let day = 0; day < 20; day += 1) {
    for (const hour of [0, 9, 12, 14, 18]) {
      const candidate = start + day * 86_400_000 + hour * 3_600_000
      if (candidate <= now) continue
      const next = tierAt(candidate)
      if (next.tier === 'unknown') return current
      if (next.tier !== current.tier) return { ...current, nextChangeAt: candidate, nextTier: next.tier }
    }
  }
  return current
}

/** DeepSeek Flash's published rates (yuan per million tokens, the left
 *  column of the sheet — the cheaper of the two models): cache hits, cache
 *  misses, and output, each with a peak and an off-peak rate. The sheet
 *  lists no rate for cache *writes*, so a write is billed as a miss — that
 *  is the token being processed for the first time. */
export const DEEPSEEK_PRICES_YUAN_PER_MILLION = {
  peak: { cacheHit: 0.04, cacheMiss: 2, output: 8 },
  off_peak: { cacheHit: 0.02, cacheMiss: 1, output: 4 }
} as const

export interface SpendTokens {
  input?: number
  output?: number
  cacheRead?: number
  cacheCreate?: number
}

/** What one stretch of usage costs in yuan, priced by the tier in force at
 *  `at` (defaults to now). Null when the tier cannot be determined — the
 *  caller shows nothing rather than inventing a number. */
export function usageSpendYuan(tokens: SpendTokens, at = Date.now()): number | null {
  const tier = getPeakStatus(at).tier
  if (tier === 'unknown') return null
  const price = DEEPSEEK_PRICES_YUAN_PER_MILLION[tier]
  const miss = (tokens.input ?? 0) + (tokens.cacheCreate ?? 0)
  const hit = tokens.cacheRead ?? 0
  const output = tokens.output ?? 0
  return (miss * price.cacheMiss + hit * price.cacheHit + output * price.output) / 1_000_000
}

/** "¥0.42" for amounts people care about, "¥0.0042" when it is small; two
 *  significant-ish digits, never a long tail. */
export function formatYuan(value: number): string {
  const yuan = Math.max(0, value)
  if (yuan >= 0.1) return `¥${yuan.toFixed(2)}`
  if (yuan >= 0.001) return `¥${yuan.toFixed(4)}`
  if (yuan > 0 && yuan < 0.000001) return `¥${yuan.toFixed(8)}`
  return `¥${yuan.toFixed(6)}`
}
