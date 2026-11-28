import { yen, type Px } from './units.ts'

/**
 * One row of the daily price limit table: bases from `fromYen` up to, but not including,
 * `belowYen`. The last row has no upper end: `belowYen` is null.
 */
export interface LimitTier {
  readonly fromYen: number
  readonly belowYen: number | null
  readonly limitYen: number
}

/**
 * Daily price limits of the Tokyo Stock Exchange by base price, as the exchange publishes
 * them: the whole table, to its last row. The rows up to 150,000 yen were read on
 * 2026-11-14 and the rows above on 2026-11-17, from the exchange's page "Daily Price Limits"
 * (trading rules of domestic stocks), which gave 16 November 2026 as its last update.
 *
 * The table once stopped at 150,000 yen here. A stock whose close reached 100,000 yen could
 * then not be rolled into the next day, because its scenario needs the limits of two rows
 * further up.
 */
export const DAILY_LIMIT_TIERS: readonly LimitTier[] = [
  { fromYen: 0, belowYen: 100, limitYen: 30 },
  { fromYen: 100, belowYen: 200, limitYen: 50 },
  { fromYen: 200, belowYen: 500, limitYen: 80 },
  { fromYen: 500, belowYen: 700, limitYen: 100 },
  { fromYen: 700, belowYen: 1_000, limitYen: 150 },
  { fromYen: 1_000, belowYen: 1_500, limitYen: 300 },
  { fromYen: 1_500, belowYen: 2_000, limitYen: 400 },
  { fromYen: 2_000, belowYen: 3_000, limitYen: 500 },
  { fromYen: 3_000, belowYen: 5_000, limitYen: 700 },
  { fromYen: 5_000, belowYen: 7_000, limitYen: 1_000 },
  { fromYen: 7_000, belowYen: 10_000, limitYen: 1_500 },
  { fromYen: 10_000, belowYen: 15_000, limitYen: 3_000 },
  { fromYen: 15_000, belowYen: 20_000, limitYen: 4_000 },
  { fromYen: 20_000, belowYen: 30_000, limitYen: 5_000 },
  { fromYen: 30_000, belowYen: 50_000, limitYen: 7_000 },
  { fromYen: 50_000, belowYen: 70_000, limitYen: 10_000 },
  { fromYen: 70_000, belowYen: 100_000, limitYen: 15_000 },
  { fromYen: 100_000, belowYen: 150_000, limitYen: 30_000 },
  { fromYen: 150_000, belowYen: 200_000, limitYen: 40_000 },
  { fromYen: 200_000, belowYen: 300_000, limitYen: 50_000 },
  { fromYen: 300_000, belowYen: 500_000, limitYen: 70_000 },
  { fromYen: 500_000, belowYen: 700_000, limitYen: 100_000 },
  { fromYen: 700_000, belowYen: 1_000_000, limitYen: 150_000 },
  { fromYen: 1_000_000, belowYen: 1_500_000, limitYen: 300_000 },
  { fromYen: 1_500_000, belowYen: 2_000_000, limitYen: 400_000 },
  { fromYen: 2_000_000, belowYen: 3_000_000, limitYen: 500_000 },
  { fromYen: 3_000_000, belowYen: 5_000_000, limitYen: 700_000 },
  { fromYen: 5_000_000, belowYen: 7_000_000, limitYen: 1_000_000 },
  { fromYen: 7_000_000, belowYen: 10_000_000, limitYen: 1_500_000 },
  { fromYen: 10_000_000, belowYen: 15_000_000, limitYen: 3_000_000 },
  { fromYen: 15_000_000, belowYen: 20_000_000, limitYen: 4_000_000 },
  { fromYen: 20_000_000, belowYen: 30_000_000, limitYen: 5_000_000 },
  { fromYen: 30_000_000, belowYen: 50_000_000, limitYen: 7_000_000 },
  { fromYen: 50_000_000, belowYen: null, limitYen: 10_000_000 },
]

/** The lowest price the table accepts: one yen, which is also the floor of every lower limit. */
export const MIN_PRICE_PX = yen(1)

const TIERS_PX = DAILY_LIMIT_TIERS.map((tier) => ({
  belowPx: tier.belowYen === null ? null : yen(tier.belowYen),
  limitPx: yen(tier.limitYen),
}))

/** A price that the limit table or a tick table does not cover. */
export class OutOfTableError extends RangeError {
  override readonly name = 'OutOfTableError'
}

/**
 * The price at which the daily limit steps up next above a price: the lower end of the next
 * row of the table. Null in the last row.
 */
export function nextLimitStepPx(px: Px): Px | null {
  for (const tier of TIERS_PX) {
    if (tier.belowPx === null) return null
    if (px < tier.belowPx) return tier.belowPx
  }
  return null
}

/**
 * The daily price limit for a base price: how far the price may move from the base in one day.
 * @throws {OutOfTableError} if the price is under 1 yen. The table has no upper end.
 */
export function dailyLimit(basePx: Px): Px {
  if (basePx >= MIN_PRICE_PX) {
    for (const tier of TIERS_PX) {
      if (tier.belowPx === null || basePx < tier.belowPx) return tier.limitPx
    }
  }
  throw new OutOfTableError(`no daily limit for a price of ${basePx} (JPY x 1e4)`)
}
