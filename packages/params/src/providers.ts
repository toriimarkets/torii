import type { Instrument } from './instruments.ts'
import { RISK, STARTING_VALUES } from './risk-params.ts'
import { notionalUsd } from './settlement.ts'
import { BPS, type Px } from './units.ts'

/**
 * How much of the desk's hedges may sit with one liquidity provider.
 *
 * The measure is a share of open exposure, per asset class: a provider's part of the gross
 * open hedge notional of the currency pair, of the index, or of all stocks together, in
 * collateral at the mark. A long hedge and a short hedge do not cancel: each is exposure
 * to the provider that holds it.
 */

/** The currency pair, the index, or stocks. */
export type AssetClass = Instrument['kind']

export const ASSET_CLASSES: readonly AssetClass[] = ['fx', 'index', 'stock']

/** What the desk holds at one provider in one symbol. */
export interface HedgeHolding {
  readonly venue: string
  readonly symbolId: number
  /** Units. Positive is long. */
  readonly size: bigint
}

/** The gross open hedge notional of one asset class, and each provider's part of it, in collateral. */
export interface ClassHedges {
  readonly total: bigint
  readonly byVenue: ReadonlyMap<string, bigint>
}

/**
 * The gross open hedge notional of each asset class by provider, at the mark.
 *
 * @param classOf The asset class of a symbol. A symbol it does not know is left out.
 * @param priceOf The mark of a symbol and the rate its notional converts at. A symbol with
 * no price right now is left out: nothing can be hedged in it either.
 */
export function hedgesByClass(
  holdings: readonly HedgeHolding[],
  classOf: (symbolId: number) => AssetClass | undefined,
  priceOf: (symbolId: number) => { readonly markPx: Px; readonly fxPx: Px } | null,
): Record<AssetClass, ClassHedges> {
  const classes = {
    fx: { total: 0n, byVenue: new Map<string, bigint>() },
    index: { total: 0n, byVenue: new Map<string, bigint>() },
    stock: { total: 0n, byVenue: new Map<string, bigint>() },
  }
  for (const holding of holdings) {
    if (holding.size === 0n) continue
    const assetClass = classOf(holding.symbolId)
    const price = priceOf(holding.symbolId)
    if (!assetClass || !price) continue
    const size = holding.size > 0n ? holding.size : -holding.size
    const notional = notionalUsd(size, price.markPx, price.fxPx)
    const hedges = classes[assetClass]
    hedges.total += notional
    hedges.byVenue.set(holding.venue, (hedges.byVenue.get(holding.venue) ?? 0n) + notional)
  }
  return classes
}

/** A part of a total in basis points, rounded down. Zero of nothing is zero. */
export function shareOfBps(part: bigint, total: bigint): bigint {
  return total <= 0n ? 0n : (part * BPS) / total
}

/**
 * How much more of an asset class's hedges one liquidity provider may take: its room, in collateral at
 * the mark, before a hedge that would add to what it holds there.
 *
 * The measure is a provider's part of the gross open hedge notional of the class (the currency pair, the
 * index, all stocks together). The rule is on what the provider holds once its own leg of a hedge has
 * landed, judged against the class with that leg in it: the legs of one hedge go to several providers,
 * and each lands or fails by itself, so a provider's leg is judged as if it were the only one that lands.
 * Judged against the class with the whole hedge in it, a provider just under half could be given half of
 * a large hedge and hold nearly all of the class when the other legs failed.
 *
 * It holds in a class of any size. A class that holds little cannot be split by a share of its own size:
 * any leg in an empty class is all of it. So a provider may always hold up to the floor, and beyond the
 * floor no more than `RISK.lpMaxShareOfHedgesBps` of the class. The leg it may take is the larger of the
 * two rooms:
 *
 *   floor - part                                  and   (share x total - part) / (1 - share)
 *
 * where `part` and `total` are what the provider and the class hold before the hedge. The second solves
 * (part + leg) / (total + leg) <= share for the leg. With a share of half it is total - 2 x part.
 *
 * It holds only in a class that enough providers can hedge (`STARTING_VALUES.lpShareMinProviders`): with
 * two, half each is the only split that keeps both inside it, and stocks are hedged by two providers of
 * different kinds, where half the board lots at the wider price would cost clients and move exposure to the
 * weaker of the two. There the margin a provider lets the desk use and the stock it has to lend bind.
 *
 * Rounded down: what a provider may take is a cap.
 *
 * @param part The provider's part of the class's gross open hedge notional, in collateral.
 * @param total The class's gross open hedge notional, in collateral.
 * @param providers How many providers hedges of the class can be sent to.
 * @param floor What a provider may hold of a class whatever its share, in collateral.
 * @returns Null where the rule is not in force for the class. Otherwise the room, zero or more: a provider
 * with none takes no hedge that adds to what it holds.
 */
export function shareRoom(
  part: bigint,
  total: bigint,
  providers: number,
  floor: bigint,
): bigint | null {
  const share = RISK.lpMaxShareOfHedgesBps
  if (providers < STARTING_VALUES.lpShareMinProviders) return null
  const byFloor = floor - part
  const byShare = share * total - BPS * part
  // A provider at its share or above it has no room by the share.
  const room = byShare > 0n ? byShare / (BPS - share) : 0n
  const most = room > byFloor ? room : byFloor
  return most > 0n ? most : 0n
}
