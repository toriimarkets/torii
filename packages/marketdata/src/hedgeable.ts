import { divCeil, divFloor, type Px } from '@desk/params'
import type { PriceSource, SourceBook } from './feed.ts'

/**
 * The hedgeable price: what it would cost the desk to cover a trade right now.
 *
 * Every source that can actually be traded goes into one book. Sweeping that book for a
 * size gives the cost of hedging that size, commission included. A client quote is never
 * better than that cost.
 */

export type HedgeSide = 'buy' | 'sell'

/** One level of one source in the merged book. */
export interface HedgeLevel {
  readonly sourceId: string
  readonly px: Px
  readonly size: bigint
  readonly lotSize: bigint
  readonly commissionBps: bigint
}

/** What to send to one source: fill at once at this price or better, cancel the rest. */
export interface HedgeLeg {
  readonly sourceId: string
  readonly size: bigint
  /** The worst price of the levels this leg takes. */
  readonly limitPx: Px
}

export interface Sweep {
  /** How much of the size the book can cover. */
  readonly size: bigint
  /** Price times size over what was taken, without commission. */
  readonly notionalPx: bigint
  /** The commission on it. */
  readonly commissionPx: bigint
  readonly legs: readonly HedgeLeg[]
}

/**
 * The merged book for one side of a hedge: the levels the desk would take, cheapest first.
 * To hedge a client's buy the desk buys, so it takes asks. Commission makes a level dearer.
 */
export function hedgeLevels(
  side: HedgeSide,
  books: readonly { readonly source: PriceSource; readonly book: SourceBook }[],
): HedgeLevel[] {
  const levels: HedgeLevel[] = []
  for (const { source, book } of books) {
    if (!source.tradable) continue
    for (const level of side === 'buy' ? book.asks : book.bids) {
      if (level.size <= 0n) continue
      levels.push({
        sourceId: source.id,
        px: level.px,
        size: level.size,
        lotSize: source.lotSize,
        commissionBps: source.commissionBps,
      })
    }
  }
  // What a unit costs with commission, across sources. Ties go to the lower commission, then by name.
  const cost = (level: HedgeLevel): bigint =>
    side === 'buy'
      ? level.px * (10_000n + level.commissionBps)
      : level.px * (10_000n - level.commissionBps)
  return levels.sort((a, b) => {
    const [first, second] = side === 'buy' ? [cost(a), cost(b)] : [cost(b), cost(a)]
    if (first !== second) return first < second ? -1 : 1
    if (a.commissionBps !== b.commissionBps) return a.commissionBps < b.commissionBps ? -1 : 1
    return a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0
  })
}

/**
 * Takes `size` from the levels, cheapest first, in whole lots of each source.
 * What cannot be covered is left out: compare `size` of the result with what was asked.
 */
export function sweep(levels: readonly HedgeLevel[], size: bigint): Sweep {
  let left = size
  let notionalPx = 0n
  let commissionPx = 0n
  const legs = new Map<string, { size: bigint; limitPx: Px }>()
  for (const level of levels) {
    if (left <= 0n) break
    const offered = level.size - (level.size % level.lotSize)
    const wanted = left - (left % level.lotSize)
    const take = offered < wanted ? offered : wanted
    if (take <= 0n) continue
    const leg = legs.get(level.sourceId)
    // Levels of one source come best first, so the last one taken is the worst.
    legs.set(level.sourceId, { size: (leg?.size ?? 0n) + take, limitPx: level.px })
    notionalPx += level.px * take
    commissionPx += divCeil(level.px * take * level.commissionBps, 10_000n)
    left -= take
  }
  return {
    size: size - left,
    notionalPx,
    commissionPx,
    legs: [...legs].map(([sourceId, leg]) => ({ sourceId, ...leg })),
  }
}

/**
 * What one unit costs the desk when it hedges this sweep, commission included, rounded
 * against the desk: up for a buy, down for a sell.
 * @throws {RangeError} if the sweep covered nothing.
 */
export function unitCost(side: HedgeSide, swept: Sweep): Px {
  if (swept.size <= 0n) throw new RangeError('nothing was covered')
  return side === 'buy'
    ? divCeil(swept.notionalPx + swept.commissionPx, swept.size)
    : divFloor(swept.notionalPx - swept.commissionPx, swept.size)
}
