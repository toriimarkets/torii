import type { Journal } from '@desk/runtime'

/** An account the desk knew, as the engine writes it down. */
export interface RememberedKept {
  readonly account: string
}

/** The most accounts remembered. Past it the oldest is forgotten, and a look finds it as new, as before this was kept. */
const MOST = 50_000

/**
 * The accounts the desk knew that a restart would otherwise forget: those the faucet was asked to pay, and that have
 * neither deposited nor traded. An account that deposited or traded is known through a restart already, by the chain's
 * events and the engine's record; these are known by nothing else that outlives one. Each is written down before the
 * faucet's request is sent, whatever the relayer makes of it: the grant it pays, or the one it finds the account to have
 * had. After a restart the open API does not answer such an account as new: a look at it reads it out of an allowance of
 * its own, and says that it is loading where none is to be had. Anybody can have an account written down here with a
 * request to the faucet, so it is for a look alone, and never takes a read that clients' accounts need. The open API is
 * served in the engine's process, and so the engine keeps this.
 */
export class Remembered {
  readonly #journal: Journal<RememberedKept>
  /** In the order they were written down: the first is the first to be forgotten. */
  readonly #known = new Set<string>()

  constructor(journal: Journal<RememberedKept>) {
    this.#journal = journal
    for (const { account } of journal.read()) this.#add(account.toLowerCase())
  }

  /** Whether the desk knew the account before: it was written down, and not forgotten since. */
  has(account: string): boolean {
    return this.#known.has(account.toLowerCase())
  }

  /** Writes an account down, once. */
  note(account: string): void {
    const key = account.toLowerCase()
    if (this.#known.has(key)) return
    this.#journal.append({ account: key })
    this.#add(key)
  }

  #add(key: string): void {
    this.#known.delete(key)
    this.#known.add(key)
    if (this.#known.size > MOST) {
      const oldest = this.#known.values().next().value
      if (oldest !== undefined) this.#known.delete(oldest)
    }
  }
}
