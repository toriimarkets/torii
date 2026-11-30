import {
  BUDGET_CURE_SECONDS,
  clockAt,
  countedAgainst,
  daySchedule,
  dayStartMs,
  DEFAULT_SIM_DAY_SECONDS,
  INSTRUMENTS,
  nextExpansionState,
  NO_EXPANSION,
  ONCHAIN,
  RISK,
  scenarioFrom,
  STARTING_VALUES,
  type Direction,
  type ExpansionState,
  type Instrument,
  type Px,
} from '@desk/params'
import { encodeRecord, type Slot, type Store } from '@desk/runtime'
import { LOCK, SYMBOL_STATE, WouldRevertError, type DayRoll, type OnchainSymbol } from '@desk/sdk'
import type { SideCounter } from './count.ts'
import type { KernelOptions } from './kernel.ts'

/** How a stock stands against its daily limit, as the kernel sees it. */
export interface LimitWatch {
  /** The share of the day's limit the price has used, in basis points, and on which side. */
  readonly usedBps: bigint
  readonly side: Direction | null
  /** Level 2 or more: no new positions. Level 3: locked at the limit. */
  readonly stressLevel: 0 | 2 | 3
  /**
   * False for a stock that a kernel which started again has not looked at, where no look that a kernel which ran on
   * would hold now was written down: it may stand at its limit. Nothing opens in it and nothing taken over in it is
   * closed until a look of the session replaces it. A kernel that ran on holds the session's last look instead.
   */
  readonly known: boolean
}

interface StockDay {
  /** The simulated day this is the state of. -1: none yet. */
  day: number
  expansion: ExpansionState
  /** The day on which the kernel last saw to the wider limit that the expansion calls for. */
  expandedOn: number
  /** Whether the kernel watched the stock today, and whether it ever saw it away from a limit. */
  watched: boolean
  away: boolean
  /** Consecutive looks that found the stock at a limit with nobody on the other side. */
  lockedLooks: number
  /**
   * Consecutive looks of the session that found the stock frozen onchain with a lock and trading away from
   * the limit of that lock: the lock has ended, and the freeze stands until a person lifts it.
   */
  awayFromLockLooks: number
  /** When the kernel last looked at the stock against its limit. */
  lookedAtMs: number
  frozenFor: Direction | null
  earlyCheckDone: boolean
  /** The side and the share of the limit at which tomorrow's band was last announced early. */
  earlyCheckSide: Direction | null
  earlyCheckAtBps: bigint
  watch: LimitWatch
}

/** What the keeper writes down of a stock's day: everything that the chain and the market do not give back. */
type KeptStock = Pick<
  StockDay,
  | 'day'
  | 'expansion'
  | 'expandedOn'
  | 'watched'
  | 'away'
  | 'frozenFor'
  | 'earlyCheckDone'
  | 'earlyCheckSide'
  | 'earlyCheckAtBps'
> &
  // Written since a kernel that started again outside a session could hold nothing of how its stocks stood: a keeper
  // of before leaves them out, and a stock it kept is not known until a look of the session. Written again when a
  // session ends, with the time of its last look.
  Partial<Pick<StockDay, 'watch' | 'lockedLooks' | 'lookedAtMs'>>

/** The announcements of tomorrow's band in a day: three before the close, and one after it. */
type Round = 'first' | 'second' | 'late' | 'final'

/** What the keeper writes down, so that a kernel that starts again keeps the same day. */
interface KeptDay {
  readonly announcedDay: number
  /** Left out by a keeper of before the second announcement of the pre-close window. */
  readonly secondAnnouncedDay?: number
  readonly lateAnnouncedDay: number
  readonly finalAnnouncedDay: number
  /** Until when the clients of a side that stands over its budget have to bring it back themselves. */
  readonly cureUntilMs?: number
  /** The close each symbol is counted from, as this kernel named it. */
  readonly named?: Readonly<Record<string, Px>>
  /** When the keeper last looked at the stocks against their limits. */
  readonly lookedAtMs: number
  readonly stocks: Readonly<Record<string, KeptStock>>
}

const QUIET: LimitWatch = { usedBps: 0n, side: null, stressLevel: 0, known: true }
/** A stock of which a kernel that started again holds no look that a kernel which ran on would hold. */
const UNKNOWN: LimitWatch = { usedBps: 0n, side: null, stressLevel: 0, known: false }
const STOCKS = INSTRUMENTS.filter((instrument) => instrument.kind === 'stock')
const RATES = INSTRUMENTS.filter((instrument) => instrument.kind !== 'stock')
const ALL = INSTRUMENTS.map((instrument) => instrument.id)
/** The kernel looks at every stock's limit this often. */
const LOOK_EVERY_MS = 5_000
/** A stock frozen with a lock that this many looks in a row find away from that limit has a lock that ended. */
const LOCK_ENDED_LOOKS = 2
/** A stock that this many looks in a row find at its limit with nobody on the other side is locked there. */
const LOCKED_LOOKS = 2
/**
 * The pre-close window opens with the first announcement of tomorrow's band. A second goes out this
 * long before the close, in seconds of a default day: from the price of that moment, so that a client
 * sees in time what the margin will lack.
 */
const SECOND_ANNOUNCEMENT_SECONDS = 90
/** The last announcement before the close goes out this long before it. What it leaves short is reduced. */
const LATE_ANNOUNCEMENT_SECONDS = 15
/**
 * Past 70% of its limit a stock's band for tomorrow follows the price: it is announced again
 * each time the price has gone this much further, in basis points of the limit.
 */
const FOLLOW_STEP_BPS = 500n
/**
 * A stretch of a session that the kernel did not watch counts as one in which the stock
 * traded away from its limit, once it is longer than this many seconds of a default day. A
 * restart is shorter. An outage is not, and widens no limit on a guess.
 */
const BLIND_SECONDS = 150
/** The time of the last look is written down again once it has moved on by this much. */
const KEEP_LOOK_EVERY_MS = 30_000
/** The roll of a symbol that the contract refused is tried again this often. */
const RETRY_ROLL_MS = 30_000

const clamp = (value: Px, low: Px, high: Px): Px =>
  value < low ? low : value > high ? high : value

/**
 * Keeps the day for the contracts, with the risk signer's key.
 *
 * When a simulated day starts it sets every symbol's band from the close before: a stock's
 * from the exchange's official close, the index's and the currency pair's from the mark at
 * that moment. Before the stock market closes it announces tomorrow's band from a
 * provisional close, so that what would be under-margined tomorrow can be reduced today.
 * After the close it announces the band once more, from the official close: the last
 * seconds of the session can move a price, and what they leave short is reduced at night.
 *
 * The settlement contract counts what each side of a symbol uses of its budget against a
 * base that this keeper sets: with the roll, with each announcement, and by day with a step
 * whenever the price has moved half of what the contract allows between a count and a
 * fill. Each of these can start a count of a stock's sides, and until a side is counted
 * nothing opens on it. So before each the keeper has the kernel promise nothing new in the
 * stocks concerned, and right behind each it has the sides counted.
 *
 * It watches each stock against its limit. At 70% of the limit the next-day check comes
 * early, and follows the price from there on. At 80% nothing new is opened. A stock that
 * sits at its limit with nobody on the other side is frozen onchain, and only a person can
 * reopen it. After two such days the limit on that side is four times as wide on the
 * third, as the exchange's rule says.
 *
 * Some of what it knows is on the chain and some in the market. The rest it writes down:
 * which announcements of the day have gone out, and for each stock how the day went so far
 * and what the rule of the two days says about tomorrow. A kernel that starts again keeps
 * the same day. Until it has looked at the stocks itself, it is not `warm`, and the kernel
 * signs nothing that opens.
 */
export class DayKeeper {
  readonly #o: KernelOptions
  readonly #counter: SideCounter
  readonly #slot: Slot<KeptDay>
  readonly #stocks = new Map<number, StockDay>()
  #running = false
  #busy = false
  /** The last day whose bands the chain has. -1 until the chain was read. */
  #rolledDay = -1
  #announcedDay = -1
  #secondAnnouncedDay = -1
  #lateAnnouncedDay = -1
  #finalAnnouncedDay = -1
  /**
   * The symbols each announcement of a day has gone out for, while it has not gone out for all of
   * them. An announcement is written down as made when a block has taken it for every symbol, and
   * not before: one that failed, or that left a symbol out, is made again.
   */
  readonly #gone: Record<Round, Set<number>> = {
    first: new Set(),
    second: new Set(),
    late: new Set(),
    final: new Set(),
  }
  #goneDay = -1
  /** The announcement that last did not go out for every symbol: when it is made again, and what the log said of it. */
  #again: { round: Round | null; day: number; atMs: number; said: string } = {
    round: null,
    day: -1,
    atMs: 0,
    said: '',
  }
  /** Until when the clients of a side that the first announcement left over its budget may bring it back themselves. */
  #cureUntilMs = 0
  /** The close each symbol is counted from, as the limits contract had it right behind a transaction of this keeper. */
  readonly #named = new Map<number, Px>()
  /** When this keeper last looked at the stocks. 0: it has not yet. */
  #lastLookMs = 0
  /** Symbols whose roll into the day the contract refused. Their band is not of the day, so nothing opens in them. */
  readonly #leftBehind = new Set<number>()
  /** What the log was told once about a roll that waits. */
  readonly #said = new Set<string>()
  #retriedAtMs = 0
  /** When this keeper last held the marks against the bases of the count. */
  #lastStepMs = 0
  /** When any keeper on this store last looked at them: this one, or one before it. */
  #lookedAtMs = 0
  #warm = false
  /** What was last written down: everything but the time of the last look, and that time. */
  #keptText = ''
  #keptLookMs = 0

  constructor(options: KernelOptions, store: Store, counter: SideCounter) {
    this.#o = options
    this.#counter = counter
    this.#slot = store.slot<KeptDay>('day')
    // A kernel that starts on nothing written down has looked at no stock: none is known until a look of the session.
    for (const stock of STOCKS) {
      this.#stocks.set(stock.id, { ...this.#freshDay(NO_EXPANSION, -1), watch: UNKNOWN })
    }
    const kept = this.#slot.read()
    if (!kept) return
    this.#announcedDay = kept.announcedDay
    this.#secondAnnouncedDay = kept.secondAnnouncedDay ?? kept.announcedDay
    this.#lateAnnouncedDay = kept.lateAnnouncedDay
    this.#finalAnnouncedDay = kept.finalAnnouncedDay
    this.#cureUntilMs = kept.cureUntilMs ?? 0
    for (const [symbolId, close] of Object.entries(kept.named ?? {})) {
      this.#named.set(Number(symbolId), close)
    }
    this.#lookedAtMs = kept.lookedAtMs
    const now = options.scheduler.now()
    for (const stock of STOCKS) {
      const state = kept.stocks[String(stock.id)]
      if (!state) continue
      // How the stock stood at its last look, as the kernel before this one held it, where a kernel that ran on would
      // hold that look now: over lunch and through the night, what the last look of the session found. A look of
      // earlier in a session, of a kernel that stopped before the session ended, or of another day, is not known.
      const held =
        state.watch !== undefined &&
        state.lookedAtMs !== undefined &&
        this.#heldAt(state.lookedAtMs, now)
      this.#stocks.set(stock.id, {
        ...this.#freshDay(NO_EXPANSION, -1),
        ...state,
        watch: held && state.watch ? { ...state.watch, known: true } : UNKNOWN,
        lockedLooks: held ? (state.lockedLooks ?? 0) : 0,
        lookedAtMs: held ? (state.lookedAtMs ?? 0) : 0,
      })
    }
  }

  /**
   * Whether a kernel that ran on would hold at `nowMs` a look of a stock made at `lookedAtMs`: in a session, one of its
   * last two looks; outside one, one of the last two looks of the session that ended last today. A look from earlier
   * in a session may be of a price the stock has left since.
   */
  #heldAt(lookedAtMs: number, nowMs: number): boolean {
    if (lookedAtMs <= 0) return false
    const { clock } = this.#o
    const state = clockAt(nowMs, clock)
    if (state.phase === 'morning' || state.phase === 'afternoon') {
      return nowMs - lookedAtMs <= 2 * LOOK_EVERY_MS
    }
    let ended = Number.NEGATIVE_INFINITY
    for (const window of daySchedule(state.day, clock).phases) {
      if (window.phase !== 'morning' && window.phase !== 'afternoon') continue
      if (window.endMs <= nowMs && window.endMs > ended) ended = window.endMs
    }
    return ended > Number.NEGATIVE_INFINITY && lookedAtMs >= ended - 2 * LOOK_EVERY_MS
  }

  start(): void {
    if (this.#running) return
    this.#running = true
    this.#tick()
  }

  stop(): void {
    this.#running = false
  }

  /** How a stock stands against its limit. Quiet for anything that is not a stock. */
  watchOf(symbolId: number): LimitWatch {
    return this.#stocks.get(symbolId)?.watch ?? QUIET
  }

  /**
   * Whether a stock that is frozen onchain with a lock trades away from the limit of that lock: two looks
   * of the session in a row found it so. Its lock has ended, and the freeze stands until the timelock lifts
   * it. While it stands, a statement that says the stock closed locked there sends a position's exit
   * through the escape hatch to the far end of the band, and that statement is the attestor's word alone.
   */
  lockEnded(symbolId: number): boolean {
    return (this.#stocks.get(symbolId)?.awayFromLockLooks ?? 0) >= LOCK_ENDED_LOOKS
  }

  /**
   * Whether the check against tomorrow's band is due for a stock: the last announcement
   * before the close has gone out today, or the one after it, or the stock has used 70% of
   * its limit.
   */
  nextDayCheckDue(symbolId: number): boolean {
    return (
      this.#lateAnnouncedDay === this.#rolledDay ||
      this.#finalAnnouncedDay === this.#rolledDay ||
      // One of the two has gone out for this stock, and not yet for every symbol.
      (this.#goneDay === this.#rolledDay &&
        (this.#gone.late.has(symbolId) || this.#gone.final.has(symbolId))) ||
      (this.#stocks.get(symbolId)?.earlyCheckDone ?? false)
    )
  }

  /**
   * Whether the kernel sees a stock locked at a limit right now: at the limit price, with
   * nobody on the other side, in its last two looks. What it saw in a session that is over
   * does not count.
   */
  lockedNow(symbolId: number): boolean {
    const state = this.#stocks.get(symbolId)
    if (!state || state.watch.stressLevel < 3) return false
    return this.#o.scheduler.now() - state.lookedAtMs <= 2 * LOOK_EVERY_MS
  }

  /** The last simulated day whose bands are onchain, as far as the kernel knows. */
  get rolledDay(): number {
    return this.#rolledDay
  }

  /**
   * Whether this keeper has looked at the day itself: at every stock against its limit, if
   * the exchange is trading. Before that it cannot say that a stock is near its limit, and
   * says nothing.
   */
  get warm(): boolean {
    return this.#warm
  }

  /**
   * A symbol's band and base for the day, from what the kernel keeps of the limits contract.
   * That is read again after each of the kernel's own transactions, and when an event says
   * that somebody else changed a band.
   */
  async dayOf(symbolId: number): Promise<OnchainSymbol['day']> {
    return (await this.#o.limits.symbol(BigInt(symbolId))).day
  }

  #freshDay(expansion: ExpansionState, day: number): StockDay {
    return {
      day,
      expansion,
      expandedOn: -1,
      watched: false,
      away: false,
      lockedLooks: 0,
      awayFromLockLooks: 0,
      lookedAtMs: 0,
      frozenFor: null,
      earlyCheckDone: false,
      earlyCheckSide: null,
      earlyCheckAtBps: 0n,
      watch: QUIET,
    }
  }

  #tick(): void {
    if (!this.#running) return
    const { scheduler } = this.#o
    scheduler.setTimeout(() => {
      this.#tick()
    }, 1_000)
    if (this.#busy) return
    this.#busy = true
    scheduler.spawn(async () => {
      try {
        await this.#work()
      } finally {
        // Whatever the look changed is written down, also when it could not finish what it began.
        this.#keep()
        this.#busy = false
      }
    })
  }

  /**
   * Writes down what a kernel that starts again must know, if it has changed. How a stock stands against its limit is
   * written whenever its level, its side or its count of locked looks up to a lock changes. How far it has gone
   * toward the limit and when it was looked at are written with that, and otherwise with the time of the last look,
   * and once more when a session ends: what a kernel that starts again then holds is the session's last look.
   */
  #keep(): void {
    const stocks: Record<string, KeptStock> = {}
    const decisive: Record<string, unknown> = {}
    for (const [id, state] of this.#stocks) {
      const day = {
        day: state.day,
        expansion: state.expansion,
        expandedOn: state.expandedOn,
        watched: state.watched,
        away: state.away,
        frozenFor: state.frozenFor,
        earlyCheckDone: state.earlyCheckDone,
        earlyCheckSide: state.earlyCheckSide,
        earlyCheckAtBps: state.earlyCheckAtBps,
      }
      stocks[String(id)] = {
        ...day,
        watch: state.watch,
        lockedLooks: state.lockedLooks,
        lookedAtMs: state.lookedAtMs,
      }
      decisive[String(id)] = {
        ...day,
        stressLevel: state.watch.stressLevel,
        side: state.watch.side,
        known: state.watch.known,
        lockedLooks: Math.min(state.lockedLooks, LOCKED_LOOKS),
      }
    }
    const named: Record<string, Px> = {}
    for (const [id, close] of this.#named) named[String(id)] = close
    const kept = {
      announcedDay: this.#announcedDay,
      secondAnnouncedDay: this.#secondAnnouncedDay,
      lateAnnouncedDay: this.#lateAnnouncedDay,
      finalAnnouncedDay: this.#finalAnnouncedDay,
      cureUntilMs: this.#cureUntilMs,
      named,
    }
    const phase = clockAt(this.#o.scheduler.now(), this.#o.clock).phase
    const trading = phase === 'morning' || phase === 'afternoon'
    const text = encodeRecord({ ...kept, trading, stocks: decisive })
    if (text === this.#keptText && this.#lookedAtMs - this.#keptLookMs < KEEP_LOOK_EVERY_MS) return
    this.#slot.write({ ...kept, stocks, lookedAtMs: this.#lookedAtMs })
    this.#keptText = text
    this.#keptLookMs = this.#lookedAtMs
  }

  /** How much of the two sessions of a day lies between two instants, in milliseconds. */
  #sessionMsBetween(fromMs: number, toMs: number, day: number): number {
    let ms = 0
    for (const window of daySchedule(day, this.#o.clock).phases) {
      if (window.phase !== 'morning' && window.phase !== 'afternoon') continue
      const start = Math.max(window.startMs, fromMs)
      const end = Math.min(window.endMs, toMs)
      if (end > start) ms += end - start
    }
    return ms
  }

  /** Whether the kernel went without a look for too long a stretch of a day's sessions, up to `toMs`. */
  #blindUntil(toMs: number, day: number): boolean {
    const { clock } = this.#o
    const most = Math.max(
      2 * LOOK_EVERY_MS,
      (BLIND_SECONDS * clock.daySeconds * 1_000) / DEFAULT_SIM_DAY_SECONDS,
    )
    return this.#sessionMsBetween(this.#lookedAtMs, toMs, day) > most
  }

  async #work(): Promise<void> {
    const { scheduler, clock } = this.#o
    const now = scheduler.now()
    if (now < clock.epochMs) return
    const state = clockAt(now, clock)
    if (this.#rolledDay < 0) {
      this.#rolledDay = await this.#chainDay()
      // A state that is of no day yet is of the day the chain is on: that is the day the keeper watches now.
      for (const stock of this.#stocks.values()) {
        if (stock.day < 0) stock.day = this.#rolledDay
      }
    }
    if (state.day > this.#rolledDay) {
      // The contract knows the day by the time of the latest block, which can be a block behind this
      // clock at the turn. A roll sent before a block of the new day is refused, every symbol is tried
      // alone and refused too, and all wait half a minute: nothing opens meanwhile. So the roll waits for
      // the first look at which the chain is in the day as well.
      if ((await this.#o.reader.currentDay()) < BigInt(state.day)) return
      await this.#roll(state.day)
      return
    }
    // A symbol whose roll the contract refused is tried again twice a minute, until it is of the day.
    if (this.#leftBehind.size > 0 && now - this.#retriedAtMs >= RETRY_ROLL_MS) {
      await this.#roll(state.day)
      return
    }
    // A count that is due comes before anything else: nothing opens on a side until it is done.
    if (this.#counter.pending) {
      await this.#counter.count()
      return
    }
    // A kernel that stopped between the roll and the wider limit of an expansion day sees to the limit now.
    if (await this.#expandLimits(state.day)) return
    const scaled = (seconds: number): number =>
      (seconds * clock.daySeconds * 1_000) / DEFAULT_SIM_DAY_SECONDS
    const leftMs = state.phaseMs - state.msIntoPhase
    // The session is over and the exchange has its official close: the band is announced from that.
    const closed =
      state.phase !== 'morning' && state.phase !== 'lunch' && state.phase !== 'afternoon'
    // The announcement whose time has come: the latest of them. One that comes late stands for those before it.
    const round: Round | null = closed
      ? 'final'
      : !state.preClose
        ? null
        : leftMs <= scaled(LATE_ANNOUNCEMENT_SECONDS)
          ? 'late'
          : leftMs <= scaled(SECOND_ANNOUNCEMENT_SECONDS)
            ? 'second'
            : 'first'
    if (round !== null && this.#madeDay(round) < state.day) {
      // One that did not go out for every symbol is made again twice a minute, and the looks go on meanwhile.
      const again = this.#again
      if (again.round !== round || again.day !== state.day || now >= again.atMs) {
        await this.#makeRound(round, state.day)
        return
      }
    }
    const trading = state.phase === 'morning' || state.phase === 'afternoon'
    if (trading && now - this.#lastLookMs >= LOOK_EVERY_MS) {
      // A stretch of the session that nobody watched: no stock is taken to have stayed at its limit through it.
      if (this.#blindUntil(now, state.day)) {
        for (const stock of this.#stocks.values()) stock.away = true
        this.#o.logger.warn('a stretch of the session went unwatched', {
          day: state.day,
          lastLookMs: this.#lookedAtMs,
        })
      }
      this.#lastLookMs = now
      this.#lookedAtMs = now
      await this.#watchLimits()
      await this.#step(STOCKS)
      await this.#step(RATES)
      this.#warm = true
    } else if (!trading) {
      // The exchange is not trading: there is no limit to be near.
      this.#warm = true
      // The index and the currency pair trade on, and what they are counted at follows them.
      if (now - this.#lastStepMs >= LOOK_EVERY_MS) await this.#step(RATES)
    }
  }

  /** The earliest day any symbol's band is set for. */
  async #chainDay(): Promise<number> {
    const symbols = await this.#symbols()
    return Math.min(...symbols.map(({ symbol }) => symbol.day.day))
  }

  #symbols(): Promise<{ instrument: Instrument; symbol: OnchainSymbol }[]> {
    return Promise.all(
      INSTRUMENTS.map(async (instrument) => ({
        instrument,
        symbol: await this.#o.limits.symbol(BigInt(instrument.id)),
      })),
    )
  }

  // ------------------------------------------------------------------ the day roll

  /** Sends the roll of a day for some symbols. @returns False if the contract refuses it. */
  async #sendRoll(day: number, rolls: readonly DayRoll[]): Promise<boolean> {
    const { sender, calls } = this.#o
    try {
      return (await sender.sendAndWait(calls.rollDay(BigInt(day), rolls))).status === 'success'
    } catch (error) {
      if (error instanceof WouldRevertError) return false
      throw error
    }
  }

  /** Sets the bands for `today`. Days that were missed are rolled one after another. */
  async #roll(today: number): Promise<void> {
    const { logger, view, scheduler, clock } = this.#o
    // A kernel whose copy of the market has heard nothing yet knows no close and no price. It rolls nothing
    // from what it does not know: every band stays of the day before, and nothing opens until it has looked.
    for (const key of this.#said) {
      if (!key.startsWith(`${today} `)) this.#said.delete(key)
    }
    if (INSTRUMENTS.every((instrument) => view.mark(instrument.id).px === null)) {
      this.#sayOnce(`${today} blind`, 'the day is not rolled: the market shows no price', {
        day: today,
      })
      return
    }
    this.#leftBehind.clear()
    let symbols = await this.#symbols()
    const first = Math.min(...symbols.map(({ symbol }) => symbol.day.day)) + 1
    for (let day = first; day <= today; day += 1) {
      const rolls: DayRoll[] = []
      for (const { instrument, symbol } of symbols) {
        if (symbol.day.day >= day) continue
        const previous = symbol.day
        const seen =
          instrument.kind === 'stock'
            ? view.officialClose(instrument.id, day - 1)
            : day === today
              ? view.mark(instrument.id).px
              : null
        if (seen === null && day === today) {
          // Today's band is set from the exchange's close, or from the price of the moment, and from
          // nothing else. A symbol that shows neither keeps yesterday's band, in which nothing opens, and
          // its roll is tried again. A band rolled from yesterday's base could not be rolled a second time.
          this.#leftBehind.add(instrument.id)
          this.#sayOnce(
            `${today} ${instrument.id}`,
            'a symbol is not rolled into the day: it shows no close to roll it from',
            { day: today, symbolId: instrument.id },
          )
          continue
        }
        // A day that is over by now, of which the kernel saw no close, leaves the band where it was: no
        // position was opened or held against that band, and the roll into today follows in this pass.
        const close = clamp(seen ?? previous.base, previous.low, previous.high)
        rolls.push({
          symbolId: BigInt(instrument.id),
          close,
          exDividend: this.#exDividend(instrument, day, close),
        })
        if (instrument.kind === 'stock') this.#endStockDay(instrument.id, day - 1, close, previous)
      }
      if (rolls.length > 0) {
        // What the day that ended means for the next is written down before the roll is sent. Should the roll
        // not go through, it is tried again, and each stock's state already says which day it is of.
        this.#keep()
        // A new base is a new count: nothing is promised in a stock until its sides are counted from it.
        await this.#counter.quiet(ALL)
        if (await this.#sendRoll(day, rolls)) {
          logger.info('day rolled', { day, symbols: rolls.length })
        } else {
          // The contract refuses the roll of all of them together. One symbol must not hold the others
          // back: each is rolled by itself, and the one that cannot be is left where it was. Nothing
          // opens in it until its band is of the day, and the roll is tried again.
          let rolled = 0
          for (const roll of rolls) {
            if (await this.#sendRoll(day, [roll])) rolled += 1
            else {
              this.#leftBehind.add(Number(roll.symbolId))
              logger.error('a symbol could not be rolled into the day', {
                day,
                symbolId: roll.symbolId,
              })
            }
          }
          logger.warn('day rolled one symbol at a time', { day, symbols: rolled, of: rolls.length })
        }
      }
      symbols = await this.#symbols()
    }
    this.#retriedAtMs = scheduler.now()
    this.#rolledDay = today
    await this.#wroteCloses(ALL)
    // Once a day the contract itself is asked about every side, whatever the kernel keeps of it.
    this.#counter.lookAtAll()
    await this.#counter.count()
    if (clockAt(scheduler.now(), clock).day === today) await this.#expandLimits(today)
  }

  /** Says something in the log once: a roll that must wait is looked at again at every look. */
  #sayOnce(key: string, event: string, fields: Record<string, unknown>): void {
    if (this.#said.has(key)) return
    this.#said.add(key)
    this.#o.logger.error(event, fields)
  }

  /**
   * After two days at a limit with no trade, the limit on that side is four times as wide
   * today. Setting it twice sets the same band, so the keeper does it until it knows it is done.
   * @returns Whether a limit was widened.
   */
  async #expandLimits(today: number): Promise<boolean> {
    const { limits, sender, calls, logger } = this.#o
    let widened = false
    for (const stock of STOCKS) {
      const state = this.#stocks.get(stock.id)
      const side = state?.expansion.expandedSide
      if (!state || !side || state.day !== today || state.expandedOn === today) continue
      const { day } = await limits.symbol(BigInt(stock.id))
      if (day.day !== today) continue
      if ((side === 'up' ? day.upStreak : day.downStreak) >= 2) {
        const outcome = await sender.sendAndWait(
          calls.setExpandedLimit(BigInt(stock.id), side === 'up'),
        )
        widened = true
        if (outcome.status !== 'success') {
          // Not written down as done: the next look sets it again.
          logger.error('a limit was not expanded', { symbolId: stock.id, side })
          continue
        }
        logger.warn('limit expanded', { symbolId: stock.id, side })
        await this.#wroteCloses([stock.id])
      }
      state.expandedOn = today
    }
    return widened
  }

  /**
   * Closes a stock's day for the expansion rule: did it end at a limit, and did it ever
   * trade away from it? A state that is already of a later day is left alone: the roll of
   * this day was begun before, and what it means for the stock is in the state.
   */
  #endStockDay(
    symbolId: number,
    endedDay: number,
    close: Px,
    band: { low: bigint; high: bigint },
  ): void {
    const today = this.#stocks.get(symbolId) ?? this.#freshDay(NO_EXPANSION, -1)
    if (today.day > endedDay) return
    // The state of an earlier day says nothing about the one that ended: nobody watched that one.
    const watched = today.watched && today.day === endedDay
    const blind = this.#blindUntil(dayStartMs(endedDay + 1, this.#o.clock), endedDay)
    const expansion = nextExpansionState(today.expansion, {
      limitSide: close >= band.high ? 'up' : close <= band.low ? 'down' : null,
      // A day the kernel did not watch counts as one with trades: it widens no limit on a guess.
      tradedAwayFromLimit: !watched || today.away || blind,
      tradedAtLimitBeforeClose: false,
      closingAuctionAtLimit: false,
      ordersRemainAtLimit: true,
    })
    this.#stocks.set(symbolId, {
      ...this.#freshDay(expansion, endedDay + 1),
      frozenFor: today.frozenFor,
    })
  }

  /**
   * What comes off a stock's base price for a day on which it goes ex-dividend, as the
   * exchange says. The contract takes no more than a tenth of the close: an amount beyond
   * that is not passed on, and the band then rests on the close alone.
   */
  #exDividend(instrument: Instrument, day: number, close: Px): Px {
    if (instrument.kind !== 'stock') return 0n
    const amount = this.#o.view.exDividend(instrument.id, day)
    if (amount <= 0n) return 0n
    if (amount * 10_000n > close * ONCHAIN.maxExDividendBps) {
      this.#o.logger.error('an ex-dividend amount is larger than the contract takes', {
        symbolId: instrument.id,
        day,
        amount,
      })
      return 0n
    }
    return amount
  }

  // ------------------------------------------------------------------ tomorrow's band

  /**
   * Announces tomorrow's band for these symbols.
   *
   * Before the close it is computed from where each is marked now. After the close a
   * stock's is computed from the exchange's official close. On the eve of an ex-dividend day
   * each announcement carries what goes ex-dividend tomorrow, and the contract takes it off
   * as the roll will: the band announced is the band the next day will have.
   */
  /** The day an announcement was last made on for every symbol. */
  #madeDay(round: Round): number {
    return round === 'first'
      ? this.#announcedDay
      : round === 'second'
        ? this.#secondAnnouncedDay
        : round === 'late'
          ? this.#lateAnnouncedDay
          : this.#finalAnnouncedDay
  }

  /**
   * Makes one of the day's announcements for every symbol it has not gone out for, and writes it down as
   * made once it has gone out for all of them.
   *
   * It is written down after the block, never before the sending. A kernel whose announcement the node
   * failed, or that ended in the middle of one, makes it again: the positions that tomorrow's band would
   * leave short of margin are reduced at night by this announcement and by nothing else. A symbol that has
   * no price to announce from does not hold the others up: it is tried again by itself, and the next
   * announcement of the day is for every symbol again.
   */
  async #makeRound(round: Round, day: number): Promise<void> {
    const { scheduler, clock, logger } = this.#o
    if (this.#goneDay !== day) {
      for (const gone of Object.values(this.#gone)) gone.clear()
      this.#goneDay = day
    }
    const nothingYet =
      this.#announcedDay < day && Object.values(this.#gone).every((gone) => gone.size === 0)
    if (nothingYet && round !== 'final') {
      // From the first announcement that goes out every side is counted against tomorrow's scenario. The
      // clients of a side that then stands over its budget have a while to bring it back themselves,
      // before the desk reduces.
      this.#cureUntilMs =
        scheduler.now() + (BUDGET_CURE_SECONDS * clock.daySeconds * 1_000) / DEFAULT_SIM_DAY_SECONDS
    }
    const gone = this.#gone[round]
    const owed = INSTRUMENTS.filter((instrument) => !gone.has(instrument.id))
    for (const id of await this.#announce(owed, round === 'final')) gone.add(id)
    const missing = INSTRUMENTS.filter((instrument) => !gone.has(instrument.id))
    if (missing.length > 0) {
      const said = `${day} ${round} ${missing.map((instrument) => instrument.id).join(',')}`
      // Said once for each set of symbols, and not at every attempt.
      if (said !== this.#again.said) {
        logger.error('an announcement of the next band did not go out for every symbol', {
          day,
          announcement: round,
          missing: missing.map((instrument) => instrument.id),
        })
      }
      this.#again = { round, day, atMs: scheduler.now() + RETRY_ROLL_MS, said }
      return
    }
    // One that went out stands for those before it: it was made from a later price.
    if (round === 'final') this.#finalAnnouncedDay = day
    if (round === 'late' || round === 'final') this.#lateAnnouncedDay = day
    if (round !== 'first') this.#secondAnnouncedDay = day
    this.#announcedDay = day
  }

  /**
   * Announces tomorrow's band for these symbols, from the mark or from the official close.
   * @returns The symbols a block has taken the announcement for. None, if the transaction did not go
   *   through. A symbol that shows no price to announce from, or whose band is not of today, is not among them.
   */
  async #announce(instruments: readonly Instrument[], afterClose = false): Promise<number[]> {
    const { limits, sender, calls, logger, view } = this.#o
    const today = this.#rolledDay
    const items: { symbolId: bigint; provisionalClose: bigint; exDividend: bigint }[] = []
    for (const instrument of instruments) {
      const { day } = await limits.symbol(BigInt(instrument.id))
      if (day.day !== today) continue
      const close =
        afterClose && instrument.kind === 'stock'
          ? view.officialClose(instrument.id, today)
          : view.mark(instrument.id).px
      if (close === null) continue
      const provisionalClose = clamp(close, day.low, day.high)
      items.push({
        symbolId: BigInt(instrument.id),
        provisionalClose,
        // On the eve of an ex-dividend day every announcement carries the amount, the ones before the close
        // as well: the contract then works out the band as the roll will, and the margin rule tests the right one.
        exDividend: this.#exDividend(instrument, today + 1, provisionalClose),
      })
    }
    if (items.length === 0) return []
    const ids = items.map(({ symbolId }) => Number(symbolId))
    // From the announcement on the positions are counted against tomorrow's scenario.
    await this.#counter.quiet(ids)
    const outcome = await sender.sendAndWait(calls.announceNextBand(items))
    logger.info('next band announced', {
      symbols: items.length,
      status: outcome.status,
      from: afterClose ? 'the official close' : 'the mark',
    })
    await this.#wroteCloses(ids)
    await this.#counter.count()
    return outcome.status === 'success' ? ids : []
  }

  // ------------------------------------------------------------------ the close a count is made from

  /**
   * Writes down the close each of these symbols is counted from, as the limits contract has it right
   * behind a transaction of this keeper. That is the close this kernel named.
   *
   * The count of a side follows from that close, and a side that the count finds over its budget is
   * reduced. The risk signer's key names the close, so whoever else held that key could name a false
   * one and have clients reduced for it. This kernel reduces for the budget only where the close onchain
   * is the one it named itself.
   */
  async #wroteCloses(symbolIds: readonly number[]): Promise<void> {
    for (const id of symbolIds) {
      this.#named.set(id, (await this.#o.limits.terms(BigInt(id))).countClose)
    }
    this.#keep()
  }

  /** The close this kernel named for a symbol's count. Undefined: it has named none yet. */
  namedClose(symbolId: number): Px | undefined {
    return this.#named.get(symbolId)
  }

  /** Until when the clients of a side that the first announcement left over its budget may bring it back themselves. */
  get cureUntilMs(): number {
    return this.#cureUntilMs
  }

  /**
   * Whether the keeper will start a count before a moment that it knows of now: an announcement
   * of tomorrow's band, the close, or the turn of the day. Each of them can start a count of a
   * stock's sides, and a lock that opens must not stand when one does. A count by day, after a
   * move of the price, has no time that could be known: for that the counter waits for what
   * stands.
   */
  countsBefore(untilMs: number): boolean {
    const { scheduler, clock } = this.#o
    const now = scheduler.now()
    const scaled = (seconds: number): number =>
      (seconds * clock.daySeconds * 1_000) / DEFAULT_SIM_DAY_SECONDS
    const state = clockAt(now, clock)
    const schedule = daySchedule(state.day, clock)
    const close =
      schedule.phases.find((window) => window.phase === 'afternoon')?.endMs ??
      schedule.preCloseStartMs
    const known = [
      schedule.preCloseStartMs,
      close - scaled(SECOND_ANNOUNCEMENT_SECONDS),
      close - scaled(LATE_ANNOUNCEMENT_SECONDS),
      close,
      dayStartMs(state.day + 1, clock),
    ]
    return known.some((atMs) => atMs >= now && atMs <= untilMs)
  }

  // ------------------------------------------------------------------ the base of the count by day

  /**
   * Has a symbol counted from the price of the moment when that price has moved half of what
   * the settlement contract allows between a count and a fill.
   *
   * A stock: when the scenario from the mark is worse for a side than the prices that side was
   * counted against, by an eighth of the daily limit. The contract takes no opening where it
   * is worse by a quarter, so that a side which fills late in a day that has moved cannot take
   * the room its older positions will need. That is the case after a move of the price, and
   * at once when the price passes a step of the exchange's limits.
   *
   * The index: when the mark is above the price its notional is taken at, by 2%. The currency
   * pair: when the mark is below the rate that losses in yen are counted at, by 1%. A lower
   * rate makes every stock position's count too small, so it is a count of every stock.
   */
  async #step(instruments: readonly Instrument[]): Promise<void> {
    const { limits, sender, calls, logger, view, scheduler } = this.#o
    this.#lastStepMs = scheduler.now()
    const steps: { symbolId: number; price: Px }[] = []
    for (const instrument of instruments) {
      const mark = view.mark(instrument.id).px
      if (mark === null) continue
      const terms = await limits.terms(BigInt(instrument.id))
      if (Number(terms.bandDay) !== this.#rolledDay || mark < terms.low || mark > terms.high)
        continue
      let behindPx: bigint
      if (instrument.kind === 'stock') {
        const of = (side: 'long' | 'short'): bigint =>
          countedAgainst(
            side,
            side === 'long'
              ? { singlePx: terms.countLow, disasterPx: terms.disasterLow }
              : { singlePx: terms.countHigh, disasterPx: terms.disasterHigh },
            scenarioFrom(mark, instrument.tickTable, side),
          ).behindPx
        const [long, short] = [of('long'), of('short')]
        behindPx = long > short ? long : short
      } else if (instrument.kind === 'fx') {
        behindPx = terms.countBase > mark ? terms.countBase - mark : 0n
      } else {
        behindPx = mark > terms.countBase ? mark - terms.countBase : 0n
      }
      if (behindPx * 2n > terms.quarterLimit) steps.push({ symbolId: instrument.id, price: mark })
    }
    if (steps.length === 0) return
    await this.#counter.quiet(steps.map(({ symbolId }) => symbolId))
    for (const { symbolId, price } of steps) {
      try {
        await sender.sendAndWait(calls.markStep(BigInt(symbolId), price))
        logger.info('counted from the price of the moment', { symbolId, price })
      } catch (error) {
        if (!(error instanceof WouldRevertError)) throw error
        logger.warn('a step of the count was refused', { symbolId, error: error.message })
      }
    }
    await this.#wroteCloses(steps.map(({ symbolId }) => symbolId))
    await this.#counter.count()
  }

  // ------------------------------------------------------------------ stocks against their limits

  async #watchLimits(): Promise<void> {
    const { sender, calls, logger, view } = this.#o
    const early: { stock: Instrument; side: Direction | null; usedBps: bigint }[] = []
    for (const stock of STOCKS) {
      const state = this.#stocks.get(stock.id)
      if (!state) continue
      const { mark, books } = view.look(stock.id)
      if (mark.px === null) continue
      const symbol = await this.#o.limits.symbol(BigInt(stock.id))
      const { day } = symbol
      if (day.day !== this.#rolledDay) continue
      // A freeze with a lock outlasts the lock: only the timelock lifts it. Inside the band, away from that
      // lock's limit, the stock trades again.
      const frozen = symbol.state === SYMBOL_STATE.frozen
      const awayFromLock =
        frozen &&
        ((symbol.lock === LOCK.up && mark.px < day.high) ||
          (symbol.lock === LOCK.down && mark.px > day.low))
      state.awayFromLockLooks = awayFromLock ? state.awayFromLockLooks + 1 : 0
      const side: Direction | null = mark.px > day.base ? 'up' : mark.px < day.base ? 'down' : null
      const room = side === 'up' ? day.high - day.base : day.base - day.low
      const usedBps =
        side === null || room <= 0n
          ? 0n
          : ((side === 'up' ? mark.px - day.base : day.base - mark.px) * 10_000n) / room
      const atLimit = mark.px >= day.high || mark.px <= day.low
      state.watched = true
      state.lookedAtMs = this.#o.scheduler.now()
      if (!atLimit) state.away = true

      // Locked: at the limit, and nobody shows a price on the other side.
      const oneSided = books.every(({ book }) =>
        side === 'up' ? book.asks.length === 0 : book.bids.length === 0,
      )
      state.lockedLooks = atLimit && oneSided ? state.lockedLooks + 1 : 0
      const locked = state.lockedLooks >= LOCKED_LOOKS
      state.watch = {
        usedBps,
        side,
        stressLevel: locked ? 3 : usedBps >= RISK.stressLevel2Bps ? 2 : 0,
        known: true,
      }
      if (locked && side !== null && state.frozenFor !== side) {
        const outcome = await sender.sendAndWait(
          calls.tightenState(
            BigInt(stock.id),
            SYMBOL_STATE.frozen,
            side === 'up' ? LOCK.up : LOCK.down,
          ),
        )
        // Written down once a block has it: the next look freezes a stock that this one could not.
        if (outcome.status === 'success') {
          state.frozenFor = side
          logger.warn('stock frozen at its limit', { symbolId: stock.id, side })
        } else {
          logger.error('a stock at its limit was not frozen', { symbolId: stock.id, side })
        }
      }
      if (usedBps >= STARTING_VALUES.earlyNextDayCheckBps) {
        // Announced for the first time, or the price has gone further since, or has reached the limit itself.
        const further =
          state.earlyCheckSide !== side ||
          usedBps >= state.earlyCheckAtBps + FOLLOW_STEP_BPS ||
          (atLimit && state.earlyCheckAtBps < 10_000n)
        if (!state.earlyCheckDone || further) early.push({ stock, side, usedBps })
      }
    }
    // At 70% of the limit the check against tomorrow's band comes at once, and follows the price from there.
    if (early.length === 0) return
    const announced = new Set(await this.#announce(early.map(({ stock }) => stock)))
    for (const { stock, side, usedBps } of early) {
      const state = this.#stocks.get(stock.id)
      // Written down for the stocks a block took the announcement for. The next look sees to the others.
      if (!state || !announced.has(stock.id)) continue
      state.earlyCheckDone = true
      state.earlyCheckSide = side
      state.earlyCheckAtBps = usedBps
    }
  }
}
