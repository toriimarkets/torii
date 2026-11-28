import { ONCHAIN, USD_UNITS } from '@desk/params'
import type { Journal } from '@desk/runtime'
import type { Address } from 'viem'

/** A deposit of an account that the chain's events showed, as the engine writes it down. */
export interface DepositorKept {
  readonly account: string
  /**
   * What the deposit put in, in units of the test collateral, as a decimal string. A record written before
   * amounts were kept has none: its account is known.
   */
  readonly amount?: string
}

/** The most accounts kept whose deposits have not reached the least margin yet. Past it, the oldest go. */
const MOST_SHORT = 50_000

/**
 * The accounts that the chain's events show to have deposited in the vault at least the least margin a
 * position carries, whether through the desk or on the vault directly, in one deposit or in several.
 * Collateral comes into the vault by a deposit and in no other way, so an account that is not among them,
 * and that the desk has sent nothing for and keeps no history of, holds less than any position needs: the
 * open API reads nothing for it and refuses its orders from what it keeps. A deposit of a millionth of a
 * unit makes no account known, so wallets made for the purpose cannot have the desk read them for nothing.
 * Each deposit is written down until its account is known, so that an engine that starts again knows it
 * too: the events before its cursor are not read again. The open API is served in the engine's process,
 * and so the engine keeps this.
 */
export class Depositors {
  readonly #journal: Journal<DepositorKept>
  readonly #least: bigint
  readonly #known = new Set<string>()
  /** What the deposits heard of an account came to, while that is less than the least margin. */
  readonly #short = new Map<string, bigint>()

  constructor(
    journal: Journal<DepositorKept>,
    least: bigint = ONCHAIN.minPositionMarginUsd * USD_UNITS,
  ) {
    this.#journal = journal
    this.#least = least
    for (const { account, amount } of journal.read()) {
      this.#add(account, amount === undefined ? undefined : BigInt(amount))
    }
  }

  /** Whether the chain's events have shown the account to deposit at least the least margin. */
  has(account: string): boolean {
    return this.#known.has(account.toLowerCase())
  }

  /** The chain's events show that the account deposited `amount`. Written down until the account is known. */
  note(account: Address, amount: bigint): void {
    const key = account.toLowerCase()
    if (this.#known.has(key)) return
    this.#journal.append({ account: key, amount: amount.toString() })
    this.#add(key, amount)
  }

  #add(key: string, amount: bigint | undefined): void {
    if (this.#known.has(key)) return
    const sum = amount === undefined ? this.#least : (this.#short.get(key) ?? 0n) + amount
    this.#short.delete(key)
    if (sum >= this.#least) {
      this.#known.add(key)
      return
    }
    // Last in the line of those to be forgotten.
    this.#short.set(key, sum)
    if (this.#short.size > MOST_SHORT) {
      const oldest = this.#short.keys().next().value
      if (oldest !== undefined) this.#short.delete(oldest)
    }
  }
}
