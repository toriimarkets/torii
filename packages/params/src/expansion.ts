import { band, type Band, type Direction } from './band.ts'
import type { TickTableId } from './tick-tables.ts'
import type { Px } from './units.ts'

/**
 * The exchange's rule for expanding a daily price limit, as a small state machine.
 *
 * A limit expands to four times its normal size, on one side only, on the business day
 * after two consecutive business days on which the stock met either of two conditions:
 *
 *   (1) it sat at the limit with zero volume and no allocation at the close; or
 *   (2) volume was zero until the afternoon close, a trade happened at the limit only in
 *       the closing auction, and orders remained at the limit.
 *
 * The expanded limit stays in force until the stock trades at a price other than the
 * limit; the normal limit returns on the following business day.
 */

/** What happened to one stock on one trading day, as far as this rule cares. */
export interface DayOutcome {
  /** The limit the stock was pinned at when the afternoon session ended, if any. */
  readonly limitSide: Direction | null
  /** A trade happened at a price other than that limit price. */
  readonly tradedAwayFromLimit: boolean
  /** A trade happened at the limit price before the closing auction. */
  readonly tradedAtLimitBeforeClose: boolean
  /** Shares changed hands at the limit price in the closing auction (allocated pro rata). */
  readonly closingAuctionAtLimit: boolean
  /** Unfilled orders were left at the limit after the close. */
  readonly ordersRemainAtLimit: boolean
}

/** Which of the two conditions a day met, and on which side; null if neither. */
export function qualifyingTrigger(
  day: DayOutcome,
): { readonly side: Direction; readonly trigger: 1 | 2 } | null {
  if (day.limitSide === null || day.tradedAwayFromLimit || day.tradedAtLimitBeforeClose) {
    return null
  }
  if (!day.closingAuctionAtLimit) return { side: day.limitSide, trigger: 1 }
  if (day.ordersRemainAtLimit) return { side: day.limitSide, trigger: 2 }
  return null
}

export interface ExpansionState {
  /** The side on which exactly one qualifying day has been counted, if any. */
  readonly pendingSide: Direction | null
  /** The side whose limit is four times normal on the coming day, if any. */
  readonly expandedSide: Direction | null
}

export const NO_EXPANSION: ExpansionState = { pendingSide: null, expandedSide: null }

/** The state for the next business day, given today's state and what happened today. */
export function nextExpansionState(state: ExpansionState, today: DayOutcome): ExpansionState {
  if (state.expandedSide !== null) {
    // An expanded limit stays until the stock trades away from the limit.
    return today.tradedAwayFromLimit ? NO_EXPANSION : state
  }
  const qualifying = qualifyingTrigger(today)
  if (qualifying === null) return NO_EXPANSION
  if (state.pendingSide === qualifying.side) {
    return { pendingSide: null, expandedSide: qualifying.side }
  }
  return { pendingSide: qualifying.side, expandedSide: null }
}

/** The band for a day, with the expanded side applied if there is one. */
export function bandForDay(basePx: Px, table: TickTableId, state: ExpansionState): Band {
  return band(basePx, table, state.expandedSide ?? undefined)
}
