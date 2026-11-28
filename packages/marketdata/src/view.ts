import type { Px } from '@desk/params'
import type { Scheduler } from '@desk/runtime'
import { midOf, type MarketFeed, type PriceSource, type SourceBook } from './feed.ts'
import { referencePrice, type ReferenceConfig, type SourceQuote } from './reference.ts'

export interface ViewConfig {
  readonly reference: ReferenceConfig
  /**
   * Jump confirmation. If the reference price moves more than `jumpBps` within
   * `jumpWindowMs`, the mark is held until a second kind of source has followed.
   */
  readonly jumpBps: bigint
  readonly jumpWindowMs: number
  /** A held mark is let go after this long, whatever the sources say. */
  readonly maxHoldMs: number
}

/** Starting values, by the kind of instrument. */
export const DEFAULT_VIEW: Record<'fx' | 'index' | 'stock', ViewConfig> = {
  fx: {
    reference: { deviationBps: 30n, minSources: 3 },
    jumpBps: 20n,
    jumpWindowMs: 2_000,
    maxHoldMs: 5_000,
  },
  index: {
    reference: { deviationBps: 50n, minSources: 3 },
    jumpBps: 40n,
    jumpWindowMs: 2_000,
    maxHoldMs: 5_000,
  },
  // A stock has the exchange and two providers. Over lunch and at night one provider is all there is.
  stock: {
    reference: { deviationBps: 150n, minSources: 1 },
    jumpBps: 100n,
    jumpWindowMs: 2_000,
    maxHoldMs: 5_000,
  },
}

/** What a symbol is worth right now, and how that was arrived at. */
export interface Mark {
  readonly symbolId: number
  readonly timeMs: number
  /** Null: too few sources. The symbol can then only be closed. */
  readonly px: Px | null
  /** The sources jumped and no second kind has followed yet: this is the price from before. */
  readonly held: boolean
  /** The sources that entered the price. */
  readonly adopted: readonly string[]
  /** Sources dropped this tick for being too far from the others. */
  readonly outliers: readonly string[]
  /** Sources that show nothing. */
  readonly silent: readonly string[]
  /** How many kinds of source are among the adopted. With one, spreads widen and sizes shrink. */
  readonly classes: number
}

interface SourceStats {
  polls: number
  /** Running averages, each from 0 to 1. */
  up: number
  inLine: number
  filled: number
  /** Half its spread, in basis points. */
  halfSpreadBps: number
}

interface Accepted {
  readonly px: Px
  readonly timeMs: number
  /** When a jump was first seen that is still unconfirmed. */
  pendingSinceMs: number | null
}

/** How fast a running average follows what it sees. */
const FOLLOW = 0.05
/**
 * A source's averages take in one look at a symbol per this long, however often the view
 * is asked. A score then says how the source has behaved over time, not how busy the desk was.
 */
const SCORE_EVERY_MS = 1_000

const ascending = (a: Px, b: Px): number => (a < b ? -1 : a > b ? 1 : 0)

/**
 * One party's view of the market: the reference price of each symbol, the health of each
 * source, and the books that can be traded.
 *
 * It keeps a quality score per source from what it has seen: how often the source quotes,
 * how often it is in line with the others, how tight it is and how often it fills. The
 * ten best enter the reference price, so the set rotates by itself.
 */
export class MarketView {
  readonly #feed: MarketFeed
  readonly #scheduler: Scheduler
  readonly #configOf: (symbolId: number) => ViewConfig
  readonly #stats = new Map<string, SourceStats>()
  readonly #accepted = new Map<number, Accepted>()
  /** Per symbol: when its sources' averages last took a look in. */
  readonly #scoredAtMs = new Map<number, number>()

  constructor(feed: MarketFeed, scheduler: Scheduler, configOf: (symbolId: number) => ViewConfig) {
    this.#feed = feed
    this.#scheduler = scheduler
    this.#configOf = configOf
  }

  sourcesFor(symbolId: number): readonly PriceSource[] {
    return this.#feed.sourcesFor(symbolId)
  }

  /** The exchange's official close of a stock for a day that has had its session. */
  officialClose(symbolId: number, day: number): Px | null {
    return this.#feed.officialClose(symbolId, day)
  }

  /** Whether a stock closed locked at its upper or its lower limit on a day that has had its session. */
  closedLocked(symbolId: number, day: number): 'up' | 'down' | null {
    return this.#feed.closedLocked(symbolId, day)
  }

  /** What comes off a stock's base price for a day on which it goes ex-dividend. Zero otherwise. */
  exDividend(symbolId: number, day: number): Px {
    return this.#feed.exDividend(symbolId, day)
  }

  /** A source's quality score, from 0 to 1. A source never seen scores in the middle. */
  qualityOf(sourceId: string): number {
    const stats = this.#stats.get(sourceId)
    if (!stats) return 0.5
    const tight = 1 / (1 + stats.halfSpreadBps / 5)
    return 0.4 * stats.up + 0.25 * stats.inLine + 0.2 * stats.filled + 0.15 * tight
  }

  /** Tells the view whether an order to a source was filled. It enters the source's score. */
  recordFill(sourceId: string, filled: boolean): void {
    const stats = this.#statsOf(sourceId)
    stats.filled += FOLLOW * ((filled ? 1 : 0) - stats.filled)
  }

  /** Reads every source once and returns the mark with the books it rests on. */
  look(symbolId: number): {
    readonly mark: Mark
    readonly books: readonly { source: PriceSource; book: SourceBook }[]
  } {
    const now = this.#scheduler.now()
    const config = this.#configOf(symbolId)
    const quotes: SourceQuote[] = []
    const shown: { source: PriceSource; book: SourceBook; midPx: Px }[] = []
    const silent: string[] = []
    const scoredAt = this.#scoredAtMs.get(symbolId)
    const score = scoredAt === undefined || now - scoredAt >= SCORE_EVERY_MS
    if (score) this.#scoredAtMs.set(symbolId, now)
    for (const source of this.#feed.sourcesFor(symbolId)) {
      const book = this.#feed.bookOf(source.id, symbolId)
      const midPx = book ? midOf(book) : null
      const stats = this.#statsOf(source.id)
      if (score) {
        stats.polls += 1
        stats.up += FOLLOW * ((book && midPx !== null ? 1 : 0) - stats.up)
      }
      if (!book || midPx === null) {
        silent.push(source.id)
        continue
      }
      const bid = book.bids[0]?.px
      const ask = book.asks[0]?.px
      if (score && bid !== undefined && ask !== undefined && midPx > 0n) {
        stats.halfSpreadBps +=
          FOLLOW * (Number(((ask - bid) * 10_000n) / midPx) / 2 - stats.halfSpreadBps)
      }
      shown.push({ source, book, midPx })
      quotes.push({
        sourceId: source.id,
        sourceClass: source.sourceClass,
        midPx,
        quality: this.qualityOf(source.id),
      })
    }

    const reference = referencePrice(quotes, config.reference)
    if (score) {
      for (const quote of quotes) {
        const stats = this.#statsOf(quote.sourceId)
        stats.inLine +=
          FOLLOW * ((reference.outliers.includes(quote.sourceId) ? 0 : 1) - stats.inLine)
      }
    }
    const inLine = shown.filter((entry) => !reference.outliers.includes(entry.source.id))
    // Every source that quotes has a say in whether a jump is real, also one the jump has left behind.
    const { px, held } = this.#confirm(symbolId, reference.px, shown, config, now)
    return {
      mark: {
        symbolId,
        timeMs: now,
        px,
        held,
        adopted: reference.adopted,
        outliers: reference.outliers,
        silent,
        classes: reference.classes,
      },
      // A source that is off the market is not traded with either.
      books: inLine.map(({ source, book }) => ({ source, book })),
    }
  }

  /** The mark alone. */
  mark(symbolId: number): Mark {
    return this.look(symbolId).mark
  }

  #statsOf(sourceId: string): SourceStats {
    let stats = this.#stats.get(sourceId)
    if (!stats) {
      stats = { polls: 0, up: 1, inLine: 1, filled: 1, halfSpreadBps: 5 }
      this.#stats.set(sourceId, stats)
    }
    return stats
  }

  /** Holds the mark through a jump that only one kind of source shows. */
  #confirm(
    symbolId: number,
    candidate: Px | null,
    shown: readonly { source: PriceSource; midPx: Px }[],
    config: ViewConfig,
    now: number,
  ): { px: Px | null; held: boolean } {
    if (candidate === null) return { px: null, held: false }
    const accepted = this.#accepted.get(symbolId)
    const accept = (): { px: Px; held: boolean } => {
      this.#accepted.set(symbolId, { px: candidate, timeMs: now, pendingSinceMs: null })
      return { px: candidate, held: false }
    }
    if (!accepted) return accept()

    const moved = candidate > accepted.px ? candidate - accepted.px : accepted.px - candidate
    const isJump =
      moved * 10_000n > accepted.px * config.jumpBps && now - accepted.timeMs <= config.jumpWindowMs
    if (!isJump && accepted.pendingSinceMs === null) return accept()
    if (moved * 10_000n <= accepted.px * config.jumpBps) return accept()

    // Which kinds of source have gone at least half the way, in the same direction?
    const byClass = new Map<string, Px[]>()
    for (const { source, midPx } of shown) {
      byClass.set(source.sourceClass, [...(byClass.get(source.sourceClass) ?? []), midPx])
    }
    const half = (accepted.px * config.jumpBps) / 20_000n
    let followed = 0
    for (const mids of byClass.values()) {
      const sorted = mids.sort(ascending)
      const middle = sorted[Math.floor(sorted.length / 2)] ?? accepted.px
      const went = candidate > accepted.px ? middle - accepted.px : accepted.px - middle
      if (went >= half) followed += 1
    }
    const since = accepted.pendingSinceMs ?? now
    // With one kind of source there is nobody to confirm. The mark moves, and `classes` says how thin it is.
    if (followed >= 2 || byClass.size < 2 || now - since >= config.maxHoldMs) return accept()
    accepted.pendingSinceMs = since
    return { px: accepted.px, held: true }
  }
}
