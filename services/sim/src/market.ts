import {
  bandForDay,
  DEFAULT_SIM_DAY_SECONDS,
  INSTRUMENTS,
  nextExpansionState,
  NO_EXPANSION,
  percentBand,
  SESSION_PHASES,
  tickSize,
  type Band,
  type ClockConfig,
  type Direction,
  type ExpansionState,
  type Instrument,
  type PhaseId,
  type Px,
} from '@desk/params'
import {
  inForce,
  type FastMarket,
  type Halt,
  type MarketEvent,
  type ScriptedDay,
} from './events.ts'
import { randomStream } from './rng.ts'

/**
 * The simulated market: one price for each symbol at each instant.
 *
 * The price is a pure function of the seed, the time and the list of events. A restart in
 * the middle of a day shows the same market, and two processes given the same seed and the
 * same events agree on every price.
 *
 * How a day is built. A chain of daily anchors comes first: where each symbol opens,
 * where a stock closes at 15:30, and where it opens the next morning. Each anchor takes
 * one random number, so the anchors of day 1,000 cost a thousand numbers, not a thousand
 * days of ticks. Between two anchors the price wanders on a bridge: it starts at one, ends
 * exactly at the other, and moves as much on the way as the volatility says.
 *
 * A stock moves in the morning and the afternoon session, stands still over lunch and
 * after the close, and drifts a little at night. Its prices sit on the exchange's tick
 * grid and never leave the day's band. The index and the currency pair move all day.
 *
 * Only additions, multiplications and divisions of doubles are involved, and every price
 * is rounded to the grid, so the results are the same on every machine.
 */

export interface Volatility {
  /** A stock from the open to the 15:30 close, in basis points of its price. */
  readonly stockSessionBps: number
  /** A stock from the close to the next open. */
  readonly stockNightBps: number
  /** Japan 225 over a whole day. */
  readonly indexBps: number
  /** USD/JPY over a whole day. */
  readonly fxBps: number
  /** How much of a stock's daily move it shares with the index, from 0 to 1. */
  readonly stockMarketShare: number
}

/** Stocks move about 2% from one close to the next. */
export const DEFAULT_VOLATILITY: Volatility = {
  stockSessionBps: 170,
  stockNightBps: 100,
  indexBps: 120,
  fxBps: 60,
  stockMarketShare: 0.5,
}

export interface MarketConfig {
  readonly seed: string
  readonly clock: ClockConfig
  /** Price steps in one simulated day. A multiple of 30, so that every phase starts on a step. */
  readonly stepsPerDay?: number
  readonly volatility?: Volatility
  /**
   * Where a symbol's price starts, by symbol id, instead of at its seed. A scenario test
   * uses it to play a price shape on a simulated symbol.
   */
  readonly startPx?: Readonly<Record<number, Px>>
}

/** One symbol's day, before any price inside it is drawn. */
export interface SymbolDay {
  readonly day: number
  /** What the band is computed from: yesterday's close for a stock, the day's first price otherwise. */
  readonly basePx: Px
  readonly band: Band
  readonly openPx: Px
  /** A stock's price when the afternoon session ends. For the index and the currency pair, the next day's first price. */
  readonly closePx: Px
  /** The first price of the next day. */
  readonly nextOpenPx: Px
  /** The side whose limit is four times normal today, if any. */
  readonly expandedSide: Direction | null
  /** The limit a stock sat at for the whole session, with no trade away from it, if it did. */
  readonly lockedAllDay: Direction | null
}

/** The price grid of the index: 5 yen. And of the currency pair: 0.001 yen. */
const INDEX_GRID: Px = 50_000n
const FX_GRID: Px = 10n

/** When the afternoon session ends, as a share of the simulated day. */
const dayShareAtEndOf = (phase: PhaseId): number => {
  let seconds = 0
  for (const spec of SESSION_PHASES) {
    seconds += spec.seconds
    if (spec.id === phase) return seconds / DEFAULT_SIM_DAY_SECONDS
  }
  throw new Error(`unknown phase: ${phase}`)
}
const SHARE = {
  morningEnd: dayShareAtEndOf('morning'),
  lunchEnd: dayShareAtEndOf('lunch'),
  close: dayShareAtEndOf('afternoon'),
  afterCloseEnd: dayShareAtEndOf('afterClose'),
  nightEnd: dayShareAtEndOf('night'),
} as const

/** How much a stock moves in a step that starts at this share of the day, against a session step. */
function stockActivity(share: number): number {
  if (share < SHARE.morningEnd) return 1
  if (share < SHARE.lunchEnd) return 0
  if (share < SHARE.close) return 1
  if (share < SHARE.afterCloseEnd) return 0
  if (share < SHARE.nightEnd) return 1
  return 0.25
}

const clamp = (value: number, low: number, high: number): number =>
  value < low ? low : value > high ? high : value

interface Anchors extends SymbolDay {
  readonly state: ExpansionState
}

export class Market {
  readonly config: MarketConfig
  readonly stepsPerDay: number
  readonly #volatility: Volatility
  readonly #dayMs: number
  readonly #closeStep: number
  readonly #scripts = new Map<string, ScriptedDay>()
  readonly #fast: FastMarket[] = []
  readonly #halts: Halt[] = []
  /** Per symbol and day: what comes off the base price that day. */
  readonly #exDividends = new Map<string, Px>()
  /** Per symbol: anchors by day, each built on the one before. */
  readonly #anchors = new Map<number, Anchors[]>()
  /** Per symbol and day: the price at the start of each step, and one more for the next open. */
  readonly #paths = new Map<string, Float64Array>()
  /** How many steps of a day the stock market is in session. */
  readonly #sessionSteps: number
  /** Per day: the path of the number that moves the whole market, one entry a step up to the close. */
  readonly #factors = new Map<number, Float64Array>()

  constructor(config: MarketConfig) {
    this.config = config
    this.stepsPerDay = config.stepsPerDay ?? 1_800
    if (
      !Number.isSafeInteger(this.stepsPerDay) ||
      this.stepsPerDay < 30 ||
      this.stepsPerDay % 30 !== 0
    ) {
      throw new RangeError('a day has a multiple of 30 price steps')
    }
    this.#volatility = config.volatility ?? DEFAULT_VOLATILITY
    this.#dayMs = config.clock.daySeconds * 1_000
    this.#closeStep = Math.round(SHARE.close * this.stepsPerDay)
    let sessionSteps = 0
    for (let step = 0; step < this.#closeStep; step += 1) {
      sessionSteps += stockActivity(step / this.stepsPerDay)
    }
    this.#sessionSteps = sessionSteps
  }

  /**
   * Adds an event. Prices before it do not change: a scripted day or an ex-dividend day
   * must not have started, and a fast market or a halt must not lie in the past, as seen
   * from `nowMs`. Nor does the day before a scripted day or an ex-dividend day: see
   * `#keepTheDayBefore`.
   */
  addEvent(event: MarketEvent, nowMs: number): void {
    if (event.kind === 'scriptedDay') {
      const instrument = instrumentOf(event.symbolId)
      if (event.day <= this.dayAt(nowMs)) {
        throw new RangeError('a scripted day must lie in the future')
      }
      const shares = event.waypoints.map((waypoint) => waypoint.at)
      const ordered = shares.every(
        (at, index) => at >= 0 && at < 1 && (index === 0 || at > (shares[index - 1] ?? 0)),
      )
      if (!ordered || event.waypoints.length === 0) {
        throw new RangeError('waypoints run in order from 0 to under 1')
      }
      if (instrument.kind !== 'stock' && !event.quiet) {
        throw new RangeError('the index and the currency pair take a quiet script only')
      }
      this.#keepTheDayBefore(instrument, event.day)
      this.#scripts.set(`${instrument.id}:${event.day}`, event)
      this.#forget(instrument.id, event.day)
      return
    }
    if (event.kind === 'exDividend') {
      const instrument = instrumentOf(event.symbolId)
      if (instrument.kind !== 'stock') throw new RangeError('only a stock goes ex-dividend')
      if (event.day <= this.dayAt(nowMs) || event.amountPx <= 0n) {
        throw new RangeError('an ex-dividend day lies in the future, and its amount is positive')
      }
      this.#keepTheDayBefore(instrument, event.day)
      this.#exDividends.set(`${instrument.id}:${event.day}`, event.amountPx)
      this.#forget(instrument.id, event.day)
      return
    }
    if (event.kind === 'halt') {
      if (instrumentOf(event.symbolId).kind !== 'stock') {
        throw new RangeError('the exchange halts stocks only')
      }
      if (event.fromMs < nowMs || event.toMs <= event.fromMs) {
        throw new RangeError('a halt starts now or later and ends after it starts')
      }
      this.#halts.push(event)
      return
    }
    if (event.fromMs < nowMs || event.toMs <= event.fromMs || event.factor < 1) {
      throw new RangeError(
        'a fast market starts now or later, ends after it starts, and is faster than usual',
      )
    }
    this.#fast.push(event)
    this.#paths.clear()
  }

  /**
   * Builds what every symbol's days rest on, up to the day of an instant: what a market has built that
   * has shown prices up to then.
   *
   * A simulator adds an event to a market in that state, the one that hears of the event and the one that
   * reads it back from its journal alike, so that both add it to the same market. What a scripted day or
   * a dividend would change of the day before it, `addEvent` itself keeps as it stands.
   */
  knowUpTo(nowMs: number): void {
    if (nowMs < this.config.clock.epochMs) return
    const day = this.dayAt(nowMs)
    for (const instrument of INSTRUMENTS) this.#anchorsOf(instrument, day)
  }

  /**
   * Builds a symbol's day before an event's day as it stands without the event: that day's night goes
   * where it was going, and the event begins at the turn of the day.
   *
   * A scripted first price, or a dividend, changes where the night before it ends if that night's day is
   * built after the event is known. So what a market showed would depend on what it was asked before the
   * event: the calendar lays a limit lock out two days ahead, and the simulator that lays it out has built
   * the day between already, to price the lock from it, while one that reads the lock back from its journal
   * has not. Built here first, by every market that adds the event, the day before is the same in all of
   * them, whenever each starts.
   */
  #keepTheDayBefore(instrument: Instrument, day: number): void {
    this.#anchorsOf(instrument, day - 1)
  }

  /** Forgets what was built for a symbol from a day on: every later day rests on it. */
  #forget(symbolId: number, fromDay: number): void {
    const anchors = this.#anchors.get(symbolId)
    if (anchors && anchors.length > fromDay) anchors.length = fromDay
    for (const key of this.#paths.keys()) {
      const [id, day] = key.split(':').map(Number)
      if (id === symbolId && (day ?? 0) >= fromDay - 1) this.#paths.delete(key)
    }
  }

  /** Whether the exchange has halted a stock at an instant. */
  haltedAt(symbolId: number, nowMs: number): boolean {
    return this.#halts.some((halt) => halt.symbolId === symbolId && inForce(halt, nowMs))
  }

  /** What comes off a stock's base price on a day because it goes ex-dividend. Zero on any other day. */
  exDividendOf(symbolId: number, day: number): Px {
    return this.#exDividends.get(`${symbolId}:${day}`) ?? 0n
  }

  /** The simulated day an instant belongs to. */
  dayAt(nowMs: number): number {
    if (nowMs < this.config.clock.epochMs)
      throw new RangeError('the simulation has not started at that time')
    return Math.floor((nowMs - this.config.clock.epochMs) / this.#dayMs)
  }

  /** A symbol's day: its base price, band, and where it opens and closes. */
  dayOf(symbolId: number, day: number): SymbolDay {
    return this.#anchorsOf(instrumentOf(symbolId), day)
  }

  /** The price at an instant, on the symbol's grid and inside the day's band. */
  priceAt(symbolId: number, nowMs: number): Px {
    const day = this.dayAt(nowMs)
    const intoDay = nowMs - this.config.clock.epochMs - day * this.#dayMs
    const step = Math.floor((intoDay * this.stepsPerDay) / this.#dayMs)
    const path = this.#pathOf(instrumentOf(symbolId), day)
    return BigInt(path[step] ?? 0)
  }

  /**
   * The limit a stock's price sits at, if it does. At the upper limit nobody sells, and at
   * the lower limit nobody buys: a stock at its limit cannot be traded on that side.
   */
  lockAt(symbolId: number, nowMs: number): Direction | null {
    const instrument = instrumentOf(symbolId)
    if (instrument.kind !== 'stock') return null
    const { band } = this.#anchorsOf(instrument, this.dayAt(nowMs))
    const px = this.priceAt(symbolId, nowMs)
    return px >= band.highPx ? 'up' : px <= band.lowPx ? 'down' : null
  }

  /**
   * The first instant of a day at which a symbol's price is at or below `px`, as a share
   * of the day from 0 to 1. Null if it never is.
   */
  firstTouchAtOrBelow(symbolId: number, day: number, px: Px): number | null {
    const path = this.#pathOf(instrumentOf(symbolId), day)
    const level = Number(px)
    for (let step = 0; step < this.stepsPerDay; step += 1) {
      if ((path[step] ?? 0) <= level) return step / this.stepsPerDay
    }
    return null
  }

  /** How far into its day an instant is, from 0 to 1. */
  dayShareAt(nowMs: number): number {
    const intoDay = nowMs - this.config.clock.epochMs - this.dayAt(nowMs) * this.#dayMs
    return intoDay / this.#dayMs
  }

  // ------------------------------------------------------------------ the chain of days

  #anchorsOf(instrument: Instrument, day: number): Anchors {
    if (!Number.isSafeInteger(day) || day < 0) throw new RangeError('a day number is 0 or more')
    let known = this.#anchors.get(instrument.id)
    if (!known) {
      known = []
      this.#anchors.set(instrument.id, known)
    }
    for (let next = known.length; next <= day; next += 1) {
      known.push(this.#buildAnchors(instrument, next, known[next - 1]))
    }
    const anchors = known[day]
    if (!anchors) throw new Error('the chain of days is broken')
    return anchors
  }

  #buildAnchors(instrument: Instrument, day: number, previous: Anchors | undefined): Anchors {
    const daily = randomStream(this.config.seed, `daily:${instrument.code}`, day)
    const shared = randomStream(this.config.seed, 'daily:market', day)
    const grid = gridOf(instrument)

    const startPx = this.config.startPx?.[instrument.id] ?? instrument.seedPx
    const script = this.#scripts.get(`${instrument.id}:${day}`)
    const first = script?.waypoints[0]
    const last = script?.waypoints[script.waypoints.length - 1]

    if (instrument.kind !== 'stock') {
      const within = (raw: number, range: Band): Px =>
        grid(clamp(raw, Number(range.lowPx), Number(range.highPx)), range)
      // A scripted first price is a gap at the turn of the day, as far as one band reaches.
      const carriedPx = previous ? previous.nextOpenPx : startPx
      const openPx =
        first?.at === 0
          ? within(Number(first.px), percentBand(carriedPx, instrument.bandBps))
          : carriedPx
      const band = percentBand(openPx, instrument.bandBps)
      const volBps =
        instrument.kind === 'index' ? this.#volatility.indexBps : this.#volatility.fxBps
      // The index moves with the whole market while the stock market is in session, and by itself for the
      // rest of the day. Its two parts add up to one day's move.
      const inSession = this.#sessionSteps / this.stepsPerDay
      const normal =
        instrument.kind === 'index'
          ? Math.sqrt(inSession) * shared.normal(0) + Math.sqrt(1 - inSession) * daily.normal(0)
          : daily.normal(0)
      // A script is quiet: the day ends where its last waypoint left the price.
      const nextOpenPx = within(
        last ? Number(last.px) : Number(openPx) * (1 + (volBps / 10_000) * normal),
        band,
      )
      return {
        day,
        basePx: openPx,
        band,
        openPx,
        closePx: nextOpenPx,
        nextOpenPx,
        expandedSide: null,
        lockedAllDay: null,
        state: NO_EXPANSION,
      }
    }

    const basePx = previous ? previous.closePx - this.exDividendOf(instrument.id, day) : startPx
    const state = previous
      ? nextExpansionState(previous.state, {
          limitSide: limitSideOf(previous.closePx, previous.band),
          tradedAwayFromLimit: previous.lockedAllDay === null,
          tradedAtLimitBeforeClose: false,
          closingAuctionAtLimit: false,
          ordersRemainAtLimit: true,
        })
      : NO_EXPANSION
    const band = bandForDay(basePx, instrument.tickTable, state)
    const low = Number(band.lowPx)
    const high = Number(band.highPx)

    const openPx = grid(
      clamp(
        Number(first?.at === 0 ? first.px : previous ? previous.nextOpenPx : startPx),
        low,
        high,
      ),
      band,
    )
    // One number moves the whole market, one is the stock's own.
    const share = this.#volatility.stockMarketShare
    const mixed = (index: number): number =>
      share * shared.normal(index) + Math.sqrt(1 - share * share) * daily.normal(index)

    let closePx: Px
    let lockedAllDay: Direction | null = null
    if (script?.quiet) {
      // A quiet script decides the close: the line through its waypoints, read at the close.
      closePx = grid(clamp(this.#scriptedAt(script, SHARE.close, Number(openPx)), low, high), band)
      const pinned = script.waypoints.every(
        (waypoint) => grid(clamp(Number(waypoint.px), low, high), band) === openPx,
      )
      if (pinned && first?.at === 0) lockedAllDay = limitSideOf(openPx, band)
    } else {
      const from = last && last.at < SHARE.close ? Number(last.px) : Number(openPx)
      const lateInSession = last && last.at >= SHARE.close
      const raw = lateInSession
        ? Number(last.px)
        : from * (1 + (this.#volatility.stockSessionBps / 10_000) * mixed(0))
      closePx = grid(clamp(raw, low, high), band)
    }

    // The next open must fit tomorrow's band too, which rests on today's close.
    const nextState = nextExpansionState(state, {
      limitSide: limitSideOf(closePx, band),
      tradedAwayFromLimit: lockedAllDay === null,
      tradedAtLimitBeforeClose: false,
      closingAuctionAtLimit: false,
      ordersRemainAtLimit: true,
    })
    const nextBand = bandForDay(
      closePx - this.exDividendOf(instrument.id, day + 1),
      instrument.tickTable,
      nextState,
    )
    const nextScript = this.#scripts.get(`${instrument.id}:${day + 1}`)?.waypoints[0]
    const nightRaw =
      nextScript?.at === 0
        ? Number(nextScript.px)
        : script?.quiet
          ? Number(closePx)
          : Number(closePx) * (1 + (this.#volatility.stockNightBps / 10_000) * mixed(1))
    // Tonight's prices are inside today's band, and tomorrow's first price is inside tomorrow's.
    const nextOpenPx = grid(
      clamp(nightRaw, Number(nextBand.lowPx), Number(nextBand.highPx)),
      nextBand,
    )

    return {
      day,
      basePx,
      band,
      openPx,
      closePx,
      nextOpenPx,
      expandedSide: state.expandedSide,
      lockedAllDay,
      state,
    }
  }

  /** The straight line through a quiet script's waypoints, read at a share of the day. */
  #scriptedAt(script: ScriptedDay, share: number, openPx: number): number {
    let fromAt = 0
    let fromPx = openPx
    for (const waypoint of script.waypoints) {
      if (waypoint.at > share) {
        return fromPx + ((Number(waypoint.px) - fromPx) * (share - fromAt)) / (waypoint.at - fromAt)
      }
      fromAt = waypoint.at
      fromPx = Number(waypoint.px)
    }
    return fromPx
  }

  // ------------------------------------------------------------------ the path of a day

  #pathOf(instrument: Instrument, day: number): Float64Array {
    const key = `${instrument.id}:${day}`
    const cached = this.#paths.get(key)
    if (cached) return cached
    const path = this.#buildPath(instrument, day)
    this.#paths.set(key, path)
    // A day that is over is asked for no more.
    for (const old of this.#paths.keys()) {
      if (Number(old.split(':')[1]) < day - 1) this.#paths.delete(old)
    }
    return path
  }

  #buildPath(instrument: Instrument, day: number): Float64Array {
    const steps = this.stepsPerDay
    const anchors = this.#anchorsOf(instrument, day)
    const grid = gridOf(instrument)
    const raw = new Float64Array(steps + 1)
    const stream = randomStream(this.config.seed, `path:${instrument.code}`, day)
    const isStock = instrument.kind === 'stock'
    const activity = (step: number): number => (isStock ? stockActivity(step / steps) : 1)
    const script = this.#scripts.get(`${instrument.id}:${day}`)
    // In a session a stock's every step is part the whole market's and part its own, in the shares that
    // its close is. So what one symbol has done says nothing of what another will do: see `#factorOf`.
    const marketShare = isStock ? this.#volatility.stockMarketShare : 0
    const ownShare = Math.sqrt(1 - marketShare * marketShare)
    const marketNoise = marketShare > 0 ? this.#marketNoiseOf(day) : undefined
    const noiseAt = (step: number): number =>
      marketNoise && step < this.#closeStep
        ? marketShare * (marketNoise[step] ?? 0) + ownShare * stream.normal(step)
        : stream.normal(step)

    /** Wanders from `raw[from]` to `to` at step `until`, moving `volBps` of the price on the way. */
    const bridge = (from: number, until: number, to: number, volBps: number): void => {
      const start = raw[from] ?? 0
      let total = 0
      for (let step = from; step < until; step += 1) total += activity(step)
      if (total === 0) {
        for (let step = from + 1; step <= until; step += 1) raw[step] = step === until ? to : start
        return
      }
      const noise = new Float64Array(until - from + 1)
      const done = new Float64Array(until - from + 1)
      for (let step = from; step < until; step += 1) {
        const weight = activity(step)
        const index = step - from
        done[index + 1] = (done[index] ?? 0) + weight
        noise[index + 1] =
          (noise[index] ?? 0) + (weight === 0 ? 0 : Math.sqrt(weight) * noiseAt(step))
      }
      const scale = ((volBps / 10_000) * start) / Math.sqrt(total)
      const drift = noise[until - from] ?? 0
      for (let index = 1; index <= until - from; index += 1) {
        const share = (done[index] ?? 0) / total
        raw[from + index] =
          start + (to - start) * share + scale * ((noise[index] ?? 0) - share * drift)
      }
    }
    /** Moves in a straight line. */
    const line = (from: number, until: number, to: number): void => {
      const start = raw[from] ?? 0
      for (let step = from + 1; step <= until; step += 1) {
        raw[step] = start + ((to - start) * (step - from)) / (until - from)
      }
    }

    raw[0] = Number(anchors.openPx)
    if (instrument.kind === 'index' && !script) {
      this.#indexPath(instrument, day, raw)
    } else if (!isStock && !script) {
      bridge(0, steps, Number(anchors.nextOpenPx), this.#volatility.fxBps)
    } else {
      const close = this.#closeStep
      const session = this.#volatility.stockSessionBps
      let at = 0
      for (const waypoint of script?.waypoints ?? []) {
        const step = Math.min(steps - 1, Math.round(waypoint.at * steps))
        if (step <= at) continue
        if (step > close && at < close && !script?.quiet) {
          // The close is an anchor of its own between two waypoints.
          bridge(at, close, Number(anchors.closePx), session)
          at = close
        }
        if (script?.quiet) line(at, step, Number(waypoint.px))
        else bridge(at, step, Number(waypoint.px), session)
        at = step
      }
      if (script?.quiet) {
        line(at, steps, raw[at] ?? 0)
        raw[steps] = Number(anchors.nextOpenPx)
      } else {
        if (at < close) {
          bridge(at, close, Number(anchors.closePx), session)
          at = close
        }
        bridge(at, steps, Number(anchors.nextOpenPx), this.#volatility.stockNightBps)
      }
    }

    this.#addFastMarkets(instrument, day, raw)

    // On the grid and inside the band. The last entry is tomorrow's first price, in tomorrow's band.
    const low = Number(anchors.band.lowPx)
    const high = Number(anchors.band.highPx)
    const path = new Float64Array(steps + 1)
    for (let step = 0; step < steps; step += 1) {
      path[step] = Number(grid(clamp(raw[step] ?? 0, low, high), anchors.band))
    }
    path[0] = Number(anchors.openPx)
    if (isStock) path[this.#closeStep] = Number(anchors.closePx)
    path[steps] = Number(anchors.nextOpenPx)
    return path
  }

  /**
   * The noise of the number that moves the whole market, a step at a time while the stock market is in
   * session. Every stock and the index take their part of the market's move from this one path.
   */
  #marketNoiseOf(day: number): Float64Array {
    const known = this.#factors.get(day)
    if (known) return known
    const stream = randomStream(this.config.seed, 'path:market', day)
    const noise = new Float64Array(this.#closeStep)
    for (let step = 0; step < this.#closeStep; step += 1) {
      if (stockActivity(step / this.stepsPerDay) > 0) noise[step] = stream.normal(step)
    }
    this.#factors.set(day, noise)
    // A day that is over is asked for no more.
    for (const old of this.#factors.keys()) {
      if (old < day - 1) this.#factors.delete(old)
    }
    return noise
  }

  /**
   * The index's day, in two parts that share no step.
   *
   * While the stock market is in session the index moves with the whole market: step by step with the
   * same number that is the market's part of every stock's move. For the rest of the day, the lunch
   * break and everything after the close, it moves by a number of its own.
   *
   * So nothing that is public at one moment says where a price goes next. The market's number ends the
   * session where the stocks' closes put it, and it gets there in the stocks' paths and in the index's
   * at the same steps. What the index does after the close comes from a stream that no other price has
   * a part of. Before, one number a day decided where the index ended the day and was half of every
   * stock's move to its close, twelve minutes earlier: the ten closes said where the index would go.
   */
  #indexPath(instrument: Instrument, day: number, raw: Float64Array): void {
    const steps = this.stepsPerDay
    const seed = this.config.seed
    const own = randomStream(seed, `path:${instrument.code}`, day)
    const marketNoise = this.#marketNoiseOf(day)
    const inSession = (step: number): boolean =>
      step < this.#closeStep && stockActivity(step / steps) > 0
    // Where each part ends: the same two numbers the day's last price was drawn from.
    const marketEnd = randomStream(seed, 'daily:market', day).normal(0)
    const ownEnd = randomStream(seed, `daily:${instrument.code}`, day).normal(0)
    const session = this.#sessionSteps
    const rest = steps - session
    // Each part wanders to its end over its own steps and stands still in the other's.
    let marketWalk = 0
    let ownWalk = 0
    const marketAt = new Float64Array(steps + 1)
    const ownAt = new Float64Array(steps + 1)
    const marketDone = new Float64Array(steps + 1)
    const ownDone = new Float64Array(steps + 1)
    for (let step = 0; step < steps; step += 1) {
      const market = inSession(step)
      if (market) marketWalk += marketNoise[step] ?? 0
      else ownWalk += own.normal(step)
      marketAt[step + 1] = marketWalk
      ownAt[step + 1] = ownWalk
      marketDone[step + 1] = (marketDone[step] ?? 0) + (market ? 1 : 0)
      ownDone[step + 1] = (ownDone[step] ?? 0) + (market ? 0 : 1)
    }
    const open = raw[0] ?? 0
    const vol = this.#volatility.indexBps / 10_000
    for (let step = 1; step <= steps; step += 1) {
      const marketShare = session === 0 ? 0 : (marketDone[step] ?? 0) / session
      const ownShare = rest === 0 ? 0 : (ownDone[step] ?? 0) / rest
      // In units of one day's move: a part's end times how far it is, and its wander around that line.
      const market =
        session === 0
          ? 0
          : Math.sqrt(session / steps) * marketShare * marketEnd +
            ((marketAt[step] ?? 0) - marketShare * marketWalk) / Math.sqrt(steps)
      const alone =
        rest === 0
          ? 0
          : Math.sqrt(rest / steps) * ownShare * ownEnd +
            ((ownAt[step] ?? 0) - ownShare * ownWalk) / Math.sqrt(steps)
      raw[step] = open * (1 + vol * (market + alone))
    }
  }

  /** In a fast market the price swings wider and comes back: nothing after it has changed. */
  #addFastMarkets(instrument: Instrument, day: number, raw: Float64Array): void {
    const steps = this.stepsPerDay
    const dayStart = this.config.clock.epochMs + day * this.#dayMs
    for (const [number, event] of this.#fast.entries()) {
      const from = Math.max(0, Math.ceil(((event.fromMs - dayStart) * steps) / this.#dayMs))
      const until = Math.min(steps - 1, Math.floor(((event.toMs - dayStart) * steps) / this.#dayMs))
      if (until - from < 2) continue
      const stream = randomStream(this.config.seed, `fast:${number}:${instrument.code}`, day)
      const volBps =
        instrument.kind === 'stock'
          ? this.#volatility.stockSessionBps
          : instrument.kind === 'index'
            ? this.#volatility.indexBps
            : this.#volatility.fxBps
      // What the stretch would move in quiet times, times the factor less one.
      const usual = (volBps / 10_000) * (raw[from] ?? 0) * Math.sqrt((until - from) / steps)
      const scale = (usual * (event.factor - 1)) / Math.sqrt(until - from)
      const noise = new Float64Array(until - from + 1)
      for (let index = 1; index <= until - from; index += 1) {
        noise[index] = (noise[index - 1] ?? 0) + stream.normal(from + index)
      }
      const drift = noise[until - from] ?? 0
      for (let index = 1; index < until - from; index += 1) {
        const share = index / (until - from)
        raw[from + index] = (raw[from + index] ?? 0) + scale * ((noise[index] ?? 0) - share * drift)
      }
    }
  }
}

const BY_ID = new Map(INSTRUMENTS.map((instrument) => [instrument.id, instrument]))

/** @throws {RangeError} if no instrument has that id. */
export function instrumentOf(symbolId: number): Instrument {
  const instrument = BY_ID.get(symbolId)
  if (!instrument) throw new RangeError(`no symbol has the id ${symbolId}`)
  return instrument
}

function limitSideOf(px: Px, band: Band): Direction | null {
  return px >= band.highPx ? 'up' : px <= band.lowPx ? 'down' : null
}

/** Puts a price on the instrument's grid, and keeps it inside the band. */
function gridOf(instrument: Instrument): (raw: number, band: Band) => Px {
  return (raw, band) => {
    const px = BigInt(Math.round(raw))
    const step =
      instrument.kind === 'stock'
        ? tickSize(px > 0n ? px : 1n, instrument.tickTable)
        : instrument.kind === 'index'
          ? INDEX_GRID
          : FX_GRID
    const below = px - (px % step)
    const nearest = (px - below) * 2n >= step ? below + step : below
    if (nearest > band.highPx) return band.highPx - (band.highPx % step)
    if (nearest < band.lowPx) return band.lowPx + ((step - (band.lowPx % step)) % step)
    return nearest
  }
}
