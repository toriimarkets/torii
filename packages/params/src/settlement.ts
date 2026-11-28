/**
 * The arithmetic the settlement contract uses for margin, budget usage and profit and
 * loss, in the same integer units and with the same rounding. `DeskMath.sol` holds the
 * same functions, and both are tested against one vector file, so a service can tell
 * in advance what the contract will accept.
 *
 *   price     JPY x 1e4
 *   FX rate   USD/JPY x 1e4
 *   size      whole units of the instrument
 *   amount    collateral with six decimals (1 USD is 1,000,000)
 *
 * Every rounding goes against the position: notional, margin, loss and usage round up,
 * profit rounds down.
 */
import type { Band } from './band.ts'
import { divCeil, divFloor, maxOf } from './math.ts'
import type { PositionSide } from './scenarios.ts'
import { BPS, type Px } from './units.ts'

/** One whole unit of collateral. */
export const USD_UNITS = 1_000_000n

/** A JPY amount in price units as collateral, rounded up. */
export function toUsdUp(jpyPx: bigint, fxPx: Px): bigint {
  return divCeil(jpyPx * USD_UNITS, fxPx)
}

/** A JPY amount in price units as collateral, rounded down. */
export function toUsdDown(jpyPx: bigint, fxPx: Px): bigint {
  return divFloor(jpyPx * USD_UNITS, fxPx)
}

/** The value of `size` units at a price, in collateral. */
export function notionalUsd(size: bigint, pricePx: Px, fxPx: Px): bigint {
  return toUsdUp(size * pricePx, fxPx)
}

/** `bps` basis points of an amount, rounded up. */
export function shareUp(amount: bigint, bps: bigint): bigint {
  return divCeil(amount * bps, BPS)
}

/**
 * The entry price of a position after `addSize` units join it at a price: the
 * size-weighted average, rounded against the position (up for a long, down for a short).
 */
export function averageEntryPx(
  side: PositionSide,
  size: bigint,
  entryPx: Px,
  addSize: bigint,
  pricePx: Px,
): Px {
  const cost = size * entryPx + addSize * pricePx
  const total = size + addSize
  return side === 'long' ? divCeil(cost, total) : divFloor(cost, total)
}

/** A range of prices with a losing end for each side: the low end hurts a long, the high end a short. */
export interface PriceRange {
  readonly lowPx: Px
  readonly highPx: Px
}

/**
 * What a position loses if the price goes from its entry to the end of a range on its
 * losing side, in collateral, rounded up. Zero if the entry is already at that end or
 * beyond it.
 *
 * Two rules use it. The margin rule takes the day's band as the range and the lowest FX
 * rate the loss could be converted at, so the margin covers the loss at any rate from
 * there up. Budget usage takes the scenario prices as the range and the FX rate of the fill.
 */
export function adverseLossUsd(
  side: PositionSide,
  size: bigint,
  entryPx: Px,
  range: PriceRange,
  fxPx: Px,
): bigint {
  const distancePx =
    side === 'long' ? maxOf(entryPx - range.lowPx, 0n) : maxOf(range.highPx - entryPx, 0n)
  return toUsdUp(size * distancePx, fxPx)
}

/** Profit (positive) or loss (negative) of closing `size` units at a price, in collateral. */
export function pnlUsd(
  side: PositionSide,
  size: bigint,
  entryPx: Px,
  exitPx: Px,
  fxPx: Px,
): bigint {
  const gain = side === 'long' ? exitPx >= entryPx : entryPx >= exitPx
  const movePx = exitPx >= entryPx ? exitPx - entryPx : entryPx - exitPx
  return gain ? toUsdDown(size * movePx, fxPx) : -toUsdUp(size * movePx, fxPx)
}

/**
 * Budget usage of a stock position, as the contract counts it when a fill opens it: the
 * loss from the fill price to the scenario price on the losing side, at the fill's FX
 * rate, beyond the margin the fill posts.
 *
 * Measuring from the fill price matters. A short sold at the lower limit has much
 * further to go to the scenario price than one sold at the base.
 */
export function stockUsageUsd(
  side: PositionSide,
  size: bigint,
  entryPx: Px,
  scenario: PriceRange,
  fxPx: Px,
  margin: bigint,
): bigint {
  return maxOf(adverseLossUsd(side, size, entryPx, scenario, fxPx) - margin, 0n)
}

/**
 * What a stock position counts against a budget once positions are counted by sides: the
 * loss from its entry price to the scenario price on its losing side, and the allowance for
 * closing it there, converted at `fxPx`, beyond its margin.
 *
 * The allowance is `closingBps` basis points of what the shares are worth at `closingPx`: a
 * position that the desk must buy or sell back is not closed at the scenario price but a
 * spread, some ticks and a commission beyond it. The contracts and the risk kernel count
 * with this one function.
 */
export function stockCountUsd(
  side: PositionSide,
  size: bigint,
  entryPx: Px,
  margin: bigint,
  scenario: PriceRange,
  closingPx: Px,
  fxPx: Px,
  closingBps: bigint,
): bigint {
  const loss =
    adverseLossUsd(side, size, entryPx, scenario, fxPx) +
    shareUp(notionalUsd(size, closingPx, fxPx), closingBps)
  return maxOf(loss - margin, 0n)
}

/**
 * The scenario rate of a long in the currency pair, in basis points, rounded up. A fall of
 * the rate by `s` is paid in dollars at the rate after the fall, so it costs a long
 * `s / (1 - s)` of its notional and not `s`: 8.7% where the scenario says 8%. A short's
 * loss converts at the higher rate after a rise and stays below `s`.
 */
export function pairLongScenarioBps(scenarioBps: bigint): bigint {
  return divCeil(scenarioBps * BPS, BPS - scenarioBps)
}

/**
 * Budget usage of a position in the index or the currency pair: its notional times the
 * scenario move less the maintenance rate, whatever margin is posted. A position may
 * lose down to maintenance before the desk may reduce it, so only the maintenance margin
 * can be counted on when the scenario comes.
 */
export function rateUsageUsd(
  notional: bigint,
  scenarioBps: bigint,
  maintenanceBps: bigint,
): bigint {
  return scenarioBps > maintenanceBps ? shareUp(notional, scenarioBps - maintenanceBps) : 0n
}

/**
 * The price at which a position's margin is used up, if its loss is converted at a given
 * rate. Rounded toward the entry price. Zero if a long's margin covers a fall to nothing.
 */
export function bankruptcyPriceAtFx(
  side: PositionSide,
  size: bigint,
  entryPx: Px,
  margin: bigint,
  fxPx: Px,
): Px {
  const perUnitPx = divFloor(margin * fxPx, size * USD_UNITS)
  return side === 'long' ? maxOf(entryPx - perUnitPx, 0n) : entryPx + perUnitPx
}

/** What the contract needs to know about a symbol's day to judge a position's margin. */
export interface MarginTerms {
  /** A stock must keep its bankruptcy price outside the band. The index and the currency pair need not. */
  readonly bandRule: boolean
  readonly imBps: bigint
  readonly band: Band
  /** The band announced for tomorrow, if any. */
  readonly nextBand?: Band
  /** The lowest FX rate of today's FX band, or of tomorrow's if that was announced and is lower. */
  readonly fxFloorPx: Px
  /** The least margin a position carries after a client's fill, in collateral. Zero if left out. */
  readonly minMargin?: bigint
}

/**
 * The margin with which a stock position cannot go bankrupt inside today's band, nor
 * inside tomorrow's if that was announced.
 */
export function bandRuleMarginUsd(
  side: PositionSide,
  size: bigint,
  entryPx: Px,
  terms: MarginTerms,
): bigint {
  const today = adverseLossUsd(side, size, entryPx, terms.band, terms.fxFloorPx)
  if (!terms.nextBand) return today
  return maxOf(today, adverseLossUsd(side, size, entryPx, terms.nextBand, terms.fxFloorPx))
}

/**
 * The margin the margin rule asks of a whole position: the initial margin rate on its entry
 * notional, and for a stock at least the band-rule margin.
 */
export function marginByRuleUsd(
  side: PositionSide,
  size: bigint,
  entryPx: Px,
  entryNotional: bigint,
  terms: MarginTerms,
): bigint {
  const byRate = shareUp(entryNotional, terms.imBps)
  return terms.bandRule ? maxOf(byRate, bandRuleMarginUsd(side, size, entryPx, terms)) : byRate
}

/**
 * The margin a whole position must carry: what the margin rule asks, and in every symbol no
 * less than the least margin a position carries.
 */
export function requiredMarginUsd(
  side: PositionSide,
  size: bigint,
  entryPx: Px,
  entryNotional: bigint,
  terms: MarginTerms,
): bigint {
  return maxOf(marginByRuleUsd(side, size, entryPx, entryNotional, terms), terms.minMargin ?? 0n)
}

/**
 * The margin a fill posts when it opens a position or adds to one: its share by the order's
 * rate, and what the position then still lacks of the least margin a position carries. The
 * contract takes both out of the account's free collateral.
 *
 * The least margin is an amount and an order carries a rate. A rate that reaches the amount
 * at one price and one size falls short at a better price and for a part of the order, when
 * the desk has hedged already. So the contract posts the amount itself.
 *
 * @param heldMargin The margin of the position before the fill. Zero if the fill opens it.
 * @param notional The fill's notional, in collateral.
 */
export function marginOfFillUsd(
  heldMargin: bigint,
  notional: bigint,
  marginBps: bigint,
  minMargin: bigint,
): bigint {
  const byRate = shareUp(notional, marginBps)
  const missing = minMargin - heldMargin - byRate
  return missing > 0n ? byRate + missing : byRate
}

/**
 * The smallest `marginBps` an order can carry so that a fresh position opened by one fill
 * meets the margin rule. The contract turns `marginBps` into margin with `shareUp`. The least
 * margin a position carries is not in it: a fill posts what is missing of that by itself.
 */
export function minMarginBps(
  side: PositionSide,
  size: bigint,
  pricePx: Px,
  fxPx: Px,
  terms: MarginTerms,
): bigint {
  const notional = notionalUsd(size, pricePx, fxPx)
  const required = marginByRuleUsd(side, size, pricePx, notional, terms)
  // The smallest b with shareUp(notional, b) >= required.
  return required === 0n ? 0n : divFloor((required - 1n) * BPS, notional) + 1n
}
