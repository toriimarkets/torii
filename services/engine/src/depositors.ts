import { ONCHAIN, USD_UNITS } from '@desk/params'
import type { Journal } from '@desk/runtime'
import type { Address } from 'viem'

/** What the engine writes down of an account's standing, in the order it learned it. */
export interface DepositorKept {
  readonly account: string
  /**
   * A deposit that the chain's events showed, in units of the test collateral, as a decimal string. A record written
   * before amounts were kept has none, and no `what`: its account is vouched for.
   */
  readonly amount?: string
  /**
   * What else the engine learned of the account. `out`: money was paid out of it, or a read showed it holding less than
   * the least margin and no position, and the record no longer vouches for it, though it knows it. `held`: a read showed
   * it holding the least margin or a position, and the record vouches for it again. `nothing`: a read showed it holding
   * nothing at the desk.
   */
  readonly what?: 'out' | 'held' | 'nothing'
  /** The block of the read that gave a verdict, as a decimal string: a payment or a deposit of it or before it, heard late, changes nothing. */
  readonly block?: string
}

/** The most accounts kept in each of the record's states but the vouched one. Past it, the oldest go. */
const MOST = 50_000

/** Keeps a key last in a set that holds no more than `MOST`: the first is the first to be forgotten. */
function keepLast(set: Set<string>, key: string): void {
  set.delete(key)
  set.add(key)
  if (set.size > MOST) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
}

/** What a read showed an account holding at the desk. */
export type Holding = 'enough' | 'little' | 'nothing'

/**
 * The engine's record of what the chain's events, and the open API's reads, have shown of the accounts that deposited.
 *
 * Collateral comes into the vault by a deposit and in no other way. An account whose deposits, as the events show them,
 * came to the least margin a position carries, in one deposit or in several, is vouched for: its work is a depositor's
 * before the open API has read it, as after a restart. A deposit of a millionth vouches for nobody, so wallets made for
 * the purpose cannot have the desk read them for nothing.
 *
 * Money goes out by a payment of the vault, and the events show that too. A payment ends the vouching, though not the
 * knowing: the account stays one the desk knows, its work is read as a stranger's is, and nothing of it is refused
 * without a read. Where the payment ended a vouching, the open API reads the account as soon as it can, and the read
 * decides: one that holds the least margin or a position is vouched for again, one that holds less is known and not
 * vouched for, and one that holds nothing is written down as such, so that its orders are refused with nothing read until
 * a deposit of it is heard. Deposits heard after a payment, or after such a read, count from nothing. Every read the open
 * API makes moves the record the same way, so that it follows what the account holds both ways, unless the read is of a
 * block before the last event of the vault the engine heard for the account.
 *
 * Each change is written down before it is relied on, so that an engine that starts again knows it too: the events
 * before its cursor are not read again. The open API is served in the engine's process, and so the engine keeps this.
 */
export class Depositors {
  readonly #journal: Journal<DepositorKept>
  readonly #least: bigint
  /** Vouched for: deposits heard came to the least margin, or a read showed it or a position. */
  readonly #vouched = new Set<string>()
  /** What the deposits heard of an account came to, while that is less than the least margin. */
  readonly #short = new Map<string, bigint>()
  /** Known and not vouched for: money was paid out, or a read showed less than the least margin and no position. */
  readonly #out = new Set<string>()
  /** A read showed nothing at the desk. Known, for a look in the lane of accounts the desk knows by a note. */
  readonly #nothing = new Set<string>()
  /** Of those, the ones a deposit was heard of since, short of the least margin: no longer held to have nothing. */
  readonly #sinceNothing = new Set<string>()
  /** The block of the last event of the vault this engine heard for each account: a read of a block before it decides nothing. */
  readonly #lastEvent = new Map<string, bigint>()
  /** Accounts whose vouching a payment ended, since the open API last asked: it reads each once, as soon as it can. */
  readonly #toRead = new Set<string>()
  /** The block of the last read that gave the record a verdict of each account: what it saw, an event heard late does not undo. */
  readonly #verdictAt = new Map<string, bigint>()

  constructor(
    journal: Journal<DepositorKept>,
    least: bigint = ONCHAIN.minPositionMarginUsd * USD_UNITS,
  ) {
    this.#journal = journal
    this.#least = least
    for (const entry of journal.read()) this.#apply(entry)
  }

  /** Whether the record vouches for the account: its work is a depositor's before it is read. */
  has(account: string): boolean {
    return this.#vouched.has(account.toLowerCase())
  }

  /** Whether the record knows the account: it vouches for it, knows of money paid out of it, or of a read of it. */
  names(account: string): boolean {
    const key = account.toLowerCase()
    return this.#vouched.has(key) || this.#out.has(key) || this.#nothing.has(key)
  }

  /** Whether money was paid out of the account, or a read showed it holding little, with nothing to vouch for it since. */
  isOut(account: string): boolean {
    return this.#out.has(account.toLowerCase())
  }

  /** Whether a read showed the account holding nothing at the desk, deposits since or not: known by that alone. */
  readAsEmpty(account: string): boolean {
    return this.#nothing.has(account.toLowerCase())
  }

  /** Whether the last read of the account showed it holding nothing at the desk, with no deposit of it heard since. */
  heldNothing(account: string): boolean {
    const key = account.toLowerCase()
    return this.#nothing.has(key) && !this.#sinceNothing.has(key)
  }

  /** The engine heard an event of the vault for the account, in `block`. */
  heard(account: string, block: bigint): void {
    const key = account.toLowerCase()
    if (block > (this.#lastEvent.get(key) ?? -1n)) this.#lastEvent.set(key, block)
    if (this.#lastEvent.size > MOST) {
      const oldest = this.#lastEvent.keys().next().value
      if (oldest !== undefined) this.#lastEvent.delete(oldest)
    }
  }

  /** The block of the last event of the vault this engine heard for the account, if it heard one. */
  lastEventBlock(account: string): bigint | undefined {
    return this.#lastEvent.get(account.toLowerCase())
  }

  /**
   * The chain's events show that the account deposited `amount`, in `block`. Written down until the account is vouched
   * for. A deposit of or before the block of the record's last verdict of the account changes nothing: the read saw it.
   */
  note(account: Address, amount: bigint, block?: bigint): void {
    const key = account.toLowerCase()
    if (this.#vouched.has(key) || this.#sawIt(key, block)) return
    this.#write({ account: key, amount: amount.toString() })
  }

  /**
   * The chain's events show that money was paid out of the account. The record keeps knowing it, and no longer vouches
   * for it. Where that ended a vouching, the open API reads it as soon as it can (`takeToRead`). For an account the
   * record names, or that traded, as the caller says: a millionth in and out makes nobody one the desk knows.
   */
  paidOut(account: Address, block?: bigint): void {
    const key = account.toLowerCase()
    // A payment of or before the block of the record's last verdict of the account was seen by that read.
    if (this.#sawIt(key, block)) return
    if (this.#vouched.has(key)) keepLast(this.#toRead, key)
    if (this.#out.has(key)) return
    this.#write({ account: key, what: 'out' })
  }

  /** Whether a payment ended the account's vouching since the open API last asked; asked once, it is not told again. */
  takeToRead(account: string): boolean {
    return this.#toRead.delete(account.toLowerCase())
  }

  /** Every account whose vouching a payment ended since the open API last asked, as `takeToRead` gives them. */
  takeAllToRead(): string[] {
    const all = [...this.#toRead]
    this.#toRead.clear()
    return all
  }

  /**
   * What a read of the account, of `block`, showed it holding at the desk. Written down where it changes what the record
   * holds of the account, unless the read is of a block before the last event of the vault heard for it.
   */
  read(account: string, holds: Holding, block: bigint): void {
    const key = account.toLowerCase()
    const last = this.#lastEvent.get(key)
    if (last !== undefined && block < last) return
    const written = { account: key, block: block.toString() }
    if (holds === 'enough') {
      if (!this.#vouched.has(key)) this.#write({ ...written, what: 'held' })
    } else if (holds === 'little') {
      if (!this.#out.has(key)) this.#write({ ...written, what: 'out' })
    } else if (!this.heldNothing(key)) {
      this.#write({ ...written, what: 'nothing' })
    }
    this.#verdict(key, block)
  }

  /** Whether the record's last verdict of the account is of `block` or later: what happened then, that read saw. */
  #sawIt(key: string, block: bigint | undefined): boolean {
    const verdict = this.#verdictAt.get(key)
    return block !== undefined && verdict !== undefined && block <= verdict
  }

  #verdict(key: string, block: bigint): void {
    if (block <= (this.#verdictAt.get(key) ?? -1n)) return
    this.#verdictAt.delete(key)
    this.#verdictAt.set(key, block)
    if (this.#verdictAt.size > MOST) {
      const oldest = this.#verdictAt.keys().next().value
      if (oldest !== undefined) this.#verdictAt.delete(oldest)
    }
  }

  #write(entry: DepositorKept): void {
    this.#journal.append(entry)
    this.#apply(entry)
  }

  #apply({ account, amount, what, block }: DepositorKept): void {
    const key = account.toLowerCase()
    if (block !== undefined) this.#verdict(key, BigInt(block))
    if (what === 'held' || (what === undefined && amount === undefined)) {
      this.#vouched.add(key)
      this.#forgetBut(key)
      return
    }
    if (what === 'out') {
      this.#vouched.delete(key)
      this.#forgetBut(key)
      keepLast(this.#out, key)
      return
    }
    if (what === 'nothing') {
      this.#vouched.delete(key)
      this.#forgetBut(key)
      keepLast(this.#nothing, key)
      return
    }
    // A deposit. After a payment or a read that held less, deposits count from nothing; the account stays known.
    if (this.#vouched.has(key)) return
    const sum = (this.#short.get(key) ?? 0n) + BigInt(amount ?? '0')
    this.#short.delete(key)
    if (sum >= this.#least) {
      this.#vouched.add(key)
      this.#forgetBut(key)
      return
    }
    if (this.#nothing.has(key)) keepLast(this.#sinceNothing, key)
    // Last in the line of those to be forgotten.
    this.#short.set(key, sum)
    if (this.#short.size > MOST) {
      const oldest = this.#short.keys().next().value
      if (oldest !== undefined) this.#short.delete(oldest)
    }
  }

  /** Takes the account out of every state but the vouched one. */
  #forgetBut(key: string): void {
    this.#short.delete(key)
    this.#out.delete(key)
    this.#nothing.delete(key)
    this.#sinceNothing.delete(key)
  }
}
