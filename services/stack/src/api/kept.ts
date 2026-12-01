import { callerKey } from '@desk/engine'
import { InvalidRequestError } from '@desk/sdk'
import type { Address } from 'viem'

/**
 * What the open API keeps of the chain, so that a visitor's look costs the node nothing.
 *
 * A request to a node costs money, and the open API is asked by whoever likes, as often as
 * they like. So no page reads the chain because somebody looked at it. A page shows what was
 * last read, and that is read again when something is known to have changed it, or when it
 * has grown old. Whatever a service signs or sends is still checked against a read of that
 * moment: this is for showing, not for deciding.
 */

/** One value, kept until it is told of a change, and for `maxAgeMs` at most. */
export class Kept<T> {
  readonly #read: () => Promise<T>
  readonly #now: () => number
  readonly #maxAgeMs: number
  #held: { readonly atMs: number; readonly value: Promise<T> } | undefined

  constructor(read: () => Promise<T>, now: () => number, maxAgeMs: number) {
    this.#read = read
    this.#now = now
    this.#maxAgeMs = maxAgeMs
  }

  /** Something may have changed: the next ask reads again. A read under way is not the last word. */
  changed(): void {
    this.#held = undefined
  }

  /** What is held, if it is fresh, with nothing read for it. Undefined: nothing fresh is held. */
  peek(): Promise<T> | undefined {
    const held = this.#held
    return held && this.#now() - held.atMs <= this.#maxAgeMs ? held.value : undefined
  }

  get(): Promise<T> {
    const held = this.#held
    if (held && this.#now() - held.atMs <= this.#maxAgeMs) return held.value
    const mine = { atMs: this.#now(), value: this.#read() }
    this.#held = mine
    // A read that failed is not kept: the next ask tries again.
    mine.value.catch(() => {
      if (this.#held === mine) this.#held = undefined
    })
    return mine.value
  }
}

/** What a caller is told when the chain is read for no more accounts this minute. */
export const ACCOUNTS_BUSY =
  'The desk has read as many accounts from the chain as it does in a minute. Try again shortly.'

/**
 * The desk reads the chain for no more accounts a minute than it has decided to, and asks its node
 * for no more than it may. The message is for the caller.
 */
export class TooBusyError extends Error {
  constructor(message: string = ACCOUNTS_BUSY) {
    super(message)
    this.name = 'TooBusyError'
  }
}

export interface KeptAccountsOptions {
  /** How long an account is shown as it was last read when nothing is known to have changed it. */
  readonly maxAgeMs?: number
  /** How many accounts are read from the chain in a minute, over all callers. */
  readonly readsAMinute?: number
  /** How many accounts are kept. The one that was asked for longest ago goes first. */
  readonly mostKept?: number
  /**
   * How many of a minute's reads are kept for accounts that the desk itself marked as
   * changed: a fill, a deposit or a withdrawal went to the chain for them.
   */
  readonly keptForChanged?: number
  /** How many of the other reads one caller may cause in a minute. */
  readonly byCaller?: number
  /**
   * How many accounts a minute, over all callers, are read for looks at accounts that the desk knows by nothing but its
   * note that the faucet was asked to pay them, or by its record of a read that showed them holding nothing, as after a
   * restart. They are read apart from every other read of the minute: anybody can have either made, so looks at them
   * never take the reads that clients' accounts need, nor those kept for what the desk marks itself.
   */
  readonly rememberedAMinute?: number
  /** How many of those one caller may cause in a minute. */
  readonly rememberedByCaller?: number
  /**
   * Whether the desk may ask its node once more for an account: for a read that the desk itself marked,
   * for one that the account's own signed order needs, or for one that a caller causes. A text: it may
   * not, and why. Otherwise what is to be called when the read is over.
   */
  readonly room?: (
    account: string,
    why: { readonly byDesk: boolean; readonly forOwner: boolean; readonly caller?: string },
  ) => (() => void) | string
}

/** The block a read is of, for what the chain's events marked: a read of an older block is not of the change. */
export type BlockOf<T> = (value: T) => bigint

/**
 * What the chain holds for each account that was asked about, kept by address.
 *
 * An account is read once, and again after something of its own went to the chain through
 * the desk: a fill, a deposit, a withdrawal. What a client does to the contracts directly,
 * without the desk, shows when the kept read has grown old.
 *
 * Reading costs a request each, and anybody may ask about any address. So the reads of a
 * minute are counted over all callers. Past the count, an account that was read before is
 * shown as it was, and one that never was is refused until the minute is over.
 *
 * One allowance for everybody would be one caller's to use up: ten made-up addresses a
 * second, and nobody's account is read any more. So part of each minute is kept for the
 * accounts the desk itself marked as changed, which a stranger cannot make it do, and of
 * the rest one caller gets a few. A new account is marked by the faucet's grant and by its
 * first deposit, so its first read is among those kept, however many callers ask for the rest.
 */
export class KeptAccounts<T> {
  readonly #read: (account: Address) => Promise<T>
  readonly #blockOf: BlockOf<T> | undefined
  readonly #now: () => number
  readonly #maxAgeMs: number
  readonly #readsAMinute: number
  readonly #mostKept: number
  readonly #kept = new Map<string, { readonly atMs: number; readonly value: Promise<T> }>()
  /** The block of the latest event that marked an account: a read of an older block is shown, and read again. */
  readonly #atLeast = new Map<string, bigint>()
  readonly #keptForChanged: number
  readonly #byCaller: number
  readonly #room: KeptAccountsOptions['room']
  /** Addresses whose kept read is known to be out of date. It is still shown when no read is to be had. */
  readonly #stale = new Set<string>()
  /** Of those, the ones the desk marked one by one: something of theirs went to the chain, or the chain told of it. */
  readonly #changed = new Set<string>()
  /**
   * Of the marked, those that work the desk took marked: something of theirs went to the chain through it. A read of
   * one is the desk's. One that only the chain's events marked, of what was sent to the contracts without the desk,
   * is read for whoever asks, within what a caller may cause.
   */
  readonly #byDesk = new Set<string>()
  #reads: number[] = []
  /** The reads of accounts that the desk had not marked as changed, with who asked. */
  #others: { readonly atMs: number; readonly caller: string | undefined }[] = []
  readonly #rememberedAMinute: number
  readonly #rememberedByCaller: number
  /** The reads of accounts known by the faucet's note alone, with who asked: apart from every other read. */
  #remembered: { readonly atMs: number; readonly caller: string | undefined }[] = []

  constructor(
    read: (account: Address) => Promise<T>,
    now: () => number,
    options: KeptAccountsOptions = {},
    blockOf?: BlockOf<T>,
  ) {
    this.#read = read
    this.#blockOf = blockOf
    this.#now = now
    this.#maxAgeMs = options.maxAgeMs ?? 300_000
    this.#readsAMinute = options.readsAMinute ?? 60
    this.#mostKept = options.mostKept ?? 5_000
    this.#keptForChanged = Math.min(options.keptForChanged ?? 20, this.#readsAMinute)
    this.#byCaller = options.byCaller ?? 12
    this.#rememberedAMinute = options.rememberedAMinute ?? 6
    this.#rememberedByCaller = Math.min(options.rememberedByCaller ?? 2, this.#rememberedAMinute)
    this.#room = options.room
  }

  /**
   * Something of this account's went to the chain through the desk: the next ask reads it again.
   *
   * An account that was never read is marked too. A newcomer's first read comes right after the
   * faucet's grant or a deposit, which the desk sent: it is one of the reads kept for what the desk
   * marked, so that callers who use up the rest of the minute do not keep a new wallet out.
   * @param atLeast The block of the chain's event that said so, if one did. A read of an older block, from a
   * node that is behind the one the event came from, is shown and read again when next asked for.
   * @param how Whether work the desk took marked it, or the chain's events alone told of the change.
   */
  changed(account: string, atLeast?: bigint, how: 'byDesk' | 'heard' = 'byDesk'): void {
    const key = account.toLowerCase()
    this.#changed.delete(key)
    this.#changed.add(key)
    if (how === 'byDesk') {
      this.#byDesk.delete(key)
      this.#byDesk.add(key)
    }
    if (atLeast !== undefined && atLeast > (this.#atLeast.get(key) ?? -1n)) {
      this.#atLeast.set(key, atLeast)
    }
    if (this.#kept.has(key)) this.#stale.add(key)
    // No more marks than accounts are kept: the oldest goes first.
    if (this.#changed.size > this.#mostKept) {
      const oldest = this.#changed.values().next().value
      if (oldest !== undefined) {
        this.#changed.delete(oldest)
        this.#byDesk.delete(oldest)
        this.#atLeast.delete(oldest)
      }
    }
  }

  /** Nothing that is kept can be trusted any more: every account is read again when it is next asked for. */
  changedAll(): void {
    for (const key of this.#kept.keys()) this.#stale.add(key)
  }

  /** How many reads of the chain the last minute saw. For the operator, and for tests. */
  get readsLastMinute(): number {
    const now = this.#now()
    this.#reads = this.#reads.filter((atMs) => now - atMs < 60_000)
    return this.#reads.length
  }

  /** How many reads of accounts known by the faucet's note alone the last minute saw. Not among `readsLastMinute`. */
  get rememberedReadsLastMinute(): number {
    const now = this.#now()
    this.#remembered = this.#remembered.filter((one) => now - one.atMs < 60_000)
    return this.#remembered.length
  }

  /** Whether an account known by the faucet's note alone may be read once more now, within its own allowance. */
  #mayReadRemembered(caller: string | undefined): boolean {
    if (this.rememberedReadsLastMinute >= this.#rememberedAMinute) return false
    if (caller === undefined) return true
    return this.#remembered.filter((one) => one.caller === caller).length < this.#rememberedByCaller
  }

  /**
   * Whether the chain may be read once more now.
   *
   * @param byDesk Whether the read is of an account the desk marked as changed.
   * @param caller Who asks. Nobody: the desk's own code, which is not counted by caller.
   */
  #mayRead(byDesk: boolean, caller: string | undefined, now: number): boolean {
    if (this.readsLastMinute >= this.#readsAMinute) return false
    if (byDesk) return true
    this.#others = this.#others.filter((one) => now - one.atMs < 60_000)
    if (this.#others.length >= this.#readsAMinute - this.#keptForChanged) return false
    if (caller === undefined) return true
    return this.#others.filter((one) => one.caller === caller).length < this.#byCaller
  }

  /**
   * Reads an account again at once, whatever is kept of it, for the desk's own code: the chain's events told of a change
   * that is to be decided on now. As the account's own signed work is read: not from what is kept, within the minute's
   * reads and the node's room as a read that no caller made. Where there is no room, nothing is read: what is kept is
   * shown, and read again when next asked for.
   */
  reread(account: Address): Promise<T> | undefined {
    const key = account.toLowerCase()
    if (this.#kept.has(key)) this.#stale.add(key)
    try {
      return this.get(account, undefined, true)
    } catch {
      return undefined
    }
  }

  /** What is kept of an account, however old, without reading the chain. */
  peek(account: string): Promise<T> | undefined {
    return this.#kept.get(account.toLowerCase())?.value
  }

  /**
   * What is kept of an account while nothing is known to have changed it since it was read, however old the read, and
   * no change was heard of at a block that the read is not known to reach. Undefined otherwise. It reads nothing.
   */
  unchanged(account: string): Promise<T> | undefined {
    const key = account.toLowerCase()
    const kept = this.#kept.get(key)
    if (kept === undefined || this.#stale.has(key) || this.#changed.has(key)) return undefined
    return this.#atLeast.has(key) ? undefined : kept.value
  }

  /**
   * What is kept of an account while nothing is known to have changed it since it was read, and the read is not older
   * than one is kept for: what a refusal at no cost may go by. Undefined otherwise. It reads nothing.
   */
  current(account: string): Promise<T> | undefined {
    const key = account.toLowerCase()
    const kept = this.#kept.get(key)
    if (kept === undefined || this.#stale.has(key) || this.#changed.has(key)) return undefined
    return this.#now() - kept.atMs <= this.#maxAgeMs ? kept.value : undefined
  }

  /**
   * When the read that is kept of an account was begun, however old: a read begun after something the desk sent
   * for the account shows what that did. Undefined if none is kept.
   */
  readAt(account: string): number | undefined {
    return this.#kept.get(account.toLowerCase())?.atMs
  }

  /** Whether anything is kept of an account: a read of it, however old, or the desk's mark of a change. */
  knows(account: string): boolean {
    const key = account.toLowerCase()
    return this.#kept.has(key) || this.#changed.has(key)
  }

  /**
   * @param from Who asks, as the open API names its callers. Left out by the desk's own code.
   * @param forOwner The read is for something the account itself signed.
   * @param allowance `remembered` for a look at an account that the desk knows by nothing but its note that the faucet
   * was asked to pay it: its read comes out of an allowance of its own, and out of no other. `holder` for a look at an
   * account that holds a position: its read is the account's own, as one the desk marked is, and none of the others'.
   * Such accounts are as few as the positions the desk holds at once.
   * @throws {TooBusyError} if the account was never read and no read is to be had: the
   * minute's reads are used up, or this caller's share of them is.
   */
  get(
    account: Address,
    from?: string,
    forOwner = false,
    allowance: 'shared' | 'remembered' | 'holder' = 'shared',
  ): Promise<T> {
    if (!/^0x[0-9a-fA-F]{40}$/.test(account)) throw new InvalidRequestError('not an address')
    // Counted by the key of the network address: the addresses of one IPv6 /64 are one caller.
    const caller = from === undefined ? undefined : callerKey(from)
    const key = account.toLowerCase()
    const now = this.#now()
    const kept = this.#kept.get(key)
    // A look reads again only what is known to have changed: the desk hears every event that changes an account. What
    // work the desk took changed is read at the next look; what only the chain's events told of, sent to the contracts
    // without the desk, once what is kept is as old as a read is kept for, for an account's own transactions tell of a
    // change as often as they like. The account's own signed work has it read again whatever marked it, and after a
    // while as well, for what no event tells, as its wallet.
    const young = kept !== undefined && now - kept.atMs <= this.#maxAgeMs
    const heardOnly = this.#changed.has(key) && !this.#byDesk.has(key)
    const good =
      kept !== undefined &&
      (forOwner ? young && !this.#stale.has(key) : !this.#stale.has(key) || (heardOnly && young))
    if (kept && good) {
      // Asked for again: it goes to the back of the line of those to be forgotten.
      this.#kept.delete(key)
      this.#kept.set(key, kept)
      return kept.value
    }
    const markedByDesk = this.#byDesk.has(key)
    // A read the desk marked, and a look at an account that holds a position, are the account's own: not the others'.
    const byDesk = markedByDesk || allowance === 'holder'
    const remembered = allowance === 'remembered' && !byDesk && !forOwner
    if (!(remembered ? this.#mayReadRemembered(caller) : this.#mayRead(byDesk, caller, now))) {
      if (kept) return kept.value
      throw new TooBusyError()
    }
    // And within what the whole desk may ask its node.
    const over =
      this.#room === undefined
        ? undefined
        : this.#room(key, { byDesk, forOwner, ...(caller === undefined ? {} : { caller }) })
    if (typeof over === 'string') {
      if (kept) return kept.value
      throw new TooBusyError(over)
    }
    if (remembered) this.#remembered.push({ atMs: now, caller })
    else {
      this.#reads.push(now)
      if (!byDesk) this.#others.push({ atMs: now, caller })
    }
    const mine = { atMs: now, value: this.#read(account) }
    if (over) mine.value.then(over, over)
    this.#kept.delete(key)
    this.#kept.set(key, mine)
    this.#stale.delete(key)
    this.#changed.delete(key)
    this.#byDesk.delete(key)
    const atLeast = this.#atLeast.get(key)
    mine.value.then(
      (value) => {
        if (atLeast === undefined || this.#blockOf === undefined) return
        if (this.#blockOf(value) >= atLeast) {
          if (this.#atLeast.get(key) === atLeast) this.#atLeast.delete(key)
        } else if (this.#kept.get(key) === mine) {
          // Of a block before the event that marked it: shown, and read again under the same mark when next asked for.
          this.#stale.add(key)
          this.#changed.add(key)
          if (markedByDesk) this.#byDesk.add(key)
        }
      },
      () => {
        if (this.#kept.get(key) === mine) this.#kept.delete(key)
      },
    )
    if (this.#kept.size > this.#mostKept) {
      const oldest = this.#kept.keys().next().value
      if (oldest !== undefined) {
        this.#kept.delete(oldest)
        this.#stale.delete(oldest)
        this.#changed.delete(oldest)
        this.#atLeast.delete(oldest)
      }
    }
    return mine.value
  }
}
