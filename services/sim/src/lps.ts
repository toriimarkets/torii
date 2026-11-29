import { clockAt, RISK, tickSize, yen, type Instrument, type PhaseId, type Px } from '@desk/params'
import type { Exchange, Level } from './book.ts'
import { inForce, type LpEvent } from './events.ts'
import type { Market } from './market.ts'
import { randomStream } from './rng.ts'

/**
 * The simulated liquidity providers. Their names are made up, and so is everything about
 * them: spreads, speed, how often they reject. None stands for a real firm.
 *
 * Twelve quote the currency pair and the index. Two quote stocks: `LP-S1` passes orders
 * to the simulated exchange and fills at its book, in board lots, for a commission, during
 * the exchange's hours. `LP-S2` makes its own price for any number of shares, wider, also
 * over lunch and at night, and may reject on last look.
 */

/** What kind of source a price comes from. The reference price wants more than one kind to agree. */
export type SourceClass = 'bank' | 'nonbank' | 'exchange' | 'dma' | 'synthetic'

export interface LpSpec {
  readonly id: string
  readonly sourceClass: SourceClass
  readonly quotes: 'fxAndIndex' | 'stocks'
  /** From sending an order to having its report, in milliseconds. */
  readonly latencyMs: number
  /** The share of orders it rejects on last look, from 0 to 1. */
  readonly rejectRate: number
  /** A firm quote is filled as shown, for the size of its first level. */
  readonly firm: boolean
  /** Commission on a fill, in basis points of its notional. */
  readonly commissionBps: bigint
  /** Orders are multiples of this many units. */
  readonly lotSize: bigint
  /** Half its spread at the first level: the currency pair and the index, in price units. */
  readonly halfSpreadPx: { readonly fx: Px; readonly index: Px }
  /** Where its mid price sits against the market, in shares of its half spread. */
  readonly skew: number
  /** Margin it asks for a position, in basis points of the notional at the mark. */
  readonly marginBps: bigint
  /** What the desk may have in margin with it, in yen. */
  readonly marginLimitJpy: bigint
}

const fxIndexLp = (
  id: string,
  sourceClass: 'bank' | 'nonbank',
  fxHalfSpreadYen: string,
  indexHalfSpreadYen: number,
  latencyMs: number,
  rejectRate: number,
  skew: number,
): LpSpec => ({
  id,
  sourceClass,
  quotes: 'fxAndIndex',
  latencyMs,
  rejectRate,
  firm: rejectRate === 0,
  commissionBps: 0n,
  lotSize: 1n,
  halfSpreadPx: { fx: yen(fxHalfSpreadYen), index: yen(indexHalfSpreadYen) },
  skew,
  marginBps: 400n,
  marginLimitJpy: 400_000_000n,
})

export const LPS: readonly LpSpec[] = [
  fxIndexLp('LP-01', 'bank', '0.002', 5, 12, 0, 0.1),
  fxIndexLp('LP-02', 'bank', '0.003', 5, 25, 0, -0.2),
  fxIndexLp('LP-03', 'bank', '0.002', 10, 40, 0.03, 0.3),
  fxIndexLp('LP-04', 'bank', '0.004', 5, 8, 0.05, -0.1),
  fxIndexLp('LP-05', 'bank', '0.003', 10, 60, 0.02, 0),
  fxIndexLp('LP-06', 'bank', '0.005', 10, 90, 0, 0.2),
  fxIndexLp('LP-07', 'nonbank', '0.001', 5, 5, 0.12, -0.3),
  fxIndexLp('LP-08', 'nonbank', '0.002', 5, 6, 0.08, 0.2),
  fxIndexLp('LP-09', 'nonbank', '0.003', 10, 15, 0.04, -0.1),
  fxIndexLp('LP-10', 'nonbank', '0.004', 10, 30, 0, 0.1),
  fxIndexLp('LP-11', 'nonbank', '0.006', 15, 120, 0.01, -0.2),
  fxIndexLp('LP-12', 'nonbank', '0.008', 15, 150, 0.01, 0.3),
  {
    id: 'LP-S1',
    sourceClass: 'dma',
    quotes: 'stocks',
    latencyMs: 45,
    rejectRate: 0,
    firm: false,
    commissionBps: RISK.stockLpCommissionBps,
    lotSize: 100n,
    halfSpreadPx: { fx: 0n, index: 0n },
    skew: 0,
    marginBps: 2_500n,
    marginLimitJpy: 600_000_000n,
  },
  {
    id: 'LP-S2',
    sourceClass: 'synthetic',
    quotes: 'stocks',
    latencyMs: 5,
    rejectRate: 0.05,
    firm: false,
    commissionBps: 0n,
    lotSize: 1n,
    halfSpreadPx: { fx: 0n, index: 0n },
    skew: 0,
    marginBps: 2_500n,
    marginLimitJpy: 300_000_000n,
  },
]

const BY_ID = new Map(LPS.map((lp) => [lp.id, lp]))

/** @throws {RangeError} if there is no such provider. */
export function lpOf(lpId: string): LpSpec {
  const lp = BY_ID.get(lpId)
  if (!lp) throw new RangeError(`there is no liquidity provider ${lpId}`)
  return lp
}

/** The providers that quote an instrument. */
export function lpsFor(instrument: Instrument): LpSpec[] {
  const quotes = instrument.kind === 'stock' ? 'stocks' : 'fxAndIndex'
  return LPS.filter((lp) => lp.quotes === quotes)
}

/** What one provider shows for one symbol: the prices it would trade at, best first. */
export interface LpBook {
  readonly lpId: string
  readonly symbolId: number
  readonly timeMs: number
  readonly bids: readonly Level[]
  readonly asks: readonly Level[]
}

/** Sizes of the three levels a provider quotes, and how much wider each is than the first. */
const FX_LEVELS = [200_000n, 800_000n, 2_000_000n] as const
const INDEX_LEVELS = [100n, 300n, 600n] as const
const LEVEL_WIDTH = [1, 1.5, 2.5] as const

/**
 * `LP-S2`: half its spread in basis points, and the shares of each of its three levels, by phase. The levels widen as the
 * pair's and the index's do (`LEVEL_WIDTH`), so a larger order pays for the depth it takes. Together they hold what one
 * level held before: by day 200 shares at the first level's price, 1,000 within the second's and 3,000 within the
 * third's, over lunch 1,000 and at night 500. Null: no quote.
 */
const SYNTHETIC: Record<
  PhaseId,
  { readonly halfSpreadBps: number; readonly levels: readonly bigint[] } | null
> = {
  morning: { halfSpreadBps: 12, levels: [200n, 800n, 2_000n] },
  lunch: { halfSpreadBps: 25, levels: [100n, 300n, 600n] },
  afternoon: { halfSpreadBps: 12, levels: [200n, 800n, 2_000n] },
  afterClose: null,
  night: { halfSpreadBps: 40, levels: [100n, 100n, 300n] },
  lateNight: { halfSpreadBps: 40, levels: [100n, 100n, 300n] },
}

/** `LEVEL_WIDTH` in halves, so that a stock's levels are worked out in whole numbers: 1, 1.5 and 2.5 times. */
const LEVEL_HALVES = [2n, 3n, 5n] as const

const FX_GRID: Px = 10n
const INDEX_GRID: Px = 50_000n

const down = (px: Px, grid: Px): Px => px - (px % grid)
const up = (px: Px, grid: Px): Px => down(px + grid - 1n, grid)

/** Quotes change this often. */
const QUOTE_BUCKET_MS = 250

export class LpQuotes {
  readonly #market: Market
  readonly #exchange: Exchange
  readonly #events: LpEvent[] = []

  constructor(market: Market, exchange: Exchange) {
    this.#market = market
    this.#exchange = exchange
  }

  addEvent(event: LpEvent): void {
    this.#events.push(event)
  }

  /** The events of one kind in force at an instant. */
  eventsAt<Kind extends LpEvent['kind']>(
    kind: Kind,
    nowMs: number,
  ): Extract<LpEvent, { kind: Kind }>[] {
    return this.#events.filter(
      (event): event is Extract<LpEvent, { kind: Kind }> =>
        event.kind === kind && inForce(event, nowMs),
    )
  }

  isConnected(lpId: string, nowMs: number): boolean {
    return !this.eventsAt('lpDisconnect', nowMs).some((event) => event.lpId === lpId)
  }

  /** How far a provider's quotes are off the market, in basis points. */
  outlierBps(lpId: string, nowMs: number): number {
    return this.eventsAt('lpOutlier', nowMs)
      .filter((event) => event.lpId === lpId)
      .reduce((sum, event) => sum + event.offsetBps, 0)
  }

  /**
   * What a provider quotes for an instrument at an instant. Null if it quotes nothing:
   * it is unreachable, it does not trade the instrument, or its market is closed.
   */
  bookOf(lp: LpSpec, instrument: Instrument, nowMs: number): LpBook | null {
    if (!this.isConnected(lp.id, nowMs)) return null
    const wanted = instrument.kind === 'stock' ? 'stocks' : 'fxAndIndex'
    if (lp.quotes !== wanted) return null
    const clock = clockAt(nowMs, this.#market.config.clock)
    const offset = this.outlierBps(lp.id, nowMs)
    const shifted = (px: Px): Px => px + (px * BigInt(Math.round(offset * 100))) / 1_000_000n

    if (instrument.kind !== 'stock') {
      if (clock.indexFx === 'paused') return null
      const grid = instrument.kind === 'fx' ? FX_GRID : INDEX_GRID
      const half = Number(instrument.kind === 'fx' ? lp.halfSpreadPx.fx : lp.halfSpreadPx.index)
      const sizes = instrument.kind === 'fx' ? FX_LEVELS : INDEX_LEVELS
      // A provider shows the market as it was one round trip ago.
      const seenAt = Math.max(this.#market.config.clock.epochMs, nowMs - lp.latencyMs)
      const fair = Number(shifted(this.#market.priceAt(instrument.id, seenAt)))
      const bucket = Math.floor(clock.msIntoDay / QUOTE_BUCKET_MS)
      const wobble = randomStream(
        this.#market.config.seed,
        `lp:${lp.id}:${instrument.code}`,
        clock.day,
      )
      const mid = fair + half * (lp.skew + 0.6 * (wobble.uniform(bucket) - 0.5))
      const bids: Level[] = []
      const asks: Level[] = []
      for (const [index, size] of sizes.entries()) {
        const width = half * (LEVEL_WIDTH[index] ?? 1)
        bids.push({ px: down(BigInt(Math.round(mid - width)), grid), size })
        asks.push({ px: up(BigInt(Math.round(mid + width)), grid), size })
      }
      return { lpId: lp.id, symbolId: instrument.id, timeMs: nowMs, bids, asks }
    }

    if (lp.sourceClass === 'dma') {
      // The exchange's own book. Nothing to show while the exchange is closed.
      const book = this.#exchange.bookOf(instrument, nowMs)
      if (!book) return null
      const shift = (levels: readonly Level[]): Level[] =>
        levels.map((level) => ({ ...level, px: shifted(level.px) }))
      return {
        lpId: lp.id,
        symbolId: instrument.id,
        timeMs: nowMs,
        bids: shift(book.bids),
        asks: shift(book.asks),
      }
    }

    const terms = SYNTHETIC[clock.phase]
    // It makes its price from the exchange's. While the exchange has halted the stock, it makes none.
    if (!terms || this.#market.haltedAt(instrument.id, nowMs)) return null
    const px = shifted(this.#market.priceAt(instrument.id, nowMs))
    const tick = tickSize(px, instrument.tickTable)
    const lock = this.#market.lockAt(instrument.id, nowMs)
    const halfRaw = (px * BigInt(terms.halfSpreadBps)) / 10_000n
    const half = halfRaw < tick ? tick : halfRaw
    const { band } = this.#market.dayOf(instrument.id, clock.day)
    const bids: Level[] = []
    const asks: Level[] = []
    for (const [index, size] of terms.levels.entries()) {
      // Each level a whole tick of its own price away, rounded away from the price: a level never quotes inside one.
      const width = (half * (LEVEL_HALVES[index] ?? 2n)) / 2n
      const bidPx = down(px - width, tickSize(px - width, instrument.tickTable))
      const askPx = up(px + width, tickSize(px + width, instrument.tickTable))
      // Nobody sells a stock that is locked at its upper limit, nobody buys one locked at its lower, and no level stands
      // outside the band.
      if (lock !== 'down' && bidPx >= band.lowPx) bids.push({ px: bidPx, size })
      if (lock !== 'up' && askPx <= band.highPx) asks.push({ px: askPx, size })
    }
    return { lpId: lp.id, symbolId: instrument.id, timeMs: nowMs, bids, asks }
  }
}
