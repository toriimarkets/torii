import {
  EXPANDED_LIMIT_MULTIPLE,
  lowerLimit,
  upperLimit,
  type Band,
  type Direction,
} from './band.ts'
import { dailyLimit, MIN_PRICE_PX } from './limit-table.ts'
import { divCeil, Fr, fraction, maxOf, type Fraction } from './math.ts'
import { ceilToTick, floorToTick, type TickTableId } from './tick-tables.ts'
import { BPS, PX_PER_YEN, type Px } from './units.ts'

/**
 * How limit prices are computed.
 *
 *   'tick'  As the exchange does it: limit prices sit on the tick grid. The live path
 *           (band, margin, scenario moves, caps) uses this.
 *   'none'  Base plus or minus the limit, with no rounding. The reference vectors that
 *           were fixed before the implementation use this.
 */
export type Rounding = 'none' | 'tick'

/** A value for each direction of a price move. `up` hurts shorts, `down` hurts longs. */
export interface ByDirection<T> {
  readonly up: T
  readonly down: T
}

/** A value for each of the three stress scenarios. */
export interface Scenarios<T> {
  /** Two locked days with no trades, then another 1.5 normal limits on day 3. */
  readonly single: ByDirection<T>
  /** Two locked days, then the full four-times limit on day 3. */
  readonly disaster: ByDirection<T>
  /** Two locked days and nothing more: the move every symbol makes when all lock the same way. */
  readonly sameDirection: ByDirection<T>
}

/** Limit prices after one and two consecutive days locked at the limit, in each direction. */
export interface LockPath {
  readonly up1Px: Px
  readonly up2Px: Px
  readonly dn1Px: Px
  readonly dn2Px: Px
}

/**
 * The limit prices of a two-day lock. The second day's base is the first day's limit price.
 * @throws {OutOfTableError} if the path leaves the daily limit table.
 */
export function lockPath(basePx: Px, table: TickTableId, rounding: Rounding): LockPath {
  if (rounding === 'tick') {
    const up1Px = upperLimit(basePx, table)
    const dn1Px = lowerLimit(basePx, table)
    return { up1Px, up2Px: upperLimit(up1Px, table), dn1Px, dn2Px: lowerLimit(dn1Px, table) }
  }
  const up1Px = basePx + dailyLimit(basePx)
  const dn1Px = basePx - dailyLimit(basePx)
  return { up1Px, up2Px: up1Px + dailyLimit(up1Px), dn1Px, dn2Px: dn1Px - dailyLimit(dn1Px) }
}

/** One and a half daily limits. Limits are whole yen, so the result is exact. */
function oneAndHalf(limitPx: Px): Px {
  return (3n * limitPx) / 2n
}

/** The price each scenario ends at on day 3. */
export function scenarioPrices(basePx: Px, table: TickTableId, rounding: Rounding): Scenarios<Px> {
  const path = lockPath(basePx, table, rounding)
  const upLimitPx = dailyLimit(path.up2Px)
  const downLimitPx = dailyLimit(path.dn2Px)
  const sameDirection = { up: path.up2Px, down: path.dn2Px }

  if (rounding === 'tick') {
    const singleDownPx = path.dn2Px - oneAndHalf(downLimitPx)
    return {
      single: {
        up: ceilToTick(path.up2Px + oneAndHalf(upLimitPx), table),
        down: singleDownPx < MIN_PRICE_PX ? MIN_PRICE_PX : floorToTick(singleDownPx, table),
      },
      disaster: {
        up: upperLimit(path.up2Px, table, EXPANDED_LIMIT_MULTIPLE),
        down: lowerLimit(path.dn2Px, table, EXPANDED_LIMIT_MULTIPLE),
      },
      sameDirection,
    }
  }
  return {
    single: {
      up: path.up2Px + oneAndHalf(upLimitPx),
      down: maxOf(path.dn2Px - oneAndHalf(downLimitPx), 0n),
    },
    disaster: {
      up: path.up2Px + EXPANDED_LIMIT_MULTIPLE * upLimitPx,
      down: maxOf(path.dn2Px - EXPANDED_LIMIT_MULTIPLE * downLimitPx, 0n),
    },
    sameDirection,
  }
}

function mapScenarios<A, B>(
  scenarios: Scenarios<A>,
  map: (value: A, direction: Direction) => B,
): Scenarios<B> {
  const both = (pair: ByDirection<A>): ByDirection<B> => ({
    up: map(pair.up, 'up'),
    down: map(pair.down, 'down'),
  })
  return {
    single: both(scenarios.single),
    disaster: both(scenarios.disaster),
    sameDirection: both(scenarios.sameDirection),
  }
}

/** Each scenario's move as a share of the base price. */
export function scenarioMoves(
  basePx: Px,
  table: TickTableId,
  rounding: Rounding,
): Scenarios<Fraction> {
  return mapScenarios(scenarioPrices(basePx, table, rounding), (pricePx, direction) =>
    direction === 'up' ? fraction(pricePx - basePx, basePx) : fraction(basePx - pricePx, basePx),
  )
}

/**
 * The margin a full-leverage position opened at the base price posts, as a share of its
 * notional. `up` is the margin of the side an up-move hurts (the short), `down` that of the long.
 *
 * At full leverage the margin is the distance from the entry to the far end of the band.
 * Without rounding that is the daily limit on both sides. With tick rounding a short posts
 * slightly more whenever the upper limit rounded up.
 */
export function fullLeverageMargin(
  basePx: Px,
  table: TickTableId,
  rounding: Rounding,
): ByDirection<Fraction> {
  if (rounding === 'tick') {
    return {
      up: fraction(upperLimit(basePx, table) - basePx, basePx),
      down: fraction(basePx - lowerLimit(basePx, table), basePx),
    }
  }
  const margin = fraction(dailyLimit(basePx), basePx)
  return { up: margin, down: margin }
}

/** Each scenario's loss beyond full-leverage margin, as a share of notional. Never negative. */
export function scenarioGaps(
  basePx: Px,
  table: TickTableId,
  rounding: Rounding,
): Scenarios<Fraction> {
  const margin = fullLeverageMargin(basePx, table, rounding)
  return mapScenarios(scenarioMoves(basePx, table, rounding), (move, direction) =>
    Fr.max(Fr.sub(move, margin[direction]), Fr.zero),
  )
}

/** Initial margin of a stock in basis points: the daily limit over the base, rounded up. */
export function initialMarginBps(basePx: Px): bigint {
  return divCeil(BPS * dailyLimit(basePx), basePx)
}

/**
 * The most notional, in USD, that one side of one symbol may carry at full leverage so that
 * the single-symbol scenario costs no more than the budget. Long and short get the same cap:
 * the smaller of the two, which is the short side.
 */
export function capPerSideUsd(
  basePx: Px,
  table: TickTableId,
  rounding: Rounding,
  budgetUsd: bigint,
): Fraction {
  const gaps = scenarioGaps(basePx, table, rounding).single
  return Fr.div(fraction(budgetUsd), Fr.max(gaps.up, gaps.down))
}

/** How many whole board lots fit under a cap, at a fixed conversion rate. */
export function boardLots(capUsd: Fraction, basePx: Px, jpyPerUsd: bigint, lotSize = 100n): bigint {
  return Fr.floor(
    Fr.div(Fr.mul(capUsd, fraction(jpyPerUsd * PX_PER_YEN)), fraction(lotSize * basePx)),
  )
}

/**
 * The single-symbol scenario move in basis points, from tick-rounded prices and rounded up.
 * This is the integer form the contracts use; `LimitTable.sol` computes the same numbers.
 */
export function singleSymbolMoveBps(basePx: Px, table: TickTableId): ByDirection<bigint> {
  const prices = scenarioPrices(basePx, table, 'tick').single
  return {
    up: divCeil((prices.up - basePx) * BPS, basePx),
    down: divCeil((basePx - prices.down) * BPS, basePx),
  }
}

export type PositionSide = 'long' | 'short'

/** The direction of the price move that hurts a position. */
export function adverseDirection(side: PositionSide): Direction {
  return side === 'long' ? 'down' : 'up'
}

/**
 * Required margin per unit, in price units: the larger of notional times the initial margin
 * rate (rounded up) and the distance from the entry to the far end of the band.
 * @throws {RangeError} if the entry is outside the band.
 */
export function requiredMarginPerUnitPx(
  entryPx: Px,
  side: PositionSide,
  dayBand: Band,
  imBps: bigint,
): Px {
  if (entryPx < dayBand.lowPx || entryPx > dayBand.highPx) {
    throw new RangeError('the entry price is outside the band')
  }
  const distancePx = side === 'long' ? entryPx - dayBand.lowPx : dayBand.highPx - entryPx
  return maxOf(divCeil(entryPx * imBps, BPS), distancePx)
}

/** The price at which a position's margin is used up. */
export function bankruptcyPx(entryPx: Px, side: PositionSide, marginPerUnitPx: Px): Px {
  return side === 'long' ? entryPx - marginPerUnitPx : entryPx + marginPerUnitPx
}
