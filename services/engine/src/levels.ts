import type { Px } from '@desk/params'
import type { Slot } from '@desk/runtime'
import type { Address, Hex } from 'viem'
import type { HistoryEntry } from './history.ts'

/** The longest a take profit or a stop loss is held: a day, as the close request it holds is signed for. */
export const LEVELS_MOST_MS = 86_400_000

/** A close request as the settlement contract takes it (`requestCloseFor`): the account's own key signed it. */
export interface HeldCloseRequest {
  readonly trader: Address
  readonly symbolId: bigint
  readonly close: boolean
  readonly nonce: bigint
  /** Unix seconds. */
  readonly deadline: bigint
}

/** Which of the two a level is. */
export type LevelKind = 'takeProfit' | 'stopLoss'

/** A take profit and a stop loss of one position, as the engine writes them down. */
export interface LevelsKept {
  /** In lower case. */
  readonly account: string
  readonly symbolId: number
  /** The side of the position when they were set. */
  readonly isLong: boolean
  /** JPY x 1e4. Null: none. */
  readonly takeProfit: Px | null
  readonly stopLoss: Px | null
  readonly request: HeldCloseRequest
  readonly signature: Hex
  /** The network address that set them, by its key: what is sent for them is counted against it. */
  readonly from?: string
  readonly setAtMs: number
}

/** A level that the price has reached. */
export interface LevelReached {
  readonly levels: LevelsKept
  readonly which: LevelKind
  readonly mark: Px
}

const keyOf = (account: string, symbolId: number): string =>
  `${account.toLowerCase()}:${String(symbolId)}`

/** Whether a mark has reached a level, from the side of a position that is long or short. */
export function reached(levels: LevelsKept, mark: Px): LevelKind | null {
  const { isLong, takeProfit, stopLoss } = levels
  if (takeProfit !== null && (isLong ? mark >= takeProfit : mark <= takeProfit)) return 'takeProfit'
  if (stopLoss !== null && (isLong ? mark <= stopLoss : mark >= stopLoss)) return 'stopLoss'
  return null
}

/**
 * The take profits and stop losses of the positions that stand: for each position, at most one of each, which hold
 * one close request that the account's own key signed for a day at the most. When the desk's reference price reaches
 * either, the open API sends that request to the settlement contract, as the account would itself: the desk then
 * closes the whole position at its own price, in the line of requests to close. Nothing here signs anything: the
 * desk holds no key of the account, only a request the account signed.
 *
 * A request to close names the account and the symbol, not the position. So the levels go the moment the position
 * they were set for is no longer the same: any fill that opens or adds to a position of the account in the symbol,
 * whichever side, takes them away at once. Every fill that opens reaches the engine's history, for the engine makes
 * it, so nothing is ever sent for a position that a fill opened or added to after the levels were set. When the request
 * was signed the desk cannot know. A position that is closed takes them away as well, once the risk kernel no longer
 * counts it. They are written down before anything acts on them, so an engine that starts again holds them as it left
 * them.
 */
export class Levels {
  readonly #slot: Slot<Readonly<Record<string, LevelsKept>>>
  readonly #byKey = new Map<string, LevelsKept>()
  readonly #onDropped: ((levels: LevelsKept, why: string) => void)[] = []
  /** The positions that levels are being set for, each with whether a fill that opens has been heard since. */
  readonly #watched = new Map<string, { opened: boolean }[]>()

  constructor(slot: Slot<Readonly<Record<string, LevelsKept>>>) {
    this.#slot = slot
    for (const [key, levels] of Object.entries(slot.read() ?? {})) this.#byKey.set(key, levels)
  }

  /** The levels of a position. Undefined: none are set. */
  of(account: string, symbolId: number): LevelsKept | undefined {
    return this.#byKey.get(keyOf(account, symbolId))
  }

  /** Every position's levels. */
  all(): LevelsKept[] {
    return [...this.#byKey.values()]
  }

  get size(): number {
    return this.#byKey.size
  }

  /** Sets a position's levels, in place of any it had. Written down before it returns. */
  set(levels: LevelsKept): void {
    const key = keyOf(levels.account, levels.symbolId)
    this.#byKey.set(key, { ...levels, account: levels.account.toLowerCase() })
    this.#write()
  }

  /**
   * Takes a position's levels away, and says why to whoever listens.
   * @returns What was taken away. Undefined: there was nothing.
   */
  drop(account: string, symbolId: number, why: string): LevelsKept | undefined {
    const key = keyOf(account, symbolId)
    const levels = this.#byKey.get(key)
    if (!levels) return undefined
    this.#byKey.delete(key)
    this.#write()
    for (const listener of this.#onDropped) listener(levels, why)
    return levels
  }

  /**
   * Takes away the levels `kept` if the position holds them still. Levels set again since are left alone: they hold
   * another request.
   * @returns Whether they were taken away.
   */
  dropIf(kept: LevelsKept, why: string): boolean {
    if (this.of(kept.account, kept.symbolId) !== kept) return false
    this.drop(kept.account, kept.symbolId, why)
    return true
  }

  /**
   * Watches a position for a fill that opens or adds to it, from now until `stop`, while levels are set for it. Levels
   * are set for the position as it stands when it is read: if it changed before they are written down, they are not.
   */
  watch(
    account: string,
    symbolId: number,
  ): { readonly opened: () => boolean; readonly stop: () => void } {
    const key = keyOf(account, symbolId)
    const watch = { opened: false }
    this.#watched.set(key, [...(this.#watched.get(key) ?? []), watch])
    return {
      opened: () => watch.opened,
      stop: () => {
        const left = (this.#watched.get(key) ?? []).filter((one) => one !== watch)
        if (left.length === 0) this.#watched.delete(key)
        else this.#watched.set(key, left)
      },
    }
  }

  /** Tells `listener` of every position's levels taken away from now on, and why. */
  onDropped(listener: (levels: LevelsKept, why: string) => void): void {
    this.#onDropped.push(listener)
  }

  /**
   * What the history tells of a position: a fill that opens or adds to it, of either side, takes its levels away at
   * once. Nothing else that the history tells changes them.
   */
  heard(entry: HistoryEntry): void {
    if (entry.kind !== 'fill' || entry.opening !== true) return
    const key = keyOf(entry.account, entry.symbolId)
    for (const watch of this.#watched.get(key) ?? []) watch.opened = true
    if (!this.#byKey.has(key)) return
    this.drop(
      entry.account,
      entry.symbolId,
      'a fill opened or added to the position: the levels were set for it as it was',
    )
  }

  /**
   * The levels whose request has run out, at `nowSeconds`, and those the reference price has reached, by `markOf`.
   * A symbol with no mark reaches nothing.
   */
  look(
    markOf: (symbolId: number) => Px | null,
    nowSeconds: bigint,
  ): { readonly expired: LevelsKept[]; readonly reached: LevelReached[] } {
    const expired: LevelsKept[] = []
    const found: LevelReached[] = []
    for (const levels of this.#byKey.values()) {
      if (levels.request.deadline <= nowSeconds) {
        expired.push(levels)
        continue
      }
      const mark = markOf(levels.symbolId)
      if (mark === null) continue
      const which = reached(levels, mark)
      if (which) found.push({ levels, which, mark })
    }
    return { expired, reached: found }
  }

  #write(): void {
    this.#slot.write(Object.fromEntries(this.#byKey))
  }
}
