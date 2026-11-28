import { describe, expect, it } from 'vitest'
import {
  band,
  Fr,
  fraction,
  isOnTick,
  lowerLimit,
  nextExpansionState,
  NO_EXPANSION,
  scenarioGaps,
  upperLimit,
  yen,
  type DayOutcome,
  type Direction,
  type Fraction,
  type Px,
  type TickTableId,
} from '../src/index.ts'
import reference from '../vectors/shapes.reference.json' with { type: 'json' }

/** A percentage with two decimals, rounded to the nearest. */
const pct2 = (value: Fraction): string => {
  const hundredths = Fr.scaled(value, 10_000n)
  return `${hundredths / 100n}.${(hundredths % 100n).toString().padStart(2, '0')}`
}

const table = reference.tickTable as TickTableId

describe('regression shapes: eight two-day limit locks', () => {
  it.each(reference.shapes)('shape $id stays inside the single-symbol scenario', (shape) => {
    const side = shape.side as Direction
    const basePx = yen(shape.baseYen)
    const limitOf = (px: Px): Px => (side === 'up' ? upperLimit(px, table) : lowerLimit(px, table))

    // The band function gives the two limit prices, including the two that sit between ticks.
    const day1Px = limitOf(basePx)
    const day2Px = limitOf(day1Px - yen(shape.day2BaseAdjustmentYen))
    expect(day1Px).toBe(yen(shape.day1LimitYen))
    expect(day2Px).toBe(yen(shape.day2LimitYen))

    // Two locked days with no trades expand the limit on that side for day 3.
    const lockedDay: DayOutcome = {
      limitSide: side,
      tradedAwayFromLimit: false,
      tradedAtLimitBeforeClose: false,
      closingAuctionAtLimit: false,
      ordersRemainAtLimit: true,
    }
    const state = nextExpansionState(nextExpansionState(NO_EXPANSION, lockedDay), lockedDay)
    expect(state.expandedSide).toBe(side)

    // The day-3 open is a price the expanded band allows.
    const openPx = yen(shape.day3OpenYen)
    const day3 = band(day2Px, table, side)
    expect(isOnTick(openPx, table)).toBe(true)
    expect(openPx >= day3.lowPx && openPx <= day3.highPx).toBe(true)

    // A full-leverage position closed at that open loses this much beyond its margin.
    const loss = fraction(side === 'up' ? openPx - day1Px : day1Px - openPx, basePx)
    const gap = scenarioGaps(basePx, table, 'none').single[side]
    expect(pct2(loss)).toBe(shape.lossBeyondMarginPct)
    expect(pct2(Fr.div(loss, gap))).toBe(shape.shareOfScenarioPct)
    expect(Fr.compare(loss, gap) <= 0n).toBe(true)
  })

  it('has its worst case at 83.5% of the scenario', () => {
    const shares = reference.shapes.map((shape) => Number(shape.shareOfScenarioPct))
    expect(Math.max(...shares)).toBe(83.5)
  })
})
