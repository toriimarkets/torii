import type { ScenarioLosses } from '@desk/params'
import type { Scheduler, Segments, Store } from '@desk/runtime'
import type { Address, Hex } from 'viem'

/** A fill the kernel signed that the chain may not have yet, with what it counts for until then. */
export interface SignedFill {
  readonly id: string
  readonly digest: Hex
  readonly orderHash: Hex
  readonly account: Address
  readonly symbolId: bigint
  /** As a change of the clients' net position: a long that shrinks is a sale. */
  readonly isBuy: boolean
  readonly opening: boolean
  readonly size: bigint
  readonly price: bigint
  readonly margin: bigint
  readonly notional: bigint
  /** What the fill adds to the contract's count of its side, and to the side's use of its second cap. */
  readonly usage: bigint
  readonly second?: bigint
  /** What the fill would cost the desk in each scenario, by the kernel's own count. */
  readonly losses: ScenarioLosses
  /** After this moment the chain no longer takes the fill. */
  readonly expiresAtMs: number
  /** A forced action that changes a takeover book of the symbol. */
  readonly touchesBooks?: boolean
  /**
   * Set for a lock on a piece of an order: what the kernel signed is the lock, not a fill, and
   * the figures are the most a fill under it can need. A lock changes no position. `sent`: the
   * chain may not have it yet, so its margin, its room and its units of the order count as on
   * their way. `standing`: the chain has it and counts those itself.
   */
  readonly lock?: 'sent' | 'standing'
  /**
   * Set for a fill under a lock, with the lock's hash: the lock took the fill's margin and its
   * room and spent the order by its size, and it ends with this fill.
   */
  readonly underLock?: Hex
}

/** What the kernel writes down when it signs. */
export interface SignedRecord {
  /** When it signed, by its own clock. */
  readonly atMs: number
  readonly fill: SignedFill
  /** The hedge executions the fill rests on, as `provider:report`. Each covers one fill only. */
  readonly reports: readonly string[]
  /** What the fill counts against the cap on notional per second: a client's fill counts, a forced action does not. */
  readonly perSecond: bigint
}

/** A part of the record holds what was signed in this long: half an hour of the kernel's clock. */
const PART_MS = 1_800_000
/** How many parts are kept behind the one that is written to. A start reads one of them. */
const PARTS_KEPT = 4

/**
 * The kernel's record of what it signed.
 *
 * A signature that has left the kernel is a promise the chain may still keep: until the
 * fill's time is up, the fill counts as on its way. A kernel that forgot it would count the
 * hedge as a position of the desk's own, and would have room for a second fill where the
 * first one has taken it. So the record is on the disk before the signature is given out,
 * and a kernel that starts again reads what the one before it signed.
 *
 * Nothing in the record matters for longer than a fill may take to settle, which is half a
 * minute. So the record is kept in parts of half an hour. A kernel that starts reads the part
 * of this half hour and the one before it, a record at a time, and parts older than two hours
 * are dropped: neither a start nor the disk grows with what the kernel ever signed.
 */
export class SignedLog {
  readonly #parts: Segments<SignedRecord>
  readonly #scheduler: Scheduler

  constructor(store: Store, scheduler: Scheduler) {
    this.#parts = store.segments<SignedRecord>('signed')
    this.#scheduler = scheduler
  }

  /** Writes a signature down. When this returns, a kernel that starts again knows of it. */
  append(record: SignedRecord): void {
    const part = Math.floor(record.atMs / PART_MS)
    if (part > this.#parts.current()) {
      this.#parts.roll(part)
      this.#parts.dropBelow(part - PARTS_KEPT)
    }
    this.#parts.append(record)
  }

  /** Hands out what was signed in this half hour and the one before it, oldest first. */
  recent(visit: (record: SignedRecord) => void): void {
    const now = Math.floor(this.#scheduler.now() / PART_MS)
    for (const part of this.#parts.list()) {
      if (part >= now - 1) this.#parts.each(part, visit)
    }
  }
}
