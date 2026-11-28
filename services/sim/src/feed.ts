import type { MarketFeed, PriceSource, SourceBook } from '@desk/marketdata'
import type { Scheduler } from '@desk/runtime'
import { lpOf, LPS, lpsFor } from './lps.ts'
import { instrumentOf } from './market.ts'
import type { Simulator } from './simulator.ts'

/** The simulated exchange's own feed for stocks. It is watched, not traded. */
export const EXCHANGE_FEED: PriceSource = {
  id: 'EXCHANGE',
  sourceClass: 'exchange',
  tradable: false,
  commissionBps: 0n,
  lotSize: 100n,
  firm: false,
  latencyMs: 0,
}

const AS_SOURCES = new Map<string, PriceSource>(
  LPS.map((lp) => [
    lp.id,
    {
      id: lp.id,
      sourceClass: lp.sourceClass,
      tradable: true,
      commissionBps: lp.commissionBps,
      lotSize: lp.lotSize,
      firm: lp.firm,
      latencyMs: lp.latencyMs,
    },
  ]),
)

/**
 * The simulator as a market feed: the quotes of the simulated liquidity providers, and
 * for stocks the simulated exchange's book as a source of its own.
 */
export function simFeed(simulator: Simulator, scheduler: Scheduler): MarketFeed {
  return {
    officialClose: (symbolId, day) => {
      const instrument = instrumentOf(symbolId)
      if (instrument.kind !== 'stock') return null
      const now = scheduler.now()
      const today = simulator.market.dayAt(now)
      // The afternoon session ends when 60% of the day is gone.
      const closed = day < today || (day === today && simulator.market.dayShareAt(now) >= 0.6)
      return closed ? simulator.market.dayOf(symbolId, day).closePx : null
    },
    closedLocked: (symbolId, day) => {
      const instrument = instrumentOf(symbolId)
      if (instrument.kind !== 'stock') return null
      const now = scheduler.now()
      const today = simulator.market.dayAt(now)
      const closed = day < today || (day === today && simulator.market.dayShareAt(now) >= 0.6)
      if (!closed) return null
      const { closePx, band } = simulator.market.dayOf(symbolId, day)
      return closePx >= band.highPx ? 'up' : closePx <= band.lowPx ? 'down' : null
    },
    exDividend: (symbolId, day) => simulator.market.exDividendOf(symbolId, day),
    sourcesFor: (symbolId) => {
      const instrument = instrumentOf(symbolId)
      const providers = lpsFor(instrument).flatMap((lp) => AS_SOURCES.get(lp.id) ?? [])
      return instrument.kind === 'stock' ? [EXCHANGE_FEED, ...providers] : providers
    },
    bookOf: (sourceId, symbolId): SourceBook | null => {
      const instrument = instrumentOf(symbolId)
      const now = scheduler.now()
      if (sourceId === EXCHANGE_FEED.id) {
        if (instrument.kind !== 'stock') return null
        const book = simulator.exchange.bookOf(instrument, now)
        return book && { sourceId, symbolId, timeMs: now, bids: book.bids, asks: book.asks }
      }
      const book = simulator.quotes.bookOf(lpOf(sourceId), instrument, now)
      return book && { sourceId, symbolId, timeMs: now, bids: book.bids, asks: book.asks }
    },
  }
}
