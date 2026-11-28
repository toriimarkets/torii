import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  adverseLossUsd,
  averageEntryPx,
  band,
  bandRuleMarginUsd,
  bankruptcyPriceAtFx,
  initialMarginBps,
  minMarginBps,
  notionalUsd,
  pairLongScenarioBps,
  percentBand,
  pnlUsd,
  rateUsageUsd,
  requiredMarginUsd,
  scenarioRange,
  shareUp,
  STOCKS,
  stockCountUsd,
  stockLosses,
  stockScenarios,
  stockUsageUsd,
  toUsdDown,
  toUsdUp,
  USD_JPY,
  USD_UNITS,
  yen,
  type MarginTerms,
  type PositionSide,
  type StockInstrument,
} from '../src/index.ts'

const fx = percentBand(USD_JPY.seedPx, USD_JPY.bandBps)
function firstStock(): StockInstrument {
  const [first] = STOCKS
  if (!first) throw new Error('the stock list is empty')
  return first
}

const toyota = firstStock()
const toyotaBand = band(toyota.seedPx, toyota.tickTable)
const toyotaTerms: MarginTerms = {
  bandRule: true,
  imBps: initialMarginBps(toyota.seedPx),
  band: toyotaBand,
  fxFloorPx: fx.lowPx,
}

describe('conversion to collateral', () => {
  it('rounds a JPY amount up or down to the sixth decimal', () => {
    // 341,800 yen at 159.73 is 2,139.8610154... dollars.
    expect(toUsdUp(yen(341_800), USD_JPY.seedPx)).toBe(2_139_861_016n)
    expect(toUsdDown(yen(341_800), USD_JPY.seedPx)).toBe(2_139_861_015n)
    // 159.73 yen is exactly one dollar.
    expect(toUsdUp(yen('159.73'), USD_JPY.seedPx)).toBe(USD_UNITS)
    expect(toUsdDown(yen('159.73'), USD_JPY.seedPx)).toBe(USD_UNITS)
  })

  it('values 100 shares at the seed price', () => {
    expect(notionalUsd(100n, toyota.seedPx, USD_JPY.seedPx)).toBe(2_139_861_016n)
  })
})

describe('the margin rule in collateral', () => {
  const notional = notionalUsd(100n, toyota.seedPx, USD_JPY.seedPx)

  it('asks a stock for the loss to the far end of the band at the lowest FX rate', () => {
    // One limit of 700 yen on 100 shares, at 146.9516 yen to the dollar.
    expect(adverseLossUsd('long', 100n, toyota.seedPx, toyotaBand, fx.lowPx)).toBe(476_347_315n)
    expect(adverseLossUsd('short', 100n, toyota.seedPx, toyotaBand, fx.lowPx)).toBe(476_347_315n)
    expect(requiredMarginUsd('long', 100n, toyota.seedPx, notional, toyotaTerms)).toBe(476_347_315n)
  })

  it('is more than the initial margin rate alone, by what a stronger yen could cost', () => {
    const byRate = shareUp(notional, toyotaTerms.imBps)
    expect(byRate).toBe(438_243_537n)
    expect(requiredMarginUsd('long', 100n, toyota.seedPx, notional, toyotaTerms)).toBeGreaterThan(
      byRate,
    )
    // Without the band rule the rate decides, as for the index and the currency pair.
    expect(
      requiredMarginUsd('long', 100n, toyota.seedPx, notional, { ...toyotaTerms, bandRule: false }),
    ).toBe(byRate)
  })

  it('needs no band margin from an entry at or past the far end', () => {
    expect(adverseLossUsd('long', 100n, toyotaBand.lowPx, toyotaBand, fx.lowPx)).toBe(0n)
    expect(adverseLossUsd('long', 100n, yen(2_000), toyotaBand, fx.lowPx)).toBe(0n)
    expect(adverseLossUsd('short', 100n, toyotaBand.highPx, toyotaBand, fx.lowPx)).toBe(0n)
    expect(adverseLossUsd('short', 100n, yen(5_000), toyotaBand, fx.lowPx)).toBe(0n)
  })

  it('takes the wider of today and tomorrow when tomorrow was announced', () => {
    const nextBand = band(yen(2_900), toyota.tickTable)
    const terms = { ...toyotaTerms, nextBand }
    // From 3,418 down to tomorrow's 2,400 is 1,018 yen a share.
    expect(bandRuleMarginUsd('long', 100n, toyota.seedPx, terms)).toBe(
      toUsdUp(100n * yen(1_018), fx.lowPx),
    )
    // Tomorrow's upper limit of 3,400 is below the entry, so today's band decides for a short.
    expect(bandRuleMarginUsd('short', 100n, toyota.seedPx, terms)).toBe(476_347_315n)
  })

  it('quotes the smallest margin rate that meets the rule', () => {
    expect(minMarginBps('long', 100n, toyota.seedPx, USD_JPY.seedPx, toyotaTerms)).toBe(2_227n)
    // A long bought at 4,000 is 1,282 yen from the lower limit.
    expect(minMarginBps('long', 100n, yen(4_000), USD_JPY.seedPx, toyotaTerms)).toBe(3_484n)
    // A short sold there is close to its far end: the initial margin rate decides.
    expect(minMarginBps('short', 100n, yen(4_000), USD_JPY.seedPx, toyotaTerms)).toBe(2_048n)
  })
})

describe('budget usage', () => {
  const notional = notionalUsd(100n, toyota.seedPx, USD_JPY.seedPx)
  const scenario = scenarioRange(toyota.seedPx, toyota.tickTable)
  const fxPx = USD_JPY.seedPx

  it('measures a stock from its scenario prices: the base plus and minus the larger move', () => {
    // 3,418: two days locked up and one and a half limits more end at 5,868, which is 2,450 away.
    expect(scenario).toEqual({ lowPx: yen(968), highPx: yen(5_868) })
  })

  it('counts by sides with the allowance for closing, as the risk kernel counts', () => {
    const margin = shareUp(notional, 2_227n)
    const scenarios = stockScenarios(toyota.seedPx, toyota)
    for (const side of ['long', 'short'] as const) {
      const kernel = stockLosses(side, 100n, toyota.seedPx, margin, scenarios, fxPx, 50n)
      // The single-symbol scenario: the cost of closing at the upper price for both sides.
      const single = stockCountUsd(
        side,
        100n,
        toyota.seedPx,
        margin,
        scenarios.single,
        scenarios.single.highPx,
        fxPx,
        50n,
      )
      expect(single).toBe(kernel.single)
      expect(single).toBeGreaterThan(
        stockUsageUsd(side, 100n, toyota.seedPx, scenario, fxPx, margin),
      )
      // The disaster scenario: where the position loses.
      const losingEnd = side === 'long' ? scenarios.disaster.lowPx : scenarios.disaster.highPx
      expect(
        stockCountUsd(side, 100n, toyota.seedPx, margin, scenarios.disaster, losingEnd, fxPx, 50n),
      ).toBe(kernel.disaster)
    }
  })

  it('counts a long of the currency pair at the rate after the fall', () => {
    // A fall of 8% is paid in dollars at the lower rate: 8 / 92 of the notional, 8.7%.
    expect(pairLongScenarioBps(800n)).toBe(870n)
    expect(pairLongScenarioBps(0n)).toBe(0n)
  })

  it('counts, at the base, the scenario loss beyond the margin for either side', () => {
    const margin = shareUp(notional, 2_227n)
    expect(margin).toBe(476_547_049n)
    expect(stockUsageUsd('short', 100n, toyota.seedPx, scenario, fxPx, margin)).toBe(1_057_291_304n)
    expect(stockUsageUsd('long', 100n, toyota.seedPx, scenario, fxPx, margin)).toBe(1_057_291_304n)
  })

  it('counts more for a position opened away from the base, on the far side of its scenario price', () => {
    // A short sold at the lower limit of 2,718 has 3,150 yen to go to 5,868, not 2,450.
    expect(stockUsageUsd('short', 100n, yen(2_718), scenario, fxPx, 952_737_871n)).toBe(
      1_019_340_011n,
    )
    // A long bought at the upper limit of 4,118 has 3,150 yen to go to 968.
    expect(stockUsageUsd('long', 100n, yen(4_118), scenario, fxPx, 952_865_962n)).toBe(
      1_019_211_920n,
    )
    // On the near side there is less to lose than at the base.
    expect(stockUsageUsd('short', 100n, yen(4_118), scenario, fxPx, 0n)).toBe(
      toUsdUp(100n * yen(1_750), fxPx),
    )
  })

  it('counts nothing once the margin covers the scenario, or the entry is past the scenario price', () => {
    const loss = adverseLossUsd('short', 100n, toyota.seedPx, scenario, fxPx)
    expect(stockUsageUsd('short', 100n, toyota.seedPx, scenario, fxPx, loss)).toBe(0n)
    expect(stockUsageUsd('short', 100n, toyota.seedPx, scenario, fxPx, 10n * loss)).toBe(0n)
    expect(stockUsageUsd('short', 100n, yen(6_000), scenario, fxPx, 0n)).toBe(0n)
  })

  it('counts the index and the currency pair by rate, whatever margin is posted', () => {
    // Ten index units: 16% scenario less 6% maintenance is a tenth of 4,069.37.
    expect(rateUsageUsd(4_069_367_057n, 1_600n, 600n)).toBe(406_936_706n)
    // 10,000 dollars of the currency pair: 8% less 2%.
    expect(rateUsageUsd(10_000n * USD_UNITS, 800n, 200n)).toBe(600n * USD_UNITS)
    expect(rateUsageUsd(10_000n * USD_UNITS, 200n, 200n)).toBe(0n)
    expect(rateUsageUsd(10_000n * USD_UNITS, 100n, 200n)).toBe(0n)
  })

  it('gives the index a cap of 600,000 a side and the currency pair 1,000,000', () => {
    const budget = 60_000n * USD_UNITS
    expect(rateUsageUsd(600_000n * USD_UNITS, 1_600n, 600n)).toBe(budget)
    expect(rateUsageUsd(1_000_000n * USD_UNITS, 800n, 200n)).toBe(budget)
  })
})

describe('profit and loss', () => {
  it('rounds a profit down and a loss up', () => {
    expect(pnlUsd('long', 1n, yen(10), yen(11), yen(3))).toBe(333_333n)
    expect(pnlUsd('long', 1n, yen(11), yen(10), yen(3))).toBe(-333_334n)
    expect(pnlUsd('short', 1n, yen(11), yen(10), yen(3))).toBe(333_333n)
    expect(pnlUsd('short', 1n, yen(10), yen(11), yen(3))).toBe(-333_334n)
    expect(pnlUsd('long', 7n, yen(10), yen(10), yen(3))).toBe(0n)
  })

  it('averages an entry against the position', () => {
    // (100 x 3,418 + 50 x 3,500) / 150 = 3,445.33...
    expect(averageEntryPx('long', 100n, yen(3_418), 50n, yen(3_500))).toBe(34_453_334n)
    expect(averageEntryPx('short', 100n, yen(3_418), 50n, yen(3_500))).toBe(34_453_333n)
    expect(averageEntryPx('long', 0n, 0n, 50n, yen(3_500))).toBe(yen(3_500))
  })
})

const side = fc.constantFrom<PositionSide>('long', 'short')
const stock = fc.constantFrom(...STOCKS)

describe('properties', () => {
  it('with the band-rule margin, no price in the band and no FX rate from the floor up loses more than the margin', () => {
    fc.assert(
      fc.property(
        stock,
        side,
        fc.bigInt({ min: 1n, max: 1_000_000n }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.bigInt({ min: 0n, max: fx.highPx - fx.lowPx }),
        (instrument, positionSide, size, entryAt, exitAt, fxAbove) => {
          const dayBand = band(instrument.seedPx, instrument.tickTable)
          const width = dayBand.highPx - dayBand.lowPx
          const at = (share: number): bigint =>
            dayBand.lowPx + (width * BigInt(Math.round(share * 1_000_000))) / 1_000_000n
          const margin = adverseLossUsd(positionSide, size, at(entryAt), dayBand, fx.lowPx)
          const pnl = pnlUsd(positionSide, size, at(entryAt), at(exitAt), fx.lowPx + fxAbove)
          return pnl >= -margin
        },
      ),
      { numRuns: 2_000 },
    )
  })

  it('with that margin the bankruptcy price is at the end of the band or beyond it', () => {
    fc.assert(
      fc.property(
        stock,
        side,
        fc.bigInt({ min: 1n, max: 1_000_000n }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.bigInt({ min: 0n, max: fx.highPx - fx.lowPx }),
        (instrument, positionSide, size, entryAt, fxAbove) => {
          const dayBand = band(instrument.seedPx, instrument.tickTable)
          const width = dayBand.highPx - dayBand.lowPx
          const entryPx =
            dayBand.lowPx + (width * BigInt(Math.round(entryAt * 1_000_000))) / 1_000_000n
          const margin = adverseLossUsd(positionSide, size, entryPx, dayBand, fx.lowPx)
          const price = bankruptcyPriceAtFx(positionSide, size, entryPx, margin, fx.lowPx + fxAbove)
          return positionSide === 'long' ? price <= dayBand.lowPx : price >= dayBand.highPx
        },
      ),
      { numRuns: 2_000 },
    )
  })

  it('the quoted margin rate is enough, and one basis point less is not', () => {
    fc.assert(
      fc.property(
        stock,
        side,
        fc.bigInt({ min: 1n, max: 100_000n }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.bigInt({ min: 0n, max: fx.highPx - fx.lowPx }),
        (instrument, positionSide, size, entryAt, fxAbove) => {
          const dayBand = band(instrument.seedPx, instrument.tickTable)
          const width = dayBand.highPx - dayBand.lowPx
          const entryPx =
            dayBand.lowPx + (width * BigInt(Math.round(entryAt * 1_000_000))) / 1_000_000n
          const terms: MarginTerms = {
            bandRule: true,
            imBps: initialMarginBps(instrument.seedPx),
            band: dayBand,
            fxFloorPx: fx.lowPx,
          }
          const fxPx = fx.lowPx + fxAbove
          const notional = notionalUsd(size, entryPx, fxPx)
          const required = requiredMarginUsd(positionSide, size, entryPx, notional, terms)
          const bps = minMarginBps(positionSide, size, entryPx, fxPx, terms)
          const enough = shareUp(notional, bps) >= required
          const minimal = bps === 0n || shareUp(notional, bps - 1n) < required
          return enough && minimal
        },
      ),
      { numRuns: 2_000 },
    )
  })

  it('what one side gains the other loses, and rounding never favours the position', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 1_000_000_000n }),
        fc.bigInt({ min: yen(1), max: yen(300_000) }),
        fc.bigInt({ min: yen(1), max: yen(300_000) }),
        fc.bigInt({ min: yen(50), max: yen(400) }),
        (size, entryPx, exitPx, fxPx) => {
          const sum =
            pnlUsd('long', size, entryPx, exitPx, fxPx) +
            pnlUsd('short', size, entryPx, exitPx, fxPx)
          return sum === 0n || sum === -1n
        },
      ),
      { numRuns: 2_000 },
    )
  })

  it('more margin never means more budget usage for a stock', () => {
    fc.assert(
      fc.property(
        stock,
        side,
        fc.bigInt({ min: 1n, max: 100_000n }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        (instrument, positionSide, size, entryAt, margin, more) => {
          const dayBand = band(instrument.seedPx, instrument.tickTable)
          const width = dayBand.highPx - dayBand.lowPx
          const entryPx =
            dayBand.lowPx + (width * BigInt(Math.round(entryAt * 1_000_000))) / 1_000_000n
          const scenario = scenarioRange(instrument.seedPx, instrument.tickTable)
          const usage = (posted: bigint): bigint =>
            stockUsageUsd(positionSide, size, entryPx, scenario, USD_JPY.seedPx, posted)
          return usage(margin + more) <= usage(margin)
        },
      ),
    )
  })
})
