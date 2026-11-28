import type { Segments, Slot } from '@desk/runtime'
import type { HedgeRecord } from '@desk/sdk'
import type { Address, Hex } from 'viem'
import type { BooksKept, Entry } from './books.ts'
import type { HistoryEntry } from './history.ts'
import type { InventoryKept, ScoresKept, SlippageKept } from './instant.ts'

/**
 * The engine's own record: what it writes down before it acts, so that a restart loses
 * nothing.
 *
 * The engine does two things outside itself that cannot be taken back by forgetting them:
 * it sends a hedge order to a liquidity provider, and it sends a fill to the chain. Each is
 * written down before it is done and again when its outcome is known. Whatever is written
 * as begun and not as ended when the engine starts is asked about where the truth is: the
 * provider says what became of an order, the chain says whether it took a fill.
 *
 * Everything else the engine holds follows from postings: one record that changes the
 * books, the desk's own lots and the day's slippage figures together. A posting is one
 * line of the journal, so it is there whole or not at all.
 */

/**
 * Why a hedge order was sent. It decides what becomes of an execution that no posting
 * accounts for after a restart.
 *
 *   covered     For a fill: a client's, a forced reduction's, the closing of a takeover book.
 *               If no fill settles for it, the desk holds it by mistake: it goes to the error
 *               book and is closed.
 *   inventory   A hedge of what the desk holds for itself. It is posted as that.
 *   errorClose  The closing of something in the error book. It is posted as that.
 */
export type HedgePurpose = 'covered' | 'inventory' | 'errorClose'

/** A lot the desk's own book takes or gives. */
export interface LotChange {
  readonly symbolId: number
  /** Units, signed: positive when the desk buys. */
  readonly change: bigint
  readonly px: bigint
  /** The rate that turns what closing a lot made or lost into collateral. */
  readonly fxPx: bigint
}

/** One change of the engine's books, whole. */
export interface Posting {
  readonly timeMs: number
  readonly entries: readonly Omit<Entry, 'id'>[]
  readonly lots?: readonly LotChange[]
  /** What the desk earned over its hedge cost, in collateral, for the day's slippage budget. */
  readonly incomeUsd?: bigint
  /** The hedge orders this posting accounts for. */
  readonly orders?: readonly string[]
  /** The fill this posting is the books' side of. */
  readonly digest?: Hex
  /**
   * The exit through the escape hatch this posting is the books' side of, named by its
   * transaction, its account and its symbol. An exit is heard from the chain's events, which
   * may be handed out twice, and is in the books once.
   */
  readonly exit?: string
}

/** A fill that both keys have signed, with what it does to the books. Written before the fill is sent. */
export interface FillPlan {
  readonly digest: Hex
  /** The last second at which the chain takes the fill. */
  readonly deadline: bigint
  /** The position the fill changes. Nothing else is done to it until the fill is in a block. Null for a takeover book. */
  readonly position: { readonly account: Address; readonly symbolId: bigint } | null
  readonly symbolId: number
  /** What goes into the books once the fill is sent, or, for a forced action, once the chain has taken it. */
  readonly posting: Posting
  /**
   * For a fill that is reported to the client before it settles: what takes it back out of the
   * books if the chain turns it down after all.
   */
  readonly undo?: Posting
  /** The hedge behind the fill. If the chain does not take the fill, these are the desk's by mistake. */
  readonly hedge: readonly { readonly orderId: string; readonly record: HedgeRecord }[]
  /** Whether the desk bought in that hedge. */
  readonly hedgeWasBuy: boolean
  /** What the client's history shows once the chain has taken the fill. The transaction is added then. */
  readonly told?: Omit<HistoryEntry, 'txHash'>
  /** The lock the fill settles under, if the order was locked before its hedge. The fill ends it. */
  readonly lockHash?: Hex
}

/** A lock the engine had made on a piece of an order, before it hedged that piece. */
export interface MadeLock {
  readonly account: Address
  readonly symbolId: bigint
  readonly lockHash: Hex
  /** The last second at which a fill under it settles. After it anyone may release it. */
  readonly deadline: bigint
  /** The last second at which the chain takes the lock: its order is valid until then, and no longer. */
  readonly orderExpiry: bigint
}

export interface SentOrder {
  readonly orderId: string
  readonly venue: string
  readonly symbolId: number
  readonly isBuy: boolean
  readonly size: bigint
  readonly purpose: HedgePurpose
  /** When it was sent. A provider that is asked about an order needs it to say whether it would still know. */
  readonly sentAtMs?: number
}

export type EngineRecord =
  /** The engine started. */
  | { readonly t: 'boot'; readonly timeMs: number }
  | { readonly t: 'post'; readonly posting: Posting }
  /** Where the market went after a fill of an account, in basis points in its favour. */
  | { readonly t: 'score'; readonly account: Address; readonly bps: number }
  /** A hedge order is about to go to a provider. */
  | ({ readonly t: 'sent' } & SentOrder)
  /** The provider answered. `record` is null if it executed nothing. */
  | {
      readonly t: 'answered'
      readonly orderId: string
      readonly record: HedgeRecord | null
      readonly commissionPx: bigint
    }
  /** A lock on a piece of an order is about to go to the chain. */
  | ({ readonly t: 'lock' } & MadeLock)
  /** A lock ended without a fill: the engine released it, or left it to its time. */
  | { readonly t: 'unlocked'; readonly lockHash: Hex }
  /** A signed fill is about to go to the chain. */
  | { readonly t: 'fill'; readonly plan: FillPlan }
  /**
   * What became of the fill: the chain took it, or it did not. A fill that was in the books
   * and is taken back out carries the posting that does it, so that closing it and taking it
   * out are one record.
   */
  | {
      readonly t: 'closed'
      readonly digest: Hex
      readonly settled: boolean
      readonly posting?: Posting
    }

/** What the journal says is unfinished when the engine starts. */
export interface Unfinished {
  /** How many times the engine has started before. */
  readonly boots: number
  /** Orders that were sent and never answered: the provider knows what became of them. */
  readonly unanswered: readonly SentOrder[]
  /** Executions that no posting accounts for and no open fill names. */
  readonly unaccounted: readonly {
    readonly order: SentOrder
    readonly record: HedgeRecord
    readonly commissionPx: bigint
  }[]
  /** Fills that were written as about to be sent and not as closed. */
  readonly fills: readonly { plan: FillPlan; posted: boolean }[]
  /**
   * Locks that were written as about to be sent, and that no fill ended and nobody released. A lock
   * whose fill is among `fills` waits for what the chain makes of that fill.
   */
  readonly locks: readonly MadeLock[]
}

/** Everything that follows from the postings and the scores, as the engine writes it down whole. */
export interface EngineState {
  readonly books: BooksKept
  /** The exits through the escape hatch that are in the books. */
  readonly exits: readonly string[]
  readonly inventory: InventoryKept
  readonly slippage: SlippageKept
  readonly scores: ScoresKept
}

interface Answer {
  readonly orderId: string
  readonly record: HedgeRecord | null
  readonly commissionPx: bigint
}

/**
 * The engine's state written down whole, and what was begun and not ended at that moment. The
 * part of the journal it names holds what happened since: a start reads this and that part,
 * and nothing older.
 */
interface Checkpoint {
  readonly part: number
  readonly timeMs: number
  /** The parts that are kept, with when each began, oldest first. The last one is `part`. */
  readonly parts: readonly (readonly [part: number, fromMs: number])[]
  readonly state: EngineState
  readonly open: {
    readonly boots: number
    readonly sent: readonly SentOrder[]
    readonly answered: readonly Answer[]
    /** Orders among `sent` that a posting accounts for already. */
    readonly accounted: readonly string[]
    readonly fills: readonly { readonly plan: FillPlan; readonly posted: boolean }[]
    readonly locks: readonly MadeLock[]
  }
}

/**
 * How many parts of the journal are kept behind the one that is written to. They are not read to start
 * the engine: they are where the executions of the last days are, which reconciliation asks for.
 */
export const PARTS_KEPT = 8

/**
 * The engine's journal, in parts, with the state written down whole between them.
 *
 * A journal that held everything since the first order made every start as long as the desk's
 * whole life, and at some length a start could no longer be made at all. So once a simulated
 * day the engine writes down where its books, its lots, its figures and its scores stand, and
 * begins a new part of the journal. A start reads that and the one part since. The parts
 * before it are kept for a few days and then dropped.
 *
 * What was begun and not ended goes into what is written down: a hedge order that has no
 * answer or no posting yet, a fill that the chain has not answered, a lock that stands. So
 * nothing that an earlier part began is lost with that part.
 */
export class EngineLog {
  readonly #parts: Segments<EngineRecord>
  readonly #kept: Slot<Checkpoint>
  #boots = 0
  /** Orders that are not finished: without an answer, or with an execution that no posting accounts for. */
  readonly #sent = new Map<string, SentOrder>()
  readonly #answered = new Map<string, Answer>()
  /** Orders that a posting accounts for and that have no answer on record yet. */
  readonly #accounted = new Set<string>()
  readonly #fills = new Map<Hex, { plan: FillPlan; posted: boolean }>()
  readonly #locks = new Map<Hex, MadeLock>()
  #sinceWritten = 0
  #writtenAtMs: number | null = null

  constructor(parts: Segments<EngineRecord>, kept: Slot<Checkpoint>) {
    this.#parts = parts
    this.#kept = kept
  }

  append(record: EngineRecord): void {
    this.#parts.append(record)
    this.#note(record)
    this.#sinceWritten += 1
  }

  /** How many records the journal has taken since the state was last written down whole. */
  get sinceWritten(): number {
    return this.#sinceWritten
  }

  /** When the state was last written down whole. Null: never. */
  get writtenAtMs(): number | null {
    return this.#writtenAtMs
  }

  /** Keeps track of what a record begins or ends. Postings and scores are the engine's to apply. */
  #note(record: EngineRecord): void {
    switch (record.t) {
      case 'boot':
        this.#boots += 1
        break
      case 'lock':
        this.#locks.set(record.lockHash, {
          account: record.account,
          symbolId: record.symbolId,
          lockHash: record.lockHash,
          deadline: record.deadline,
          orderExpiry: record.orderExpiry,
        })
        break
      case 'unlocked':
        this.#locks.delete(record.lockHash)
        break
      case 'post':
        this.#account(record.posting)
        break
      case 'score':
        break
      case 'sent':
        this.#sent.set(record.orderId, {
          orderId: record.orderId,
          venue: record.venue,
          symbolId: record.symbolId,
          isBuy: record.isBuy,
          size: record.size,
          purpose: record.purpose,
          ...(record.sentAtMs === undefined ? {} : { sentAtMs: record.sentAtMs }),
        })
        break
      case 'answered':
        this.#answered.set(record.orderId, {
          orderId: record.orderId,
          record: record.record,
          commissionPx: record.commissionPx,
        })
        this.#finish(record.orderId)
        break
      case 'fill':
        this.#fills.set(record.plan.digest, { plan: record.plan, posted: false })
        break
      case 'closed': {
        if (record.posting) this.#account(record.posting)
        // A fill that the chain took ended its lock. One that it did not take left the lock standing: it
        // stays among the locks until it is written down as released.
        const lockHash = this.#fills.get(record.digest)?.plan.lockHash
        if (record.settled && lockHash) this.#locks.delete(lockHash)
        // The hedge of a fill that was not taken is no longer named by a fill. If no posting accounts
        // for it either, it shows as unaccounted, and is undone.
        this.#fills.delete(record.digest)
        break
      }
    }
  }

  #account(posting: Posting): void {
    for (const orderId of posting.orders ?? []) {
      if (!this.#sent.has(orderId)) continue
      this.#accounted.add(orderId)
      this.#finish(orderId)
    }
    if (posting.digest) {
      const fill = this.#fills.get(posting.digest)
      if (fill) fill.posted = true
    }
  }

  /** Lets go of an order that is finished: answered with nothing executed, or executed and in the books. */
  #finish(orderId: string): void {
    const answer = this.#answered.get(orderId)
    if (!answer) return
    if (answer.record !== null && !this.#accounted.has(orderId)) return
    this.#sent.delete(orderId)
    this.#answered.delete(orderId)
    this.#accounted.delete(orderId)
  }

  /**
   * Reads what a start needs: the state that was last written down whole, if there is one, and the
   * part of the journal since. Hands the state to `restore`, then every posting, every score and
   * every execution since to the others, in order, and says what was left unfinished.
   */
  replay(apply: {
    readonly restore: (state: EngineState) => void
    readonly posting: (posting: Posting) => void
    readonly score: (account: Address, bps: number) => void
    /** An execution a provider reported, with what it charged. */
    readonly execution: (record: HedgeRecord, commissionPx: bigint) => void
  }): Unfinished {
    const kept = this.#kept.read()
    if (kept) {
      apply.restore(kept.state)
      this.#writtenAtMs = kept.timeMs
      this.#boots = kept.open.boots
      for (const order of kept.open.sent) this.#sent.set(order.orderId, order)
      for (const answer of kept.open.answered) this.#answered.set(answer.orderId, answer)
      for (const orderId of kept.open.accounted) this.#accounted.add(orderId)
      for (const fill of kept.open.fills) this.#fills.set(fill.plan.digest, { ...fill })
      for (const lock of kept.open.locks) this.#locks.set(lock.lockHash, lock)
      // An engine that ended between writing the state down and beginning the part it names begins it now.
      if (this.#parts.current() < kept.part) this.#parts.roll(kept.part)
    }
    for (const part of this.#parts.list()) {
      if (kept && part < kept.part) continue
      this.#parts.each(part, (record) => {
        this.#note(record)
        this.#sinceWritten += 1
        if (record.t === 'post') apply.posting(record.posting)
        else if (record.t === 'closed' && record.posting) apply.posting(record.posting)
        else if (record.t === 'score') apply.score(record.account, record.bps)
        else if (record.t === 'answered' && record.record) {
          apply.execution(record.record, record.commissionPx)
        }
      })
    }
    return this.#unfinished()
  }

  /**
   * The executions in the parts that are kept from before the state was written down, oldest first.
   * A start does not need them for the books. Reconciliation asks the engine for the executions of a
   * day that is over, and they are here.
   */
  earlierExecutions(visit: (record: HedgeRecord, commissionPx: bigint) => void): void {
    const from = this.#kept.read()?.part ?? 0
    for (const part of this.#parts.list()) {
      if (part >= from) break
      this.#parts.each(part, (record) => {
        if (record.t === 'answered' && record.record) visit(record.record, record.commissionPx)
      })
    }
  }

  /**
   * From when on the parts that are kept hold every execution. Before the first part was ever dropped
   * that is the beginning of time.
   */
  get keptFromMs(): number {
    const kept = this.#kept.read()
    const there = new Set(this.#parts.list())
    // The oldest part that is still there says when it began. Part 0 began with the desk.
    for (const [part, fromMs] of kept?.parts ?? []) {
      if (there.has(part)) return part === 0 ? Number.NEGATIVE_INFINITY : fromMs
    }
    return Number.NEGATIVE_INFINITY
  }

  /**
   * What is on its way right now. A fill that both keys signed and that the chain has not answered: in
   * the books already (`posted`), or to be put there once the chain has taken it. An execution at a
   * provider that no posting accounts for yet. An order that a provider has not answered.
   */
  onTheWay(): {
    readonly fills: readonly { readonly plan: FillPlan; readonly posted: boolean }[]
    readonly executions: readonly HedgeRecord[]
    readonly unanswered: readonly SentOrder[]
  } {
    const executions: HedgeRecord[] = []
    const unanswered: SentOrder[] = []
    for (const order of this.#sent.values()) {
      const answer = this.#answered.get(order.orderId)
      if (!answer) unanswered.push(order)
      else if (answer.record && !this.#accounted.has(order.orderId)) executions.push(answer.record)
    }
    return { fills: [...this.#fills.values()], executions, unanswered }
  }

  #unfinished(): Unfinished {
    const named = new Set<string>()
    for (const { plan } of this.#fills.values()) {
      for (const { orderId } of plan.hedge) named.add(orderId)
    }
    const unanswered: SentOrder[] = []
    const unaccounted: Unfinished['unaccounted'][number][] = []
    for (const order of this.#sent.values()) {
      const answer = this.#answered.get(order.orderId)
      if (!answer) unanswered.push(order)
      else if (answer.record && !this.#accounted.has(order.orderId) && !named.has(order.orderId)) {
        unaccounted.push({ order, record: answer.record, commissionPx: answer.commissionPx })
      }
    }
    return {
      boots: this.#boots,
      unanswered,
      unaccounted,
      fills: [...this.#fills.values()].map((fill) => ({ ...fill })),
      locks: [...this.#locks.values()],
    }
  }

  /**
   * Writes the state down whole and begins a new part of the journal. Whoever starts next reads this
   * and what follows it. In one step: no record can come between the state and the part that follows.
   * @param state Everything that follows from the postings and the scores so far.
   */
  writeDown(state: EngineState, timeMs: number): void {
    const part = this.#parts.current() + 1
    const before = this.#kept.read()?.parts ?? [[this.#parts.current(), 0] as const]
    this.#kept.write({
      part,
      timeMs,
      parts: [...before, [part, timeMs] as const].filter(([one]) => one >= part - PARTS_KEPT),
      state,
      open: {
        boots: this.#boots,
        sent: [...this.#sent.values()],
        answered: [...this.#answered.values()],
        accounted: [...this.#accounted],
        fills: [...this.#fills.values()].map((fill) => ({ ...fill })),
        locks: [...this.#locks.values()],
      },
    })
    this.#parts.roll(part)
    this.#parts.dropBelow(part - PARTS_KEPT)
    this.#sinceWritten = 0
    this.#writtenAtMs = timeMs
  }
}
