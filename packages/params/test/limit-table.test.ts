import { describe, expect, it } from 'vitest'
import {
  DAILY_LIMIT_TIERS,
  dailyLimit,
  nextLimitStepPx,
  OutOfTableError,
  yen,
} from '../src/index.ts'

describe('dailyLimit', () => {
  it('follows the table at both ends of every row', () => {
    for (const tier of DAILY_LIMIT_TIERS) {
      const first = tier.fromYen === 0 ? yen(1) : yen(tier.fromYen)
      expect(dailyLimit(first), `from ${tier.fromYen}`).toBe(yen(tier.limitYen))
      // The last row has no upper end: a hundred times its lower end still has its limit.
      const last = tier.belowYen === null ? yen(tier.fromYen) * 100n : yen(tier.belowYen) - 1n
      expect(dailyLimit(last), `below ${tier.belowYen}`).toBe(yen(tier.limitYen))
    }
  })

  // The exchange's page of daily price limits, https://www.jpx.co.jp/equities/trading/domestic/06.html
  // (updated 2026-11-16, read 2026-11-17), ends: "30,000,000円未満 5,000,000円", "50,000,000円未満
  // 7,000,000円", "50,000,000円以上 10,000,000円". Its tick sizes are on
  // https://www.jpx.co.jp/english/equities/trading/domestic/07.html (updated 2026-08-06).
  it('is the whole table of the exchange, to its last row', () => {
    expect(DAILY_LIMIT_TIERS).toHaveLength(34)
    expect(DAILY_LIMIT_TIERS.at(-1)).toEqual({
      fromYen: 50_000_000,
      belowYen: null,
      limitYen: 10_000_000,
    })
    // Rows the exchange publishes above the 150,000 yen at which this table once stopped.
    expect(dailyLimit(yen(150_000))).toBe(yen(40_000))
    expect(dailyLimit(yen(299_999))).toBe(yen(50_000))
    expect(dailyLimit(yen(1_000_000))).toBe(yen(300_000))
    expect(dailyLimit(yen(29_999_999))).toBe(yen(5_000_000))
    expect(dailyLimit(yen(30_000_000))).toBe(yen(7_000_000))
    expect(dailyLimit(yen(49_999_999))).toBe(yen(7_000_000))
    expect(dailyLimit(yen(50_000_000))).toBe(yen(10_000_000))
  })

  it('has rows that join without gaps and limits that never fall as the base rises', () => {
    expect(DAILY_LIMIT_TIERS[0]?.fromYen).toBe(0)
    DAILY_LIMIT_TIERS.slice(1).forEach((tier, index) => {
      const previous = DAILY_LIMIT_TIERS[index]
      expect(tier.fromYen).toBe(previous?.belowYen)
      expect(tier.limitYen).toBeGreaterThan(previous?.limitYen ?? Infinity)
    })
  })

  it('gives the limits of some known bases', () => {
    expect(dailyLimit(yen(3_418))).toBe(yen(700))
    expect(dailyLimit(yen('2920.5'))).toBe(yen(500))
    expect(dailyLimit(yen(8_020))).toBe(yen(1_500))
    expect(dailyLimit(yen(10_273))).toBe(yen(3_000))
  })

  it('rejects a price under 1 yen, and no price above it', () => {
    for (const px of [-1n, 0n, 1n, yen(1) - 1n]) {
      expect(() => dailyLimit(px), String(px)).toThrow(OutOfTableError)
    }
    expect(dailyLimit(yen(150_000) - 1n)).toBe(yen(30_000))
    expect(dailyLimit(yen(2_000_000))).toBe(yen(500_000))
  })
})

describe('nextLimitStepPx', () => {
  it('names the price at which the limit steps up next: the lower end of the next row', () => {
    for (const tier of DAILY_LIMIT_TIERS) {
      const first = tier.fromYen === 0 ? yen(1) : yen(tier.fromYen)
      if (tier.belowYen === null) {
        // The last row has no step above it.
        expect(nextLimitStepPx(first)).toBeNull()
        expect(nextLimitStepPx(first * 100n)).toBeNull()
        continue
      }
      const step = yen(tier.belowYen)
      expect(nextLimitStepPx(first), `from ${tier.fromYen}`).toBe(step)
      expect(nextLimitStepPx(step - 1n), `under ${tier.belowYen}`).toBe(step)
      // The limit is wider from the step on, and not before it.
      expect(dailyLimit(step)).toBeGreaterThan(dailyLimit(step - 1n))
    }
  })

  it('is the step at 5,000 yen for a stock at 3,418', () => {
    expect(nextLimitStepPx(yen(3_418))).toBe(yen(5_000))
    expect(nextLimitStepPx(yen(5_000))).toBe(yen(7_000))
  })
})
