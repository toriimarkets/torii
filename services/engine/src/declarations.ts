import type { Journal } from '@desk/runtime'
import type { Address, Hex } from 'viem'

/** A declaration of an account, as the engine writes it down. */
export interface DeclarationKept {
  /** In lower case. */
  readonly account: string
  /** When the open API took it. */
  readonly atMs: number
  /** The key that signed it: the account's own, or a session key of it. In lower case. */
  readonly signer: string
  /** The signature of the declaration's personal message (`declarationText` of `@desk/sdk`). */
  readonly signature: Hex
}

/**
 * The accounts whose owners have declared that they are not U.S. persons and not in the United States, and
 * when. The open API takes no opening of an account before its declaration, and takes a declaration only of
 * an account that has deposited and only signed by a key that signs for it, so what is kept here grows with
 * the depositors and no faster. A declaration is written down before it is answered, so that an engine that
 * starts again knows it too. The open API is served in the engine's process, and so the engine keeps this.
 */
export class Declarations {
  readonly #journal: Journal<DeclarationKept>
  readonly #at = new Map<string, number>()

  constructor(journal: Journal<DeclarationKept>) {
    this.#journal = journal
    for (const { account, atMs } of journal.read()) {
      if (!this.#at.has(account)) this.#at.set(account, atMs)
    }
  }

  /** When the account declared. Undefined: it has not. */
  at(account: string): number | undefined {
    return this.#at.get(account.toLowerCase())
  }

  /**
   * Writes down a declaration of an account, which a key that signs for it signed.
   * @returns When the account declared: now, or when it first did if it did before.
   */
  note(account: Address, signer: Address, signature: Hex, atMs: number): number {
    const key = account.toLowerCase()
    const before = this.#at.get(key)
    if (before !== undefined) return before
    this.#journal.append({ account: key, atMs, signer: signer.toLowerCase(), signature })
    this.#at.set(key, atMs)
    return atMs
  }
}
