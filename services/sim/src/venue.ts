import { divCeil, divFloor, STARTING_VALUES, type Instrument, type Px } from '@desk/params'
import type { Scheduler } from '@desk/runtime'
import type { Exchange, Level } from './book.ts'
import { lpOf, LPS, type LpBook, type LpQuotes, type LpSpec } from './lps.ts'
import { instrumentOf, type Market } from './market.ts'
import { randomStream } from './rng.ts'

/**
 * Where the desk's hedge orders go: each simulated liquidity provider takes orders, sends
 * execution reports, keeps a margin account for the desk and writes a statement at the end
 * of each simulated day. The statement is what reconciliation reads.
 *
 * Amounts of money here are in JPY x 1e4, like prices: a price times a size.
 */

export type Side = 'buy' | 'sell'

/** An order of the desk: fill what you can at once, at this price or better, and cancel the rest. */
export interface HedgeOrder {
  readonly lpId: string
  readonly symbolId: number
  readonly side: Side
  readonly size: bigint
  /** The worst price the desk accepts: the highest for a buy, the lowest for a sell. */
  readonly limitPx: Px
  /** The desk's own id for the order. A provider takes an id once. */
  readonly orderId: string
  /**
   * For a firm quote: the instant of the quote the desk saw. The provider fills at that
   * quote, for the size of its first level.
   */
  readonly quotedAtMs?: number
}

export type RejectReason =
  | 'PRICE'
  | 'LAST_LOOK'
  | 'NO_LIQUIDITY'
  | 'CLOSED'
  | 'DISCONNECTED'
  | 'LOT_SIZE'
  | 'SHORT_SALE_RESTRICTED'
  | 'NO_BORROW'
  | 'MARGIN'
  | 'DUPLICATE'

export interface ExecutionReport {
  /** The provider's id for the execution. */
  readonly reportId: string
  readonly lpId: string
  readonly orderId: string
  readonly symbolId: number
  readonly side: Side
  readonly orderedSize: bigint
  readonly filledSize: bigint
  /** Price times size, summed over the fills. Divide by the filled size for the average price. */
  readonly notionalPx: bigint
  readonly fills: readonly Level[]
  readonly commissionPx: bigint
  readonly status: 'filled' | 'partial' | 'rejected'
  readonly reason?: RejectReason
  /** When the provider decided. */
  readonly timeMs: number
}

/** One line of a statement. */
export interface LpTrade {
  readonly tradeId: string
  readonly reportId: string
  readonly timeMs: number
  readonly symbolId: number
  readonly side: Side
  readonly size: bigint
  readonly px: Px
  readonly commissionPx: bigint
}

export interface LpPositionLine {
  readonly symbolId: number
  /** Positive is long. */
  readonly size: bigint
  /** What the open lots cost: price times size, summed. */
  readonly costPx: bigint
  readonly markPx: Px
}

/** A provider's statement for one simulated day. */
export interface LpStatement {
  readonly lpId: string
  readonly day: number
  readonly trades: readonly LpTrade[]
  readonly positions: readonly LpPositionLine[]
  /** Profit and loss realised that day, before commission. */
  readonly realisedPx: bigint
  readonly commissionPx: bigint
  /** Overnight interest and borrow fees of that day. Positive: the desk paid. */
  readonly financingPx: bigint
  /** The cash balance after the day: everything realised, less commission and financing, since the start. */
  readonly balancePx: bigint
  /** Margin the provider holds against the positions, at the day's marks. */
  readonly marginPx: bigint
}

/** Rates per year, in basis points. A simulated day counts as one day of 365. */
export const FINANCING = {
  /** The yen benchmark rate of the simulation. */
  benchmarkBps: STARTING_VALUES.overnight.benchmarkBps,
  /** What a provider adds for a long and takes off for a short. */
  lpMarkupBps: 50n,
} as const

/** What a stock provider can lend, per stock, and what it charges a year. */
export const BORROW: Record<string, { readonly shares: bigint; readonly feeBps: bigint }> = {
  'LP-S1': { shares: 30_000n, feeBps: 40n },
  'LP-S2': { shares: 5_000n, feeBps: 150n },
}

/** A short hedge is restricted once a stock is down this far from its base price. */
const SHORT_SALE_TRIGGER_BPS = 1_000n
/** An order to an unreachable provider comes back after this long. */
const DISCONNECT_TIMEOUT_MS = 1_000

/**
 * What a venue writes down, so that one that starts again holds the same accounts.
 *
 * - `opened`: the venue began, with empty accounts. Days before that have no statement.
 * - `taken`: a provider took an order id, and when. It takes an id once.
 * - `report`: what a provider made of an order. The accounts are these reports, in order.
 */
export type VenueRecord =
  | { readonly t: 'opened'; readonly atMs: number }
  | {
      readonly t: 'taken'
      readonly lpId: string
      readonly orderId: string
      /** When it was taken. A record of an older venue has none, and counts as taken at the beginning. */
      readonly atMs?: number
    }
  | { readonly t: 'report'; readonly report: ExecutionReport }

/**
 * What was asked for is older than the venue keeps it. An empty answer would have read as "there
 * was nothing", which is not what the venue knows. The name is the one the desk's services know
 * such an answer by, whichever service gives it.
 */
export class NoLongerKeptError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NoLongerKeptError'
  }
}

/**
 * A venue as it is written down whole: every account as it stands, and the statements it still
 * keeps. The reports are not in it. They are in the parts of the journal that are kept, and a
 * venue that starts again is handed those to file (`recall`).
 */
export interface VenueKept {
  /** The day whose trades are being collected. */
  readonly openDay: number
  /** The number of the last report. */
  readonly sequence: number
  readonly accounts: readonly {
    readonly lpId: string
    readonly balancePx: bigint
    readonly realisedPx: bigint
    readonly commissionPx: bigint
    readonly trades: readonly LpTrade[]
    readonly positions: readonly {
      readonly symbolId: number
      readonly size: bigint
      readonly lots: readonly { readonly size: bigint; readonly px: Px }[]
    }[]
  }[]
  /** The statements of the days that are kept. */
  readonly statements: readonly LpStatement[]
  /** From when on the venue keeps every report and every statement. Null: from its beginning. */
  readonly keptFromMs: number | null
}

interface Lot {
  size: bigint
  readonly px: Px
}

interface Position {
  /** Positive is long. */
  size: bigint
  /** Oldest first. All on one side. */
  lots: Lot[]
}

interface Account {
  readonly positions: Map<number, Position>
  balancePx: bigint
  /** The running figures of the day that is open. */
  trades: LpTrade[]
  realisedPx: bigint
  commissionPx: bigint
}

/**
 * The simulated liquidity providers' side of the desk's hedges.
 *
 * A real provider does not forget the desk's account when the desk restarts, and neither
 * may this one when the simulator does. Everything it holds follows from the reports it has
 * given, in order: the lots, the cash, the statements of the days that are over. So it
 * writes each report down before it books it, and a venue that starts again takes them in
 * through `restore` and is where the one before it was.
 */
export class Venue {
  readonly #market: Market
  readonly #exchange: Exchange
  readonly #quotes: LpQuotes
  readonly #scheduler: Scheduler
  readonly #keep: (record: VenueRecord) => void
  readonly #quiet: () => void
  readonly #accounts = new Map<string, Account>()
  readonly #reports = new Map<string, ExecutionReport>()
  /** Each provider's report on an order, by the desk's id for the order. */
  readonly #byOrder = new Map<string, ExecutionReport>()
  /** The order ids the providers have taken, with when. */
  readonly #orderIds = new Map<string, number>()
  readonly #statements = new Map<string, LpStatement>()
  /** The day whose trades are being collected. Earlier days have statements. */
  #openDay: number
  #sequence = 0
  /** From when on every report and every statement is kept. Null: from the beginning. */
  #keptFromMs: number | null = null

  /**
   * @param keep Writes a record down. When it returns, a venue that starts again will be handed the record.
   * @param quiet Called at a moment when every record that was written down is in the accounts: after a
   * day was closed, and before a provider takes an order. Whoever writes the venue down whole does it there.
   */
  constructor(
    market: Market,
    exchange: Exchange,
    quotes: LpQuotes,
    scheduler: Scheduler,
    keep: (record: VenueRecord) => void = () => undefined,
    quiet: () => void = () => undefined,
  ) {
    this.#market = market
    this.#exchange = exchange
    this.#quotes = quotes
    this.#scheduler = scheduler
    this.#keep = keep
    this.#quiet = quiet
    this.#openDay = market.dayAt(Math.max(scheduler.now(), market.config.clock.epochMs))
    for (const lp of LPS) {
      this.#accounts.set(lp.id, {
        positions: new Map(),
        balancePx: 0n,
        trades: [],
        realisedPx: 0n,
        commissionPx: 0n,
      })
    }
  }

  /**
   * Takes in a record that a venue before this one wrote down. The records are handed in
   * in the order they were written, before this venue takes its first order.
   */
  restore(record: VenueRecord): void {
    if (record.t === 'opened') {
      this.#openDay = this.#market.dayAt(Math.max(record.atMs, this.#market.config.clock.epochMs))
      return
    }
    if (record.t === 'taken') {
      this.#orderIds.set(`${record.lpId}:${record.orderId}`, record.atMs ?? 0)
      return
    }
    const { report } = record
    // Every day that was over when the provider decided is closed first, as it was then.
    this.#rollDays(report.timeMs, false)
    if (report.filledSize > 0n) this.#book(report)
    this.#file(report)
    const number = numberOf(report.reportId)
    if (number > this.#sequence) this.#sequence = number
  }

  /**
   * Takes in a record that is in the accounts already: one from before the venue was last written
   * down whole. It is filed where it is found again, and nothing is booked.
   */
  recall(record: VenueRecord): void {
    // What is older than the venue keeps is not filed again.
    const from = this.#keptFromMs ?? Number.NEGATIVE_INFINITY
    if (record.t === 'taken') {
      const atMs = record.atMs ?? 0
      if (atMs >= from) this.#orderIds.set(`${record.lpId}:${record.orderId}`, atMs)
    } else if (record.t === 'report' && record.report.timeMs >= from) {
      this.#file(record.report)
    }
  }

  /** The venue as it stands, to be written down whole. */
  snapshot(): VenueKept {
    this.#rollDays(undefined, false)
    return {
      openDay: this.#openDay,
      sequence: this.#sequence,
      accounts: [...this.#accounts].map(([lpId, account]) => ({
        lpId,
        balancePx: account.balancePx,
        realisedPx: account.realisedPx,
        commissionPx: account.commissionPx,
        trades: [...account.trades],
        positions: [...account.positions].map(([symbolId, position]) => ({
          symbolId,
          size: position.size,
          lots: position.lots.map((lot) => ({ size: lot.size, px: lot.px })),
        })),
      })),
      statements: [...this.#statements.values()],
      keptFromMs: this.#keptFromMs,
    }
  }

  /** Takes up a venue that was written down whole. Only a venue that has booked nothing yet can. */
  takeUp(kept: VenueKept): void {
    if (this.#sequence !== 0 || this.#reports.size > 0) {
      throw new Error('a venue that has booked a report cannot be replaced')
    }
    this.#openDay = kept.openDay
    this.#sequence = kept.sequence
    this.#keptFromMs = kept.keptFromMs
    for (const { lpId, balancePx, realisedPx, commissionPx, trades, positions } of kept.accounts) {
      // A provider that is no longer on the list has no account to take up.
      if (!this.#accounts.has(lpId)) continue
      this.#accounts.set(lpId, {
        balancePx,
        realisedPx,
        commissionPx,
        trades: [...trades],
        positions: new Map(
          positions.map(({ symbolId, size, lots }) => [
            symbolId,
            { size, lots: lots.map((lot) => ({ size: lot.size, px: lot.px })) },
          ]),
        ),
      })
    }
    for (const statement of kept.statements) {
      this.#statements.set(`${statement.lpId}:${statement.day}`, statement)
    }
  }

  /**
   * Lets go of what is older than an instant: the reports and the order ids of before it, and the
   * statements of the days that were over by then. The accounts keep everything those reports did.
   * Asked for one of them later, the venue says that it no longer keeps it.
   */
  forget(beforeMs: number): void {
    if (this.#keptFromMs !== null && beforeMs <= this.#keptFromMs) return
    this.#keptFromMs = beforeMs
    for (const [reportId, report] of this.#reports) {
      if (report.timeMs < beforeMs) this.#reports.delete(reportId)
    }
    for (const [key, report] of this.#byOrder) {
      if (report.timeMs < beforeMs) this.#byOrder.delete(key)
    }
    for (const [key, atMs] of this.#orderIds) {
      if (atMs < beforeMs) this.#orderIds.delete(key)
    }
    const firstDay = this.#firstDayKept()
    for (const [key, statement] of this.#statements) {
      if (statement.day < firstDay) this.#statements.delete(key)
    }
  }

  /** From when on the venue keeps every report and every statement. Null: from its beginning. */
  get keptFromMs(): number | null {
    return this.#keptFromMs
  }

  /** The first day whose statement the venue still keeps. */
  #firstDayKept(): number {
    const { epochMs } = this.#market.config.clock
    return this.#keptFromMs === null ? 0 : this.#market.dayAt(Math.max(this.#keptFromMs, epochMs))
  }

  /** What a provider shows for a symbol right now. */
  bookOf(lpId: string, symbolId: number): LpBook | null {
    return this.#quotes.bookOf(lpOf(lpId), instrumentOf(symbolId), this.#scheduler.now())
  }

  /** A report by the provider's id for it. The risk kernel checks hedges against these itself. */
  reportOf(reportId: string): ExecutionReport | undefined {
    return this.#reports.get(reportId)
  }

  /**
   * What a provider made of an order, by the desk's own id for it. Undefined if the provider
   * never took such an order. A desk that got no answer asks this way.
   * @param sentAtMs When the desk sent the order, if it knows. A provider that finds no such order
   * cannot tell one it never took from one it no longer keeps, unless it knows how old the order is.
   * @throws {NoLongerKeptError} if no such order is kept and it was sent before what the venue keeps.
   */
  reportOfOrder(lpId: string, orderId: string, sentAtMs?: number): ExecutionReport | undefined {
    const report = this.#byOrder.get(`${lpId}:${orderId}`)
    if (report) return report
    if (typeof sentAtMs === 'number' && this.#keptFromMs !== null && sentAtMs < this.#keptFromMs) {
      throw new NoLongerKeptError(
        `${lpId} no longer keeps what it made of the orders of that time: its account shows what it holds`,
      )
    }
    return undefined
  }

  /** The desk's position with a provider. Positive is long. */
  positionOf(lpId: string, symbolId: number): bigint {
    this.#rollDays()
    return this.#account(lpId).positions.get(symbolId)?.size ?? 0n
  }

  /**
   * Margin a provider holds against the desk's positions now, and the most it lets the desk
   * use. With `change`, what it would hold after that many more units of a symbol.
   */
  marginOf(
    lpId: string,
    change?: { readonly symbolId: number; readonly size: bigint },
  ): { readonly usedPx: bigint; readonly limitPx: bigint } {
    this.#rollDays()
    const lp = lpOf(lpId)
    const now = this.#scheduler.now()
    return {
      usedPx: this.#marginAt(lp, (symbolId) => this.#market.priceAt(symbolId, now), change),
      limitPx: lp.marginLimitJpy * 10_000n,
    }
  }

  /**
   * The desk's account with a provider right now: the cash balance, with what was realised
   * and paid today counted in, and the open lots.
   */
  accountOf(lpId: string): {
    readonly cashPx: bigint
    readonly positions: readonly Omit<LpPositionLine, 'markPx'>[]
  } {
    this.#rollDays()
    const account = this.#account(lpId)
    return {
      cashPx: account.balancePx + account.realisedPx - account.commissionPx,
      positions: [...account.positions].map(([symbolId, position]) => ({
        symbolId,
        size: position.size,
        costPx: position.lots.reduce((sum, lot) => sum + lot.px * lot.size, 0n),
      })),
    }
  }

  /** Whether a short hedge in a stock is restricted at `LP-S1` right now. */
  shortSaleRestricted(symbolId: number): boolean {
    const instrument = instrumentOf(symbolId)
    if (instrument.kind !== 'stock') return false
    const now = this.#scheduler.now()
    const day = this.#market.dayAt(now)
    const share = this.#market.dayShareAt(now)
    const touched = (onDay: number): number | null => {
      const { basePx } = this.#market.dayOf(symbolId, onDay)
      return this.#market.firstTouchAtOrBelow(
        symbolId,
        onDay,
        (basePx * (10_000n - SHORT_SALE_TRIGGER_BPS)) / 10_000n,
      )
    }
    const today = touched(day)
    if (today !== null && today <= share) return true
    // Yesterday's trigger holds until today's close.
    return day > 0 && touched(day - 1) !== null && !this.#afterClose(now)
  }

  /** A provider's statement for a day that is over. */
  statementOf(lpId: string, day: number): LpStatement {
    this.#rollDays()
    const statement = this.#statements.get(`${lpId}:${day}`)
    if (!statement) {
      if (day < this.#firstDayKept()) {
        throw new NoLongerKeptError(`${lpId} no longer keeps its statement for day ${day}`)
      }
      // Every day that the venue saw end has a statement. A day that is over and has none ended before the venue
      // first began, as on a host whose simulator came up after a turn: it never had one, and never will.
      if (day < this.#openDay) {
        throw new NoLongerKeptError(
          `${lpId} keeps no statement for day ${day}: the simulator began after that day ended`,
        )
      }
      throw new RangeError(`${lpId} has no statement for day ${day} yet`)
    }
    return statement
  }

  /**
   * Sends an order to a provider. The report comes back after the provider's round trip.
   * It never throws for a reason of the market: a rejection is a report.
   */
  async execute(order: HedgeOrder): Promise<ExecutionReport> {
    const lp = lpOf(order.lpId)
    const instrument = instrumentOf(order.symbolId)
    const sentAt = this.#scheduler.now()
    const number = (this.#sequence += 1)

    if (!this.#quotes.isConnected(lp.id, sentAt)) {
      await this.#scheduler.sleep(DISCONNECT_TIMEOUT_MS)
      return this.#reject(order, number, 'DISCONNECTED')
    }
    await this.#scheduler.sleep(lp.latencyMs)
    this.#rollDays()
    // Nothing is between a record and the accounts here: the venue can be written down whole.
    this.#quiet()
    const now = this.#scheduler.now()

    if (this.#orderIds.has(`${lp.id}:${order.orderId}`))
      return this.#reject(order, number, 'DUPLICATE')
    this.#keep({ t: 'taken', lpId: lp.id, orderId: order.orderId, atMs: now })
    this.#orderIds.set(`${lp.id}:${order.orderId}`, now)
    if (!this.#quotes.isConnected(lp.id, now)) return this.#reject(order, number, 'DISCONNECTED')
    if (order.size <= 0n || order.size % lp.lotSize !== 0n)
      return this.#reject(order, number, 'LOT_SIZE')

    const firm = lp.firm && order.quotedAtMs !== undefined
    const book = this.#quotes.bookOf(lp, instrument, firm ? (order.quotedAtMs ?? now) : now)
    if (!book) return this.#reject(order, number, 'CLOSED')

    // A provider that is quoting away from the market does not trade at those prices.
    const chance = randomStream(
      this.#market.config.seed,
      `orders:${lp.id}`,
      this.#market.dayAt(now),
    ).uniform(number)
    const drillRate = this.#quotes
      .eventsAt('hedgeReject', now)
      .filter((event) => !event.lpIds || event.lpIds.includes(lp.id))
      .reduce((highest, event) => Math.max(highest, event.rejectRate), 0)
    const rejectRate = firm ? drillRate : Math.max(lp.rejectRate, drillRate)
    if (this.#quotes.outlierBps(lp.id, now) !== 0 || chance < rejectRate) {
      return this.#reject(order, number, 'LAST_LOOK')
    }

    let wanted = order.size
    let reason: RejectReason | undefined
    if (instrument.kind === 'stock' && order.side === 'sell') {
      const held = this.positionOf(lp.id, order.symbolId)
      const closing = held > 0n ? (held < wanted ? held : wanted) : 0n
      const lendable = (BORROW[lp.id]?.shares ?? 0n) + (held < 0n ? held : 0n)
      let opening = wanted - closing
      if (opening > 0n && lp.sourceClass === 'dma' && this.shortSaleRestricted(order.symbolId)) {
        opening = 0n
        reason = 'SHORT_SALE_RESTRICTED'
      } else if (opening > lendable) {
        opening = lendable > 0n ? lendable - (lendable % lp.lotSize) : 0n
        reason = 'NO_BORROW'
      }
      wanted = closing + opening
      if (wanted === 0n) return this.#reject(order, number, reason ?? 'NO_BORROW')
    }

    const fills = this.#sweep(
      firm ? this.#firstLevel(book, order.side) : order.side === 'buy' ? book.asks : book.bids,
      order,
      wanted,
      lp,
    )
    const filledSize = fills.reduce((sum, fill) => sum + fill.size, 0n)
    if (filledSize === 0n) {
      const side = order.side === 'buy' ? book.asks : book.bids
      return this.#reject(
        order,
        number,
        side.some((level) => level.size > 0n) ? 'PRICE' : 'NO_LIQUIDITY',
      )
    }

    const notionalPx = fills.reduce((sum, fill) => sum + fill.px * fill.size, 0n)
    const commissionPx = divCeil(notionalPx * lp.commissionBps, 10_000n)
    if (this.#wouldBreakMargin(lp, order, filledSize, now))
      return this.#reject(order, number, 'MARGIN')
    if (lp.sourceClass === 'dma') {
      for (const fill of fills) {
        this.#exchange.take(
          order.symbolId,
          now,
          order.side === 'buy' ? 'ask' : 'bid',
          fill.px,
          fill.size,
        )
      }
    }

    const report: ExecutionReport = {
      reportId: `${lp.id}-${number}`,
      lpId: lp.id,
      orderId: order.orderId,
      symbolId: order.symbolId,
      side: order.side,
      orderedSize: order.size,
      filledSize,
      notionalPx,
      fills,
      commissionPx,
      status: filledSize === order.size ? 'filled' : 'partial',
      ...(filledSize < order.size && reason ? { reason } : {}),
      timeMs: now,
    }
    // Written down first: from here on the provider has executed the order, whatever becomes of the answer.
    this.#keep({ t: 'report', report })
    this.#book(report)
    this.#file(report)
    return report
  }

  // ------------------------------------------------------------------ inside

  #account(lpId: string): Account {
    const account = this.#accounts.get(lpId)
    if (!account) throw new RangeError(`there is no liquidity provider ${lpId}`)
    return account
  }

  #reject(order: HedgeOrder, number: number, reason: RejectReason): ExecutionReport {
    const report: ExecutionReport = {
      reportId: `${order.lpId}-${number}`,
      lpId: order.lpId,
      orderId: order.orderId,
      symbolId: order.symbolId,
      side: order.side,
      orderedSize: order.size,
      filledSize: 0n,
      notionalPx: 0n,
      fills: [],
      commissionPx: 0n,
      status: 'rejected',
      reason,
      timeMs: this.#scheduler.now(),
    }
    this.#keep({ t: 'report', report })
    this.#file(report)
    return report
  }

  /** Puts a report where it is found again: by the provider's id for it, and by the desk's id for the order. */
  #file(report: ExecutionReport): void {
    this.#reports.set(report.reportId, report)
    // A duplicate must not hide what the provider made of the order the first time.
    if (report.reason !== 'DUPLICATE') this.#byOrder.set(`${report.lpId}:${report.orderId}`, report)
  }

  #firstLevel(book: LpBook, side: Side): readonly Level[] {
    return (side === 'buy' ? book.asks : book.bids).slice(0, 1)
  }

  /** Takes what the levels offer inside the order's limit, in whole lots. */
  #sweep(levels: readonly Level[], order: HedgeOrder, wanted: bigint, lp: LpSpec): Level[] {
    const fills: Level[] = []
    let left = wanted
    for (const level of levels) {
      if (left === 0n) break
      const inside = order.side === 'buy' ? level.px <= order.limitPx : level.px >= order.limitPx
      if (!inside) break
      const take = level.size < left ? level.size - (level.size % lp.lotSize) : left
      if (take <= 0n) continue
      fills.push({ px: level.px, size: take })
      left -= take
    }
    return fills
  }

  #marginAt(
    lp: LpSpec,
    markOf: (symbolId: number) => Px,
    extra?: { symbolId: number; size: bigint },
  ): bigint {
    let marginPx = 0n
    const account = this.#account(lp.id)
    const symbols = new Set([...account.positions.keys(), ...(extra ? [extra.symbolId] : [])])
    for (const symbolId of symbols) {
      const held =
        (account.positions.get(symbolId)?.size ?? 0n) +
        (extra?.symbolId === symbolId ? extra.size : 0n)
      const size = held < 0n ? -held : held
      marginPx += divCeil(size * markOf(symbolId) * lp.marginBps, 10_000n)
    }
    return marginPx
  }

  #wouldBreakMargin(lp: LpSpec, order: HedgeOrder, filledSize: bigint, now: number): boolean {
    const change = {
      symbolId: order.symbolId,
      size: order.side === 'buy' ? filledSize : -filledSize,
    }
    const before = this.#marginAt(lp, (symbolId) => this.#market.priceAt(symbolId, now))
    const after = this.#marginAt(lp, (symbolId) => this.#market.priceAt(symbolId, now), change)
    // A fill that lowers the margin in use is always taken.
    return after > before && after > lp.marginLimitJpy * 10_000n
  }

  /** Puts a report's fills through the account: oldest lots are closed first. */
  #book(report: ExecutionReport): void {
    const account = this.#account(report.lpId)
    let position = account.positions.get(report.symbolId)
    if (!position) {
      position = { size: 0n, lots: [] }
      account.positions.set(report.symbolId, position)
    }
    const direction = report.side === 'buy' ? 1n : -1n
    for (const [index, fill] of report.fills.entries()) {
      let left = fill.size
      // Against lots of the other side first.
      while (left > 0n && position.size * direction < 0n) {
        const lot = position.lots[0]
        if (!lot) break
        const matched = lot.size < left ? lot.size : left
        // A long lot was bought at lot.px and is sold here. A short lot was sold at lot.px and is bought back here.
        account.realisedPx +=
          direction < 0n ? (fill.px - lot.px) * matched : (lot.px - fill.px) * matched
        lot.size -= matched
        if (lot.size === 0n) position.lots.shift()
        position.size += direction * matched
        left -= matched
      }
      if (left > 0n) {
        position.lots.push({ size: left, px: fill.px })
        position.size += direction * left
      }
      account.trades.push({
        tradeId: `${report.reportId}:${index + 1}`,
        reportId: report.reportId,
        timeMs: report.timeMs,
        symbolId: report.symbolId,
        side: report.side,
        size: fill.size,
        px: fill.px,
        // The commission of a report sits on its first line.
        commissionPx: index === 0 ? report.commissionPx : 0n,
      })
    }
    account.commissionPx += report.commissionPx
    if (position.size === 0n) account.positions.delete(report.symbolId)
  }

  #afterClose(nowMs: number): boolean {
    // The afternoon session ends when 60% of the day is gone.
    return this.#market.dayShareAt(nowMs) >= 0.6
  }

  /**
   * Closes every day that is over at `nowMs`: interest, then the statement.
   * @param live False while records are read back: nothing is written down whole in the middle of that.
   */
  #rollDays(nowMs: number = this.#scheduler.now(), live = true): void {
    const today = this.#market.dayAt(Math.max(nowMs, this.#market.config.clock.epochMs))
    if (this.#openDay >= today) return
    for (; this.#openDay < today; this.#openDay += 1) {
      const day = this.#openDay
      const markOf = (symbolId: number): Px => {
        const symbolDay = this.#market.dayOf(symbolId, day)
        return instrumentOf(symbolId).kind === 'stock' ? symbolDay.closePx : symbolDay.nextOpenPx
      }
      for (const lp of LPS) {
        const account = this.#account(lp.id)
        let financingPx = 0n
        const positions: LpPositionLine[] = []
        for (const [symbolId, position] of account.positions) {
          const markPx = markOf(symbolId)
          financingPx += financingOf(lp, instrumentOf(symbolId), position.size, markPx)
          positions.push({
            symbolId,
            size: position.size,
            costPx: position.lots.reduce((sum, lot) => sum + lot.px * lot.size, 0n),
            markPx,
          })
        }
        account.balancePx += account.realisedPx - account.commissionPx - financingPx
        this.#statements.set(`${lp.id}:${day}`, {
          lpId: lp.id,
          day,
          trades: account.trades,
          positions: positions.sort((a, b) => a.symbolId - b.symbolId),
          realisedPx: account.realisedPx,
          commissionPx: account.commissionPx,
          financingPx,
          balancePx: account.balancePx,
          marginPx: this.#marginAt(lp, markOf),
        })
        account.trades = []
        account.realisedPx = 0n
        account.commissionPx = 0n
      }
    }
    if (live) this.#quiet()
  }
}

/** The number in a provider's id for a report: `LP-01-17` is its seventeenth. */
function numberOf(reportId: string): number {
  return Number(reportId.slice(reportId.lastIndexOf('-') + 1))
}

/**
 * One day's interest on a position at a provider. Positive: the desk pays.
 *
 * A long pays the benchmark rate plus the provider's markup. A short receives the benchmark
 * rate less the markup and, for a stock, less the borrow fee: if that is negative, the
 * short pays. What the desk pays rounds up and what it receives rounds down.
 */
export function financingOf(lp: LpSpec, instrument: Instrument, size: bigint, markPx: Px): bigint {
  const notionalPx = (size < 0n ? -size : size) * markPx
  const perYear = 365n * 10_000n
  if (size > 0n)
    return divCeil(notionalPx * (FINANCING.benchmarkBps + FINANCING.lpMarkupBps), perYear)
  const borrowBps = instrument.kind === 'stock' ? (BORROW[lp.id]?.feeBps ?? 0n) : 0n
  const receiveBps = FINANCING.benchmarkBps - FINANCING.lpMarkupBps - borrowBps
  return receiveBps >= 0n
    ? -divFloor(notionalPx * receiveBps, perYear)
    : divCeil(notionalPx * -receiveBps, perYear)
}
