import type { Px } from '@desk/params'

/**
 * What the scenario calendar and the operator's drills can do to the simulated market
 * and to the simulated liquidity providers.
 *
 * Everything the simulator shows is a function of the seed, the time and this list. Add
 * an event and the market from that moment on is a different one; replay the same list
 * and it is the same market again.
 */

/**
 * A day on which one symbol's price follows a script.
 *
 * `at` is the share of the simulated day gone, from 0 (the morning open) to 1 (the next
 * morning). A waypoint at 0 is the day's opening price. Prices are clamped to the day's
 * band and put on the price grid.
 *
 * The index and the currency pair take a quiet script only: they have no session to wander
 * in between two waypoints, and a gap in them is a line that is one price step long.
 */
export interface ScriptedDay {
  readonly kind: 'scriptedDay'
  readonly symbolId: number
  readonly day: number
  readonly waypoints: readonly { readonly at: number; readonly px: Px }[]
  /**
   * Quiet: the price moves in a straight line from one waypoint to the next and stays at
   * the last. Not quiet: it wanders between them as on any day, and goes its own way
   * after the last.
   */
  readonly quiet: boolean
}

/** A stretch of time in which every price moves `factor` times as much as usual. */
export interface FastMarket {
  readonly kind: 'fastMarket'
  readonly fromMs: number
  readonly toMs: number
  readonly factor: number
}

/**
 * The exchange halts trading in one stock. Nobody shows a price for it and nobody trades it,
 * the liquidity providers included, until the halt is over. The price it resumes at is the
 * simulated market's price of that instant: script the day to make it a different one.
 */
export interface Halt {
  readonly kind: 'halt'
  readonly symbolId: number
  readonly fromMs: number
  readonly toMs: number
}

/**
 * A stock goes ex-dividend on a day: the exchange takes the amount off the base price that
 * the day's band is computed from.
 */
export interface ExDividend {
  readonly kind: 'exDividend'
  readonly symbolId: number
  readonly day: number
  readonly amountPx: Px
}

/** One liquidity provider quotes away from the market. */
export interface LpOutlier {
  readonly kind: 'lpOutlier'
  readonly lpId: string
  readonly fromMs: number
  readonly toMs: number
  /** How far off its quotes are, in basis points. Positive is above the market. */
  readonly offsetBps: number
}

/** Liquidity providers reject a share of the orders sent to them. */
export interface HedgeReject {
  readonly kind: 'hedgeReject'
  readonly fromMs: number
  readonly toMs: number
  /** From 0 to 1. */
  readonly rejectRate: number
  /** The providers affected. All of them if left out. */
  readonly lpIds?: readonly string[]
}

/** One liquidity provider is unreachable: no quotes, no fills, no reports. */
export interface LpDisconnect {
  readonly kind: 'lpDisconnect'
  readonly lpId: string
  readonly fromMs: number
  readonly toMs: number
}

export type MarketEvent = ScriptedDay | FastMarket | Halt | ExDividend
export type LpEvent = LpOutlier | HedgeReject | LpDisconnect
export type SimEvent = MarketEvent | LpEvent

/** Whether a timed event is in force at an instant. It ends just before `toMs`. */
export function inForce(
  event: { readonly fromMs: number; readonly toMs: number },
  nowMs: number,
): boolean {
  return nowMs >= event.fromMs && nowMs < event.toMs
}
