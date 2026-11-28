import { describe, expect, it } from 'vitest'
import {
  adverseLossUsd,
  marginShortUsd,
  STARTING_VALUES,
  topUpUsd,
  yen,
  type MarginTerms,
} from '../src/index.ts'

const USD = 1_000_000n
/** A stock at 3,418 yen: today's band is 2,718 to 4,118, and 150 yen is the lowest rate a loss converts at. */
const today = { lowPx: yen(2_718), highPx: yen(4_118) }
const stock = (nextBand?: MarginTerms['nextBand']): MarginTerms => ({
  bandRule: true,
  imBps: 2_048n,
  band: today,
  fxFloorPx: yen(150),
  ...(nextBand ? { nextBand } : {}),
})
const ENTRY = yen(3_418)

describe("what a position's margin lacks", () => {
  it('is nothing for a position that reaches the far end of its band', () => {
    // 100 shares lose 700 yen each down to the limit: 70,000 yen, which is 466.67 at 150.
    expect(adverseLossUsd('long', 100n, ENTRY, today, yen(150))).toBe(466_666_667n)
    expect(marginShortUsd('long', 100n, ENTRY, 470n * USD, stock())).toEqual({
      short: 0n,
      of: null,
      limitPx: 0n,
    })
  })

  it("is what tomorrow's band asks beyond the margin, once that band is announced", () => {
    // The stock closes lower, and tomorrow's band is 2,618 to 4,018: a long must now reach 2,618.
    const lower = { lowPx: yen(2_618), highPx: yen(4_018) }
    expect(marginShortUsd('long', 100n, ENTRY, 470n * USD, stock(lower))).toEqual({
      // 80,000 yen at 150 is 533.33..., rounded up, less the 470 that is there.
      short: 63_333_334n,
      of: 'tomorrow',
      limitPx: yen(2_618),
    })
    // A short of the same size has more room than before: tomorrow's upper limit is nearer.
    expect(marginShortUsd('short', 100n, ENTRY, 470n * USD, stock(lower)).short).toBe(0n)
    // And with a band that moves up, it is the short that must reach further.
    const higher = { lowPx: yen(2_818), highPx: yen(4_218) }
    expect(marginShortUsd('short', 100n, ENTRY, 470n * USD, stock(higher))).toEqual({
      short: 63_333_334n,
      of: 'tomorrow',
      limitPx: yen(4_218),
    })
    expect(marginShortUsd('long', 100n, ENTRY, 470n * USD, stock(higher)).short).toBe(0n)
  })

  it("names today's band first, and asks for the larger of the two", () => {
    const lower = { lowPx: yen(2_618), highPx: yen(4_018) }
    // 400 is short of today's 466.67 and of tomorrow's 533.34.
    expect(marginShortUsd('long', 100n, ENTRY, 400n * USD, stock(lower))).toEqual({
      short: 133_333_334n,
      of: 'today',
      limitPx: yen(2_618),
    })
    expect(marginShortUsd('long', 100n, ENTRY, 400n * USD, stock())).toEqual({
      short: 66_666_667n,
      of: 'today',
      limitPx: yen(2_718),
    })
  })

  it('is nothing for the index and the currency pair, which have no such rule', () => {
    const noRule: MarginTerms = { ...stock(), bandRule: false }
    expect(marginShortUsd('long', 100n, ENTRY, 1n, noRule).short).toBe(0n)
    expect(marginShortUsd('long', 0n, ENTRY, 0n, stock()).short).toBe(0n)
  })
})

describe('the margin to add', () => {
  it('is what is lacking, room for the band to move once more, and a whole step', () => {
    const lower = { lowPx: yen(2_618), highPx: yen(4_018) }
    const lacking = marginShortUsd('long', 100n, ENTRY, 470n * USD, stock(lower))
    // 2% of 100 shares at 2,618 yen is 5,236 yen: 34.91 at 150. With the 63.34 that is 98.25, and the next ten is 100.
    expect(STARTING_VALUES.topUpCushionBps).toBe(200n)
    expect(STARTING_VALUES.topUpStepUsd).toBe(10n)
    expect(topUpUsd(lacking, 100n, yen(150))).toBe(100n * USD)
    // With it the position reaches tomorrow's band.
    const after = marginShortUsd('long', 100n, ENTRY, 470n * USD + 100n * USD, stock(lower))
    expect(after.short).toBe(0n)
  })

  it('is always more than what is lacking, and nothing where nothing is', () => {
    const lower = { lowPx: yen(2_618), highPx: yen(4_018) }
    for (const size of [1n, 37n, 100n, 2_000n]) {
      for (const margin of [0n, 100n * USD, 470n * USD]) {
        const lacking = marginShortUsd('long', size, ENTRY, margin, stock(lower))
        const amount = topUpUsd(lacking, size, yen(150))
        if (lacking.short === 0n) {
          expect(amount).toBe(0n)
        } else {
          expect(amount).toBeGreaterThan(lacking.short)
          expect(amount % (10n * USD)).toBe(0n)
        }
      }
    }
    expect(topUpUsd({ short: 0n, of: null, limitPx: 0n }, 100n, yen(150))).toBe(0n)
  })
})
