/**
 * The count of a side, as the settlement contract makes it.
 *
 * A side's use of its budget is counted against the scenario it will meet. For a stock that
 * is position by position, against two prices: the price where the side loses in the
 * single-symbol scenario, and the price where it loses in the disaster scenario. For the
 * index and the currency pair it is a straight line in the side's weight.
 *
 * `BookOps` and `DeskLimits` hold the same rules. A service that signs a fill works them
 * out here first, so that it signs nothing the contract will refuse.
 */
import { divCeil, maxOf, minOf } from './math.ts'
import { scenarioPrices, type PositionSide } from './scenarios.ts'
import {
  notionalUsd,
  pairLongScenarioBps,
  rateUsageUsd,
  stockCountUsd,
  toUsdUp,
  USD_UNITS,
} from './settlement.ts'
import { ceilToTick, type TickTableId } from './tick-tables.ts'
import { BPS, type Px } from './units.ts'

/** The two prices a stock position on one side is counted against. */
export interface CountPrices {
  /** Where the side loses in the single-symbol scenario. */
  readonly singlePx: Px
  /** Where it loses in the disaster scenario. */
  readonly disasterPx: Px
}

/**
 * The prices of a stock's two scenarios on one side, if both started from `basePx`: what
 * the limits contract answers to `scenarioFrom`.
 *
 * In the single-symbol scenario long and short share one move, the larger of the two in
 * yen. The exchange's limits step with the price, so these are not the prices of another
 * base moved by the distance between the two bases.
 */
export function scenarioFrom(basePx: Px, table: TickTableId, side: PositionSide): CountPrices {
  const prices = scenarioPrices(basePx, table, 'tick')
  const move = maxOf(prices.single.up - basePx, basePx - prices.single.down)
  if (side === 'long') {
    return { singlePx: maxOf(basePx - move, 0n), disasterPx: prices.disaster.down }
  }
  return { singlePx: basePx + move, disasterPx: prices.disaster.up }
}

/** How far `a` lies above `b`, and nothing if it does not. */
const beyond = (a: bigint, b: bigint): bigint => (a > b ? a - b : 0n)

/**
 * What a fill of a stock is counted against: for its side, the worse of the prices the side
 * was last counted against and the prices of the scenario that starts from the fill's own
 * price.
 *
 * @returns The prices, and how much worse the fill's own scenario is than the count's, in
 * price units: the larger of the two scenarios' distances. The contract opens nothing where
 * that is more than a quarter of the daily limit, before the side is counted from the price
 * of the moment.
 */
export function countedAgainst(
  side: PositionSide,
  counted: CountPrices,
  own: CountPrices,
): { readonly against: CountPrices; readonly behindPx: bigint } {
  const behind =
    side === 'long'
      ? beyond(counted.singlePx, own.singlePx)
      : beyond(own.singlePx, counted.singlePx)
  const behindToo =
    side === 'long'
      ? beyond(counted.disasterPx, own.disasterPx)
      : beyond(own.disasterPx, counted.disasterPx)
  return {
    against: {
      singlePx: behind === 0n ? counted.singlePx : own.singlePx,
      disasterPx: behindToo === 0n ? counted.disasterPx : own.disasterPx,
    },
    behindPx: maxOf(behind, behindToo),
  }
}

/** The unit in which the contract writes down how far beyond its side's prices a position was counted: a hundredth of a yen. */
export const BEYOND_UNIT_PX = 100n

/** Prices moved a distance further in the direction a side loses: down for a long, floored at zero, up for a short. */
export function beyondPrices(
  side: PositionSide,
  prices: CountPrices,
  singlePx: bigint,
  disasterPx: bigint,
): CountPrices {
  if (side === 'long') {
    return {
      singlePx: maxOf(prices.singlePx - singlePx, 0n),
      disasterPx: maxOf(prices.disasterPx - disasterPx, 0n),
    }
  }
  return { singlePx: prices.singlePx + singlePx, disasterPx: prices.disasterPx + disasterPx }
}

/** The worse of two pairs of prices for a side, each scenario by itself: the lower for a long, the higher for a short. */
export function worsePrices(side: PositionSide, a: CountPrices, b: CountPrices): CountPrices {
  return side === 'long'
    ? { singlePx: minOf(a.singlePx, b.singlePx), disasterPx: minOf(a.disasterPx, b.disasterPx) }
    : { singlePx: maxOf(a.singlePx, b.singlePx), disasterPx: maxOf(a.disasterPx, b.disasterPx) }
}

/** What the contract keeps of a stock position's last count. */
export interface CountedPosition {
  readonly countNumber: number | bigint
  readonly countedBeyond: boolean
  /** How far beyond its side's prices it was counted, in hundredths of a yen, rounded up. */
  readonly singleBeyond: number | bigint
  readonly disasterBeyond: number | bigint
}

/**
 * The prices a stock position on a side is counted against in the count of the moment: its side's, or the
 * worse ones it was counted against already. A fill counted against the scenario from its own price stays
 * counted so until its side's own scenario prices change, whatever else counts it again: margin added, a
 * part closed, interest, or a count that a fall of the pair's rate starts (`BookOps.againstOf`).
 *
 * @param since The number of the count from which the side's own scenario prices are what they are: the
 * terms' `ownSinceLong` or `ownSinceShort`, which a count of the pair's rate leaves as they were.
 */
export function carriedPrices(
  side: PositionSide,
  counted: CountPrices,
  position: CountedPosition,
  since: number | bigint,
): CountPrices {
  const number = BigInt(position.countNumber)
  if (!position.countedBeyond || number === 0n || number < BigInt(since)) return counted
  return beyondPrices(
    side,
    counted,
    BigInt(position.singleBeyond) * BEYOND_UNIT_PX,
    BigInt(position.disasterBeyond) * BEYOND_UNIT_PX,
  )
}

/** The lowest prices of a long's scenarios inside a band, as last worked out, by tick table and band. */
const LOWEST_IN_BAND = new Map<string, CountPrices>()
/** How many bands are kept: one a day for each stock, and some to spare. */
const LOWEST_KEPT = 64

/**
 * The lowest prices of a long's two scenarios that a base anywhere inside a band gives: on the tick grid or
 * between two of its prices, where a mark of the moment can lie, a mid of a bid and an ask.
 *
 * In the single-symbol scenario long and short share one move, the larger of the two in yen, which is the
 * upward one, and it steps up where the exchange's limits step on the way up. Just above such a step a
 * long's scenario price is lower than just below it, so where a step lies inside the band its lower end is
 * not the lowest: from 3,600 in a band of 3,418 to 4,818 the price is 700, and from the lower end 968.
 * Between two prices of the grid the path's limits do not step, and a long's scenario prices only rise with
 * the base, so they are lowest one unit of price above the lower of the two. Every price of the grid is
 * looked at, and the unit above each: that is the lowest of all, as the contracts work it out
 * (`LimitTable.singleSymbolMove`, `DeskLimits._scenariosFrom`).
 */
export function lowestLongScenario(
  band: { readonly lowPx: Px; readonly highPx: Px },
  table: TickTableId,
): CountPrices {
  const key = `${table}:${band.lowPx}:${band.highPx}`
  const kept = LOWEST_IN_BAND.get(key)
  if (kept) return kept
  let lowest = scenarioFrom(band.lowPx, table, 'long')
  for (let px = band.lowPx; px <= band.highPx; px = ceilToTick(px + 1n, table)) {
    for (const base of px < band.highPx ? [px, px + 1n] : [px]) {
      const here = scenarioFrom(base, table, 'long')
      lowest = worsePrices('long', lowest, here)
    }
  }
  if (LOWEST_IN_BAND.size >= LOWEST_KEPT) {
    const oldest = LOWEST_IN_BAND.keys().next().value
    if (oldest !== undefined) LOWEST_IN_BAND.delete(oldest)
  }
  LOWEST_IN_BAND.set(key, lowest)
  return lowest
}

/**
 * Where a new stock position is held to one account's share of its side's budget, by the risk kernel and
 * the open API: a short against the scenario from the upper end of the day's band, a long against the
 * lowest scenario prices that a base anywhere inside the band gives (`lowestLongScenario`), or either
 * against the prices it is counted against if those are worse. Within a day the base steps inside the
 * band, so these are the worst any count of that day can meet, a step of the exchange's limits included.
 *
 * The contract holds a long against the scenario from the band's lower end
 * (`DeskFills._requireShareFarOut`), which is not the lowest where a step of the limits lies inside the
 * band. Here a long is held to the lowest, so the kernel signs no long that the contract would let past one
 * account's share at a step of the day. For a short the upper end is the worst, and the two agree.
 */
export function shareFarOutPrices(
  side: PositionSide,
  band: { readonly lowPx: Px; readonly highPx: Px },
  table: TickTableId,
  against: CountPrices,
): CountPrices {
  return worsePrices(
    side,
    side === 'long' ? lowestLongScenario(band, table) : scenarioFrom(band.highPx, table, side),
    against,
  )
}

/**
 * What a stock position uses of its side's budget and of its side's second cap: its loss
 * from the entry price to the price where it loses, with the cost of closing there, beyond
 * its margin. Once against the single-symbol scenario and once against the disaster
 * scenario.
 *
 * @param fxCountPx The rate a loss in yen is counted at.
 */
export function stockFiguresUsd(
  side: PositionSide,
  size: bigint,
  entryPx: Px,
  margin: bigint,
  against: CountPrices,
  fxCountPx: Px,
  closingBps: bigint,
): { readonly first: bigint; readonly second: bigint } {
  const at = (pricePx: Px): bigint =>
    stockCountUsd(
      side,
      size,
      entryPx,
      margin,
      { lowPx: pricePx, highPx: pricePx },
      pricePx,
      fxCountPx,
      closingBps,
    )
  return { first: at(against.singlePx), second: at(against.disasterPx) }
}

/**
 * What a position of the index or the currency pair adds to its side: its units. For a long
 * in the currency pair: its yen, the units times the entry price.
 *
 * A long in the pair holds dollars and owes yen, and the yen it owes do not change with the
 * rate. What they are worth in dollars does: after a fall it is more than the dollars the
 * position was opened for, and that is what a further fall is paid on.
 */
export function sideWeight(pairLong: boolean, size: bigint, entryPx: Px): bigint {
  return pairLong ? size * entryPx : size
}

/** What the limits contract keeps for the count of a side of the index or the currency pair. */
export interface RateCount {
  readonly isPair: boolean
  /** The price the index's notional is taken at. */
  readonly countBasePx: Px
  /** The rate a loss in yen is counted at. */
  readonly fxCountPx: Px
  readonly scenarioBps: bigint
  readonly closingBps: bigint
  readonly maintenanceBps: bigint
}

/**
 * What a side of the index or the currency pair uses of its budget: its notional times the
 * scenario move and the allowance for closing, less the maintenance rate, whatever margin
 * is posted. A straight line in the side's weight.
 *
 * A long in the currency pair is counted on what its yen are worth at the rate the limits
 * contract keeps, at the scenario rate `s / (1 - s)`: its loss is paid in dollars at the
 * rate after the fall. Maintenance is measured on the same worth, and with that the count
 * is exact: a long that may not be reduced costs no more than this when the rate falls by
 * the scenario move.
 */
export function sideUsageByRateUsd(side: PositionSide, weight: bigint, count: RateCount): bigint {
  if (weight === 0n) return 0n
  const rate = count.scenarioBps + count.closingBps
  if (!count.isPair) {
    return rateUsageUsd(
      notionalUsd(weight, count.countBasePx, count.fxCountPx),
      rate,
      count.maintenanceBps,
    )
  }
  if (side === 'short') return rateUsageUsd(weight * USD_UNITS, rate, count.maintenanceBps)
  return rateUsageUsd(
    toUsdUp(weight, count.fxCountPx),
    pairLongScenarioBps(count.scenarioBps) + count.closingBps,
    count.maintenanceBps,
  )
}

/**
 * What maintenance is measured on: what a position is worth at a price. For a long in the
 * currency pair that is what the yen it owes are worth, its units at its entry price, at
 * this rate.
 */
export function maintenanceWorthUsd(
  pairLong: boolean,
  size: bigint,
  entryPx: Px,
  pricePx: Px,
  fxPx: Px,
): bigint {
  return pairLong ? notionalUsd(size, entryPx, pricePx) : notionalUsd(size, pricePx, fxPx)
}

/**
 * By how much a side stands over a cap, in basis points of what it uses, rounded up. That
 * is the share of its size each of its positions may be reduced by for the budget. Nothing
 * if the side stands inside the cap.
 */
export function overBps(used: bigint, cap: bigint): bigint {
  return used > cap ? divCeil((used - cap) * BPS, used) : 0n
}

/**
 * The most a position may be reduced by for the budget, as the contract holds it: the share by
 * which its side stood over, of its size, rounded up to a whole unit.
 */
export function budgetShareUnits(size: bigint, giveUpBps: bigint): bigint {
  return divCeil(size * giveUpBps, BPS)
}

/**
 * What a position still has to give up for the budget, in units of its size now.
 *
 * When a side is found over, each position owes the same share of what it was counted for. A
 * position's owner may give that up without the desk: by adding margin, which lowers what a
 * stock position uses one for one, or by reducing. What was given up so is taken off what is
 * owed, and the desk reduces for the rest only. A reduction lowers what a position uses in
 * proportion to its size, since margin is released in proportion.
 *
 * @param counted What the position was counted for when its side was found over: a stock's
 * use of the cap that is over, the size of a position in the index or the currency pair.
 * @param now The same figure now.
 * @param giveUpBps The share by which the side stood over.
 */
export function budgetCutUnits(
  sizeNow: bigint,
  counted: bigint,
  now: bigint,
  giveUpBps: bigint,
): bigint {
  if (sizeNow <= 0n || now <= 0n || counted <= 0n) return 0n
  const owed = divCeil(counted * giveUpBps, BPS) - (counted - now)
  if (owed <= 0n) return 0n
  const units = owed >= now ? sizeNow : divCeil(sizeNow * owed, now)
  return minOf(units, budgetShareUnits(sizeNow, giveUpBps))
}
