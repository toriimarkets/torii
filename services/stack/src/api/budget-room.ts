import {
  countedAgainst,
  marginOfFillUsd,
  notionalUsd,
  rateLosses,
  requiredMarginUsd,
  scenarioFrom,
  shareFarOutPrices,
  sideUsageByRateUsd,
  sideWeight,
  STARTING_VALUES,
  stockFiguresUsd,
  stockLosses,
  type Instrument,
  type PositionSide,
  type Px,
} from '@desk/params'
import type { FirstPiece } from '@desk/engine'
import { applyFill, marginTermsOf, rateCountOf, type PositionBook } from '@desk/risk'
import { TRY_AGAIN, type Order, type Rejection, type Terms } from '@desk/sdk'

/** What the desk holds that an opening order's budget is judged by, with nothing asked of the node. */
export interface HeldForBudget {
  readonly instrument: Instrument
  readonly terms: Terms
  readonly order: Pick<Order, 'isBuy' | 'size' | 'marginBps' | 'worstPrice'>
  /** What the engine would try first of the order, and how much of it it could fill now. Null: nothing. */
  readonly first: FirstPiece | null
  /**
   * Whether the engine would fill something of an order of the symbol's smallest size on the same side:
   * if it would, an order of which it fills nothing is too large; if not, the providers are away.
   */
  readonly smallerFills: boolean
  /** The rate of the currency pair right now. Null: none. */
  readonly fxPx: Px | null
  /** The account's position in the symbol, as last read: the order can only open or add to it. */
  readonly book: PositionBook
  /** The account's free collateral as last read, less a withdrawal that waits. */
  readonly available: bigint
  /**
   * What the risk kernel's last count has the order's side use of the symbol's budget. Null: no count is
   * current, because a fill or a close in the symbol came after the last one.
   */
  readonly kernelUsed: bigint | null
  /** How many positions stand on the order's side of a stock, as last read. Null: not current. */
  readonly places: number | null
  /** What all positions of all symbols are open for, as last read. Null: not current. */
  readonly openNotional: bigint | null
}

/**
 * Whether a count of the risk kernel's holds what changed in a symbol's book: it was asked for after the
 * change. A count from before may not hold room that a reduction gave back since.
 * @param changedAtMs When the book last changed, if it ever did.
 */
export function countHolds(askedAtMs: number, changedAtMs: number | undefined): boolean {
  return changedAtMs === undefined || askedAtMs > changedAtMs
}

/**
 * What an order is told of which no part can be filled because of its size. A refusal in these words counts
 * against its address for the minute-long turn-away, and not for the hour-long one.
 */
export const TOO_LARGE_FOR_THE_PROVIDERS =
  "No part of this order can be filled now: the liquidity providers have no room for a hedge of its size, and the desk's own book does not take it. A smaller order may fill."

/** Tolerance for the rounding of the count of the index and the currency pair, in collateral units. */
const ROUNDING = 2n

const refuse = (reason: Rejection['reason'], detail: string): Rejection => ({
  ok: false,
  reason,
  detail,
})

/**
 * What the engine's view of the providers and of its own book says of an order before anything else:
 * no part of it fills, because its first piece fills nothing or is more than may trade in a second; or
 * it is not to be judged here; or it goes on to be judged by what else is held. It needs nothing of the
 * kernel's count or of the pages.
 */
export function firstPieceRefusal(
  held: Pick<HeldForBudget, 'terms' | 'order' | 'first' | 'smallerFills' | 'fxPx'>,
): Rejection | null | 'goes on' {
  const { terms, order, first } = held
  if (first === null) return null
  // The engine stops at a first piece that fills nothing, and so nothing of the order is filled.
  if (first.takes === 0n) {
    return refuse(
      'HEDGE_UNAVAILABLE',
      held.smallerFills
        ? TOO_LARGE_FOR_THE_PROVIDERS
        : 'No liquidity provider shows a price the desk could hedge at.',
    )
  }
  const price = first.price
  if (price === null || price === 0n) return null
  // A price past the order's worst price is the engine's to tell, before the kernel sees the order.
  if (order.isBuy ? price > order.worstPrice : price < order.worstPrice) return null
  const fxPx = terms.isCurrencyPair ? price : held.fxPx
  if (fxPx === null || fxPx === 0n) return null
  // The kernel holds each fill to what may trade in a second before anything else. A first piece that is
  // more than that fills nothing, and so nothing of the order is filled.
  if (notionalUsd(first.takes, price, fxPx) > terms.perSecondNotionalCap) {
    return refuse('RATE_LIMIT', `Too much is trading this second. ${TRY_AGAIN}`)
  }
  return 'goes on'
}

/**
 * Whether an order that can only open is refused by what the desk already holds: no part of it can be
 * filled, because the providers and the desk's own book take nothing of its first piece or because that
 * piece is more than may trade in a second, or a budget has no room for it, or a side or a cap is full.
 * What is held is the engine's view of the providers and of its own book, the risk kernel's count of a
 * moment ago, the terms, the account's position and the facts of the pages as they were last read.
 * Nothing is asked of the node.
 *
 * It refuses only what the risk kernel would refuse, and for the reason the kernel would give first.
 * Every figure is the kernel's own arithmetic on what is held, at the price the desk would fill the
 * order at, and every room it holds the order to is at least the room the kernel would see: what is on
 * its way to the chain only takes room away. An order the engine or the kernel would refuse for another
 * reason first, a price past its worst price or its margin, is left to them, and so is one for which
 * something it needs is not current. An order of which the providers or the desk's own book would fill a
 * part goes on, as it would otherwise; a budget refuses an order that is larger than its room whole.
 *
 * - No part fills: the first piece fills nothing, `HEDGE_UNAVAILABLE`, or more than may trade in a
 *   second, `RATE_LIMIT` in the kernel's words.
 * - The side: what the order adds to the side's use of the symbol's budget, by the kernel's count, is
 *   more than the budget leaves. An order that is larger than the room is refused whole.
 * - The account's share of the side's budget, by the contract's count of the position after the order, at
 *   its side's prices and, for a stock, at the worst scenario prices of the day, as the kernel holds it.
 * - The places of a side of a stock, for an order that opens a new position.
 * - The cap on open notional over all symbols.
 * @returns Null if nothing held refuses it: then the engine and the kernel judge it against the chain.
 */
export function budgetRefusal(held: HeldForBudget): Rejection | null {
  const { instrument, terms, order, first, book } = held
  const ahead = firstPieceRefusal(held)
  if (ahead !== 'goes on') return ahead
  const price = first?.price ?? 0n
  const side: PositionSide = order.isBuy ? 'long' : 'short'
  const stock = instrument.kind === 'stock'
  const fxPx = (terms.isCurrencyPair ? price : held.fxPx) ?? 0n
  const notional = notionalUsd(order.size, price, fxPx)

  // Then it finds the symbol closed to a new position when every place of its side is taken.
  if (stock && book.size === 0n && held.places !== null) {
    if (BigInt(held.places) + 1n > terms.sidePositions) {
      return refuse(
        'SIDE_FULL',
        `Every place on this side of the stock is taken: ${held.places} of ${terms.sidePositions}. A position there can be added to, and no new one opened.`,
      )
    }
  }
  const margin = marginOfFillUsd(book.margin, notional, order.marginBps, terms.minMargin)
  const after = applyFill(book, {
    isBuy: order.isBuy,
    size: order.size,
    price,
    margin,
    notional,
    usage: 0n,
  })
  const abs = (value: bigint): bigint => (value < 0n ? -value : value)

  // Then the margin rule and the collateral behind it, which the kernel tells in its own words.
  const required = requiredMarginUsd(
    side,
    abs(after.size),
    after.entryPx,
    after.notional,
    marginTermsOf(terms),
  )
  if (after.margin < required || held.available < margin) return null

  // A stock's own scenario far beyond the count of its side is a side that is being counted again.
  let figures: { readonly first: bigint } | null = null
  let farOut: { readonly first: bigint } | null = null
  if (stock) {
    const counted =
      side === 'long'
        ? { singlePx: terms.countLow, disasterPx: terms.disasterLow }
        : { singlePx: terms.countHigh, disasterPx: terms.disasterHigh }
    const { against, behindPx } = countedAgainst(
      side,
      counted,
      scenarioFrom(price, instrument.tickTable, side),
    )
    if (behindPx > terms.quarterLimit) return null
    figures = stockFiguresUsd(
      side,
      abs(after.size),
      after.entryPx,
      after.margin,
      against,
      terms.fxCount,
      terms.closingBps,
    )
    // A new position is held to one account's share against the worst scenario prices of the day as well, as
    // the kernel holds it: from the band's upper end for a short, and for a long the lowest that any base
    // inside the band gives, which the contract's lower end is not where a step of the limits lies inside it.
    farOut = stockFiguresUsd(
      side,
      abs(after.size),
      after.entryPx,
      after.margin,
      shareFarOutPrices(
        side,
        { lowPx: terms.low, highPx: terms.high },
        instrument.tickTable,
        against,
      ),
      terms.fxCount,
      terms.closingBps,
    )
  }

  const closingBps = STARTING_VALUES.closingAllowanceBps[instrument.kind]
  const moreMargin = 'A smaller order, or more margin, may fit.'
  // The side's room by the kernel's count. What is signed and not on the chain yet only takes room away.
  if (held.kernelUsed !== null) {
    const room = terms.budget - held.kernelUsed
    const scenario = { lowPx: terms.scenarioLow, highPx: terms.scenarioHigh }
    const losses = stock
      ? stockLosses(
          side,
          order.size,
          price,
          margin,
          { single: scenario, sameDirection: scenario, disaster: scenario },
          fxPx,
          closingBps,
        ).single
      : rateLosses(notional, terms.scenarioBps, terms.mmBps, closingBps).single
    if (losses > room) {
      return stock
        ? refuse(
            'BUDGET_FULL',
            room <= 0n
              ? 'The budget of this symbol is used up.'
              : `The budget has no room at this leverage. ${moreMargin}`,
          )
        : refuse(
            'BUDGET_FULL',
            'The budget of this symbol has no room for this size. More margin does not change that.',
          )
    }
  }

  // The account's share of the side's budget, by the contract's count of the position as it would be: at
  // its side's prices, and at the worst scenario prices of the day.
  if (figures !== null) {
    if (figures.first > terms.accountBudget || (farOut?.first ?? 0n) > terms.accountBudget) {
      return refuse(
        'BUDGET_FULL',
        `This account's share of the side's budget has no room at this leverage. ${moreMargin}`,
      )
    }
  } else {
    const pairLong = terms.isCurrencyPair && side === 'long'
    const weight = sideWeight(pairLong, abs(after.size), after.entryPx)
    if (sideUsageByRateUsd(side, weight, rateCountOf(terms)) > terms.accountBudget + ROUNDING) {
      return refuse(
        'BUDGET_FULL',
        "This account's share of the side's budget has no room for this size. More margin does not change that.",
      )
    }
  }

  // The cap on open notional over all symbols.
  if (held.openNotional !== null && held.openNotional + notional > terms.globalNotionalCap) {
    return refuse('BUDGET_FULL', 'The cap on open notional over all symbols is reached.')
  }
  return null
}
