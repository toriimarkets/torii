import { clockAt, RISK, tickSize, type Px, type StockInstrument } from '@desk/params'
import type { Market } from './market.ts'
import { randomStream } from './rng.ts'

/** Shares or units on offer at one price. */
export interface Level {
  readonly px: Px
  readonly size: bigint
}

/** The simulated exchange's order book for one stock: best prices first on each side. */
export interface ExchangeBook {
  readonly symbolId: number
  readonly timeMs: number
  readonly lastPx: Px
  readonly bids: readonly Level[]
  readonly asks: readonly Level[]
}

const LEVELS = 5
/** At a limit the queue on the side that wants the stock is as good as endless. */
const QUEUE_AT_LIMIT = 10_000_000n

/**
 * The book of the simulated exchange, as a function of the seed and the time.
 *
 * It exists while the exchange trades: in the morning and the afternoon session. The best
 * bid and the best ask are one tick apart, and each of five levels holds some dozens of
 * board lots. What an order takes from a level is gone until the next price step.
 *
 * A stock at its upper limit has buyers queuing at the limit price and no seller. At the
 * lower limit it is the other way round. That is what makes a locked stock impossible to
 * hedge.
 */
export class Exchange {
  readonly #market: Market
  /** Shares taken from a level in the current price step, by symbol, step, side and price. */
  readonly #taken = new Map<string, bigint>()
  #takenStep = ''

  constructor(market: Market) {
    this.#market = market
  }

  /** Whether the exchange is trading stocks at an instant. */
  isOpen(nowMs: number): boolean {
    const { phase } = clockAt(nowMs, this.#market.config.clock)
    return phase === 'morning' || phase === 'afternoon'
  }

  /** The book of a stock, or null while the exchange is closed or has halted the stock. */
  bookOf(stock: StockInstrument, nowMs: number): ExchangeBook | null {
    if (!this.isOpen(nowMs) || this.#market.haltedAt(stock.id, nowMs)) return null
    const market = this.#market
    const px = market.priceAt(stock.id, nowMs)
    const day = market.dayAt(nowMs)
    const { band } = market.dayOf(stock.id, day)
    const lock = market.lockAt(stock.id, nowMs)
    if (lock !== null) {
      const queue: Level[] = [{ px, size: this.#left(stock.id, nowMs, lock, px, QUEUE_AT_LIMIT) }]
      return {
        symbolId: stock.id,
        timeMs: nowMs,
        lastPx: px,
        bids: lock === 'up' ? queue : [],
        asks: lock === 'down' ? queue : [],
      }
    }

    const step = this.#stepOf(nowMs)
    const random = randomStream(market.config.seed, `book:${stock.code}`, day)
    const tick = tickSize(px, stock.tickTable)
    // The last trade was at the bid or at the ask.
    const lastAtAsk = random.uniform(step * 16) < 0.5
    const bestBid = lastAtAsk ? px - tick : px
    const bestAsk = bestBid + tick
    const lot = RISK.boardLotShares
    const bids: Level[] = []
    const asks: Level[] = []
    for (let level = 0; level < LEVELS; level += 1) {
      const depth = (side: number): bigint =>
        BigInt(
          Math.floor(
            (20 + random.uniform(step * 16 + 1 + side * LEVELS + level) * 60) * (1 + 0.3 * level),
          ),
        ) * lot
      const bidPx = bestBid - BigInt(level) * tick
      const askPx = bestAsk + BigInt(level) * tick
      if (bidPx >= band.lowPx && bidPx > 0n) {
        bids.push({ px: bidPx, size: this.#left(stock.id, nowMs, 'bid', bidPx, depth(0)) })
      }
      if (askPx <= band.highPx) {
        asks.push({ px: askPx, size: this.#left(stock.id, nowMs, 'ask', askPx, depth(1)) })
      }
    }
    return { symbolId: stock.id, timeMs: nowMs, lastPx: px, bids, asks }
  }

  /** Records that an order took `size` from a level, so that the next book shows less. */
  take(symbolId: number, nowMs: number, side: 'bid' | 'ask', px: Px, size: bigint): void {
    const key = this.#key(symbolId, nowMs, side, px)
    this.#taken.set(key, (this.#taken.get(key) ?? 0n) + size)
  }

  #left(symbolId: number, nowMs: number, side: string, px: Px, size: bigint): bigint {
    const taken = this.#taken.get(this.#key(symbolId, nowMs, side, px)) ?? 0n
    return taken >= size ? 0n : size - taken
  }

  #key(symbolId: number, nowMs: number, side: string, px: Px): string {
    const stamp = `${this.#market.dayAt(nowMs)}:${this.#stepOf(nowMs)}`
    if (stamp !== this.#takenStep) {
      // A new price step brings a new book.
      this.#taken.clear()
      this.#takenStep = stamp
    }
    // At a limit the queue is one for both names of the side.
    const where = side === 'up' ? 'bid' : side === 'down' ? 'ask' : side
    return `${symbolId}:${where}:${px}`
  }

  #stepOf(nowMs: number): number {
    const { clock } = this.#market.config
    const dayMs = clock.daySeconds * 1_000
    const intoDay = (nowMs - clock.epochMs) % dayMs
    return Math.floor((intoDay * this.#market.stepsPerDay) / dayMs)
  }
}
