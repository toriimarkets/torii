import {
  clockAt,
  HATCH_AFTER_DAYS,
  INSTRUMENTS,
  nothingLeftAt,
  rateReductionSize,
  RISK,
  STARTING_VALUES,
  stockReductionSize,
  type Instrument,
  type PositionSide,
  type Px,
} from '@desk/params'
import type { Slot, Store } from '@desk/runtime'
import { LOCK, SYMBOL_STATE, type Terms } from '@desk/sdk'
import type { Address } from 'viem'
import type { PositionBook } from './book.ts'
import type { BudgetBook } from './budget.ts'
import type { DayKeeper } from './day.ts'
import type { KernelOptions } from './kernel.ts'
import type { ForcedExecutor } from './types.ts'

const STOCK_KIND = 1
const FX_SYMBOL = 1
const STOCKS = INSTRUMENTS.filter((instrument) => instrument.kind === 'stock')
const BY_ID = new Map(INSTRUMENTS.map((instrument) => [BigInt(instrument.id), instrument]))
/** The kernel reads the whole book this often. */
const SCAN_EVERY_MS = 5_000
/**
 * An action that is still due after this long is overdue. A reduction is signed, hedged and
 * settled in a few seconds, and the look after that no longer finds it due.
 */
const OVERDUE_AFTER_MS = 60_000
/**
 * The pace at which requests to close are answered: so many under way at once, and so many begun in
 * any minute. A client asks with a transaction of its own, which nothing of the desk's counts, and each
 * answer is a hedge, a fill in the relayer's line and some requests to the node.
 */
const CLOSES_AT_ONCE = 2
const CLOSES_A_MINUTE = 4
const MINUTE_MS = 60_000
/** The window of the node budget, over which the answers' share is counted. */
const BUDGET_WINDOW_MS = STARTING_VALUES.nodeRequestsOverMinutes * MINUTE_MS
/**
 * How many answers to requests to close the kernel begins in any window of the node budget: what the answers' share has
 * room for, or as many as the requests standing need to be begun in time, up to what the most share has room for.
 */
export function answersInTheWindow(nodeRequestsAMinute: number, needed: number): number {
  const window = nodeRequestsAMinute * STARTING_VALUES.nodeRequestsOverMinutes
  const room = (bps: number): number =>
    Math.floor((window * bps) / 10_000 / STARTING_VALUES.closeAnswerRequests)
  const share = room(STARTING_VALUES.closeAnswersShareBps)
  return Math.min(room(STARTING_VALUES.closeAnswersMostShareBps), Math.max(share, needed))
}

/**
 * How many answers a window of the node budget must hold for each request to be begun by its time, the requests taken
 * in the order of their turns. With M in a window, of which `begunInWindow` are begun already, the next ones are begun
 * at once until the window holds M, and then one each time an answer of the window before is a window old: the k-th
 * at about k + begun - M windows divided by M from now. One whose time is past needs all there are.
 */
export function answersNeeded(
  byWhenInTurn: readonly number[],
  nowMs: number,
  begunInWindow: number,
): number {
  let needed = 0
  for (const [index, byWhen] of byWhenInTurn.entries()) {
    const left = byWhen - nowMs
    if (left <= 0) return Number.MAX_SAFE_INTEGER
    const ahead = index + 1 + begunInWindow
    needed = Math.max(needed, Math.ceil((ahead * BUDGET_WINDOW_MS) / (BUDGET_WINDOW_MS + left)))
  }
  return needed
}

/** A request to close that a look found, to be answered in its turn. */
export interface Asked {
  readonly key: string
  readonly account: Address
  readonly symbolId: bigint
  readonly size: bigint
  /** When it was asked, in Unix seconds, as the chain has it: in its turn, the oldest is answered first. */
  readonly askedAt: number
}

/**
 * The requests that wait, in the order in which they are begun: one line across the accounts. Each account stands in
 * it by its oldest request, from when that was asked, and an account that has had a close begun since stands from then,
 * behind whoever asked before that. So a request waits for at most one close of each account that stood in the line
 * before it, however many requests each holds, and no account's or burst's requests all go before somebody who asked
 * in between. Of an account's own requests, one not tried yet goes before one that was, and then the oldest.
 *
 * `begunMs` is when a close of each account was last begun, and `triedMs` when each request was last tried.
 */
export function inTurn(
  waiting: readonly Asked[],
  begunMs: ReadonlyMap<string, number>,
  triedMs: ReadonlyMap<string, number>,
  nowMs: number,
): Asked[] {
  const byAccount = new Map<string, Asked[]>()
  for (const one of waiting) {
    const account = one.account.toLowerCase()
    const requests = byAccount.get(account) ?? []
    requests.push(one)
    byAccount.set(account, requests)
  }
  const tried = (one: Asked): number => triedMs.get(one.key) ?? 0
  const standsFrom = new Map<string, number>()
  for (const [account, requests] of byAccount) {
    requests.sort(
      (a, b) => tried(a) - tried(b) || a.askedAt - b.askedAt || (a.key < b.key ? -1 : 1),
    )
    const oldest = Math.min(...requests.map((one) => one.askedAt)) * 1_000
    standsFrom.set(account, Math.max(oldest, begunMs.get(account) ?? 0))
  }
  const order: Asked[] = []
  // An account whose request is taken stands again behind every account there is: from a moment after now, in order.
  let behind = nowMs
  while (byAccount.size > 0) {
    let next: string | undefined
    let from = Number.POSITIVE_INFINITY
    for (const [account, at] of standsFrom) {
      if (at < from || (at === from && next !== undefined && account < next)) {
        next = account
        from = at
      }
    }
    if (next === undefined) break
    const requests = byAccount.get(next) ?? []
    const first = requests.shift()
    if (first) order.push(first)
    if (requests.length === 0) {
      byAccount.delete(next)
      standsFrom.delete(next)
    } else {
      behind += 1
      standsFrom.set(next, behind)
    }
  }
  return order
}

/** What the desk must do about a position without its client. */
export type ForcedKind =
  'reduce' | 'take over' | 'close a takeover' | 'reduce for the budget' | 'close on request'

/**
 * The fewest units a reduction can be hedged in right now: the smallest lot of a provider that
 * shows a price on the side the hedge is closed on. With a provider that trades single shares
 * a reduction is exact. With the exchange's board lots alone it is a whole number of lots,
 * because a reduction that cannot be hedged does not happen at all.
 */
export function hedgeLot(
  view: KernelOptions['view'],
  instrument: Instrument,
  side: PositionSide,
): bigint {
  let smallest: bigint | null = null
  for (const { source, book } of view.look(instrument.id).books) {
    // A long is reduced by selling the hedge to somebody's bid. A short, by buying at an ask.
    const shown = side === 'long' ? book.bids : book.asks
    if (!source.tradable || shown.length === 0) continue
    if (smallest === null || source.lotSize < smallest) smallest = source.lotSize
  }
  return smallest ?? RISK.boardLotShares
}

/**
 * Whether anybody would take the other side of a position's close right now: a provider that can
 * be traded with shows a price there. In a stock locked at its limit nobody does on one side.
 */
export function hedgeable(
  view: KernelOptions['view'],
  instrument: Instrument,
  side: PositionSide,
): boolean {
  return view
    .look(instrument.id)
    .books.some(
      ({ source, book }) => source.tradable && (side === 'long' ? book.bids : book.asks).length > 0,
    )
}

/** An action the kernel has found due at every look for a while, and that is still not done. */
export interface OverdueAction {
  readonly kind: ForcedKind
  readonly symbolId: number
  /** When the kernel first found it due. */
  readonly sinceMs: number
}

const abs = (value: bigint): bigint => (value < 0n ? -value : value)

/**
 * Decides which positions the desk must act on without their clients, and has the engine
 * act.
 *
 * A stock position whose margin no longer reaches the far end of today's band is reduced
 * at once. One that would not reach the far end of tomorrow's is reduced before the close,
 * or as soon as the stock has used 70% of its limit, and at night if the official close
 * left it short after all. A position in the index or the currency pair is reduced when
 * its equity falls below maintenance. Each reduction is the smallest that brings the rest
 * back inside the rule.
 *
 * In a stock locked at its limit nothing can be reduced: there is no price to hedge at. A
 * position on the losing side with nothing left at the limit price is taken over, while
 * the kernel sees the lock with its own eyes. Once the stock trades again, what was taken
 * over is closed, and what is under-margined is reduced, frozen onchain or not: only a
 * person reopens a stock, and the desk does not wait for that to cut its risk.
 */
export class Liquidator {
  readonly #o: KernelOptions
  readonly #day: DayKeeper
  readonly #budget: BudgetBook
  readonly #underWay = new Set<string>()
  /**
   * Every action that the last look found due, with when a look first found it due. The
   * kernel decides and the engine acts: this is how the kernel knows of an engine that
   * answers and does not act, or cannot.
   */
  readonly #due = new Map<string, OverdueAction>()
  /** Has the kernel drop the fills the chain has taken in, so that their positions are read as they now are. */
  readonly #settle: () => Promise<void>
  /** When each close on request of the last minute was begun. Written down: a restart keeps the pace. */
  #closesBegun: readonly number[]
  readonly #closesBegunSlot: Slot<readonly number[]>
  /**
   * When the close of each request that still stands was last begun. A request whose close did nothing,
   * as one that the hour's ceiling on profit holds back, waits behind those that were not tried yet. Kept
   * in memory only: a kernel that starts again takes the oldest first, and the turns from there.
   */
  readonly #lastBegunMs = new Map<string, number>()
  /**
   * When a close of each account that has a request standing on the chain was last begun, by account: from then the
   * account stands in the line of the turns again, behind whoever asked before (`inTurn`). In memory, as the turns
   * above.
   */
  readonly #accountBegunMs = new Map<string, number>()
  #scans = 0
  #executor: ForcedExecutor | undefined
  #running = false
  #busy = false

  constructor(
    options: KernelOptions,
    day: DayKeeper,
    budget: BudgetBook,
    store: Store,
    settle: () => Promise<void>,
  ) {
    this.#o = options
    this.#day = day
    this.#budget = budget
    this.#settle = settle
    this.#closesBegunSlot = store.slot<readonly number[]>('closes-begun')
    this.#closesBegun = this.#closesBegunSlot.read() ?? []
  }

  /** Who carries the decisions out. Until there is one, the kernel only watches. */
  setExecutor(executor: ForcedExecutor): void {
    this.#executor = executor
  }

  start(): void {
    if (this.#running) return
    this.#running = true
    this.#tick()
  }

  stop(): void {
    this.#running = false
  }

  #tick(): void {
    if (!this.#running) return
    const { scheduler } = this.#o
    scheduler.setTimeout(() => {
      this.#tick()
    }, SCAN_EVERY_MS)
    if (this.#busy) return
    this.#busy = true
    scheduler.spawn(async () => {
      try {
        await this.scan()
      } finally {
        this.#busy = false
      }
    })
  }

  /**
   * How many units of a position the desk may take off at a price right now. Zero if the
   * position is inside the rules. The kernel signs no forced reduction larger than this.
   */
  reductionSize(
    instrument: Instrument,
    terms: Terms,
    book: PositionBook,
    pricePx: Px,
    fxPx: Px,
  ): bigint {
    const size = abs(book.size)
    if (size === 0n) return 0n
    const side: PositionSide = book.size > 0n ? 'long' : 'short'
    if (terms.kind !== STOCK_KIND) {
      return rateReductionSize({
        side,
        size,
        entryPx: book.entryPx,
        margin: book.margin,
        pricePx,
        fxPx,
        maintenanceBps: terms.mmBps,
        // Back to halfway between maintenance and the initial margin.
        restoreBps: (terms.mmBps + terms.imBps) / 2n,
        feeBps: terms.liquidationFeeBps,
        step: instrument.sizeStep,
        // A long in the currency pair is held to maintenance on what the yen it owes are worth.
        pairLong: terms.isCurrencyPair && side === 'long',
      })
    }
    // With the exchange's board lots alone a reduction rounds up to a lot.
    const lot = hedgeLot(this.#o.view, instrument, side)
    const reduceFor = (band: { lowPx: Px; highPx: Px }): bigint =>
      stockReductionSize({
        side,
        size,
        entryPx: book.entryPx,
        margin: book.margin,
        band,
        fxFloorPx: terms.fxFloor,
        pricePx,
        fxPx,
        feeBps: terms.liquidationFeeBps,
        lot,
      })
    const today = reduceFor({ lowPx: terms.low, highPx: terms.high })
    if (today > 0n) return today
    if (terms.nextHigh === 0n || !this.#day.nextDayCheckDue(instrument.id)) return 0n
    return reduceFor({ lowPx: terms.nextLow, highPx: terms.nextHigh })
  }

  /**
   * How many units of a position the desk closes right now because its owner asked it to: all
   * of it, as far as it can be hedged at this moment. Zero if nobody asked. The kernel signs no
   * close on request larger than the position, and none that was not asked for.
   *
   * A client asks when an order cannot do it: the symbol is frozen, or the desk takes no order.
   * The desk answers in every state of the symbol but a pause, a few requests at a time. What it
   * cannot hedge now stays asked for, and two simulated days after the request the client can
   * close without the desk.
   */
  requestedSize(
    instrument: Instrument,
    position: { readonly size: bigint; readonly closeRequestedAt: number },
  ): bigint {
    const whole = abs(position.size)
    if (whole === 0n || position.closeRequestedAt === 0) return 0n
    const side: PositionSide = position.size > 0n ? 'long' : 'short'
    // Where nobody takes the other side, as in a stock locked against the position, nothing is due now.
    if (!hedgeable(this.#o.view, instrument, side)) return 0n
    if (instrument.kind !== 'stock') return whole
    // With the exchange's board lots alone the odd lot waits for a provider that trades single shares.
    const lot = hedgeLot(this.#o.view, instrument, side)
    return whole - (whole % lot)
  }

  /**
   * Whether the desk should take a position over: the stock is locked against it and
   * nothing is left at the limit.
   *
   * Frozen onchain is not enough. A stock stays frozen until a person reopens it, long
   * after it has come off its limit, and a position must not be closed at a limit price
   * the market has left. The kernel must see the lock now.
   */
  takeoverDue(symbolId: number, terms: Terms, book: PositionBook, fxPx: Px): boolean {
    if (
      terms.kind !== STOCK_KIND ||
      terms.state !== SYMBOL_STATE.frozen ||
      terms.lock === LOCK.none
    )
      return false
    if (terms.bandDay !== terms.today || book.size === 0n) return false
    if (!this.#day.lockedNow(symbolId)) return false
    const isLong = book.size > 0n
    // A stock locked at its upper limit hurts shorts. At its lower limit, longs.
    if (isLong !== (terms.lock === LOCK.down)) return false
    const limitPx = isLong ? terms.low : terms.high
    return nothingLeftAt(
      isLong ? 'long' : 'short',
      abs(book.size),
      book.entryPx,
      book.margin,
      limitPx,
      fxPx,
    )
  }

  /**
   * The actions that have been due for longer than a minute. Empty while the desk does what
   * the kernel decides.
   */
  overdue(): OverdueAction[] {
    const now = this.#o.scheduler.now()
    return [...this.#due.values()].filter((action) => now - action.sinceMs >= OVERDUE_AFTER_MS)
  }

  /** Reads every open position and every takeover book once, and has the engine act where it must. */
  async scan(): Promise<void> {
    const executor = this.#executor
    const { reader, positions, limits, view, scheduler, clock } = this.#o
    if (!executor || scheduler.now() < clock.epochMs) return
    const fxPx = view.mark(FX_SYMBOL).px
    // What this look finds due. An action that is no longer found is done, or no longer needed.
    const found = new Map<string, OverdueAction>()
    const due = (key: string, kind: ForcedKind, symbolId: number): void => {
      found.set(key, this.#due.get(key) ?? { kind, symbolId, sinceMs: scheduler.now() })
    }
    // The terms come from what the kernel keeps of the limits contract, so a look at the whole book asks the
    // chain nothing while nothing has changed. What the look decides is checked against the chain when it is signed.
    await this.#settle()
    const asked: Asked[] = []
    // Every request that stands on the chain, whether or not it can be answered at this moment: an account keeps its
    // turn while one does, as through the minutes of the day's roll in which nobody shows a price to hedge at.
    const standing = { keys: new Set<string>(), accounts: new Set<string>() }
    for (const { account, symbolId, position } of await positions.open(reader)) {
      const instrument = BY_ID.get(symbolId)
      if (!instrument) continue
      if (position.closeRequestedAt !== 0 && position.size !== 0n) {
        standing.keys.add(`close:${account}:${symbolId}`)
        standing.accounts.add(account.toLowerCase())
      }
      const symbolTerms = await limits.terms(symbolId)
      if (symbolTerms.paused) {
        // A pause stops forced actions too. Nothing is due that nobody can do.
        this.#due.clear()
        return
      }
      const book: PositionBook = {
        size: position.size,
        entryPx: position.entryPrice,
        margin: position.margin,
        notional: position.notional,
        usage: position.usage,
        second: position.secondUsage,
      }
      const mark = view.mark(instrument.id).px
      const fx = instrument.kind === 'fx' ? mark : fxPx
      if (fx === null) continue

      if (this.takeoverDue(instrument.id, symbolTerms, book, fx)) {
        due(`take:${account}:${symbolId}`, 'take over', instrument.id)
        this.#run(`take:${account}:${symbolId}`, () => executor.takeOver(account, symbolId))
        continue
      }
      // A stock at its limit has nobody to trade with on one side: a reduction there finds no hedge and does nothing.
      if (mark === null) continue
      const size = this.reductionSize(instrument, symbolTerms, book, mark, fx)
      if (size > 0n) {
        due(`reduce:${account}:${symbolId}`, 'reduce', instrument.id)
        this.#run(`reduce:${account}:${symbolId}`, () =>
          executor.forceReduce(account, symbolId, size),
        )
        continue
      }
      // A client who asked the desk to close is answered, in its turn. A reduction that is due goes first: the
      // next look finds what is left of the request.
      const requested = this.requestedSize(instrument, position)
      if (requested > 0n) {
        const key = `close:${account}:${symbolId}`
        due(key, 'close on request', instrument.id)
        asked.push({ key, account, symbolId, size: requested, askedAt: position.closeRequestedAt })
      }
    }
    this.#answer(executor, asked, standing)

    // A loss shrinks every budget the same day: every sixth look, capital is checked against the chain's figure.
    if ((this.#scans += 1) % 6 === 0) {
      try {
        await this.#budget.linkCapital()
      } catch (error) {
        // Capital is what the vault holds and what the providers hold. If the providers cannot be
        // asked, it is not known just now. The look goes on, and capital is checked again half a
        // minute later: a kernel that stopped here could not close what has lost its price either.
        this.#o.logger.warn('capital could not be checked against the chain', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    // What was taken over is closed as soon as the stock can be traded again: not while it is locked, nor before a
    // kernel that started again has seen how it stands, which a kernel that ran on would have.
    const today = clockAt(scheduler.now(), clock).day
    for (const stock of STOCKS) {
      const watch = this.#day.watchOf(stock.id)
      if (this.#day.rolledDay !== today || watch.stressLevel >= 3 || !watch.known) continue
      for (const isLong of [true, false]) {
        const book = await positions.takeoverBook(reader, BigInt(stock.id), isLong)
        if (book.size === 0n) continue
        due(`settle:${stock.id}:${isLong}`, 'close a takeover', stock.id)
        this.#run(`settle:${stock.id}:${isLong}`, () =>
          executor.settleTakeover(BigInt(stock.id), isLong, book.size),
        )
      }
    }
    this.#due.clear()
    for (const [key, action] of found) this.#due.set(key, action)
  }

  /**
   * Has the engine close what was asked, at a pace: two under way at once, four begun in any minute at the most, and in
   * any ten minutes as many as the answers' share of the node budget has room for, ten at the starting values. A
   * request sent to the contract costs its client gas of its own and nothing that the open API counts, and each answer
   * is a hedge, a fill in the relayer's line and some ten requests to the node. Answered all at once, a burst of
   * requests would take the line that the fills of locked orders wait in, and what the desk may ask its node, from
   * everybody: forty requests at four a minute took the desk past its whole budget while one client traded.
   *
   * No request waits for the hatch because others asked before it. Each is to be begun within 85% of the two simulated
   * days after which its owner may close without the desk (`closeAnsweredWithinBps`), and where the requests that stand
   * need more answers in ten minutes for that, in the order of their turns, the kernel begins as many as they need, up
   * to what half the budget has room for (`closeAnswersMostShareBps`): twenty at the starting values. How young a
   * request is takes nothing off the pace. What is not begun now is found again at a later look.
   *
   * The turns are one line across the accounts (`inTurn`): each account stands in it by its oldest request, and one
   * that has had a close begun stands again from then. An account keeps its place while a request of its stands on the
   * chain, also through a while in which nobody shows a price to hedge it at.
   */
  #answer(
    executor: ForcedExecutor,
    asked: readonly Asked[],
    standing: { readonly keys: ReadonlySet<string>; readonly accounts: ReadonlySet<string> },
  ): void {
    const now = this.#o.scheduler.now()
    const begun = this.#closesBegun.filter((at) => now - at < BUDGET_WINDOW_MS)
    const lastMinute = begun.filter((at) => now - at < MINUTE_MS).length
    for (const key of this.#lastBegunMs.keys()) {
      if (!standing.keys.has(key)) this.#lastBegunMs.delete(key)
    }
    for (const account of this.#accountBegunMs.keys()) {
      if (!standing.accounts.has(account)) this.#accountBegunMs.delete(account)
    }
    const waiting = inTurn(
      asked.filter((one) => !this.#underWay.has(one.key)),
      this.#accountBegunMs,
      this.#lastBegunMs,
      now,
    )
    const hatchMs = HATCH_AFTER_DAYS * this.#o.clock.daySeconds * 1_000
    const within = Math.floor((hatchMs * STARTING_VALUES.closeAnsweredWithinBps) / 10_000)
    const most = answersInTheWindow(
      this.#o.nodeRequestsAMinute ?? STARTING_VALUES.nodeRequestsAMinute,
      answersNeeded(
        waiting.map((one) => one.askedAt * 1_000 + within),
        now,
        begun.length,
      ),
    )
    let underWay = [...this.#underWay].filter((key) => key.startsWith('close:')).length
    const answered: Asked[] = []
    let thisMinute = lastMinute
    for (const next of waiting) {
      if (underWay >= CLOSES_AT_ONCE || thisMinute >= CLOSES_A_MINUTE || begun.length >= most) break
      begun.push(now)
      thisMinute += 1
      underWay += 1
      this.#lastBegunMs.set(next.key, now)
      this.#accountBegunMs.set(next.account.toLowerCase(), now)
      answered.push(next)
    }
    if (begun.length !== this.#closesBegun.length || answered.length > 0) {
      // Written down before the engine is told: a kernel that starts again keeps the pace.
      this.#closesBegun = begun
      this.#closesBegunSlot.write(begun)
    }
    for (const one of answered) {
      this.#run(one.key, () => executor.closeOnRequest(one.account, one.symbolId, one.size))
    }
  }

  /** Starts an action unless the same one is still under way. */
  #run(key: string, action: () => Promise<void>): void {
    if (this.#underWay.has(key)) return
    this.#underWay.add(key)
    this.#o.scheduler.spawn(async () => {
      try {
        await action()
      } catch (error) {
        this.#o.logger.error('a forced action failed', {
          key,
          error: error instanceof Error ? error.message : String(error),
        })
      } finally {
        this.#underWay.delete(key)
      }
    })
  }
}
