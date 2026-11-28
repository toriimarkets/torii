import type { Px } from '@desk/params'

/**
 * The reference price: what a symbol is worth right now, from several sources.
 *
 * It is used for marking, for the checks before a forced reduction and for filtering bad
 * prices. It is never a price anyone trades at.
 *
 * The rule, in this order:
 *   1. A source that is further from the median of all sources than a threshold is dropped
 *      for this tick, and counted.
 *   2. Of the rest, the ten with the best quality score are taken.
 *   3. With ten: sort them, drop the two highest and the two lowest, average the six in the
 *      middle. With seven to nine: drop one and one, average the rest. With three to six:
 *      the median. With fewer than three there is no reference price, unless the symbol is
 *      configured to accept fewer.
 */

export interface SourceQuote {
  readonly sourceId: string
  readonly sourceClass: string
  readonly midPx: Px
  /** From 0 to 1. Higher is better. */
  readonly quality: number
}

export interface ReferenceConfig {
  /** A source this far from the median is dropped for the tick, in basis points. */
  readonly deviationBps: bigint
  /** Fewer sources than this, and there is no reference price. */
  readonly minSources: number
}

export interface Reference {
  /** Null if there are too few sources. */
  readonly px: Px | null
  /** The sources that entered the price, best quality first. */
  readonly adopted: readonly string[]
  /** The sources dropped for being too far from the median. */
  readonly outliers: readonly string[]
  /** How many kinds of source are among the adopted. */
  readonly classes: number
}

const MAX_SOURCES = 10

function median(sorted: readonly Px[]): Px {
  const middle = Math.floor(sorted.length / 2)
  const upper = sorted[middle] ?? 0n
  if (sorted.length % 2 === 1) return upper
  return ((sorted[middle - 1] ?? 0n) + upper) / 2n
}

const ascending = (a: Px, b: Px): number => (a < b ? -1 : a > b ? 1 : 0)

export function referencePrice(quotes: readonly SourceQuote[], config: ReferenceConfig): Reference {
  if (quotes.length === 0) return { px: null, adopted: [], outliers: [], classes: 0 }
  const middle = median(quotes.map((quote) => quote.midPx).sort(ascending))
  const tolerance = (middle * config.deviationBps) / 10_000n
  const near = quotes.filter((quote) => {
    const distance = quote.midPx > middle ? quote.midPx - middle : middle - quote.midPx
    return distance <= tolerance
  })
  const outliers = quotes.filter((quote) => !near.includes(quote)).map((quote) => quote.sourceId)

  // Best quality first. Ties go by name, so that the choice does not depend on arrival order.
  const adopted = [...near]
    .sort((a, b) => b.quality - a.quality || (a.sourceId < b.sourceId ? -1 : 1))
    .slice(0, MAX_SOURCES)
  const classes = new Set(adopted.map((quote) => quote.sourceClass)).size
  const names = adopted.map((quote) => quote.sourceId)
  if (adopted.length < Math.max(1, config.minSources)) {
    return { px: null, adopted: names, outliers, classes }
  }

  const sorted = adopted.map((quote) => quote.midPx).sort(ascending)
  const trim = sorted.length >= MAX_SOURCES ? 2 : sorted.length >= 7 ? 1 : 0
  let px: Px
  if (trim === 0) {
    px = median(sorted)
  } else {
    const kept = sorted.slice(trim, sorted.length - trim)
    px = kept.reduce((sum, value) => sum + value, 0n) / BigInt(kept.length)
  }
  return { px, adopted: names, outliers, classes }
}
