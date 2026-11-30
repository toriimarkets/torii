import { VolGauge } from '@desk/marketdata'
import { clockAt, INSTRUMENTS, type Instrument } from '@desk/params'
import type { Slot, Store } from '@desk/runtime'
import type { DayKeeper } from './day.ts'
import type { KernelOptions } from './kernel.ts'

/**
 * How strained a symbol is.
 *
 *   0  as usual
 *   1  alert: the price moves much more than usual, or rests on one kind of source. Spreads
 *      widen, the instant paths close, an order lives shorter.
 *   2  stressed: a stock has used 80% of its daily limit. Nothing new is opened.
 *   3  locked: a stock sits at its limit with nobody on the other side. It is frozen.
 */
export type StressLevel = 0 | 1 | 2 | 3

/**
 * Why a symbol is on alert. A kernel that has just started again has not watched the market
 * for long enough to call it calm, and says so.
 */
export type AlertReason = 'fast market' | 'one kind of source' | 'kernel restarted'

export interface StressConfig {
  /** The kernel looks this often. */
  readonly lookEveryMs: number
  /** How far back it measures how much a price moves. */
  readonly windowMs: number
  /** A price that moves this many times as much as usual, in per cent, is a fast market. */
  readonly fastMarketPct: bigint
  /** An alert lasts at least this long after its cause was last seen. */
  readonly holdMs: number
  /**
   * A price that rests on one kind of source is an alert once it has done so for this long.
   * A kernel that hears the market over a network sees a source a moment after it has come
   * back: at the open of a session that moment is not a market on one leg.
   */
  readonly oneKindAfterMs: number
  /** What a price usually moves in a second, one standard deviation, in hundredths of a basis point. */
  readonly usualCentiBpsPerSecond: Readonly<Record<Instrument['kind'], bigint>>
}

/**
 * Starting values. The usual moves are those of the simulated market: a stock some 1.7% in
 * a session of 960 seconds, the index 1.2% and the currency pair 0.6% in a day of 1,800.
 */
export const DEFAULT_STRESS: StressConfig = {
  lookEveryMs: 1_000,
  windowMs: 60_000,
  fastMarketPct: 200n,
  holdMs: 60_000,
  oneKindAfterMs: 3_000,
  usualCentiBpsPerSecond: { stock: 549n, index: 283n, fx: 141n },
}

interface Watched {
  readonly gauge: VolGauge
  alertUntilMs: number
  why: AlertReason | null
  level: StressLevel
  /** Since when the price has rested on one kind of source. Null: it does not. */
  oneKindSinceMs: number | null
}

/** The alerts as they are written down: until when each lasts at the least, and why. */
type KeptAlerts = Readonly<Record<string, { readonly untilMs: number; readonly why: AlertReason }>>

/**
 * An alert is written down as lasting this much longer than it does so far. While its cause
 * lasts it is written again only when that time has run down, and not at every look.
 */
const KEEP_AHEAD_MS = 30_000

/**
 * Watches every symbol for the first stress level, with the kernel's own view of the
 * market, and puts it together with what the day keeper knows about stocks and their
 * limits. The level is for the engine to act on and for everybody to see.
 *
 * An alert outlives the kernel that raised it: it is written down, and a kernel that starts
 * again takes it up. That kernel has also not seen how the market moved while nobody
 * watched, so it holds every symbol on alert for as long as an alert lasts at the least.
 */
export class StressWatch {
  readonly #o: KernelOptions
  readonly #day: DayKeeper
  readonly #config: StressConfig
  readonly #slot: Slot<KeptAlerts>
  readonly #watched = new Map<number, Watched>()
  /** Until when each alert lasts, as it was last written down. */
  readonly #kept = new Map<number, number>()
  #running = false

  /** @param restarted Whether a kernel ran on this store before this one. */
  constructor(
    options: KernelOptions,
    day: DayKeeper,
    store: Store,
    restarted: boolean,
    config: StressConfig = DEFAULT_STRESS,
  ) {
    this.#o = options
    this.#day = day
    this.#config = config
    this.#slot = store.slot<KeptAlerts>('alerts')
    const kept = this.#slot.read() ?? {}
    const now = options.scheduler.now()
    for (const instrument of INSTRUMENTS) {
      const before = kept[String(instrument.id)]
      const lasting = before !== undefined && before.untilMs > now ? before : undefined
      const afterRestart = restarted ? now + config.holdMs : 0
      this.#watched.set(instrument.id, {
        gauge: new VolGauge({
          windowMs: config.windowMs,
          usualCentiBpsPerSecond: config.usualCentiBpsPerSecond[instrument.kind],
          minSamples: 10,
        }),
        alertUntilMs: Math.max(lasting?.untilMs ?? 0, afterRestart),
        why: lasting?.why ?? (restarted ? 'kernel restarted' : null),
        level: 0,
        oneKindSinceMs: null,
      })
      if (lasting) this.#kept.set(instrument.id, lasting.untilMs)
    }
  }

  start(): void {
    if (this.#running) return
    this.#running = true
    this.#tick()
  }

  stop(): void {
    this.#running = false
  }

  /** The stress level of a symbol right now. */
  levelOf(symbolId: number): StressLevel {
    const watch = this.#day.watchOf(symbolId)
    // A stock that a kernel which started again has not seen yet stands as one near its limit until it has.
    const limit = watch.known ? watch.stressLevel : 2
    if (limit >= 2) return limit
    const watched = this.#watched.get(symbolId)
    return watched && this.#o.scheduler.now() < watched.alertUntilMs ? 1 : 0
  }

  /** Why a symbol is on alert, if it is. */
  whyOf(symbolId: number): AlertReason | null {
    const watched = this.#watched.get(symbolId)
    return watched && this.#o.scheduler.now() < watched.alertUntilMs ? watched.why : null
  }

  /** How much a symbol's price moves against the usual, in per cent, as the kernel measures it. */
  movesPct(symbolId: number): bigint {
    return this.#watched.get(symbolId)?.gauge.ratioPct(this.#o.scheduler.now()) ?? 0n
  }

  #tick(): void {
    if (!this.#running) return
    const { scheduler } = this.#o
    scheduler.setTimeout(() => {
      this.#tick()
    }, this.#config.lookEveryMs)
    this.look()
  }

  /** Writes the alerts down. What is written lasts no shorter than what the kernel holds. */
  #keep(): void {
    const now = this.#o.scheduler.now()
    const alerts: Record<string, { untilMs: number; why: AlertReason }> = {}
    for (const [symbolId, untilMs] of this.#kept) {
      const why = this.#watched.get(symbolId)?.why
      if (untilMs > now && why) alerts[String(symbolId)] = { untilMs, why }
    }
    this.#slot.write(alerts)
  }

  /** Looks once at every symbol. */
  look(): void {
    const { scheduler, clock, view, logger } = this.#o
    const now = scheduler.now()
    if (now < clock.epochMs) return
    const state = clockAt(now, clock)
    for (const instrument of INSTRUMENTS) {
      const watched = this.#watched.get(instrument.id)
      if (!watched) continue
      const mark = view.mark(instrument.id)
      watched.gauge.sample(now, mark.px)
      // A stock rests on the exchange and two providers while the exchange trades. Over lunch
      // and at night one provider is all there is, by the session's own rule.
      const twoKindsExpected =
        instrument.kind === 'stock'
          ? state.phase === 'morning' || state.phase === 'afternoon'
          : true
      const oneKind = mark.px !== null && twoKindsExpected && mark.classes < 2
      watched.oneKindSinceMs = oneKind ? (watched.oneKindSinceMs ?? now) : null
      let why: AlertReason | null = null
      if (watched.gauge.ratioPct(now) >= this.#config.fastMarketPct) why = 'fast market'
      else if (
        watched.oneKindSinceMs !== null &&
        now - watched.oneKindSinceMs >= this.#config.oneKindAfterMs
      ) {
        why = 'one kind of source'
      }
      if (why) {
        watched.alertUntilMs = now + this.#config.holdMs
        watched.why = why
        if ((this.#kept.get(instrument.id) ?? 0) < watched.alertUntilMs) {
          this.#kept.set(instrument.id, watched.alertUntilMs + KEEP_AHEAD_MS)
          this.#keep()
        }
      }
      const level = this.levelOf(instrument.id)
      if (level !== watched.level) {
        logger.warn('stress level changed', {
          symbolId: instrument.id,
          from: watched.level,
          to: level,
          ...(level === 1 && watched.why ? { why: watched.why } : {}),
        })
        watched.level = level
      }
    }
  }
}
