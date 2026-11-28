import { scenarioPrices, lockPath, type Direction } from '@desk/params'
import type { Journal, Scheduler, Segments, Slot, Store } from '@desk/runtime'
import { Exchange } from './book.ts'
import type { ScriptedDay, SimEvent } from './events.ts'
import { LpQuotes } from './lps.ts'
import { instrumentOf, Market, type MarketConfig } from './market.ts'
import { Venue, type VenueKept, type VenueRecord } from './venue.ts'

/**
 * What the simulator writes down of the world's script: the events added to it, with when, and
 * how far its calendar of drills has been laid out. Nobody outside the desk adds to these: a
 * simulated day brings a handful. A journal of an older simulator holds its venue's records as
 * well, and they are still read from it.
 */
export type SimRecord =
  | { readonly t: 'event'; readonly atMs: number; readonly event: SimEvent }
  | { readonly t: 'planned'; readonly day: number }
  | VenueRecord

/** The venue as it was last written down whole, and the parts of its journal that are kept. */
interface VenueState {
  /** The part that begins with this state: a start reads the state and that part. */
  readonly part: number
  readonly timeMs: number
  /** The parts that are kept, with when each began, oldest first. The last one is `part`. */
  readonly parts: readonly (readonly [part: number, fromMs: number])[]
  readonly venue: VenueKept
}

/**
 * How many parts of the venue's journal are kept before the current one. A part is a simulated
 * day, or less on a day of very many hedges. The reports in them are what the desk may still ask
 * for: the risk kernel within seconds of a hedge, an engine that starts again about an order that
 * got no answer, and reconciliation for the statements of the days it can still hold.
 */
export const VENUE_PARTS_KEPT = 8
/** The venue is written down whole before the next simulated day's close if a part has taken this many records. */
const RECORDS_BEFORE_WRITING_DOWN = 20_000

/**
 * The simulated world outside the desk: a market, an exchange, liquidity providers.
 * Everything in it follows from the seed, the time, the events added to it and the orders
 * the desk sent.
 *
 * The world outside does not start over when a process does. With a store, the simulator
 * writes down each event when it is added and each answer of a provider when it is given.
 * One that starts again on the same seed shows the same market, the same accounts and the
 * same statements. What it does not keep is how much of each price level of the exchange
 * was taken in the last moment before it stopped.
 *
 * A provider answers every hedge order, so what the venue writes down grows with the desk's
 * orders, which anybody may send. A start must not grow with it. So the venue's records are in
 * parts, and once a simulated day the accounts are written down whole and a new part begins: a
 * start reads the accounts and the one part since. The parts before it are kept for a few days,
 * for the reports the desk may still ask for, and then dropped with those reports.
 */
export class Simulator {
  readonly market: Market
  readonly exchange: Exchange
  readonly quotes: LpQuotes
  readonly venue: Venue
  readonly #scheduler: Scheduler
  readonly #journal: Journal<SimRecord> | undefined
  readonly #parts: Segments<VenueRecord> | undefined
  readonly #kept: Slot<VenueState> | undefined
  readonly #events: SimEvent[] = []
  readonly #log: { atMs: number; event: SimEvent }[] = []
  #plannedThrough = -1
  /** The records the current part has taken. */
  #sinceWritten = 0
  /** The simulated day on which the venue was last written down whole, or on which this simulator began. */
  #writtenDay: number
  /** False until everything that was written down is read: nothing is written down whole before that. */
  #started = false

  constructor(config: MarketConfig, scheduler: Scheduler, store?: Store) {
    this.#scheduler = scheduler
    this.#journal = store?.journal<SimRecord>('simulator')
    this.#parts = store?.segments<VenueRecord>('venue')
    this.#kept = store?.slot<VenueState>('venue-state')
    this.market = new Market(config)
    this.exchange = new Exchange(this.market)
    this.quotes = new LpQuotes(this.market, this.exchange)
    this.venue = new Venue(
      this.market,
      this.exchange,
      this.quotes,
      scheduler,
      (record) => {
        this.#parts?.append(record)
        this.#sinceWritten += 1
      },
      () => {
        this.#writeDownIfDue()
      },
    )
    const dayOf = (ms: number): number => this.market.dayAt(Math.max(ms, config.clock.epochMs))
    this.#writtenDay = dayOf(scheduler.now())

    // The world's script first, in the order it was written: the market that the accounts were kept in.
    const before = this.#journal?.read() ?? []
    const older: VenueRecord[] = []
    for (const record of before) {
      if (record.t === 'event') this.#apply(record.event, record.atMs)
      else if (record.t === 'planned') this.#plannedThrough = record.day
      else if (record.t === 'opened') this.venue.restore(record)
      else older.push(record)
    }
    if (before.length === 0) this.#journal?.append({ t: 'opened', atMs: scheduler.now() })

    // Then the venue: the accounts as they were last written down whole, and the part since. What the
    // parts before it hold is in those accounts already: their reports are filed, and nothing is booked.
    const state = this.#kept?.read()
    if (state) {
      this.venue.takeUp(state.venue)
      this.#writtenDay = dayOf(state.timeMs)
      // A simulator that ended between writing the state and beginning its part begins the part now.
      if (this.#parts && this.#parts.current() < state.part) this.#parts.roll(state.part)
    }
    const since = state?.part ?? 0
    for (const record of older) {
      if (state) this.venue.recall(record)
      else this.venue.restore(record)
    }
    for (const part of this.#parts?.list() ?? []) {
      this.#parts?.each(part, (record) => {
        if (part < since) {
          this.venue.recall(record)
        } else {
          this.venue.restore(record)
          this.#sinceWritten += 1
        }
      })
    }
    this.#started = true
  }

  /**
   * Writes the venue down whole and begins a new part of its journal, if a simulated day has gone
   * by since the last time or the part has grown long. The venue calls this where every record it
   * wrote down is in its accounts: no record can come between the state and the part that follows.
   */
  #writeDownIfDue(): void {
    if (!this.#started || !this.#parts || !this.#kept) return
    const now = this.#scheduler.now()
    const { epochMs } = this.market.config.clock
    if (now < epochMs) return
    const day = this.market.dayAt(now)
    if (day <= this.#writtenDay && this.#sinceWritten < RECORDS_BEFORE_WRITING_DOWN) return

    const part = this.#parts.current() + 1
    const before = this.#kept.read()?.parts ?? [[this.#parts.current(), 0] as const]
    const parts = [...before, [part, now] as const].filter(
      ([one]) => one >= part - VENUE_PARTS_KEPT,
    )
    // What the parts that are dropped held is forgotten with them. Part 0 began with the venue.
    const [oldest, fromMs] = parts[0] ?? [part, now]
    if (oldest > 0) this.venue.forget(fromMs)
    this.#kept.write({ part, timeMs: now, parts, venue: this.venue.snapshot() })
    this.#parts.roll(part)
    this.#parts.dropBelow(part - VENUE_PARTS_KEPT)
    this.#sinceWritten = 0
    this.#writtenDay = day
  }

  /** The seed everything random follows from. A secret of the simulator's host: whoever knows it knows the prices to come. */
  get seed(): string {
    return this.market.config.seed
  }

  /** Adds an event of the scenario calendar or of a drill. The past does not change. */
  addEvent(event: SimEvent): void {
    const now = this.#scheduler.now()
    // Applied first: an event that is refused is not written down.
    this.#apply(event, now)
    this.#journal?.append({ t: 'event', atMs: now, event })
  }

  /** @param atMs When the event was added: what counts as the past is seen from there. */
  #apply(event: SimEvent, atMs: number): void {
    if (
      event.kind === 'lpOutlier' ||
      event.kind === 'hedgeReject' ||
      event.kind === 'lpDisconnect'
    ) {
      this.quotes.addEvent(event)
    } else {
      // The market as it stood at that moment, whether the event is heard of now or read back from the
      // journal: the days up to then are built, and the event changes what comes after them.
      this.market.knowUpTo(atMs)
      this.market.addEvent(event, atMs)
    }
    this.#events.push(event)
    this.#log.push({ atMs, event })
  }

  /** The last simulated day whose drills of the calendar have been added. -1: none. */
  get plannedThrough(): number {
    return this.#plannedThrough
  }

  /**
   * Adds the calendar's events of a simulated day and writes down that the day is laid out,
   * so that a simulator that starts again does not add them a second time.
   */
  plan(day: number, events: readonly SimEvent[]): void {
    if (day <= this.#plannedThrough) return
    for (const event of events) this.addEvent(event)
    this.#journal?.append({ t: 'planned', day })
    this.#plannedThrough = day
  }

  /** Every event added so far with the moment it was added, in order: the log of the drills. */
  get log(): readonly { readonly atMs: number; readonly event: SimEvent }[] {
    return this.#log
  }

  /**
   * The log without what is still ahead: an event of a stretch once the stretch has begun, an
   * event of a day once that day has. What is laid out for tomorrow stays with the simulator,
   * because a scripted day says where a price will be.
   */
  get begun(): readonly { readonly atMs: number; readonly event: SimEvent }[] {
    const now = this.#scheduler.now()
    const { epochMs, daySeconds } = this.market.config.clock
    return this.#log.filter(
      ({ event }) =>
        ('fromMs' in event ? event.fromMs : epochMs + event.day * daySeconds * 1_000) <= now,
    )
  }

  /** Every event added so far, in order. Replaying them on the same seed gives the same world. */
  get events(): readonly SimEvent[] {
    return this.#events
  }
}

/**
 * The limit-lock drill: a stock sits at its limit with no trade for two whole days, and
 * opens on the third one and a half normal limits further on. That is the single-symbol
 * scenario of the risk budget, played out.
 * @param firstDay The first locked day. It must not have begun.
 */
export function limitLockDrill(
  market: Market,
  symbolId: number,
  firstDay: number,
  side: Direction,
): ScriptedDay[] {
  const instrument = instrumentOf(symbolId)
  if (instrument.kind !== 'stock') throw new RangeError('only a stock has a daily limit to lock at')
  const { basePx } = market.dayOf(symbolId, firstDay)
  const path = lockPath(basePx, instrument.tickTable, 'tick')
  const scenario = scenarioPrices(basePx, instrument.tickTable, 'tick').single
  const [first, second, third] =
    side === 'up' ? [path.up1Px, path.up2Px, scenario.up] : [path.dn1Px, path.dn2Px, scenario.down]
  const day = (offset: number, px: bigint, quiet: boolean): ScriptedDay => ({
    kind: 'scriptedDay',
    symbolId,
    day: firstDay + offset,
    waypoints: [{ at: 0, px }],
    quiet,
  })
  return [day(0, first, true), day(1, second, true), day(2, third, false)]
}
