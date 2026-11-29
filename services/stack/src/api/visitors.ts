import { callerKey } from '@desk/engine'
import { BPS, STARTING_VALUES } from '@desk/params'
import { RecentCount } from '@desk/runtime'
import type { NodeDetail } from '../wire/ports.ts'

/**
 * What the open API holds against whoever asks it for work: the refusals of an address, and what
 * the whole desk may ask its node.
 *
 * A look costs the node nothing, and `kept.ts` sees to that. Work is different: an order that its
 * trader signed is worked, and working it asks the chain, and so does everything the relayer sends
 * for a client. Anybody can make a key and sign for it. So an address that is refused again and
 * again is turned away for a while without the chain being asked, and the desk as a whole takes no
 * more work from visitors than its node's plan carries. Of that, addresses that have never
 * deposited have a fixed share together: the rest is kept for the desk and for those who have.
 *
 * None of these counts is written down. The engine's process starts with every count at nothing, as it
 * starts with its rate limits. What they lead to is: an address that the desk turns away for an hour by
 * itself goes on the engine's list of addresses that are turned away, which a restart keeps.
 */

/** The most addresses anything here keeps a count for. Past it, those with nothing recent are forgotten. */
const MOST_KEPT = 50_000

/**
 * A key of the counts here in one written form: `trader:` and an account, or `caller:` and the address a
 * caller calls from, by the key of that network address. The addresses of one IPv6 /64 are one caller.
 */
export function countKey(key: string): string {
  const caller = 'caller:'
  return (
    key.startsWith(caller) ? `${caller}${callerKey(key.slice(caller.length))}` : key
  ).toLowerCase()
}

/**
 * The most that a piece of work for a visitor asks the node, by what it is. It is held against
 * the budget while the work is under way, and what the work is counted at afterwards stands
 * against the share of whoever asked for it.
 *
 * An order that is filled after a lock is the engine's read of the position, the risk kernel's
 * checks, and two transactions of three or four requests each. A request to close is its own
 * transaction and then the desk's answer: a hedge that is closed, and a fill. A session key's
 * registration is what the relayer sends for it, and the trader's code asked before it, as it is asked
 * before whatever else the trader's own signature authorises.
 */
export const NODE_COST = {
  order: 16,
  orderFilled: 14,
  orderRefused: 2,
  /** A request to close: its own transaction, and the desk's answer to it. */
  closeRequest: 5 + STARTING_VALUES.closeAnswerRequests,
  /**
   * Of a request to close, the desk's answer to it: a hedge that is closed and a fill, reckoned at what the risk kernel
   * paces its answers by. It is counted against the asking account's share when the request is sent.
   */
  closeAnswer: STARTING_VALUES.closeAnswerRequests,
  relay: 5,
  session: 6,
  /** The trader's code, asked before the relayer sends what the trader's own signature authorises. */
  code: 1,
  /** Levels set for a position: whether settlement has taken the request they hold, and the account's code. */
  levels: 2,
  relayRefused: 1,
  faucet: 6,
  account: 1,
} as const

/** An address that is turned away for a while: for how long still, and what it was last refused for. */
export interface Cooled {
  readonly forMs: number
  readonly reason: string
}

/**
 * The refusals of each address, and which addresses are turned away for them.
 *
 * An address that was refused `most` times within a minute is turned away for `cooldownMs`, and told
 * so with the reason of its last refusal. After that it begins anew. What it is told while it is
 * turned away is not a refusal that counts.
 */
export class Refusals {
  readonly #now: () => number
  readonly #most: number
  readonly #cooldownMs: number
  readonly #by = new Map<string, { times: number[]; until: number; reason: string }>()

  constructor(
    now: () => number,
    most: number = STARTING_VALUES.refusalsAMinute,
    cooldownMs: number = STARTING_VALUES.refusalCooldownMs,
  ) {
    this.#now = now
    this.#most = most
    this.#cooldownMs = cooldownMs
  }

  /** How many refusals in a minute turn an address away. */
  get most(): number {
    return this.#most
  }

  /** Whether an address is turned away right now. Null: it is not. */
  cooled(address: string): Cooled | null {
    const one = this.#by.get(countKey(address))
    if (!one) return null
    const forMs = one.until - this.#now()
    return forMs > 0 ? { forMs, reason: one.reason } : null
  }

  /**
   * Something the address asked for was refused, for this reason. While the address is turned away nothing counts,
   * so that refusals sent during its minute, at no cost or not, cannot keep the minute from ending.
   */
  note(address: string, reason: string): void {
    const key = countKey(address)
    const now = this.#now()
    const kept = this.#by.get(key)
    if (kept !== undefined && kept.until > now) return
    const one = kept ?? { times: [], until: 0, reason }
    // Last in the line of those to be forgotten.
    this.#by.delete(key)
    this.#by.set(key, one)
    one.reason = reason
    one.times = one.times.filter((atMs) => now - atMs < 60_000)
    one.times.push(now)
    if (one.times.length >= this.#most) {
      one.until = now + this.#cooldownMs
      one.times = []
    }
    if (this.#by.size > MOST_KEPT) this.#forget(now)
  }

  /** Forgets whoever has nothing against it any more, and then the oldest, down to what is kept. */
  #forget(now: number): void {
    for (const [key, one] of this.#by) {
      if (one.until <= now && one.times.every((atMs) => now - atMs >= 60_000)) this.#by.delete(key)
    }
    for (const key of this.#by.keys()) {
      if (this.#by.size <= MOST_KEPT) break
      this.#by.delete(key)
    }
  }
}

/**
 * The signed requests of clients that the chain took through the desk, and those whose trial it refused as used
 * already, by digest, until their deadline. The contracts take a request once, and it is public once it is in a
 * block: sent again before its deadline it is a replay, whoever sends it, and is refused at no cost. None is
 * written down: a desk that starts again tries a replay once, and the trial that refuses it notes it here.
 */
export class SentRequests {
  readonly #now: () => number
  readonly #until = new Map<string, number>()

  constructor(now: () => number) {
    this.#now = now
  }

  /** The chain took the request, or refused it as used: it is not sent again before its deadline, in seconds. */
  note(digest: string, deadline: bigint): void {
    const key = digest.toLowerCase()
    // Last in the line of those to be forgotten.
    this.#until.delete(key)
    this.#until.set(key, Number(deadline) * 1_000)
    if (this.#until.size > MOST_KEPT) this.#forget()
  }

  /** Whether the request was taken already, and could still be sent again: its deadline has not passed. */
  sent(digest: string): boolean {
    const until = this.#until.get(digest.toLowerCase())
    return until !== undefined && this.#now() <= until
  }

  /** Forgets the requests whose deadline has passed, and then the oldest, down to what is kept. */
  #forget(): void {
    const now = this.#now()
    for (const [key, until] of this.#until) {
      if (now > until) this.#until.delete(key)
    }
    for (const key of this.#until.keys()) {
      if (this.#until.size <= MOST_KEPT) break
      this.#until.delete(key)
    }
  }
}

/** A place of an account's allowance, or when its next is free. */
export type AllowanceTaken =
  | {
      readonly ok: true
      /** The work was refused before anything was sent for it: its place is the account's again. */
      readonly giveBack: () => void
    }
  | { readonly ok: false; readonly nextAtMs: number }

/** A place of an account's allowance of orders that only reduce, or when its next is free. */
export type ReduceOnlyTaken = AllowanceTaken

/**
 * So many pieces of one kind of work of each account in the minutes the node's budget is held over: an
 * allowance, counted in pieces, apart from what the work costs the node. An account that has had all it may
 * is refused the next until the oldest of them leaves the count.
 */
export class Allowance {
  readonly #now: () => number
  readonly #most: number
  readonly #overMs: number
  readonly #by = new Map<string, number[]>()

  constructor(
    now: () => number,
    most: number,
    overMs: number = STARTING_VALUES.nodeRequestsOverMinutes * 60_000,
  ) {
    this.#now = now
    this.#most = most
    this.#overMs = overMs
  }

  /** How many an account may have taken in the minutes that are counted. */
  get most(): number {
    return this.#most
  }

  /**
   * When the account's next place is free, if it has had all of its allowance, or null if a place is free now. It
   * takes nothing: `take` does, in one step with its look.
   */
  nextAt(account: string): number | null {
    const times = this.#recent(account.toLowerCase())
    const oldest = times.length >= this.#most ? times[times.length - this.#most] : undefined
    return oldest === undefined ? null : oldest + this.#overMs
  }

  /**
   * Takes a place of the account's allowance, or says when its next is free. The look and the count are one
   * step: orders sent at once cannot all pass the look before any of them is counted.
   */
  take(account: string): AllowanceTaken {
    const key = account.toLowerCase()
    const times = this.#recent(key)
    const oldest = times.length >= this.#most ? times[times.length - this.#most] : undefined
    if (oldest !== undefined) return { ok: false, nextAtMs: oldest + this.#overMs }
    const at = this.#now()
    times.push(at)
    // Last in the line of those to be forgotten.
    this.#by.delete(key)
    this.#by.set(key, times)
    if (this.#by.size > MOST_KEPT) this.#forget()
    let given = false
    return {
      ok: true,
      giveBack: () => {
        if (given) return
        given = true
        const kept = this.#by.get(key)
        const index = kept === undefined ? -1 : kept.lastIndexOf(at)
        if (kept !== undefined && index >= 0) kept.splice(index, 1)
      },
    }
  }

  /** Forgets the accounts with nothing in the minutes that are counted, and then the oldest, down to what is kept. */
  #forget(): void {
    for (const [key, kept] of this.#by) {
      if (this.#recent(key, kept).length === 0) this.#by.delete(key)
    }
    for (const key of this.#by.keys()) {
      if (this.#by.size <= MOST_KEPT) break
      this.#by.delete(key)
    }
  }

  #recent(key: string, kept: number[] | undefined = this.#by.get(key)): number[] {
    const now = this.#now()
    return (kept ?? []).filter((atMs) => now - atMs < this.#overMs)
  }
}

/**
 * The orders that only reduce which each account has had taken in the minutes the node's budget is held
 * over. They are held by the account's share as any order is, and this is what holds their number.
 */
export class ReduceOnlyAllowance extends Allowance {
  constructor(
    now: () => number,
    most: number = STARTING_VALUES.reduceOnlyOrdersAnAccount,
    overMs: number = STARTING_VALUES.nodeRequestsOverMinutes * 60_000,
  ) {
    super(now, most, overMs)
  }
}

/**
 * What became of an order that the desk worked: filled, refused for a reason of its own, or refused for
 * anything else. A reason of its own is one that turns an address away for a minute, but a budget without
 * room for the order: that is the desk's state, not the visitor's doing. An order that was refused before
 * it was worked, because its address was turned away or the desk had no room for it, is none of these.
 */
export type OrderOutcome = 'filled' | 'own' | 'other'

/** What the orders of an address came to in the minutes that are counted. */
export interface OrdersOf {
  readonly worked: number
  readonly filled: number
  /** Refused for a reason of their own. */
  readonly own: number
}

/**
 * The orders that the desk worked for each address in the minutes its node's budget is held over, and
 * whether an address is one that the desk turns away for an hour by itself.
 *
 * That is an address of which the desk worked at least `autoTurnAwayOrders` orders in those minutes,
 * filled none, and refused at least `autoTurnAwayRefusedBps` of them for a reason of their own. An
 * address whose orders fill is never one, whatever else it sends. A trader's address and the address a
 * caller calls from are counted apart, as their refusals are.
 */
export class OrderOutcomes {
  readonly #now: () => number
  readonly #overMs: number
  readonly #by = new Map<string, Record<OrderOutcome, RecentCount>>()

  constructor(
    now: () => number,
    overMs: number = STARTING_VALUES.nodeRequestsOverMinutes * 60_000,
  ) {
    this.#now = now
    this.#overMs = overMs
  }

  /**
   * Notes what became of an order of the address.
   * @returns Whether the address is now one that the desk turns away by itself.
   */
  note(address: string, outcome: OrderOutcome): boolean {
    const key = countKey(address)
    const counts = this.#by.get(key) ?? {
      filled: new RecentCount(this.#now, this.#overMs),
      own: new RecentCount(this.#now, this.#overMs),
      other: new RecentCount(this.#now, this.#overMs),
    }
    // Last in the line of those to be forgotten.
    this.#by.delete(key)
    this.#by.set(key, counts)
    counts[outcome].note()
    if (this.#by.size > MOST_KEPT) this.#forget()
    return turnsAwayByItself(this.of(key))
  }

  /** What the orders of an address came to in the minutes that are counted. */
  of(address: string): OrdersOf {
    const counts = this.#by.get(countKey(address))
    if (!counts) return { worked: 0, filled: 0, own: 0 }
    const filled = counts.filled.count
    const own = counts.own.count
    return { worked: filled + own + counts.other.count, filled, own }
  }

  /** Forgets whoever has nothing in the minutes that are counted, and then the oldest, down to what is kept. */
  #forget(): void {
    for (const [key, counts] of this.#by) {
      if (counts.filled.count + counts.own.count + counts.other.count === 0) this.#by.delete(key)
    }
    for (const key of this.#by.keys()) {
      if (this.#by.size <= MOST_KEPT) break
      this.#by.delete(key)
    }
  }
}

/** Whether the orders of an address make it one that the desk turns away for an hour by itself. */
export function turnsAwayByItself(orders: OrdersOf): boolean {
  return (
    orders.filled === 0 &&
    orders.worked >= STARTING_VALUES.autoTurnAwayOrders &&
    BigInt(orders.own) * BPS >= BigInt(orders.worked) * STARTING_VALUES.autoTurnAwayRefusedBps
  )
}

export interface NodeBudgetOptions {
  /** The requests of the whole desk to its node in the minutes that are counted, as its services count them. */
  readonly used: () => Promise<number>
  /** What each service asked, and what all of them asked the public endpoint apart from the budget. */
  readonly detail?: () => NodeDetail
  readonly now: () => number
  /** The requests a minute. Default: the starting value. */
  readonly aMinute?: number
  /** The minutes they are held over. Default: the starting value. */
  readonly overMinutes?: number
}

/**
 * What a piece of work is, as far as the budget cares. `open`: it opens, or it is none of the others, and
 * is taken up to the alarm level. `reduce`: it can only reduce a position or protect one, and is taken up
 * to the part of the budget kept for getting out. `exit`: what ends the business with the desk of an account
 * that has deposited, a request to close, a withdrawal of its whole free balance and the payment of a
 * withdrawal that is ready: it is taken up to the whole budget, and in the part kept for it one account's and
 * one network address's at a time, in turns. A stranger's `exit` is taken as `reduce`.
 */
export type WorkKind = 'open' | 'reduce' | 'exit'

/** Who asks for a piece of work, as far as the budget cares. */
export interface AskedBy {
  /**
   * The account whose work it is, once it is known that it signed it. Its share holds all its work but
   * what gets it out, and what gets it out is served in its turn. Left out for work that names an account
   * that did not sign it, as the payment of a withdrawal: that is served in the turn of its caller alone.
   */
  readonly trader?: string | undefined
  /** The address the request came from. Left out by the desk's own code. */
  readonly caller?: string | undefined
  /** What the work is. Default: `open`. */
  readonly kind?: WorkKind
  /** The work is of the desk's own labelled bots: it has no share, and is taken up to the whole budget. */
  readonly own?: boolean
  /**
   * The work is of an address that has never deposited, or of nobody the desk can tell: it comes out
   * of the share that all such work has together.
   */
  readonly stranger?: boolean
  /**
   * The address the request came from is turned away: whatever is still taken from it has the share of a
   * turned-away address there, what gets out included.
   */
  readonly turnedAway?: boolean
}

/** Work that the budget has room for, to be told when it is over, or the reason it has none. */
export type Room =
  | {
      readonly ok: true
      /**
       * The work is over. `cost` is what it is counted at against the share of whoever asked: of its
       * trader as well, unless `ofTrader` is false, for an order that its trader did not send.
       */
      readonly done: (cost: number, ofTrader?: boolean) => void
    }
  | {
      readonly ok: false
      readonly why: 'desk' | 'share' | 'strangers' | 'turn'
      readonly detail: string
      /** The account's own share was used up, or its part of what reduces while the desk is busy. */
      readonly ofAccount?: boolean
    }

/** What the status shows of the budget. */
/** An address whose work the desk asked its node for, and how much in the minutes that are counted. */
export interface HeavyAddress {
  /** A trader's address, or the network address a caller calls from. */
  readonly whose: 'trader' | 'caller'
  readonly address: string
  readonly requests: number
}

export interface NodeUse {
  /** The requests of the whole desk to its node in the minutes that are counted. */
  readonly used: number
  /** What work for visitors that is under way may still ask. */
  readonly underWay: number
  /** The most the desk asks in those minutes. */
  readonly budget: number
  /** From here the operator is told, and the desk takes from visitors only what reduces, protects or gets out. */
  readonly alarmAt: number
  /** From here the desk takes from visitors only what gets a client out, in turns across accounts. */
  readonly exitsAt: number
  /** The most that one trader's address may have the desk ask in those minutes. */
  readonly share: number
  /** The most that may be asked in those minutes for what comes from one caller's address. */
  readonly callerShare: number
  /** The minutes that are counted. */
  readonly overMinutes: number
  /** How many times in those minutes the desk took no work from a visitor because the budget had no room. */
  readonly turnedAway: number
  /** What the work of addresses that have never deposited came to in those minutes, against their share. */
  readonly strangers: {
    readonly used: number
    readonly share: number
    /** How often in those minutes such work waited because their share was used up. */
    readonly turnedAway: number
  }
  /** What each service asked in those minutes, as the budget counts it. Left out where the services do not say. */
  readonly byService?: Readonly<Record<string, number>>
  /**
   * What the services asked the chain's public endpoint in those minutes that the budget does not count: the events,
   * and reads that no decision of the desk rests on. Left out where the services do not say.
   */
  readonly apart?: number
}

/**
 * What the whole desk may ask its node, held against the work that visitors ask for.
 *
 * Every service counts its own requests, and `used` adds them up. Work for a visitor is taken while
 * that count, with the most that the work under way may still ask and the most this piece may ask,
 * stays within a line for its kind: the alarm level for work that opens; the budget less the part
 * kept for getting out for work that can only reduce a position or protect one; and the whole budget
 * for what ends the business of a client with a deposit, a request to close, a withdrawal of its whole
 * free balance or the payment of one, of which the part kept for it serves one account's and one
 * network address's at a time, in turns. So a busy desk stops opening before it stops
 * reducing, and stops reducing before it stops letting clients out. The desk's own work is in the
 * count and is never held back by it.
 *
 * One address has a share of the budget: what was asked for it in the minutes that are counted, at
 * what each piece of work is reckoned to have cost, stays within the share. A trader's address has a
 * quarter, for all its work but what gets it out, which its own allowances hold, and the address a
 * caller calls from has half, because several people can stand behind one; an address that is turned
 * away has a tenth, for whatever is still taken from it, what gets out included.
 *
 * And all work of addresses that have never deposited has a share together, at what it is reckoned
 * to have cost: 30%. The desk's own requests and those of accounts that have deposited have the rest
 * to themselves, so that strangers, from however many network addresses, cannot bring the desk to
 * the point at which it stops opening.
 */
export class NodeBudget {
  readonly #o: NodeBudgetOptions
  readonly #overMs: number
  readonly budget: number
  readonly alarmAt: number
  readonly exitsAt: number
  readonly share: number
  readonly callerShare: number
  readonly turnedAwayShare: number
  readonly strangersShare: number
  readonly overMinutes: number
  readonly exitTurnMs: number
  #used = 0
  #strangersHeld = 0
  readonly #strangersCounted: RecentCount
  readonly #strangersTurnedAway: RecentCount
  #underWay = 0
  readonly #held = new Map<string, number>()
  readonly #counted = new Map<string, RecentCount>()
  readonly #turnedAway: RecentCount
  /** When each account and each network address was last served from the part kept for getting out. */
  readonly #exitTurns = new Map<string, number>()
  /** The accounts whose work that only reduces or protects was counted in the minutes that are counted, by when last. */
  readonly #reducers = new Map<string, number>()
  /**
   * What gets each account out, counted apart from its share: so that the operator sees an account that asks for
   * much of it among those whose work cost the most, and can turn it away.
   */
  readonly #exitsCounted = new Map<string, RecentCount>()

  constructor(options: NodeBudgetOptions) {
    this.#o = options
    this.overMinutes = options.overMinutes ?? STARTING_VALUES.nodeRequestsOverMinutes
    this.#overMs = this.overMinutes * 60_000
    // A whole number of requests, whatever a setting says.
    this.budget = Math.max(
      0,
      Math.floor((options.aMinute ?? STARTING_VALUES.nodeRequestsAMinute) * this.overMinutes),
    )
    this.alarmAt = Number((BigInt(this.budget) * STARTING_VALUES.nodeRequestsAlarmBps) / BPS)
    this.exitsAt =
      this.budget - Number((BigInt(this.budget) * STARTING_VALUES.nodeRequestsExitsBps) / BPS)
    this.exitTurnMs = STARTING_VALUES.exitTurnMs
    this.share = Number((BigInt(this.budget) * STARTING_VALUES.nodeRequestsShareBps) / BPS)
    this.callerShare = Number(
      (BigInt(this.budget) * STARTING_VALUES.nodeRequestsCallerShareBps) / BPS,
    )
    this.strangersShare = Number(
      (BigInt(this.budget) * STARTING_VALUES.nodeRequestsStrangersBps) / BPS,
    )
    this.turnedAwayShare = Number(
      (BigInt(this.budget) * STARTING_VALUES.nodeRequestsTurnedAwayCallerBps) / BPS,
    )
    this.#turnedAway = new RecentCount(options.now, this.#overMs)
    this.#strangersCounted = new RecentCount(options.now, this.#overMs)
    this.#strangersTurnedAway = new RecentCount(options.now, this.#overMs)
  }

  /** Asks the services what they have asked the node. What cannot be told stays as it was last told. */
  async look(): Promise<void> {
    try {
      this.#used = await this.#o.used()
    } catch {
      // A service that does not answer has not asked less for that.
    }
  }

  /**
   * Room for a piece of work that asks the node `most` requests at the most. Call `look` first.
   * Whoever is given room says when the work is over.
   */
  room(most: number, by: AskedBy): Room {
    const own = by.own === true
    const stranger = by.stranger === true && !own
    // The part kept for getting out is for clients with a deposit: what a stranger asks to get out is taken as
    // what reduces.
    const kind: WorkKind = by.kind === 'exit' && stranger ? 'reduce' : (by.kind ?? 'open')
    const line =
      own || kind === 'exit' ? this.budget : kind === 'reduce' ? this.exitsAt : this.alarmAt
    const wanted = this.#used + this.#underWay + most
    if (wanted > line) {
      this.#turnedAway.note()
      return { ok: false, why: 'desk', detail: this.#full(own ? 'exit' : kind) }
    }
    // What gets a client out from the part kept for it is served in turns across accounts and across network
    // addresses: one account's and one address's at a time, so that whoever else asks meanwhile goes first, and
    // more accounts behind one address have no more turns than one. Work that names no account, as the payment
    // of a withdrawal, which anybody may ask for, has the turn of the address it came from alone.
    const now = this.#o.now()
    const inTurn = kind === 'exit' && !own && wanted > this.exitsAt
    const turns: (readonly [string, string])[] = []
    if (by.trader !== undefined) turns.push([countKey(`trader:${by.trader}`), 'of this account'])
    if (by.caller !== undefined) {
      turns.push([countKey(`caller:${by.caller}`), 'from this network address'])
    }
    if (inTurn) {
      if (turns.length === 0) {
        return {
          ok: false,
          why: 'turn',
          detail: this.#turnDetail('of this account', this.exitTurnMs),
        }
      }
      for (const [key, whose] of turns) {
        const last = this.#exitTurns.get(key)
        if (last !== undefined && now - last < this.exitTurnMs) {
          return {
            ok: false,
            why: 'turn',
            detail: this.#turnDetail(whose, last + this.exitTurnMs - now),
          }
        }
      }
    }
    // What strangers ask together stays within their share, whoever asks.
    if (
      stranger &&
      this.#strangersCounted.count + this.#strangersHeld + most > this.strangersShare
    ) {
      this.#strangersTurnedAway.note()
      return {
        ok: false,
        why: 'strangers',
        detail: `Requests of accounts that hold nothing at the desk, such as addresses that never deposited, and requests whose signer the desk cannot tell, have had the desk ask its node for as much as they may together in ${this.overMinutes} minutes. Try again in a few minutes.`,
      }
    }
    // A trader and a caller are counted apart, though the same text could name both. What gets a client out is
    // not held by its share, so that a client who has used it still gets out; it has an allowance of its own.
    const shares: (readonly [string, number, string])[] = []
    const traderKey =
      by.trader === undefined || kind === 'exit' ? undefined : countKey(`trader:${by.trader}`)
    if (!own) {
      if (traderKey !== undefined) {
        shares.push([traderKey, this.share, "The trader's address"])
      }
      if (by.caller !== undefined) {
        // A network address that is turned away has its tenth for whatever comes from it, what gets out included.
        const turnedAway = by.turnedAway === true
        shares.push([
          countKey(`caller:${by.caller}`),
          turnedAway ? this.turnedAwayShare : this.callerShare,
          turnedAway
            ? 'The address this came from, which is turned away,'
            : 'The address this came from',
        ])
      }
    }
    // What only reduces or protects is taken while its account is below its share, all of its work counted: a client
    // who sells once a minute, ten fills in the minutes that are counted, always has the next one taken. The rest stays
    // within the share.
    const reduces = kind === 'reduce' && traderKey !== undefined
    const usedBy = (key: string): number =>
      (this.#counted.get(key)?.count ?? 0) + (this.#held.get(key) ?? 0)
    for (const [address, share, who] of shares) {
      const ofTheAccount = address === traderKey
      const used = usedBy(address)
      if (ofTheAccount && reduces ? used >= share : used + most > share) {
        return {
          ok: false,
          why: 'share',
          detail: `${who} has had the desk ask its node as much as one address may in ${this.overMinutes} minutes. Try again in a few minutes.`,
          ofAccount: ofTheAccount,
        }
      }
    }
    // Past the alarm level what only reduces is shared equally among the accounts that reduce: each is taken while
    // it is below an equal part of the line for it, so that a few accounts cannot keep everybody else from reducing.
    if (reduces && wanted > this.alarmAt) {
      const reducers = this.#reducersWith(now, traderKey)
      const part = Math.floor(this.exitsAt / reducers)
      if (usedBy(traderKey) >= part) {
        return {
          ok: false,
          why: 'share',
          detail: `The desk has asked its node nearly as much as it may in ${this.overMinutes} minutes, and shares what only reduces equally among the ${reducers} accounts that reduce: this account has had its part, ${part} requests in ${this.overMinutes} minutes. Try again in a minute, or ask the desk to close the position.`,
          ofAccount: true,
        }
      }
    }
    const addresses = shares.map(([address]) => address)
    // What gets an account out is counted under the account for the operator's list alone, never against its share.
    const exitKey =
      kind === 'exit' && !own && by.trader !== undefined
        ? countKey(`trader:${by.trader}`)
        : undefined
    if (inTurn) {
      for (const [key] of turns) {
        // Last in the line of those to be forgotten.
        this.#exitTurns.delete(key)
        this.#exitTurns.set(key, now)
      }
      if (this.#exitTurns.size > MOST_KEPT) this.#forgetTurns(now)
    }
    this.#underWay += most
    if (stranger) this.#strangersHeld += most
    for (const address of addresses) this.#held.set(address, (this.#held.get(address) ?? 0) + most)
    let over = false
    return {
      ok: true,
      done: (cost, ofTrader = true) => {
        if (over) return
        over = true
        this.#underWay -= most
        if (stranger) {
          this.#strangersHeld -= most
          this.#strangersCounted.note(cost)
        }
        if (exitKey !== undefined && ofTrader) {
          let exits = this.#exitsCounted.get(exitKey)
          if (!exits) {
            exits = new RecentCount(this.#o.now, this.#overMs)
            this.#exitsCounted.set(exitKey, exits)
          }
          exits.note(cost)
          if (this.#exitsCounted.size > MOST_KEPT) {
            for (const [key, kept] of this.#exitsCounted) {
              if (kept.count === 0) this.#exitsCounted.delete(key)
            }
          }
        }
        if (reduces && ofTrader) {
          // Last in the line of those to be forgotten.
          this.#reducers.delete(traderKey)
          this.#reducers.set(traderKey, this.#o.now())
          if (this.#reducers.size > MOST_KEPT) this.#reducersWith(this.#o.now(), traderKey)
          const oldest =
            this.#reducers.size > MOST_KEPT ? this.#reducers.keys().next().value : undefined
          if (oldest !== undefined) this.#reducers.delete(oldest)
        }
        for (const address of addresses) {
          const held = (this.#held.get(address) ?? 0) - most
          if (held > 0) this.#held.set(address, held)
          else this.#held.delete(address)
          if (address === traderKey && !ofTrader) continue
          let counted = this.#counted.get(address)
          if (!counted) {
            counted = new RecentCount(this.#o.now, this.#overMs)
            this.#counted.set(address, counted)
          }
          // Last in the line of those to be forgotten.
          this.#counted.delete(address)
          this.#counted.set(address, counted)
          counted.note(cost)
        }
        if (this.#counted.size > MOST_KEPT) this.#forget()
      },
    }
  }

  /**
   * How many accounts reduce now: those whose work that only reduces or protects was counted in the minutes that
   * are counted, and the one asking. The accounts are kept in the order they last reduced: the oldest are dropped.
   */
  #reducersWith(now: number, account: string): number {
    for (const [one, at] of this.#reducers) {
      if (now - at < this.#overMs) break
      this.#reducers.delete(one)
    }
    return this.#reducers.size + (this.#reducers.has(account) ? 0 : 1)
  }

  /** What a visitor is told whose turn in the part kept for getting out has not come. */
  #turnDetail(whose: string, nextMs: number): string {
    return `The desk has asked its node nearly as much as it may in ${this.overMinutes} minutes, and serves what gets clients out one account and one network address at a time: the next ${whose} is taken in ${Math.max(1, Math.ceil(nextMs / 1_000))} s.`
  }

  /** What a visitor is told when the line for its kind of work is reached. */
  #full(kind: WorkKind): string {
    const minutes = this.overMinutes
    if (kind === 'exit') {
      return `The desk has asked its node as much as it may in ${minutes} minutes. It takes nothing more from visitors until there is room again.`
    }
    return kind === 'reduce'
      ? `The desk has asked its node nearly as much as it may in ${minutes} minutes. Until there is room again it takes only what gets a client out: a request to close, or a withdrawal.`
      : `The desk has asked its node nearly as much as it may in ${minutes} minutes. Until there is room again it takes only what reduces a position or protects one, and what gets a client out.`
  }

  /** Forgets the accounts and addresses whose turn in the part kept for getting out is over, and then the oldest. */
  #forgetTurns(now: number): void {
    for (const [key, last] of this.#exitTurns) {
      if (now - last >= this.exitTurnMs) this.#exitTurns.delete(key)
    }
    for (const key of this.#exitTurns.keys()) {
      if (this.#exitTurns.size <= MOST_KEPT) break
      this.#exitTurns.delete(key)
    }
  }

  /**
   * The addresses whose work had the desk ask its node for the most in the minutes that are
   * counted, the most first: `most` traders' and `most` callers'. For the operator, who decides
   * whom to turn away. The status does not show it: a network address is somebody's.
   */
  heaviest(most = 10): HeavyAddress[] {
    // A trader's work and what got it out, together: the operator turns away an account that asks for either.
    const requestsOf = new Map<string, number>()
    for (const [key, counted] of this.#counted) requestsOf.set(key, counted.count)
    for (const [key, exits] of this.#exitsCounted) {
      requestsOf.set(key, (requestsOf.get(key) ?? 0) + exits.count)
    }
    const all: HeavyAddress[] = []
    for (const [key, requests] of requestsOf) {
      if (requests === 0) continue
      const whose = key.startsWith('trader:') ? 'trader' : 'caller'
      all.push({ whose, address: key.slice(whose.length + 1), requests })
    }
    all.sort((one, other) => other.requests - one.requests)
    return [
      ...all.filter((one) => one.whose === 'trader').slice(0, most),
      ...all.filter((one) => one.whose === 'caller').slice(0, most),
    ]
  }

  /**
   * Counts work that the desk does for an account against the account's share, apart from any room: the desk's answer
   * to its request to close, which comes later at the risk kernel's pace. Nothing of it is held now; what the account
   * asks for after it is held by the share as the count stands.
   */
  countFor(trader: string, cost: number): void {
    const key = countKey(`trader:${trader}`)
    let counted = this.#counted.get(key)
    if (!counted) {
      counted = new RecentCount(this.#o.now, this.#overMs)
      this.#counted.set(key, counted)
    }
    // Last in the line of those to be forgotten.
    this.#counted.delete(key)
    this.#counted.set(key, counted)
    counted.note(cost)
    if (this.#counted.size > MOST_KEPT) this.#forget()
  }

  /** What the status shows. As the services were last asked. */
  get use(): NodeUse {
    return {
      used: this.#used,
      underWay: this.#underWay,
      budget: this.budget,
      alarmAt: this.alarmAt,
      exitsAt: this.exitsAt,
      share: this.share,
      callerShare: this.callerShare,
      overMinutes: this.overMinutes,
      turnedAway: this.#turnedAway.count,
      strangers: {
        used: this.#strangersCounted.count,
        share: this.strangersShare,
        turnedAway: this.#strangersTurnedAway.count,
      },
      ...this.#detail(),
    }
  }

  /** What each service asked, and what was asked apart from the budget, where the services say. */
  #detail(): { readonly byService?: Readonly<Record<string, number>>; readonly apart?: number } {
    if (!this.#o.detail) return {}
    const { byService, apart } = this.#o.detail()
    return { byService, apart }
  }

  #forget(): void {
    for (const [address, counted] of this.#counted) {
      if (counted.count === 0) this.#counted.delete(address)
    }
    for (const address of this.#counted.keys()) {
      if (this.#counted.size <= MOST_KEPT) break
      this.#counted.delete(address)
    }
  }
}

/** What an address that is turned away is told: for how long, and what it was last refused for. */
export function cooledDetail(whose: 'trader' | 'caller', cooled: Cooled, most: number): string {
  const who = whose === 'trader' ? "The trader's address" : 'The address this came from'
  const seconds = Math.max(1, Math.ceil(cooled.forMs / 1_000))
  return `${who} was refused ${most} times within a minute and is taken again in ${seconds} s. The last refusal: ${cooled.reason}`
}

/**
 * Something an address asked for is refused because the address is turned away for a while, or because
 * the desk has no room in what it may ask its node. The open API answers it 429.
 */
export class TurnedAwayError extends Error {
  override readonly name = 'TurnedAwayError'
}
