import { clockAt, INSTRUMENTS, type Instrument } from '@desk/params'
import type { Slot, Store } from '@desk/runtime'
import { LOCK, SYMBOL_STATE } from '@desk/sdk'
import type { KernelOptions } from './kernel.ts'

const FX_SYMBOL = 1

export interface WatchdogConfig {
  /** How long a symbol may show no price, or nobody to hedge with, before the kernel says so. */
  readonly marketWarnMs: number
  /** How long it may do so before the kernel closes it to new positions onchain. */
  readonly marketGraceMs: number
  /** How long the engine may be silent before the kernel says so. */
  readonly engineWarnMs: number
  /** How long it may be silent before the kernel closes every symbol to new positions onchain. */
  readonly engineGraceMs: number
  /** The kernel looks this often. */
  readonly lookEveryMs: number
}

/**
 * Starting values.
 *
 * The kernel says that something is gone after ten or fifteen seconds, and closes onchain
 * after one or two minutes. In between nothing new is opened either: what the kernel refuses
 * to sign, it refuses from the first moment, and without a provider to hedge with the engine
 * has no price to fill at. The time in between is there because what the kernel closes
 * onchain only a person can reopen, and a service that starts again is back within seconds.
 */
export const DEFAULT_WATCHDOG: WatchdogConfig = {
  marketWarnMs: 10_000,
  marketGraceMs: 60_000,
  engineWarnMs: 15_000,
  engineGraceMs: 120_000,
  lookEveryMs: 5_000,
}

/** Why the kernel closed a symbol to new positions. */
export type ClosedFor = 'no price' | 'no hedge channel' | 'engine silent'

export interface SymbolHealth {
  readonly symbolId: number
  /** Since when the kernel has seen no price for the symbol, in Unix milliseconds. Null: it sees one. */
  readonly noPriceSinceMs: number | null
  /** Since when no provider that can be traded with has shown anything. Null: one does. */
  readonly noHedgeSinceMs: number | null
  /** The sources that show nothing right now. */
  readonly silent: readonly string[]
  /** Why the kernel closed the symbol to new positions, if it did. */
  readonly closedFor: ClosedFor | null
  /**
   * What the symbol has been without for long enough to say so. This is the first sign: the
   * kernel has closed nothing for it yet. Null: nothing, or not for long.
   */
  readonly missing: 'no price' | 'no hedge channel' | null
  /** When the kernel closes the symbol onchain if that stays missing. Null: nothing is missing. */
  readonly closesAtMs: number | null
}

export interface Health {
  readonly timeMs: number
  readonly engine: {
    readonly lastHeardMs: number
    /** Not heard for long enough to say so. */
    readonly silent: boolean
    /** When the kernel closes every symbol onchain if the engine stays silent. Null: it is heard. */
    readonly closesAtMs: number | null
  }
  readonly symbols: readonly SymbolHealth[]
}

interface Watched {
  noPriceSinceMs: number | null
  noHedgeSinceMs: number | null
  silent: readonly string[]
  closedFor: ClosedFor | null
}

/**
 * Fails closed.
 *
 * The kernel listens for three things: a price for each symbol in its own view of the
 * market, a liquidity provider to hedge each symbol with, and the engine. When one of them
 * has been gone for ten or fifteen seconds, the kernel says so, which is what the status
 * page shows and the operator is alerted by. When it has been gone for longer than its
 * grace, the kernel closes what depends on it to new positions, onchain, with the risk
 * signer's key: the one symbol for a price or a hedge channel, every symbol for the engine,
 * because without the engine no position can be reduced and no hedge managed.
 *
 * The grace is not a time in which anything new is opened. The kernel signs no fill that
 * opens a position in a symbol without a price, or while the currency pair has none, from the
 * first moment. That refusal is the kernel's own and waits for nothing here.
 *
 * It never opens anything again. That takes a person, the admin key and the timelock's
 * delay. While the cause lasts, a symbol that a person reopens is closed again.
 *
 * Silence that the session calls for is not a failure: stocks show nothing in the pause
 * after the close, and the index and the currency pair pause once a night.
 *
 * Why it closed a symbol is written down, so that whoever reopens it can still read the
 * reason after the kernel has started again.
 */
export class Watchdog {
  readonly #o: KernelOptions
  readonly #config: WatchdogConfig
  readonly #slot: Slot<Readonly<Record<string, ClosedFor>>>
  readonly #watched = new Map<number, Watched>()
  #engineHeardMs = 0
  #running = false
  #busy = false

  constructor(options: KernelOptions, store: Store, config: WatchdogConfig = DEFAULT_WATCHDOG) {
    this.#o = options
    this.#config = config
    this.#slot = store.slot<Readonly<Record<string, ClosedFor>>>('closed')
    for (const [symbolId, why] of Object.entries(this.#slot.read() ?? {})) {
      this.#of(Number(symbolId)).closedFor = why
    }
  }

  start(): void {
    if (this.#running) return
    this.#running = true
    // A kernel that has just started has heard nobody yet. The grace runs from now.
    this.#engineHeardMs = this.#o.scheduler.now()
    for (const watched of this.#watched.values()) {
      watched.noPriceSinceMs = null
      watched.noHedgeSinceMs = null
    }
    this.#tick()
  }

  stop(): void {
    this.#running = false
  }

  /** The engine is there: it has just said so, or asked for something. */
  heard(): void {
    this.#engineHeardMs = this.#o.scheduler.now()
  }

  /** What the kernel hears and does not hear right now. For the operator and the status page. */
  health(): Health {
    const now = this.#o.scheduler.now()
    const { marketWarnMs, marketGraceMs, engineWarnMs, engineGraceMs } = this.#config
    const engineSilent = this.#running && now - this.#engineHeardMs > engineWarnMs
    return {
      timeMs: now,
      engine: {
        lastHeardMs: this.#engineHeardMs,
        silent: engineSilent,
        closesAtMs: engineSilent ? this.#engineHeardMs + engineGraceMs : null,
      },
      symbols: INSTRUMENTS.map((instrument) => {
        const watched = this.#of(instrument.id)
        // No price is the graver of the two, and the one the kernel would close for.
        const since = watched.noPriceSinceMs ?? watched.noHedgeSinceMs
        const missing =
          since === null || now - since < marketWarnMs || watched.closedFor !== null
            ? null
            : watched.noPriceSinceMs !== null
              ? ('no price' as const)
              : ('no hedge channel' as const)
        return {
          symbolId: instrument.id,
          ...watched,
          missing,
          closesAtMs: missing === null || since === null ? null : since + marketGraceMs,
        }
      }),
    }
  }

  #of(symbolId: number): Watched {
    let watched = this.#watched.get(symbolId)
    if (!watched) {
      watched = { noPriceSinceMs: null, noHedgeSinceMs: null, silent: [], closedFor: null }
      this.#watched.set(symbolId, watched)
    }
    return watched
  }

  #tick(): void {
    if (!this.#running) return
    const { scheduler } = this.#o
    scheduler.setTimeout(() => {
      this.#tick()
    }, this.#config.lookEveryMs)
    if (this.#busy) return
    this.#busy = true
    scheduler.spawn(async () => {
      try {
        await this.look()
      } finally {
        this.#busy = false
      }
    })
  }

  /** Looks once at everything the kernel listens for, and closes what has lost what it depends on. */
  async look(): Promise<void> {
    const { scheduler, clock, view } = this.#o
    const now = scheduler.now()
    if (now < clock.epochMs) return
    const state = clockAt(now, clock)
    const engineSilent = now - this.#engineHeardMs > this.#config.engineGraceMs
    const gone = (sinceMs: number | null): boolean =>
      sinceMs !== null && now - sinceMs >= this.#config.marketGraceMs
    for (const instrument of INSTRUMENTS) {
      const watched = this.#of(instrument.id)
      const expected =
        instrument.kind === 'stock' ? state.stocks !== 'paused' : state.indexFx !== 'paused'
      if (expected) {
        const { mark, books } = view.look(instrument.id)
        const hedgeable = books.some(
          ({ source, book }) => source.tradable && book.bids.length + book.asks.length > 0,
        )
        watched.silent = mark.silent
        watched.noPriceSinceMs = mark.px === null ? (watched.noPriceSinceMs ?? now) : null
        watched.noHedgeSinceMs = hedgeable ? null : (watched.noHedgeSinceMs ?? now)
      } else {
        watched.silent = []
        watched.noPriceSinceMs = null
        watched.noHedgeSinceMs = null
      }
    }
    // Every symbol converts at the FX rate. Without one, nothing new is opened anywhere.
    const noFxRate = gone(this.#of(FX_SYMBOL).noPriceSinceMs)
    const closing: Promise<void>[] = []
    for (const instrument of INSTRUMENTS) {
      const watched = this.#of(instrument.id)
      const why: ClosedFor | null = engineSilent
        ? 'engine silent'
        : noFxRate || gone(watched.noPriceSinceMs)
          ? 'no price'
          : gone(watched.noHedgeSinceMs)
            ? 'no hedge channel'
            : null
      if (why) closing.push(this.#close(instrument, why))
      else if (watched.closedFor !== null) closing.push(this.#forget(instrument))
    }
    // All at once: each is a transaction of its own, and they go into the same block.
    await Promise.all(closing)
  }

  /**
   * Drops the reason a symbol was closed for, once a person has reopened it and nothing is
   * missing. The reason is kept for whoever reopens. After that it is history, and the next
   * time something goes missing the kernel says so afresh.
   */
  async #forget(instrument: Instrument): Promise<void> {
    const watched = this.#of(instrument.id)
    if ((await this.#o.limits.terms(BigInt(instrument.id))).state !== SYMBOL_STATE.open) return
    watched.closedFor = null
    this.#write()
  }

  /** Closes a symbol to new positions onchain, unless it is closed or frozen already. */
  async #close(instrument: Instrument, why: ClosedFor): Promise<void> {
    const { limits, sender, calls, logger } = this.#o
    const symbolId = BigInt(instrument.id)
    const watched = this.#of(instrument.id)
    // Closed or frozen already, by this watch or by something else: there is nothing tighter to do here.
    if ((await limits.terms(symbolId)).state !== SYMBOL_STATE.open) return
    const outcome = await sender.sendAndWait(
      calls.tightenState(symbolId, SYMBOL_STATE.closeOnly, LOCK.none),
    )
    if (outcome.status !== 'success') return
    watched.closedFor = why
    this.#write()
    logger.warn('symbol closed to new positions', { symbolId: instrument.id, why })
  }

  #write(): void {
    const closed: Record<string, ClosedFor> = {}
    for (const [id, one] of this.#watched) {
      if (one.closedFor) closed[String(id)] = one.closedFor
    }
    this.#slot.write(closed)
  }
}
