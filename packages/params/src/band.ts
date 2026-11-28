import { dailyLimit, MIN_PRICE_PX } from './limit-table.ts'
import { divCeil, divFloor } from './math.ts'
import { ceilToTick, floorToTick, type TickTableId } from './tick-tables.ts'
import { BPS, type Px } from './units.ts'

/** A side of the daily band: `up` is the upper limit, `down` the lower. */
export type Direction = 'up' | 'down'

/** The prices a stock may trade at during one session day, both ends included. */
export interface Band {
  readonly lowPx: Px
  readonly highPx: Px
}

/** When the exchange expands a limit, that side becomes four times the normal limit. */
export const EXPANDED_LIMIT_MULTIPLE = 4n

/**
 * The upper limit price for a base price.
 *
 * Limit prices sit on the tick grid. When base plus limit falls between two ticks, the
 * exchange's limit price is the next tick up: it does not round toward the base. Two
 * expanded-limit notices show it (base 4,685 plus 2,800 gives 7,490; base 3,775 plus
 * 2,800 gives 6,580, both with a 10 yen tick).
 */
export function upperLimit(basePx: Px, table: TickTableId, multiple = 1n): Px {
  return ceilToTick(basePx + multiple * dailyLimit(basePx), table)
}

/**
 * The lower limit price for a base price. With today's tables it lands on the grid whenever
 * the base is on the grid (a test checks every such base); if it ever did not, it would
 * round down, away from the base. It is never below 1 yen.
 */
export function lowerLimit(basePx: Px, table: TickTableId, multiple = 1n): Px {
  const raw = basePx - multiple * dailyLimit(basePx)
  return raw < MIN_PRICE_PX ? MIN_PRICE_PX : floorToTick(raw, table)
}

/**
 * The daily band of a stock.
 * @param expanded The side whose limit the exchange has expanded to four times, if any.
 */
export function band(basePx: Px, table: TickTableId, expanded?: Direction): Band {
  return {
    lowPx: lowerLimit(basePx, table, expanded === 'down' ? EXPANDED_LIMIT_MULTIPLE : 1n),
    highPx: upperLimit(basePx, table, expanded === 'up' ? EXPANDED_LIMIT_MULTIPLE : 1n),
  }
}

/**
 * A band of plus and minus `bandBps` around a base, for the index and the currency pair.
 * Both ends round away from the base, so the band is never narrower than asked.
 */
export function percentBand(basePx: Px, bandBps: bigint): Band {
  if (basePx <= 0n || bandBps < 0n || bandBps >= BPS) {
    throw new RangeError('a percent band needs a positive base and a width below 100%')
  }
  return {
    lowPx: divFloor(basePx * (BPS - bandBps), BPS),
    highPx: divCeil(basePx * (BPS + bandBps), BPS),
  }
}
