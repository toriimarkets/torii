import { msIntoDayAtMinute, type ClockConfig, type Px } from '@desk/params'
import type { Market } from './market.ts'

/**
 * The intervals a chart of the simulated price is drawn in, in simulated minutes. A simulated day has 1,440, so `1d`
 * is a day: its candle runs from the morning open to the next morning open. Each divides the day, so that every day's
 * candles begin at its morning open.
 */
export const CANDLE_INTERVALS = {
  '1m': 1,
  '5m': 5,
  '15m': 15,
  '1h': 60,
  '4h': 240,
  '8h': 480,
  '1d': 1_440,
} as const
export type CandleInterval = keyof typeof CANDLE_INTERVALS

/** The most candles one request is answered with. */
export const MOST_CANDLES = 300
/**
 * The most simulated days an answer covers: a candle walks the path of the time it covers, so sixty days are worked out
 * at the most, where three hundred minutes would be a fifth of one. Sixty days' candles, or eight hours' over twenty.
 */
export const MOST_DAYS = 60

/** The most candles a request of an interval is answered with: three hundred, and no more than sixty days of them. */
export function mostCandlesOf(interval: CandleInterval): number {
  return Math.min(MOST_CANDLES, Math.floor((MOST_DAYS * 1_440) / CANDLE_INTERVALS[interval]))
}

/** One interval of the simulated price: where it began, the highest and lowest it went, and where it ended. */
export interface Candle {
  /** Unix milliseconds at which the interval begins. */
  readonly startMs: number
  /** Unix milliseconds at which it ends: where the next begins. */
  readonly endMs: number
  readonly open: Px
  readonly high: Px
  readonly low: Px
  /** For the interval that is still running, the price now. */
  readonly close: Px
}

export interface Candles {
  readonly symbolId: number
  readonly interval: CandleInterval
  /** Oldest first. The last runs up to `asOfMs`, and none before the simulation began. */
  readonly candles: readonly Candle[]
  /** The simulated day of `asOfMs`, and what its band is computed from: yesterday's close for a stock, the day's first price otherwise. */
  readonly day: { readonly day: number; readonly base: Px }
  /** The instant the last candle ends at: the time of the request, never later. */
  readonly asOfMs: number
}

/**
 * The intervals whose first answer walks the most days of the path: twelve and a half of them for `1h`, fifty for `4h`,
 * sixty for `8h` and `1d`. A simulator that answers others works them out for every symbol ahead of any request once it
 * has started (`CandleBook.warm`), so that no chart waits for them after a restart.
 */
export const WARMED_INTERVALS: readonly CandleInterval[] = ['1h', '4h', '8h', '1d']

/** Whether a word names an interval a chart is drawn in. */
export function isCandleInterval(word: unknown): word is CandleInterval {
  return typeof word === 'string' && Object.hasOwn(CANDLE_INTERVALS, word)
}

/**
 * The simulated price of each symbol in candles, from the path the simulated market moves along, up to the time of the
 * request and never past it: what lies ahead is nobody's to see, whether a day's later prices or a drill that is laid
 * out. Nothing of a day that has not ended is given but its prices so far and its base.
 *
 * Intervals are counted in simulated minutes from the morning open of each simulated day, by the simulated clock, so
 * every day's candles begin with its morning session and none spans two days. The phases of a day do not run at one
 * speed, so a candle of the morning session covers more real time than one of the late night. The price is a function
 * of the seed, the time and the events alone, so a candle that has ended is the same whenever it is asked for, and the
 * same as what the market showed then: it is kept. The running one is taken on from where it was last worked out to.
 * What is kept is bounded for each symbol and interval by the most candles a request is answered with, the oldest
 * going first.
 *
 * A first answer of many days walks many days of the path. `candles` does it at once, which suits whatever runs in
 * virtual time. A service that answers others meanwhile, as the simulator answers its feed, works it out first with
 * `fill`, a day of the path at a time.
 */
export class CandleBook {
  readonly #market: Market
  readonly #clock: ClockConfig
  /** The candles that have ended, for each symbol and interval, by the instant each begins. */
  readonly #ended = new Map<string, Map<number, Candle>>()
  /** The running candle of each symbol and interval, worked out up to an instant, and taken on from there. */
  readonly #running = new Map<
    string,
    { readonly startMs: number; readonly upToMs: number; readonly candle: Candle }
  >()
  /** The working-out under way for each symbol and interval: whoever asks meanwhile waits for the same. */
  readonly #working = new Map<string, Promise<void>>()
  /** The last slice of working-out asked for: slices run one at a time, across every symbol and interval. */
  #turns: Promise<unknown> = Promise.resolve()
  /** For each interval, where its candles begin, in milliseconds after a day's start, and where the day ends. */
  readonly #offsets = new Map<CandleInterval, readonly number[]>()

  constructor(market: Market, clock: ClockConfig) {
    this.#market = market
    this.#clock = clock
  }

  /**
   * The last candles of a symbol at `nowMs`, oldest first, the last of them the one that is running.
   * @param count How many, at the most `mostCandlesOf(interval)`.
   */
  candles(
    symbolId: number,
    interval: CandleInterval,
    nowMs: number,
    count = MOST_CANDLES,
  ): Candles {
    const market = this.#market
    if (nowMs < this.#clock.epochMs) {
      const base = market.dayOf(symbolId, 0).basePx
      return { symbolId, interval, candles: [], day: { day: 0, base }, asOfMs: nowMs }
    }
    const today = market.dayAt(nowMs)
    const day = { day: today, base: market.dayOf(symbolId, today).basePx }
    const want = Math.max(1, Math.min(mostCandlesOf(interval), Math.floor(count)))
    const kept = this.#endedOf(symbolId, interval)
    const candles: Candle[] = []
    for (const slot of this.#slots(interval, nowMs, want)) {
      let candle = slot.ended ? kept.get(slot.startMs) : undefined
      if (candle === undefined) {
        candle = slot.ended
          ? this.#candleOf(symbolId, slot.dayStartMs, slot.startMs, slot.endMs)
          : this.#runningOf(symbolId, interval, slot, nowMs + 1)
        if (slot.ended) this.#keep(symbolId, interval, candle)
      }
      candles.push(candle)
    }
    return { symbolId, interval, candles: candles.reverse(), day, asOfMs: nowMs }
  }

  /**
   * Works out ended candles that `candles` would lack at `nowMs`, newest first, until `steps` steps of the path are
   * walked: always one candle at the least.
   * @returns Whether none is lacking any more.
   */
  workOut(symbolId: number, interval: CandleInterval, nowMs: number, steps: number): boolean {
    if (nowMs < this.#clock.epochMs) return true
    const kept = this.#endedOf(symbolId, interval)
    const stepMs = this.#stepMs()
    let walked = 0
    for (const slot of this.#slots(interval, nowMs, mostCandlesOf(interval))) {
      if (!slot.ended || kept.has(slot.startMs)) continue
      const cost = Math.ceil((slot.endMs - slot.startMs) / stepMs)
      if (walked > 0 && walked + cost > steps) return false
      this.#keep(
        symbolId,
        interval,
        this.#candleOf(symbolId, slot.dayStartMs, slot.startMs, slot.endMs),
      )
      walked += cost
    }
    return true
  }

  /**
   * Works out every ended candle that `candles` would lack, a day of the path at a time, with `pause` after each slice,
   * so that whoever runs this answers others meanwhile. Slices run one at a time, across every symbol and interval, in
   * the order they are asked for: many first answers at once take turns slice by slice, and each pause comes after one
   * slice, not after one of each. One working-out runs for a symbol and an interval: whoever asks meanwhile waits for it.
   * @param nowOf The time, asked again for each slice.
   */
  fill(
    symbolId: number,
    interval: CandleInterval,
    nowOf: () => number,
    pause: () => Promise<void>,
  ): Promise<void> {
    const key = `${String(symbolId)}:${interval}`
    const under = this.#working.get(key)
    if (under) return under
    const slice = (): boolean => this.workOut(symbolId, interval, nowOf(), this.#market.stepsPerDay)
    const work = (async () => {
      try {
        while (!(await this.#inTurn(slice, pause))) {
          // Its next slice takes its turn behind those asked for meanwhile.
        }
      } finally {
        this.#working.delete(key)
      }
    })()
    this.#working.set(key, work)
    return work
  }

  /**
   * Works out ahead of any request every ended candle that an answer would lack, for each symbol and interval: one after
   * another, each as `fill` does it, a day of the path at a time with `pause` after each slice. A request meanwhile
   * takes its turns with it slice by slice, so that it waits behind one slice of this at the most, and a request of the
   * symbol and interval being worked out waits for the same working-out.
   * @param stopped Asked before each symbol and interval: once it says so, nothing more is begun.
   * @returns How many symbols and intervals were worked out.
   */
  async warm(
    symbolIds: readonly number[],
    intervals: readonly CandleInterval[],
    nowOf: () => number,
    pause: () => Promise<void>,
    stopped: () => boolean = () => false,
  ): Promise<number> {
    let done = 0
    for (const interval of intervals) {
      for (const symbolId of symbolIds) {
        if (stopped()) return done
        await this.fill(symbolId, interval, nowOf, pause)
        done += 1
      }
    }
    return done
  }

  /** Runs `slice` once every slice asked for before it has run, and `pause` after it, before the next may run. */
  #inTurn<T>(slice: () => T, pause: () => Promise<void>): Promise<T> {
    const run = this.#turns.then(async () => {
      const result = slice()
      await pause()
      return result
    })
    this.#turns = run.catch(() => undefined)
    return run
  }

  /** The candles of an interval that a request at `nowMs` is answered with, newest first, the first of them running. */
  *#slots(
    interval: CandleInterval,
    nowMs: number,
    want: number,
  ): Generator<{
    readonly dayStartMs: number
    readonly startMs: number
    readonly endMs: number
    readonly ended: boolean
  }> {
    const { epochMs } = this.#clock
    const dayMs = this.#clock.daySeconds * 1_000
    const today = this.#market.dayAt(nowMs)
    const offsets = this.#offsetsOf(interval)
    const perDay = offsets.length - 1
    const dayStartOf = (onDay: number): number => epochMs + onDay * dayMs
    // The running candle: the last whose start is not after now.
    const intoToday = nowMs - dayStartOf(today)
    let nth = 0
    for (let low = 0, high = perDay - 1; low <= high;) {
      const middle = Math.floor((low + high) / 2)
      if ((offsets[middle] ?? 0) <= intoToday) {
        nth = middle
        low = middle + 1
      } else {
        high = middle - 1
      }
    }
    let given = 0
    for (let onDay = today; given < want && onDay >= 0;) {
      const dayStartMs = dayStartOf(onDay)
      const startMs = dayStartMs + (offsets[nth] ?? 0)
      const endMs = dayStartMs + (offsets[nth + 1] ?? dayMs)
      yield { dayStartMs, startMs, endMs, ended: endMs <= nowMs }
      given += 1
      nth -= 1
      if (nth < 0) {
        onDay -= 1
        nth = perDay - 1
      }
    }
  }

  /** The ended candles kept of a symbol and an interval. */
  #endedOf(symbolId: number, interval: CandleInterval): Map<number, Candle> {
    const key = `${String(symbolId)}:${interval}`
    let kept = this.#ended.get(key)
    if (!kept) {
      kept = new Map()
      this.#ended.set(key, kept)
    }
    return kept
  }

  /**
   * The running candle up to the instant before `upToMs`, taken on from where it was last worked out to: the same as
   * worked out whole, since the price is a function of the time.
   */
  #runningOf(
    symbolId: number,
    interval: CandleInterval,
    slot: { readonly dayStartMs: number; readonly startMs: number; readonly endMs: number },
    upToMs: number,
  ): Candle {
    const key = `${String(symbolId)}:${interval}`
    const kept = this.#running.get(key)
    const candle =
      kept?.startMs === slot.startMs && kept.upToMs <= upToMs
        ? this.#takeOn(symbolId, slot.dayStartMs, kept.candle, kept.upToMs, upToMs)
        : this.#candleOf(symbolId, slot.dayStartMs, slot.startMs, slot.endMs, upToMs)
    this.#running.set(key, { startMs: slot.startMs, upToMs, candle })
    return candle
  }

  /** Where the candles of an interval begin in a day, by the simulated clock, with the day's end last. */
  #offsetsOf(interval: CandleInterval): readonly number[] {
    const kept = this.#offsets.get(interval)
    if (kept) return kept
    const minutes = CANDLE_INTERVALS[interval]
    const offsets = Array.from({ length: 1_440 / minutes + 1 }, (_unused, nth) =>
      msIntoDayAtMinute(nth * minutes, this.#clock),
    )
    this.#offsets.set(interval, offsets)
    return offsets
  }

  /**
   * Keeps a candle that has ended. Past twice what a request of its symbol and interval can be answered with, the
   * oldest of them go, down to that: a symbol's minutes never push out its days.
   */
  #keep(symbolId: number, interval: CandleInterval, candle: Candle): void {
    const kept = this.#endedOf(symbolId, interval)
    kept.set(candle.startMs, candle)
    const most = mostCandlesOf(interval)
    if (kept.size <= 2 * most) return
    const starts = [...kept.keys()].sort((one, other) => one - other)
    for (const start of starts.slice(0, kept.size - most)) kept.delete(start)
  }

  /** The length of a step of the path, in milliseconds. */
  #stepMs(): number {
    return (this.#clock.daySeconds * 1_000) / this.#market.stepsPerDay
  }

  /**
   * One candle: the price at its start, and at the start of every step of the day's path inside it, up to the instant
   * before `upToMs`, its end or the moment after now. The price stands still within a step.
   */
  #candleOf(
    symbolId: number,
    dayStartMs: number,
    startMs: number,
    endMs: number,
    upToMs = endMs,
  ): Candle {
    const open = this.#market.priceAt(symbolId, startMs)
    const first = { startMs, endMs, open, high: open, low: open, close: open }
    return this.#takeOn(symbolId, dayStartMs, first, startMs + 1, upToMs)
  }

  /**
   * A candle taken on by every step of the path that starts from `fromMs` on and before `upToMs`. A step that starts at
   * the candle's own start or before is the candle's open, and is taken on by nothing.
   */
  #takeOn(
    symbolId: number,
    dayStartMs: number,
    candle: Candle,
    fromMs: number,
    upToMs: number,
  ): Candle {
    const market = this.#market
    const stepMs = this.#stepMs()
    let { high, low, close } = candle
    const from = Math.max(fromMs, candle.startMs + 1)
    for (let step = Math.max(0, Math.floor((from - dayStartMs) / stepMs) - 1); ; step += 1) {
      const at = Math.ceil(dayStartMs + step * stepMs)
      if (at >= upToMs) break
      if (at < from) continue
      const px = market.priceAt(symbolId, at)
      if (px > high) high = px
      if (px < low) low = px
      close = px
    }
    return { ...candle, high, low, close }
  }
}
