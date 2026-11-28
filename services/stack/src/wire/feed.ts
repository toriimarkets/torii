import type { MarketFeed, PriceSource, SourceBook } from '@desk/marketdata'
import { clockAt, divCeil, INSTRUMENTS, type ClockConfig } from '@desk/params'
import type { Logger, Scheduler } from '@desk/runtime'
import type { VenueMargin } from '@desk/sdk'
import { BORROW, LPS, simFeed, type Simulator } from '@desk/sim'
import type { RpcClient } from '@desk/wire'

/**
 * Everything the simulated world shows at one instant, as it goes over the wire: every
 * source's book of every symbol, the exchange's official closes and ex-dividend amounts of
 * the last few days, and the desk's margin at each liquidity provider.
 */
export interface FeedSnapshot {
  readonly timeMs: number
  readonly sources: readonly (readonly [symbolId: number, sources: readonly PriceSource[]])[]
  readonly books: readonly SourceBook[]
  readonly closes: readonly (readonly [
    symbolId: number,
    day: number,
    px: bigint,
    locked: 'up' | 'down' | null,
  ])[]
  readonly exDividends: readonly (readonly [symbolId: number, day: number, px: bigint])[]
  /** What each provider holds against the desk's positions: the margin in use, the most it allows, its rate, and the positions. */
  readonly margins: readonly {
    readonly lpId: string
    readonly usedPx: bigint
    readonly limitPx: bigint
    readonly marginBps: bigint
    readonly positions: readonly (readonly [symbolId: number, size: bigint])[]
  }[]
  /** The price each provider marks a symbol at for its margin. */
  readonly prices: readonly (readonly [symbolId: number, px: bigint])[]
  readonly borrow: readonly (readonly [lpId: string, feeBps: bigint])[]
}

/** The official closes of this many days back are in every snapshot. A service that was away for longer does without. */
const DAYS_BACK = 3

/** What the simulator shows right now, for whoever asks over the wire. */
export function snapshotOf(
  simulator: Simulator,
  scheduler: Scheduler,
  clock: ClockConfig,
): FeedSnapshot {
  const feed = simFeed(simulator, scheduler)
  const now = scheduler.now()
  const today = now < clock.epochMs ? 0 : clockAt(now, clock).day
  const books: SourceBook[] = []
  const sources: [number, readonly PriceSource[]][] = []
  const closes: [number, number, bigint, 'up' | 'down' | null][] = []
  const exDividends: [number, number, bigint][] = []
  const prices: [number, bigint][] = []
  for (const instrument of INSTRUMENTS) {
    const all = feed.sourcesFor(instrument.id)
    sources.push([instrument.id, all])
    for (const source of all) {
      const book = feed.bookOf(source.id, instrument.id)
      if (book) books.push(book)
    }
    prices.push([
      instrument.id,
      simulator.market.priceAt(instrument.id, Math.max(now, clock.epochMs)),
    ])
    if (instrument.kind !== 'stock') continue
    for (let day = Math.max(0, today - DAYS_BACK); day <= today; day += 1) {
      const close = feed.officialClose(instrument.id, day)
      if (close !== null)
        closes.push([instrument.id, day, close, feed.closedLocked(instrument.id, day)])
    }
    for (const day of [today, today + 1]) {
      const amount = feed.exDividend(instrument.id, day)
      if (amount > 0n) exDividends.push([instrument.id, day, amount])
    }
  }
  return {
    timeMs: now,
    sources,
    books,
    closes,
    exDividends,
    margins: LPS.map((lp) => {
      const margin = simulator.venue.marginOf(lp.id)
      return {
        lpId: lp.id,
        ...margin,
        marginBps: lp.marginBps,
        positions: simulator.venue
          .accountOf(lp.id)
          .positions.map((position) => [position.symbolId, position.size] as const),
      }
    }),
    prices,
    borrow: Object.entries(BORROW).map(([lpId, { feeBps }]) => [lpId, feeBps] as const),
  }
}

export interface FeedReplicaOptions {
  readonly client: RpcClient
  readonly scheduler: Scheduler
  readonly logger: Logger
  /** How often the simulator is asked. Default: twice a second. */
  readonly everyMs?: number
  /** What was heard longer ago than this is no price any more. Default: three seconds. */
  readonly staleMs?: number
}

/**
 * A service's own copy of the market, kept up by asking the simulator.
 *
 * It goes stale by itself. If the simulator stops answering, every book is gone after three
 * seconds, as if every source had fallen silent: the engine quotes nothing, and the risk
 * kernel's watch sees no price and closes what depends on one. Nothing here remembers a
 * price for longer than that. What it does remember are the exchange's official closes and
 * ex-dividend amounts it has heard, and whether a close was locked at a limit: those do not
 * change once they are said.
 */
export class FeedReplica implements MarketFeed {
  readonly #o: FeedReplicaOptions
  readonly #sources = new Map<number, readonly PriceSource[]>()
  readonly #closes = new Map<string, bigint>()
  readonly #locked = new Map<string, 'up' | 'down' | null>()
  readonly #exDividends = new Map<string, bigint>()
  #books = new Map<string, SourceBook>()
  #snapshot: FeedSnapshot | undefined
  #heardAtMs = Number.NEGATIVE_INFINITY
  #asking = false
  #silentSinceMs: number | null = null

  constructor(options: FeedReplicaOptions) {
    this.#o = options
  }

  /** Starts asking. Returns a function that stops it. */
  start(): () => void {
    let stopped = false
    const { scheduler } = this.#o
    const tick = (): void => {
      if (stopped) return
      scheduler.setTimeout(tick, this.#o.everyMs ?? 500)
      if (this.#asking) return
      this.#asking = true
      scheduler.spawn(async () => {
        try {
          this.#take(await this.#o.client.call<FeedSnapshot>('feed.snapshot', [], 2_000))
        } catch (error) {
          if (this.#silentSinceMs === null) {
            this.#silentSinceMs = scheduler.now()
            this.#o.logger.warn('the market feed does not answer', {
              error: error instanceof Error ? error.message : String(error),
            })
          }
        } finally {
          this.#asking = false
        }
      })
    }
    tick()
    return () => {
      stopped = true
    }
  }

  #take(snapshot: FeedSnapshot): void {
    const { scheduler, logger } = this.#o
    if (this.#silentSinceMs !== null) {
      logger.info('the market feed answers again', {
        silentMs: scheduler.now() - this.#silentSinceMs,
      })
      this.#silentSinceMs = null
    }
    this.#snapshot = snapshot
    this.#heardAtMs = scheduler.now()
    this.#books = new Map(snapshot.books.map((book) => [`${book.sourceId}:${book.symbolId}`, book]))
    for (const [symbolId, sources] of snapshot.sources) this.#sources.set(symbolId, sources)
    for (const [symbolId, day, px, locked] of snapshot.closes) {
      this.#closes.set(`${symbolId}:${day}`, px)
      this.#locked.set(`${symbolId}:${day}`, locked)
    }
    for (const [symbolId, day, px] of snapshot.exDividends) {
      this.#exDividends.set(`${symbolId}:${day}`, px)
    }
  }

  /** What was last heard, if it is fresh enough to be the market. */
  #fresh(): FeedSnapshot | undefined {
    const fresh = this.#o.scheduler.now() - this.#heardAtMs <= (this.#o.staleMs ?? 3_000)
    return fresh ? this.#snapshot : undefined
  }

  /** Whether the copy has ever heard the simulator. Until then it knows no source at all. */
  get heard(): boolean {
    return this.#snapshot !== undefined
  }

  readonly sourcesFor = (symbolId: number): readonly PriceSource[] =>
    this.#sources.get(symbolId) ?? []

  readonly bookOf = (sourceId: string, symbolId: number): SourceBook | null =>
    this.#fresh() ? (this.#books.get(`${sourceId}:${symbolId}`) ?? null) : null

  readonly officialClose = (symbolId: number, day: number): bigint | null =>
    this.#closes.get(`${symbolId}:${day}`) ?? null

  readonly closedLocked = (symbolId: number, day: number): 'up' | 'down' | null =>
    this.#locked.get(`${symbolId}:${day}`) ?? null

  readonly exDividend = (symbolId: number, day: number): bigint =>
    this.#exDividends.get(`${symbolId}:${day}`) ?? 0n

  /** What a provider charges a year for lending a stock, as last heard. */
  readonly borrowFeeBps = (lpId: string): bigint =>
    this.#snapshot?.borrow.find(([id]) => id === lpId)?.[1] ?? 0n

  /**
   * Margin a provider holds for the desk, and with `change` what it would hold after that
   * many more units of a symbol. Worked out here from the positions and the prices of the
   * last snapshot, the way the provider works it out. The provider's own answer to an order
   * is what counts: this only keeps the desk from sending an order that would be refused.
   */
  readonly margin = (
    lpId: string,
    change?: { readonly symbolId: bigint; readonly size: bigint },
  ): VenueMargin => {
    const account = this.#fresh()?.margins.find((one) => one.lpId === lpId)
    if (!account) return { usedPx: 0n, limitPx: 0n }
    if (!change) return { usedPx: account.usedPx, limitPx: account.limitPx }
    const symbolId = Number(change.symbolId)
    const held = account.positions.find(([id]) => id === symbolId)?.[1] ?? 0n
    const price = this.#snapshot?.prices.find(([id]) => id === symbolId)?.[1] ?? 0n
    const abs = (value: bigint): bigint => (value < 0n ? -value : value)
    const of = (size: bigint): bigint => divCeil(abs(size) * price * account.marginBps, 10_000n)
    return {
      usedPx: account.usedPx - of(held) + of(held + change.size),
      limitPx: account.limitPx,
    }
  }

  /** Margin each provider holds for the desk, as last heard: for the status of the desk. */
  readonly margins = (): readonly { lpId: string; usedPx: bigint; limitPx: bigint }[] =>
    (this.#fresh()?.margins ?? []).map(({ lpId, usedPx, limitPx }) => ({ lpId, usedPx, limitPx }))
}
