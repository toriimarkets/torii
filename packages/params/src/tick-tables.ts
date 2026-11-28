import { OutOfTableError } from './limit-table.ts'
import { divCeil, divFloor } from './math.ts'
import { yen, type Px } from './units.ts'

/**
 * The exchange has two tick size tables for stocks: a narrower one for the constituents
 * of its large-cap index (TOPIX 500) and a standard one for other issues.
 */
export type TickTableId = 'narrow' | 'standard'

/** One row of a tick table: prices up to and including `upToYen`. `null` means no upper bound. */
export interface TickTier {
  readonly upToYen: number | null
  readonly tickYen: string
}

export interface TickTableSet {
  /** A day on which these tables were in force (the day they were read from the exchange's rules). */
  readonly inForceOn: string
  /** The day from which the exchange has said other tables apply, if it has. */
  readonly replacedOn: string | null
  readonly tables: Readonly<Record<TickTableId, readonly TickTier[]>>
}

/**
 * Tick size tables by date. Unlike the daily limit table, a row here includes its upper
 * bound: a price of exactly 3,000 yen still has the tick of the row "up to 3,000".
 *
 * From 2027-03-01 the exchange assigns ticks by a stock's liquidity instead of index
 * membership, with revised tables. Add that set here when it is published in full.
 */
export const TICK_TABLE_SETS: readonly TickTableSet[] = [
  {
    inForceOn: '2026-11-14',
    replacedOn: '2027-03-01',
    tables: {
      narrow: [
        { upToYen: 1_000, tickYen: '0.1' },
        { upToYen: 3_000, tickYen: '0.5' },
        { upToYen: 10_000, tickYen: '1' },
        { upToYen: 30_000, tickYen: '5' },
        { upToYen: 100_000, tickYen: '10' },
        { upToYen: 300_000, tickYen: '50' },
        { upToYen: 1_000_000, tickYen: '100' },
        { upToYen: 3_000_000, tickYen: '500' },
        { upToYen: 10_000_000, tickYen: '1000' },
        { upToYen: 30_000_000, tickYen: '5000' },
        { upToYen: null, tickYen: '10000' },
      ],
      standard: [
        { upToYen: 3_000, tickYen: '1' },
        { upToYen: 5_000, tickYen: '5' },
        { upToYen: 30_000, tickYen: '10' },
        { upToYen: 50_000, tickYen: '50' },
        { upToYen: 300_000, tickYen: '100' },
        { upToYen: 500_000, tickYen: '500' },
        { upToYen: 3_000_000, tickYen: '1000' },
        { upToYen: 5_000_000, tickYen: '5000' },
        { upToYen: 30_000_000, tickYen: '10000' },
        { upToYen: 50_000_000, tickYen: '50000' },
        { upToYen: null, tickYen: '100000' },
      ],
    },
  },
]

/**
 * The tick tables in force on a calendar day (`YYYY-MM-DD`).
 * @throws {RangeError} if no transcribed set covers that day.
 */
export function tickTableSetOn(isoDate: string): TickTableSet {
  const set = TICK_TABLE_SETS.find(
    (candidate) =>
      isoDate >= candidate.inForceOn &&
      (candidate.replacedOn === null || isoDate < candidate.replacedOn),
  )
  if (!set) throw new RangeError(`no tick tables are transcribed for ${isoDate}`)
  return set
}

function compile(set: TickTableSet): Record<TickTableId, { upToPx: Px | null; tickPx: Px }[]> {
  const rows = (tiers: readonly TickTier[]) =>
    tiers.map((tier) => ({
      upToPx: tier.upToYen === null ? null : yen(tier.upToYen),
      tickPx: yen(tier.tickYen),
    }))
  return { narrow: rows(set.tables.narrow), standard: rows(set.tables.standard) }
}

const CURRENT = compile(tickTableSetOn('2026-11-14'))

/**
 * The tick size at a price: the step between two prices an order may carry.
 * @throws {OutOfTableError} if the price is not positive.
 */
export function tickSize(pricePx: Px, table: TickTableId): Px {
  if (pricePx > 0n) {
    for (const tier of CURRENT[table]) {
      if (tier.upToPx === null || pricePx <= tier.upToPx) return tier.tickPx
    }
  }
  throw new OutOfTableError(`no tick size for a price of ${pricePx} (JPY x 1e4)`)
}

/** Whether a price is one an order may carry. */
export function isOnTick(pricePx: Px, table: TickTableId): boolean {
  return pricePx % tickSize(pricePx, table) === 0n
}

/** The nearest price on the grid at or above `pricePx`. */
export function ceilToTick(pricePx: Px, table: TickTableId): Px {
  const tick = tickSize(pricePx, table)
  return divCeil(pricePx, tick) * tick
}

/** The nearest price on the grid at or below `pricePx`. */
export function floorToTick(pricePx: Px, table: TickTableId): Px {
  const tick = tickSize(pricePx, table)
  return divFloor(pricePx, tick) * tick
}
