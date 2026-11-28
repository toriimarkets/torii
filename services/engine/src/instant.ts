import type { Px } from '@desk/params'
import type { Address } from 'viem'

/**
 * What keeps the two instant paths from losing money.
 *
 * On the internal offset and the inventory buffer the client is filled without a hedge of
 * its own, after a fixed delay, at the hedgeable price of that moment. Three things watch
 * over that: what the desk holds unhedged and what it cost, how much hedging it later cost
 * against the day's spread income, and whether an account keeps trading just before the
 * price moves its way.
 */

interface Lot {
  size: bigint
  readonly px: Px
}

/**
 * What the desk holds for itself in each symbol, oldest lot first, with what each lot is
 * carried at: the hedge cost when a client's order put it there, or the price it was
 * hedged at.
 */
/** The desk's own lots as they are written down whole. */
export type InventoryKept = readonly {
  readonly symbolId: number
  readonly size: bigint
  readonly sinceMs: number
  readonly lots: readonly (readonly [size: bigint, px: Px])[]
}[]

export class InventoryLedger {
  readonly #lots = new Map<number, { size: bigint; lots: Lot[]; sinceMs: number }>()

  /** The lots as they stand, to be written down whole. */
  snapshot(): InventoryKept {
    return [...this.#lots].map(([symbolId, held]) => ({
      symbolId,
      size: held.size,
      sinceMs: held.sinceMs,
      lots: held.lots.map((lot) => [lot.size, lot.px] as const),
    }))
  }

  /** Takes up lots that were written down whole. */
  restore(kept: InventoryKept): void {
    this.#lots.clear()
    for (const { symbolId, size, sinceMs, lots } of kept) {
      this.#lots.set(symbolId, {
        size,
        sinceMs,
        lots: lots.map(([lotSize, px]) => ({ size: lotSize, px })),
      })
    }
  }

  /** Units held. Positive is long. */
  sizeOf(symbolId: number): bigint {
    return this.#lots.get(symbolId)?.size ?? 0n
  }

  /** Since when the desk has held something in the symbol without a break. Null if it holds nothing. */
  heldSince(symbolId: number): number | null {
    const held = this.#lots.get(symbolId)
    return held && held.size !== 0n ? held.sinceMs : null
  }

  /** The symbols in which the desk holds something. */
  get symbols(): number[] {
    return [...this.#lots].filter(([, held]) => held.size !== 0n).map(([symbolId]) => symbolId)
  }

  /**
   * Adds units at a price. Units of the other side close the oldest lots first.
   * @param change Units, signed: positive when the desk buys.
   * @returns What closing lots made or lost, in JPY x 1e4 times units. Negative is a loss.
   */
  apply(symbolId: number, change: bigint, px: Px, nowMs: number): bigint {
    let held = this.#lots.get(symbolId)
    if (!held) {
      held = { size: 0n, lots: [], sinceMs: nowMs }
      this.#lots.set(symbolId, held)
    }
    if (held.size === 0n) held.sinceMs = nowMs
    const direction = change > 0n ? 1n : -1n
    let left = change > 0n ? change : -change
    let realised = 0n
    while (left > 0n && held.size * direction < 0n) {
      const lot = held.lots[0]
      if (!lot) break
      const matched = lot.size < left ? lot.size : left
      // A long lot was bought at lot.px and is sold here. A short lot was sold at lot.px and is bought back here.
      realised += direction < 0n ? (px - lot.px) * matched : (lot.px - px) * matched
      lot.size -= matched
      if (lot.size === 0n) held.lots.shift()
      held.size += direction * matched
      left -= matched
    }
    if (left > 0n) {
      if (held.size === 0n) held.sinceMs = nowMs
      held.lots.push({ size: left, px })
      held.size += direction * left
    }
    return realised
  }
}

/**
 * The day's slippage budget. When what hedging the desk's own book has cost passes a share
 * of the day's spread income, every order goes hedge-first for the rest of the day.
 *
 * Early in a day there is little income to take a share of, and one hedge a few yen worse
 * than its lot would shut the buffer. So the budget is never smaller than a fixed amount.
 */
export interface SlippageKept {
  readonly day: number
  readonly incomeUsd: bigint
  readonly slippageUsd: bigint
}

export class SlippageBudget {
  readonly #shareBps: bigint
  readonly #floorUsd: bigint
  #day = -1
  #incomeUsd = 0n
  #slippageUsd = 0n

  /**
   * @param shareBps The share of the day's spread income that hedging may cost.
   * @param floorUsd What it may cost in any case, in collateral.
   */
  constructor(shareBps: bigint, floorUsd: bigint) {
    this.#shareBps = shareBps
    this.#floorUsd = floorUsd
  }

  #on(day: number): void {
    if (day === this.#day) return
    this.#day = day
    this.#incomeUsd = 0n
    this.#slippageUsd = 0n
  }

  /** What the desk earned on a fill over its hedge cost, in collateral. */
  addIncome(day: number, usd: bigint): void {
    this.#on(day)
    this.#incomeUsd += usd
  }

  /**
   * What closing a lot of the desk's own book made or lost, in collateral. A loss is
   * slippage. A gain makes up for losses before it and is not kept for losses after it.
   */
  addResult(day: number, usd: bigint): void {
    this.#on(day)
    const after = this.#slippageUsd - usd
    this.#slippageUsd = after > 0n ? after : 0n
  }

  /** The figures of the day they are of, to be written down whole. */
  snapshot(): SlippageKept {
    return { day: this.#day, incomeUsd: this.#incomeUsd, slippageUsd: this.#slippageUsd }
  }

  /** Takes up figures that were written down whole. */
  restore(kept: SlippageKept): void {
    this.#day = kept.day
    this.#incomeUsd = kept.incomeUsd
    this.#slippageUsd = kept.slippageUsd
  }

  /** The day's figures so far. */
  figures(day: number): { incomeUsd: bigint; slippageUsd: bigint; budgetUsd: bigint } {
    this.#on(day)
    const share = (this.#incomeUsd * this.#shareBps) / 10_000n
    return {
      incomeUsd: this.#incomeUsd,
      slippageUsd: this.#slippageUsd,
      budgetUsd: share > this.#floorUsd ? share : this.#floorUsd,
    }
  }

  /** Whether the instant paths are still open today. */
  intact(day: number): boolean {
    const { slippageUsd, budgetUsd } = this.figures(day)
    return slippageUsd <= budgetUsd
  }
}

export interface ScoreConfig {
  /** An account is judged once it has this many measurements. */
  readonly minSamples: number
  /** Above this average, in basis points in the account's favour, it loses the instant paths. */
  readonly thresholdBps: number
  /** How fast the average follows a new measurement, from 0 to 1. */
  readonly follow: number
}

export const DEFAULT_SCORE: ScoreConfig = { minSamples: 6, thresholdBps: 3, follow: 0.2 }

/** The scores as they are written down whole: an account in lower case, its measurements, its average. */
export type ScoresKept = readonly (readonly [
  account: string,
  samples: number,
  averageBps: number,
])[]

/**
 * The client score. After each fill the desk looks at where the market is one second and
 * ten seconds later. An account whose fills are followed, again and again, by a move in
 * its favour is trading on something the desk's price has not caught up with. It keeps its
 * access, and loses the instant paths: its orders are hedged first.
 */
export class ClientScores {
  readonly #config: ScoreConfig
  readonly #scores = new Map<string, { samples: number; averageBps: number }>()

  constructor(config: ScoreConfig = DEFAULT_SCORE) {
    this.#config = config
  }

  /** Every account's score as it stands, to be written down whole. */
  snapshot(): ScoresKept {
    return [...this.#scores].map(
      ([account, score]) => [account, score.samples, score.averageBps] as const,
    )
  }

  /** Takes up scores that were written down whole. */
  restore(kept: ScoresKept): void {
    this.#scores.clear()
    for (const [account, samples, averageBps] of kept) {
      this.#scores.set(account, { samples, averageBps })
    }
  }

  /**
   * Records where the market went after a fill.
   * @param markoutBps Basis points in the account's favour: positive if it bought and the price rose.
   */
  record(account: Address, markoutBps: number): void {
    const key = account.toLowerCase()
    const score = this.#scores.get(key) ?? { samples: 0, averageBps: 0 }
    score.averageBps =
      score.samples === 0
        ? markoutBps
        : score.averageBps + this.#config.follow * (markoutBps - score.averageBps)
    score.samples += 1
    this.#scores.set(key, score)
  }

  /** The running average of an account, in basis points in its favour. */
  averageOf(account: Address): number {
    return this.#scores.get(account.toLowerCase())?.averageBps ?? 0
  }

  /** Whether an account may still be filled on the instant paths. */
  isNormal(account: Address): boolean {
    const score = this.#scores.get(account.toLowerCase())
    if (!score || score.samples < this.#config.minSamples) return true
    return score.averageBps <= this.#config.thresholdBps
  }
}
