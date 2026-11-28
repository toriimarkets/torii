import { describe, expect, it } from 'vitest'
import {
  bandForDay,
  nextExpansionState,
  NO_EXPANSION,
  qualifyingTrigger,
  yen,
  type DayOutcome,
  type Direction,
  type ExpansionState,
} from '../src/index.ts'

/** Condition (1): at the limit all day, no trade at all. */
const locked = (side: Direction): DayOutcome => ({
  limitSide: side,
  tradedAwayFromLimit: false,
  tradedAtLimitBeforeClose: false,
  closingAuctionAtLimit: false,
  ordersRemainAtLimit: true,
})
/** Condition (2): no trade until the close, an allocation at the limit at the close, orders left over. */
const allocatedAtClose = (side: Direction): DayOutcome => ({
  ...locked(side),
  closingAuctionAtLimit: true,
})
const ordinary: DayOutcome = {
  limitSide: null,
  tradedAwayFromLimit: true,
  tradedAtLimitBeforeClose: false,
  closingAuctionAtLimit: false,
  ordersRemainAtLimit: false,
}

const after = (...days: DayOutcome[]): ExpansionState =>
  days.reduce(nextExpansionState, NO_EXPANSION)

describe('qualifyingTrigger', () => {
  it('recognises the two conditions', () => {
    expect(qualifyingTrigger(locked('up'))).toEqual({ side: 'up', trigger: 1 })
    expect(qualifyingTrigger(allocatedAtClose('down'))).toEqual({ side: 'down', trigger: 2 })
  })

  it('does not count a day that fails either condition', () => {
    expect(qualifyingTrigger(ordinary)).toBeNull()
    // Everything at the limit was filled at the close: no orders remain.
    expect(qualifyingTrigger({ ...allocatedAtClose('up'), ordersRemainAtLimit: false })).toBeNull()
    // Trades at the limit during the session.
    expect(qualifyingTrigger({ ...locked('up'), tradedAtLimitBeforeClose: true })).toBeNull()
    // Traded normally, then closed at the limit.
    expect(qualifyingTrigger({ ...locked('up'), tradedAwayFromLimit: true })).toBeNull()
  })
})

describe('nextExpansionState', () => {
  it('expands on the third day after two qualifying days on the same side', () => {
    expect(after(locked('up'))).toEqual({ pendingSide: 'up', expandedSide: null })
    expect(after(locked('up'), locked('up'))).toEqual({ pendingSide: null, expandedSide: 'up' })
    expect(after(allocatedAtClose('down'), allocatedAtClose('down')).expandedSide).toBe('down')
  })

  it('counts the two conditions together', () => {
    expect(after(locked('up'), allocatedAtClose('up')).expandedSide).toBe('up')
    expect(after(allocatedAtClose('up'), locked('up')).expandedSide).toBe('up')
  })

  it('starts over when the side changes or a day does not qualify', () => {
    expect(after(locked('up'), locked('down'))).toEqual({ pendingSide: 'down', expandedSide: null })
    expect(after(locked('up'), ordinary, locked('up'))).toEqual({
      pendingSide: 'up',
      expandedSide: null,
    })
    expect(after(locked('up'), ordinary)).toEqual(NO_EXPANSION)
  })

  it('keeps the expanded limit until the stock trades away from the limit', () => {
    const expanded = after(locked('up'), locked('up'))
    // Still locked with no trades, or trading only at the limit: the expansion continues.
    expect(nextExpansionState(expanded, locked('up'))).toEqual(expanded)
    const onlyAtLimit = { ...locked('up'), tradedAtLimitBeforeClose: true }
    expect(nextExpansionState(expanded, onlyAtLimit)).toEqual(expanded)
    // A trade at any other price ends it from the next business day.
    expect(nextExpansionState(expanded, ordinary)).toEqual(NO_EXPANSION)
    expect(nextExpansionState(expanded, { ...locked('up'), tradedAwayFromLimit: true })).toEqual(
      NO_EXPANSION,
    )
  })

  it('needs two fresh qualifying days to expand again', () => {
    const back = after(locked('up'), locked('up'), ordinary)
    expect(nextExpansionState(back, locked('up'))).toEqual({
      pendingSide: 'up',
      expandedSide: null,
    })
  })
})

describe('bandForDay', () => {
  it('applies four times the limit to the expanded side only', () => {
    const base = yen(4_818)
    expect(bandForDay(base, 'narrow', NO_EXPANSION)).toEqual({
      lowPx: yen(4_118),
      highPx: yen(5_518),
    })
    expect(bandForDay(base, 'narrow', after(locked('up'), locked('up')))).toEqual({
      lowPx: yen(4_118),
      highPx: yen(7_618),
    })
    expect(bandForDay(base, 'narrow', after(locked('down'), locked('down')))).toEqual({
      lowPx: yen(2_018),
      highPx: yen(5_518),
    })
  })
})
