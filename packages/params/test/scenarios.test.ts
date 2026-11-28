import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  adverseDirection,
  band,
  bankruptcyPx,
  boardLots,
  BPS,
  budgetsUsd,
  capPerSideUsd,
  dailyLimit,
  Fr,
  fraction,
  fullLeverageMargin,
  initialMarginBps,
  lockPath,
  OutOfTableError,
  PX_PER_YEN,
  requiredMarginPerUnitPx,
  RISK,
  scenarioGaps,
  scenarioMoves,
  scenarioPrices,
  singleSymbolMoveBps,
  STOCKS,
  tickSize,
  yen,
  type PositionSide,
} from '../src/index.ts'
import { setTotals } from '../scripts/vectors.ts'
import reference from '../vectors/caps.reference.json' with { type: 'json' }
import { gridBases } from './grid.ts'

const budgetUsd = budgetsUsd().singleSymbolUsd
const narrowGrid = gridBases('narrow')

/** A percentage with one decimal, rounded to the nearest. */
const pct1 = (value: { num: bigint; den: bigint }): string => {
  const tenths = Fr.scaled(value, 1_000n)
  return `${tenths / 10n}.${tenths % 10n}`
}

describe('budgets', () => {
  it('are 3% and 30% of the demo capital', () => {
    expect(RISK.capitalUsd).toBe(BigInt(reference.capitalUsd))
    expect(budgetsUsd()).toEqual({ singleSymbolUsd: 60_000n, disasterUsd: 600_000n })
    expect(budgetsUsd(RISK.capitalUsd, 'base')).toEqual({
      singleSymbolUsd: 100_000n,
      disasterUsd: 1_000_000n,
    })
    expect(budgetsUsd(RISK.capitalUsd, 'aggressive')).toEqual({
      singleSymbolUsd: 160_000n,
      disasterUsd: 1_200_000n,
    })
  })
})

describe('reference caps, without tick rounding', () => {
  it('covers the ten stocks of the demo, in order', () => {
    expect(reference.stocks.map((row) => row.code)).toEqual(STOCKS.map((stock) => stock.code))
    expect(reference.stocks.map((row) => yen(row.seedYen))).toEqual(
      STOCKS.map((stock) => stock.seedPx),
    )
  })

  it.each(reference.stocks)('reproduces the row of $code', (row) => {
    const basePx = yen(row.seedYen)
    const gaps = scenarioGaps(basePx, 'narrow', 'none').single
    const cap = capPerSideUsd(basePx, 'narrow', 'none', budgetUsd)
    expect(dailyLimit(basePx)).toBe(yen(row.limitYen))
    expect(initialMarginBps(basePx)).toBe(BigInt(row.imBps))
    expect(Fr.scaled(gaps.up, BPS)).toBe(BigInt(row.singleGapUpBps))
    expect(Fr.scaled(gaps.down, BPS)).toBe(BigInt(row.singleGapDownBps))
    expect(Fr.nearest(cap)).toBe(BigInt(row.capUsd))
    expect(boardLots(cap, basePx, BigInt(reference.jpyPerUsd))).toBe(BigInt(row.lots))
  })

  it('counts exactly 16 lots where the division comes out even', () => {
    // 80,200 x 160 / (100 x 8,020) is exactly 16. Floating point could say 15.
    const cap = capPerSideUsd(yen(8_020), 'narrow', 'none', budgetUsd)
    expect(cap).toEqual(fraction(80_200n))
    expect(boardLots(cap, yen(8_020), 160n)).toBe(16n)
  })

  it('reproduces the totals of the whole set with every cap full', () => {
    const totals = setTotals('none')
    expect(totals).toMatchObject(reference.totals)
    expect(BigInt(totals.worstTwoDisasterUsd)).toBeLessThanOrEqual(budgetsUsd().disasterUsd)
    expect(BigInt(totals.allTenUpTwoDaysUsd)).toBeLessThanOrEqual(budgetsUsd().disasterUsd)
  })

  it('reproduces the worked example', () => {
    const example = reference.example
    const basePx = yen(example.baseYen)
    const margin = fullLeverageMargin(basePx, 'narrow', 'none')
    const gaps = scenarioGaps(basePx, 'narrow', 'none')
    const cap = capPerSideUsd(basePx, 'narrow', 'none', budgetUsd)
    expect(pct1(margin.up)).toBe(example.marginPct)
    expect(pct1(gaps.single.up)).toBe(example.singleGapUpPct)
    expect(pct1(gaps.single.down)).toBe(example.singleGapDownPct)
    expect(pct1(gaps.disaster.up)).toBe(example.disasterGapUpPct)
    expect(pct1(gaps.disaster.down)).toBe(example.disasterGapDownPct)
    expect(Fr.nearest(cap)).toBe(BigInt(example.capUsd))
    expect(boardLots(cap, basePx, 160n)).toBe(BigInt(example.lots))

    // With 50% margin (two times leverage) the same budget carries a larger position.
    const moves = scenarioMoves(basePx, 'narrow', 'none').single
    const half = fraction(1n, 2n)
    const worst = Fr.max(Fr.sub(moves.up, half), Fr.sub(moves.down, half))
    const capAtHalf = Fr.div(fraction(budgetUsd), worst)
    expect(Fr.scaled(capAtHalf, 1n) / 1_000n).toBe(289n)
    expect(Fr.nearest(Fr.div(capAtHalf, fraction(1_000n))) * 1_000n).toBe(
      BigInt(example.capAtHalfMarginUsdToNearestThousand),
    )
  })
})

describe('tick rounding on the live path', () => {
  it('moves the limit prices of three seeds and no cap or lot count', () => {
    const moved: Record<string, string[]> = {}
    for (const stock of STOCKS) {
      const raw = lockPath(stock.seedPx, 'narrow', 'none')
      const tick = lockPath(stock.seedPx, 'narrow', 'tick')
      if (raw.up1Px !== tick.up1Px || raw.up2Px !== tick.up2Px) {
        moved[stock.code] = [tick.up1Px - raw.up1Px, tick.up2Px - raw.up2Px].map(
          (px) => `${Number(px) / Number(PX_PER_YEN)}`,
        )
      }
      expect(tick.dn1Px).toBe(raw.dn1Px)
      expect(tick.dn2Px).toBe(raw.dn2Px)

      const capRaw = capPerSideUsd(stock.seedPx, 'narrow', 'none', budgetUsd)
      const capTick = capPerSideUsd(stock.seedPx, 'narrow', 'tick', budgetUsd)
      expect(capTick, stock.code).toEqual(capRaw)
    }
    // Yen added to the day-1 and day-2 limit prices.
    expect(moved).toEqual({ '7011': ['0.5', '0.5'], '7974': ['2', '2'], '285A': ['4', '4'] })
  })

  it('changes one total of the whole set: the disaster case costs 72 dollars more', () => {
    const tick = setTotals('tick')
    const raw = setTotals('none')
    expect(tick.sumOfCapsUsd).toBe(raw.sumOfCapsUsd)
    expect(tick.singleSymbolWorstCaseUsd).toBe(raw.singleSymbolWorstCaseUsd)
    expect(tick.allTenUpTwoDaysUsd).toBe(raw.allTenUpTwoDaysUsd)
    expect(tick.allTenDownTwoDaysUsd).toBe(raw.allTenDownTwoDaysUsd)

    // The four-times limit price of 6501 is 6,662 + 4,000 = 10,662. Above 10,000 the tick is
    // 5 yen, so the limit price is 10,665, and the scenario runs 3 yen further.
    expect(scenarioPrices(yen(4_962), 'narrow', 'none').disaster.up).toBe(yen(10_662))
    expect(scenarioPrices(yen(4_962), 'narrow', 'tick').disaster.up).toBe(yen(10_665))
    expect(raw.worstTwoDisasterUsd).toBe(255_000)
    expect(tick.worstTwoDisasterUsd).toBe(255_072)
    expect(BigInt(tick.worstTwoDisasterUsd)).toBeLessThanOrEqual(budgetsUsd().disasterUsd)
  })

  it('never allows a larger cap than the unrounded formulas, for any base on the grid', () => {
    let smaller = 0
    let compared = 0
    for (const basePx of narrowGrid) {
      let capRaw
      try {
        capRaw = capPerSideUsd(basePx, 'narrow', 'none', budgetUsd)
      } catch (error) {
        // Bases too small or too large for a two-day lock to stay inside the limit table.
        expect(error).toBeInstanceOf(OutOfTableError)
        continue
      }
      const order = Fr.compare(capPerSideUsd(basePx, 'narrow', 'tick', budgetUsd), capRaw)
      expect(order <= 0n, `base ${basePx}`).toBe(true)
      if (order < 0n) smaller += 1
      compared += 1
    }
    expect(compared).toBeGreaterThan(25_000)
    expect(smaller).toBeGreaterThan(0)
  })

  it('gives scenario moves in basis points that never understate the exact move', () => {
    for (const stock of STOCKS) {
      const exact = scenarioMoves(stock.seedPx, 'narrow', 'tick').single
      const bps = singleSymbolMoveBps(stock.seedPx, 'narrow')
      for (const direction of ['up', 'down'] as const) {
        const exactBps = Fr.mul(exact[direction], fraction(BPS))
        expect(Fr.compare(fraction(bps[direction]), exactBps) >= 0n).toBe(true)
        expect(Fr.compare(fraction(bps[direction] - 1n), exactBps) < 0n).toBe(true)
      }
    }
    expect(singleSymbolMoveBps(yen(3_418), 'narrow')).toEqual({ up: 7_168n, down: 5_706n })
  })

  it('ends every scenario on the grid and at 1 yen or more', () => {
    const prices = scenarioPrices(yen(45), 'narrow', 'tick')
    expect(prices.single.down).toBe(yen(1))
    expect(prices.disaster.down).toBe(yen(1))
    expect(prices.sameDirection.down).toBe(yen(1))
    for (const stock of STOCKS) {
      const all = scenarioPrices(stock.seedPx, 'narrow', 'tick')
      for (const pair of [all.single, all.disaster, all.sameDirection]) {
        expect(pair.up % tickSize(pair.up, 'narrow')).toBe(0n)
        expect(pair.down % tickSize(pair.down, 'narrow')).toBe(0n)
      }
    }
  })
})

describe('margin rule (guarantee G1 at the level of the parameters)', () => {
  it('puts the bankruptcy price of every position outside or on the band', () => {
    const anyBase = fc.integer({ min: 0, max: narrowGrid.length - 1 })
    const anySide = fc.constantFrom<PositionSide>('long', 'short')
    fc.assert(
      fc.property(anyBase, fc.double({ min: 0, max: 1, noNaN: true }), anySide, (i, t, side) => {
        const basePx = narrowGrid[i] ?? yen(1)
        const dayBand = band(basePx, 'narrow')
        // An entry price anywhere on the grid inside the band.
        const span = dayBand.highPx - dayBand.lowPx
        const rawEntry = dayBand.lowPx + (span * BigInt(Math.floor(t * 1_000_000))) / 1_000_000n
        const entryPx = rawEntry - (rawEntry % tickSize(rawEntry, 'narrow'))
        fc.pre(entryPx >= dayBand.lowPx)

        const imBps = initialMarginBps(basePx)
        const marginPx = requiredMarginPerUnitPx(entryPx, side, dayBand, imBps)
        const bankrupt = bankruptcyPx(entryPx, side, marginPx)
        if (side === 'long') expect(bankrupt <= dayBand.lowPx).toBe(true)
        else expect(bankrupt >= dayBand.highPx).toBe(true)
        // The margin is never under the initial margin rate either.
        expect(marginPx * BPS >= entryPx * imBps).toBe(true)
      }),
      { numRuns: 3_000 },
    )
  })

  it('asks a full-leverage position at the base for the distance to the far limit', () => {
    const basePx = yen(8_773)
    const dayBand = band(basePx, 'narrow')
    const imBps = initialMarginBps(basePx)
    // Long: 1,500 yen to the lower limit. The rate rule asks a hair more (17.10% of 8,773).
    expect(requiredMarginPerUnitPx(basePx, 'long', dayBand, imBps)).toBe(yen('1500.183'))
    // Short: the upper limit rounded up to 10,275, so 1,502 yen.
    expect(requiredMarginPerUnitPx(basePx, 'short', dayBand, imBps)).toBe(yen(1_502))
    expect(adverseDirection('long')).toBe('down')
    expect(adverseDirection('short')).toBe('up')
  })

  it('rejects an entry outside the band', () => {
    const dayBand = band(yen(3_418), 'narrow')
    expect(() => requiredMarginPerUnitPx(yen(4_119), 'long', dayBand, 2_048n)).toThrow(RangeError)
    expect(() => requiredMarginPerUnitPx(yen(2_717), 'short', dayBand, 2_048n)).toThrow(RangeError)
  })
})
