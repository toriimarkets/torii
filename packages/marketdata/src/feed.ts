import type { Px } from '@desk/params'

/** Units on offer at one price. */
export interface Level {
  readonly px: Px
  readonly size: bigint
}

/** Something that shows prices: a liquidity provider, or an exchange's own feed. */
export interface PriceSource {
  readonly id: string
  /** The kind of source. The reference price wants more than one kind to agree on a jump. */
  readonly sourceClass: string
  /** Whether hedge orders can be sent to it. An exchange's feed is watched, not traded. */
  readonly tradable: boolean
  /** Commission on a fill, in basis points of its notional. */
  readonly commissionBps: bigint
  /** Orders are multiples of this many units. */
  readonly lotSize: bigint
  /** Its first level is filled as shown. */
  readonly firm: boolean
  /** From sending an order to having its report. */
  readonly latencyMs: number
}

/** What one source shows for one symbol: best prices first on each side. */
export interface SourceBook {
  readonly sourceId: string
  readonly symbolId: number
  readonly timeMs: number
  readonly bids: readonly Level[]
  readonly asks: readonly Level[]
}

/**
 * Where prices come from. The engine and the risk kernel each hold their own: neither
 * takes the other's word for what the market is.
 */
export interface MarketFeed {
  readonly sourcesFor: (symbolId: number) => readonly PriceSource[]
  /** What a source shows now. Null if it shows nothing: it is down, or its market is closed. */
  readonly bookOf: (sourceId: string, symbolId: number) => SourceBook | null
  /**
   * The exchange's official closing price of a stock for a simulated day, once that day's
   * session has ended. The next day's band is computed from it, never from a quote.
   * Null before the close, and for anything that is not a stock.
   */
  readonly officialClose: (symbolId: number, day: number) => Px | null
  /**
   * Whether a stock closed locked at its upper or its lower limit on a simulated day: its official
   * close is the limit price of the exchange's band, with buyers or sellers queuing there and
   * nobody on the other side. The exchange's band is its own, from its own close of the day
   * before. Null before the close, for a close inside the band, and for anything that is not a
   * stock. The daily statement says it, and the escape hatch takes the far end of a band only
   * where the statement does.
   */
  readonly closedLocked: (symbolId: number, day: number) => 'up' | 'down' | null
  /**
   * What the exchange takes off a stock's base price for a simulated day because the stock
   * goes ex-dividend that day. Zero on any other day, and for anything that is not a stock.
   */
  readonly exDividend: (symbolId: number, day: number) => Px
}

/** The middle of a book, or its one side if the other is empty, as at a price limit. Null for an empty book. */
export function midOf(book: SourceBook): Px | null {
  const bid = book.bids[0]?.px
  const ask = book.asks[0]?.px
  if (bid !== undefined && ask !== undefined) return (bid + ask) / 2n
  return bid ?? ask ?? null
}
