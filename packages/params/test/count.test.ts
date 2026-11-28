import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  beyondPrices,
  carriedPrices,
  countedAgainst,
  equityAt,
  maintenanceWorthUsd,
  budgetCutUnits,
  budgetShareUnits,
  lowestLongScenario,
  overBps,
  rateReductionSize,
  notionalUsd,
  scenarioFrom,
  shareFarOutPrices,
  shareUp,
  sideUsageByRateUsd,
  sideWeight,
  stockFiguresUsd,
  worsePrices,
  yen,
  type RateCount,
} from '../src/index.ts'

// The figures here are the ones the contracts' tests pin (`contracts/test/Count.t.sol`,
// `Settle.t.sol`, `DeskLimits.t.sol`): two sets of code, one set of numbers.

const FX_BASE = 1_597_300n
const USD = 1_000_000n
const LOT_MARGIN = 476_547_049n

const PAIR: RateCount = {
  isPair: true,
  countBasePx: FX_BASE,
  fxCountPx: FX_BASE,
  scenarioBps: 800n,
  closingBps: 10n,
  maintenanceBps: 200n,
}
const INDEX: RateCount = {
  isPair: false,
  countBasePx: yen(65_000),
  fxCountPx: FX_BASE,
  scenarioBps: 1_600n,
  closingBps: 10n,
  maintenanceBps: 600n,
}

describe('the scenario from a price', () => {
  it('is 2,450 yen either way from 3,418', () => {
    expect(scenarioFrom(yen(3418), 'narrow', 'long').singlePx).toBe(yen(968))
    expect(scenarioFrom(yen(3418), 'narrow', 'short')).toEqual({
      singlePx: yen(5868),
      disasterPx: yen(7618),
    })
  })

  it('widens on both sides where the limits step', () => {
    // From 3,600 the second day ends at 5,000, where the limit is 1,000: the move is 2,900.
    expect(scenarioFrom(yen(3600), 'narrow', 'long')).toEqual({
      singlePx: yen(700),
      disasterPx: yen(400),
    })
    expect(scenarioFrom(yen(3600), 'narrow', 'short').singlePx).toBe(yen(6500))
    // Ten yen lower it is still 2,450.
    expect(scenarioFrom(yen(3590), 'narrow', 'long').singlePx).toBe(yen(1140))
  })
})

describe('what a fill is counted against', () => {
  const counted = {
    long: scenarioFrom(yen(3418), 'narrow', 'long'),
    short: scenarioFrom(yen(3418), 'narrow', 'short'),
  }

  it('is the count itself for a fill at the base', () => {
    expect(countedAgainst('short', counted.short, counted.short)).toEqual({
      against: counted.short,
      behindPx: 0n,
    })
  })

  it('is the scenario from its own price where that is worse', () => {
    const own = scenarioFrom(yen(3518), 'narrow', 'short')
    const { against, behindPx } = countedAgainst('short', counted.short, own)
    expect(against.singlePx).toBe(yen(5968))
    expect(behindPx).toBe(yen(100))
    // A short sold below the base keeps the count's price.
    const below = countedAgainst('short', counted.short, scenarioFrom(yen(3318), 'narrow', 'short'))
    expect(below.against.singlePx).toBe(yen(5868))
    expect(below.behindPx).toBe(0n)
  })

  it('is further behind than a quarter of the limit past a step of the limits', () => {
    // A long bought above the base, on the winning side of it, and counted to 700 instead of 968.
    const { against, behindPx } = countedAgainst(
      'long',
      counted.long,
      scenarioFrom(yen(3600), 'narrow', 'long'),
    )
    expect(against.singlePx).toBe(yen(700))
    expect(behindPx).toBe(yen(268))
    expect(behindPx).toBeGreaterThan(yen(700) / 4n)
  })
})

describe('the figures of a stock position', () => {
  it('are the loss to each price and the cost of closing there, beyond the margin', () => {
    const short = stockFiguresUsd(
      'short',
      100n,
      yen(3418),
      LOT_MARGIN,
      { singlePx: yen(5868), disasterPx: yen(7618) },
      FX_BASE,
      50n,
    )
    expect(short.first).toBe(1_057_291_304n + 18_368_497n)
    expect(short.second).toBeGreaterThan(short.first)
    const long = stockFiguresUsd(
      'long',
      100n,
      yen(3418),
      LOT_MARGIN,
      { singlePx: yen(968), disasterPx: yen(218) },
      FX_BASE,
      50n,
    )
    // The cost of closing a long is taken where it is closed, at 968.
    expect(long.first).toBe(1_057_291_304n + 3_030_114n)
  })
})

describe('a side of the index or the currency pair', () => {
  it('uses a straight line in its weight', () => {
    expect(sideUsageByRateUsd('long', sideWeight(false, 10n, yen(65_000)), INDEX)).toBe(
      411_006_073n,
    )
    expect(sideUsageByRateUsd('short', sideWeight(false, 10_000n, FX_BASE), PAIR)).toBe(610n * USD)
    expect(sideUsageByRateUsd('long', sideWeight(true, 10_000n, FX_BASE), PAIR)).toBe(680n * USD)
    expect(sideUsageByRateUsd('long', 0n, PAIR)).toBe(0n)
  })

  it('counts a long in the pair by what its yen are worth at the rate of the count', () => {
    const weight = 5n * sideWeight(true, 176_400n, FX_BASE)
    expect(sideUsageByRateUsd('long', weight, PAIR)).toBe(59_976n * USD)
    // After a day down to 156.66 the same yen are more dollars.
    expect(sideUsageByRateUsd('long', weight, { ...PAIR, fxCountPx: 1_566_600n })).toBe(
      61_151_324_397n,
    )
  })

  it('says by what share a side stands over', () => {
    expect(overBps(62_844_361_145n, 60_000n * USD)).toBe(453n)
    expect(overBps(69_369_604_959n, 60_000n * USD)).toBe(1351n)
    expect(overBps(60_000n * USD, 60_000n * USD)).toBe(0n)
  })
})

describe('maintenance of a long in the currency pair', () => {
  it('is measured on what its yen are worth at the price', () => {
    expect(maintenanceWorthUsd(false, 100_000n, FX_BASE, 1_500_000n, 1_500_000n)).toBe(
      100_000n * USD,
    )
    expect(maintenanceWorthUsd(true, 100_000n, FX_BASE, 1_500_000n, 1_500_000n)).toBe(
      106_486_666_667n,
    )
  })

  it('makes a long reducible a little earlier than its dollars alone would', () => {
    const input = {
      side: 'long' as const,
      size: 176_400n,
      entryPx: FX_BASE,
      margin: 7_056n * USD,
      fxPx: 0n,
      pricePx: 0n,
      maintenanceBps: 200n,
      restoreBps: 300n,
      feeBps: 50n,
      step: 100n,
    }
    // 156.599 is the close of the independent review's case: at maintenance by its dollars, below it by its yen.
    const at = (pricePx: bigint, pairLong: boolean): bigint =>
      rateReductionSize({ ...input, pricePx, fxPx: pricePx, pairLong })
    expect(at(1_565_990n, false)).toBe(0n)
    expect(at(1_565_990n, true)).toBeGreaterThan(0n)
    expect(at(1_566_600n, true)).toBe(0n)
  })

  it('leaves no long that may not be reduced costing more than its count in the gap', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 400n, max: 6000n }),
        fc.bigInt({ min: (FX_BASE * 2n) / 3n, max: (FX_BASE * 11n) / 10n }),
        (marginBps, rate) => {
          const size = 100_000n
          const margin = (size * USD * marginBps) / 10_000n
          const equity = equityAt('long', size, FX_BASE, margin, rate, rate)
          const worth = maintenanceWorthUsd(true, size, FX_BASE, rate, rate)
          fc.pre(equity >= (worth * 200n) / 10_000n)
          const gap = (rate * 9200n) / 10_000n
          const after = equityAt('long', size, FX_BASE, margin, gap, gap)
          const cost = after < 0n ? -after : 0n
          const counted = sideUsageByRateUsd('long', sideWeight(true, size, FX_BASE), {
            ...PAIR,
            fxCountPx: rate,
          })
          expect(cost).toBeLessThanOrEqual(counted)
        },
      ),
    )
  })
})

describe('what a position owes of the share its side stood over', () => {
  // A short of 1,000 shares that was counted for 10,000 on a side that stood 4.5% over.
  const cut = (sizeNow: bigint, now: bigint): bigint =>
    budgetCutUnits(sizeNow, 10_000n * USD, now, 450n)

  it('is the share of its size, rounded up to a whole unit, while nothing was given up', () => {
    expect(budgetShareUnits(1_000n, 450n)).toBe(45n)
    expect(budgetShareUnits(1_001n, 450n)).toBe(46n)
    expect(cut(1_000n, 10_000n * USD)).toBe(45n)
  })

  it('is nothing once margin has taken that share off what the position uses', () => {
    // Margin lowers what a stock position uses one for one: 450 added.
    expect(cut(1_000n, 9_550n * USD)).toBe(0n)
    expect(cut(1_000n, 9_000n * USD)).toBe(0n)
    // A dollar less than the share leaves a share to take, however small.
    expect(cut(1_000n, 9_551n * USD)).toBe(1n)
  })

  it('is what is left of the share after a part of it was given up', () => {
    // 225 of the 450 were added as margin: 225 are still owed, of the 9,775 the position uses now.
    expect(cut(1_000n, 9_775n * USD)).toBe(24n)
  })

  it('is nothing once the owner has closed that many units', () => {
    // 45 of 1,000 closed: what is left uses 955 thousandths of what the whole did.
    expect(cut(955n, 9_550n * USD)).toBe(0n)
    // 20 closed: 250 are still owed, of 9,800.
    expect(cut(980n, 9_800n * USD)).toBe(25n)
  })

  it('is nothing for a position that uses nothing, and never more than the share of the size', () => {
    expect(budgetCutUnits(1_000n, 0n, 0n, 450n)).toBe(0n)
    expect(cut(1_000n, 0n)).toBe(0n)
    // A position that uses more now than it was counted for owes no more units than its share.
    expect(cut(1_000n, 12_000n * USD)).toBe(45n)
  })

  it('never asks more of a position than its share, and nothing once the share was given up', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 1_000_000n }),
        fc.bigInt({ min: 1n, max: 10n ** 12n }),
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        fc.bigInt({ min: 1n, max: 10_000n }),
        (size, counted, now, giveUpBps) => {
          const units = budgetCutUnits(size, counted, now, giveUpBps)
          expect(units).toBeGreaterThanOrEqual(0n)
          expect(units).toBeLessThanOrEqual(budgetShareUnits(size, giveUpBps))
          const share = (counted * giveUpBps + 9_999n) / 10_000n
          if (counted - now >= share) expect(units).toBe(0n)
        },
      ),
    )
  })
})

describe('a position counted beyond its side in this count, and one account a quarter of the limit out', () => {
  const SHORT = { singlePx: yen(5868), disasterPx: yen(7618) }
  const LONG = { singlePx: yen(968), disasterPx: yen(218) }

  it('moves prices further the way a side loses: down for a long, never below zero, up for a short', () => {
    expect(beyondPrices('short', SHORT, yen(175), yen(1))).toEqual({
      singlePx: yen(6043),
      disasterPx: yen(7619),
    })
    expect(beyondPrices('long', LONG, yen(175), yen(300))).toEqual({
      singlePx: yen(793),
      disasterPx: 0n,
    })
    expect(worsePrices('long', LONG, { singlePx: yen(900), disasterPx: yen(300) })).toEqual({
      singlePx: yen(900),
      disasterPx: yen(218),
    })
    expect(worsePrices('short', SHORT, { singlePx: yen(6000), disasterPx: yen(7000) })).toEqual({
      singlePx: yen(6000),
      disasterPx: yen(7618),
    })
  })

  it('carries what the contract wrote down while the side’s own prices are the same', () => {
    const beyond = { countNumber: 7, countedBeyond: true, singleBeyond: 17_000, disasterBeyond: 1 }
    // Hundredths of a yen: 17,000 of them are 170 yen.
    expect(carriedPrices('short', SHORT, beyond, 7)).toEqual({
      singlePx: yen(6038),
      disasterPx: yen(7618) + 100n,
    })
    // A count that the stock's own price starts goes back to the side's prices, and so does a position that was
    // not counted beyond. A count that the pair's rate starts leaves the side's own count as it was.
    expect(carriedPrices('short', SHORT, beyond, 8)).toEqual(SHORT)
    expect(carriedPrices('short', SHORT, { ...beyond, countedBeyond: false }, 7)).toEqual(SHORT)
    expect(carriedPrices('short', SHORT, { ...beyond, countNumber: 0 }, 0)).toEqual(SHORT)
  })

  it("holds a new position to one account's share against the far end of the day's band, as the contract's test does", () => {
    // `Guards.t.sol`: a short of the first stock at the least margin of a lot, entered at 3,418. The day's band
    // runs from 2,718 to 4,118, and the scenario from its upper end goes to 7,018. One account's share is
    // 12,000 of the side's 60,000.
    const band = { lowPx: yen(2718), highPx: yen(4118) }
    const far = shareFarOutPrices('short', band, 'narrow', SHORT)
    expect(far.singlePx).toBe(yen(7018))
    // A long against the lowest scenario price inside the band: one unit of price above its lower end,
    // where the move has stepped up by a tick of the upper prices, it is lower than from the end itself.
    expect(shareFarOutPrices('long', band, 'narrow', LONG).singlePx).toBe(
      lowestLongScenario(band, 'narrow').singlePx,
    )
    expect(lowestLongScenario(band, 'narrow').singlePx).toBe(yen('467.0002'))
    expect(scenarioFrom(yen(2718), 'narrow', 'long').singlePx).toBe(yen(468))
    const figure = (size: bigint): bigint =>
      stockFiguresUsd(
        'short',
        size,
        yen(3418),
        shareUp(notionalUsd(size, yen(3418), FX_BASE), 2_227n),
        far,
        FX_BASE,
        50n,
      ).first
    let fits = 600n
    while (figure(fits + 1n) <= 12_000n * USD) fits += 1n
    expect(figure(fits)).toBeLessThanOrEqual(12_000n * USD)
    expect(figure(fits + 1n)).toBeGreaterThan(12_000n * USD)
    // Prices the position is counted against that are worse still are where it is held.
    const worse = { singlePx: yen(7100), disasterPx: yen(7618) }
    expect(shareFarOutPrices('short', band, 'narrow', worse).singlePx).toBe(yen(7100))
  })
})

describe("a long held to one account's share inside a band with a step of the limits (F-39)", () => {
  // `LastChange.t.sol` of the review: the stock closed at 4,118, and the day's band runs from 3,418 to 4,818.
  const band = { lowPx: yen(3418), highPx: yen(4818) }
  const scan = (from: bigint, to: bigint, side: 'long' | 'short'): bigint => {
    let worst = scenarioFrom(from, 'narrow', side).singlePx
    for (let px = from; px <= to; px += 1n) {
      const here = scenarioFrom(px, 'narrow', side).singlePx
      if (side === 'long' ? here < worst : here > worst) worst = here
    }
    return worst
  }

  it('is held against the lowest scenario price inside the band, not the one from its lower end', () => {
    // From the lower end the scenario price is 968; from 3,600, where the move steps up, 700; and from one
    // unit of price under 3,600, where the path's first limit already lands past the step, 698.0002.
    expect(scenarioFrom(band.lowPx, 'narrow', 'long').singlePx).toBe(yen(968))
    expect(scenarioFrom(yen(3600), 'narrow', 'long').singlePx).toBe(yen(700))
    expect(scenarioFrom(yen(3599) + 1n, 'narrow', 'long').singlePx).toBe(yen('698.0002'))
    const far = shareFarOutPrices('long', band, 'narrow', {
      singlePx: yen(968),
      disasterPx: yen(1),
    })
    expect(far.singlePx).toBe(yen('698.0002'))
  })

  it('finds the lowest that any unit of price inside the band gives, on the grid and between its prices', () => {
    // Every unit of price in windows around the steps, against what the rule finds in them.
    for (const [from, to] of [
      [yen(3599), yen(3601)],
      [yen(4999), yen(5001)],
      [yen(2999), yen(3001)],
      [yen(6999), yen(7001)],
    ] as const) {
      expect(lowestLongScenario({ lowPx: from, highPx: to }, 'narrow').singlePx).toBe(
        scan(from, to, 'long'),
      )
    }
  })

  it('leaves a short at the scenario from the upper end, the highest inside the band', () => {
    expect(scenarioFrom(band.highPx, 'narrow', 'short').singlePx).toBe(yen(8018))
    expect(scan(yen(4816), band.highPx, 'short')).toBe(yen(8018))
    expect(
      shareFarOutPrices('short', band, 'narrow', { singlePx: yen(5868), disasterPx: yen(1) })
        .singlePx,
    ).toBe(yen(8018))
  })

  it('takes a share that the contract lets past at a step of the day', () => {
    // A long of 12,000 shares bought at 4,118 with 76.7% of its value as margin: against the lower end it
    // uses nothing, and from the step 19,757.89 against a share of 12,000. Held against the lowest scenario
    // price it does not fit: such an order is refused before it is signed.
    const margin = shareUp(notionalUsd(12_000n, yen(4118), FX_BASE), 7_670n)
    const at = (prices: { singlePx: bigint; disasterPx: bigint }): bigint =>
      stockFiguresUsd('long', 12_000n, yen(4118), margin, prices, FX_BASE, 50n).first
    const atTheEnd = scenarioFrom(band.lowPx, 'narrow', 'long')
    expect(at(atTheEnd)).toBe(0n)
    expect(at(scenarioFrom(yen(3600), 'narrow', 'long'))).toBeGreaterThan(12_000n * USD)
    expect(at(shareFarOutPrices('long', band, 'narrow', atTheEnd))).toBeGreaterThan(12_000n * USD)
  })
})
