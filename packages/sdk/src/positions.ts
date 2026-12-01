import type { Journal } from '@desk/runtime'
import { isAddress, type Address } from 'viem'
import type { DeskReader, OnchainPosition } from './reader.ts'
import type { ChainWatch, DeskEvent, PassedBlock } from './watch.ts'

export interface OpenPosition {
  readonly account: Address
  readonly symbolId: bigint
  readonly position: OnchainPosition
}

/** What the desk carries of positions it took over, for one symbol and side. */
export type TakeoverBook = Awaited<ReturnType<DeskReader['takeoverBook']>>

/** A position the index knows of: whose it is and in which symbol. What it holds is read from the chain. */
export interface KnownPosition {
  readonly account: Address
  readonly symbolId: bigint
}

/** The most positions the index asks the chain for in one request. */
export const READ_AT_ONCE = 400

/** A change that an audit found in a position, and that no event the index has heard tells of yet. */
export interface UnexplainedChange {
  readonly account: Address
  readonly symbolId: bigint
  /** The block the audit read the position at: an event of this block or an earlier one explains it. */
  readonly atBlock: bigint
  /** When the audit found it, by the service's clock. */
  readonly foundAtMs: number
}

/** The events after which a client's position is no longer what it was. */
const POSITION_EVENTS: ReadonlySet<string> = new Set([
  'Filled',
  'ForceReduced',
  'TakenOver',
  'EscapeClosed',
  'MarginAdded',
  'InterestCharged',
  // A request to close is written on the position: the desk answers it.
  'CloseRequested',
  'CloseRequestTakenBack',
])

/**
 * Every open position, kept up from the chain's own record.
 *
 * A position comes into being with a `Filled` event and changes only with an event of the
 * settlement contract. The index hears those events from a watch of the chain, and reads
 * again from the contract just the positions an event touched, all in one request. A
 * service also knows what it signed or sent itself, and marks those positions without
 * waiting for the event.
 *
 * Each service that needs the whole book keeps its own index: the risk kernel for its
 * budgets and its forced actions, reconciliation for the statement. None takes another
 * service's word for it.
 *
 * Which positions exist is all the index must not forget: what each holds is on the chain.
 * So it writes down every position it hears of for the first time, and a service that
 * starts again reads them all once, instead of every event since the deployment.
 *
 * The events may come from another node than the reads. A position that an event of block N
 * touched counts as read only once a read of it is of block N or later: a read from a node that
 * is a block behind would otherwise be kept as current, and the change never read. Such a
 * position stays to be read, and the next ask reads it again.
 */
export class PositionIndex {
  readonly #watch: ChainWatch
  readonly #kept: Journal<KnownPosition> | undefined
  readonly #known = new Map<
    string,
    { account: Address; symbolId: bigint; position: OnchainPosition | null }
  >()
  /** Positions to read again, each with the least block a read of it must be of: its event's, or 0. */
  readonly #stale = new Map<string, bigint>()
  readonly #books = new Map<string, TakeoverBook | null>()
  /** Takeover books to read again, with the least block a read of each must be of. */
  readonly #booksFrom = new Map<string, bigint>()
  /** Reads of touched positions that are on their way. */
  #reading: Promise<unknown> | undefined
  /** Reads of takeover books that are on their way, by book, each with the least block it was asked to be of. */
  readonly #booksReading = new Map<
    string,
    { readonly read: Promise<TakeoverBook>; readonly from: bigint }
  >()
  /** When an audit last read each position, by the service's clock. */
  readonly #auditedAtMs = new Map<string, number>()
  /** How often each position was marked to be read again: an audit's read of one marked meanwhile is not kept. */
  readonly #marks = new Map<string, number>()
  /** What audits found changed with no event heard that tells of it, by position. */
  readonly #unexplained = new Map<string, UnexplainedChange>()

  /**
   * @param kept Where the index writes down the positions it knows of. What an index before
   * this one wrote there is known to this one from the start.
   */
  constructor(watch: ChainWatch, kept?: Journal<KnownPosition>) {
    this.#watch = watch
    this.#kept = kept
    for (const { account, symbolId } of kept?.read() ?? []) {
      const key = `${account.toLowerCase()}:${symbolId}`
      this.#known.set(key, { account, symbolId, position: null })
      this.#stale.set(key, 0n)
    }
    watch.on((events) => {
      this.#heard(events)
    })
    // A block the watch went past without its events may have changed any position, and any takeover book.
    watch.onPassed((block) => {
      this.everythingChanged(block)
    })
  }

  /**
   * Marks every position that stands or may, and every takeover book, as changed at `atLeast`: each is read again, and
   * a read of an earlier block does not count. For a block whose events nobody heard, and for whoever must build on
   * the chain's state without the latest events. A change an audit found at or after that block may be told of by
   * the block's events, which nobody will hear: it is no longer held against the node of the events.
   *
   * A position read with nothing in it is not marked. Only a fill opens it again, and the risk kernel signs every fill:
   * the kernel reads the position of each fill it signed until the chain has the fill or its time is up, and a service
   * that signs no fills learns from the kernel which positions stand (`learn`). So what a notice has read costs as much
   * as what stands, and not as much as every position the desk ever had.
   */
  everythingChanged(atLeast = 0n): void {
    for (const [key, known] of this.#known) {
      if (known.position?.size === 0n && !this.#stale.has(key)) continue
      this.#mark(key, atLeast)
    }
    for (const key of [...this.#books.keys(), ...this.#booksFrom.keys()]) {
      this.#books.delete(key)
      this.#markBook(key, atLeast)
    }
    for (const [key, found] of this.#unexplained) {
      if (found.atBlock >= atLeast) this.#unexplained.delete(key)
    }
  }

  /** When the watch last read the chain's events up to its latest block, by the service's clock. */
  get eventsReadAtMs(): number | undefined {
    return this.#watch.lastReadAtMs
  }

  /** The blocks the watch went past because the node would not serve their events, the latest last. */
  get passed(): readonly PassedBlock[] {
    return this.#watch.passed
  }

  /**
   * Since when every look of the watch has failed, in how many looks, and the block it stands at. Null while its last
   * look read through.
   */
  get eventsFailing(): ChainWatch['failing'] {
    return this.#watch.failing
  }

  /** How many positions the index knows of: as many as it has written down. */
  get known(): number {
    return this.#known.size
  }

  /**
   * The positions that stand, or may, by `account:symbol` with the account in lower case: one read with a size, one
   * known and not read yet, and one marked to be read again since it was read. Asks nothing. A position read with
   * nothing in it, and not marked since, does not stand: every fill that opens one is noted here before it is read.
   */
  standing(): Set<string> {
    const keys = new Set<string>()
    for (const [key, known] of this.#known) {
      if (known.position?.size !== 0n || this.#stale.has(key)) {
        keys.add(key)
      }
    }
    return keys
  }

  /**
   * The positions the index has read with a size, by `account:symbol` with the account in lower case: none that is only
   * known and not read yet. Tighter than `standing`, which counts every position it ever knew until it has read it, as
   * right after a start: for whoever must not take an account that once held a position for one that holds one. Asks
   * nothing.
   */
  held(): Set<string> {
    const keys = new Set<string>()
    for (const [key, known] of this.#known) {
      if (known.position !== null && known.position.size !== 0n) keys.add(key)
    }
    return keys
  }

  /**
   * Marks a position as changed without waiting for its event: a service knows the fills it signed.
   * @param atLeast The block of the event that touched it: a read of an older block does not count.
   */
  note(account: Address, symbolId: bigint, atLeast = 0n): void {
    const key = `${account.toLowerCase()}:${symbolId}`
    if (!this.#known.has(key)) {
      // Written down before it is known: an index that starts again must not have forgotten it.
      this.#kept?.append({ account, symbolId })
      this.#known.set(key, { account, symbolId, position: null })
    }
    this.#mark(key, atLeast)
  }

  /**
   * Notes each position of `keys`, by `account:symbol`, that the index does not hold as standing: it is read with the
   * next ask. For a service that signs no fills, with the positions the risk kernel says stand: a fill in a block whose
   * events the service went past or has not read may have opened one that the index holds as closed, or has never
   * heard of. Asks nothing.
   * @returns How many it noted.
   */
  learn(keys: readonly string[]): number {
    const standing = this.standing()
    let learned = 0
    for (const key of keys) {
      const [account, symbol] = key.split(':')
      if (!account || !symbol || !isAddress(account) || !/^[0-9]+$/.test(symbol)) continue
      if (standing.has(`${account.toLowerCase()}:${symbol}`)) continue
      this.note(account, BigInt(symbol))
      learned += 1
    }
    return learned
  }

  #mark(key: string, atLeast: bigint): void {
    const before = this.#stale.get(key)
    this.#stale.set(key, before !== undefined && before > atLeast ? before : atLeast)
    this.#marks.set(key, (this.#marks.get(key) ?? 0) + 1)
  }

  #markBook(key: string, atLeast: bigint): void {
    const before = this.#booksFrom.get(key) ?? 0n
    this.#booksFrom.set(key, before > atLeast ? before : atLeast)
  }

  /**
   * Marks every open position of a symbol as changed, and what the desk took over in it. A count
   * of a side writes new figures into each position of it and into the takeover book, and the
   * chain says so once for the side, not once for each position. A position that is closed has
   * nothing a count could change, and neither has a book that holds nothing.
   */
  noteSymbol(symbolId: bigint, atLeast = 0n): void {
    for (const [key, known] of this.#known) {
      if (known.symbolId !== symbolId) continue
      if (known.position?.size !== 0n) this.#mark(key, atLeast)
    }
    for (const isLong of [true, false]) {
      const key = `${symbolId}:${isLong}`
      if ((this.#books.get(key)?.size ?? 0n) !== 0n) {
        this.#books.delete(key)
        this.#markBook(key, atLeast)
      }
    }
  }

  /** Marks the takeover books of a symbol as changed. */
  noteBooks(symbolId: bigint, atLeast = 0n): void {
    for (const isLong of [true, false]) {
      const key = `${symbolId}:${isLong}`
      this.#books.set(key, null)
      this.#markBook(key, atLeast)
    }
  }

  #heard(events: readonly DeskEvent[]): void {
    for (const event of events) {
      if (event.contract !== 'settlement') continue
      const args = event.args as { trader?: Address; account?: Address; symbolId?: bigint }
      const block = event.blockNumber
      this.#explained(args.trader ?? args.account, args.symbolId, block)
      if (
        (event.eventName === 'TakenOver' || event.eventName === 'TakeoverSettled') &&
        args.symbolId !== undefined
      ) {
        // Either side's book of that symbol may have changed.
        this.noteBooks(args.symbolId, block)
      }
      // A side was counted: each of its positions carries new figures.
      if (event.eventName === 'SideCounted' && args.symbolId !== undefined) {
        this.noteSymbol(args.symbolId, block)
      }
      if (!POSITION_EVENTS.has(event.eventName)) continue
      const account = args.trader ?? args.account
      if (account !== undefined && args.symbolId !== undefined) {
        this.note(account, args.symbolId, block)
      }
    }
  }

  /**
   * An event of the settlement contract of `block` that names a position, or every position of a symbol
   * when it names no account, tells of a change an audit found in it at that block or later.
   */
  #explained(account: Address | undefined, symbolId: bigint | undefined, block: bigint): void {
    if (symbolId === undefined) return
    for (const [key, found] of this.#unexplained) {
      if (found.symbolId !== symbolId || block > found.atBlock) continue
      if (account === undefined || found.account.toLowerCase() === account.toLowerCase()) {
        this.#unexplained.delete(key)
      }
    }
  }

  /** Reads the events up to the latest block now, and marks what they touched. */
  sync(): Promise<void> {
    return this.#watch.look()
  }

  /**
   * Reads again the open positions that an audit read longest ago, `most` of them, in the request that is
   * being made through `reader` now, and holds each against what the index keeps of it.
   *
   * The index keeps a position as it last read it, and reads it again when an event, or the service
   * itself, says it changed. A node of the events that answers without them leaves the index with a
   * position as it was: a request to close that nobody hears of, an exit through the hatch, margin added.
   * So whoever relies on the events has the index read its positions again now and then, with reads it
   * makes anyway. A position that has changed although nothing marked it is kept as the chain has it from
   * then on, and the change is written down as unexplained until an event of its block or an earlier one
   * tells of it: `unexplained` says which ones none has. Of a position, its size, its margin and its
   * request to close are held: every change of those comes with an event of the settlement contract
   * that names the position.
   *
   * It must be called in the turn in which the request is made: it asks for everything before it waits.
   */
  async audit(reader: DeskReader, nowMs: number, most = READ_AT_ONCE): Promise<void> {
    const turn = (key: string): number => this.#auditedAtMs.get(key) ?? 0
    const picked = [...this.#known]
      .filter(([key, known]) => (known.position?.size ?? 0n) !== 0n && !this.#stale.has(key))
      .sort(([one], [other]) => turn(one) - turn(other))
      .slice(0, most)
    if (picked.length === 0) return
    const marks = picked.map(([key]) => this.#marks.get(key) ?? 0)
    for (const [key] of picked) this.#auditedAtMs.set(key, nowMs)
    const fresh = reader.fresh()
    // Both asked for before anything is awaited: one request, together with whatever else is asked now.
    const block = fresh.blockOfRead().catch(() => undefined)
    const reads = Promise.allSettled(
      picked.map(([, known]) => fresh.position(known.account, known.symbolId)),
    )
    const [at, read] = await Promise.all([block, reads])
    if (at === undefined) return
    picked.forEach(([key, known], index) => {
      const now = read[index]
      const kept = known.position
      // Marked while it was read: it is read again, or was, and its event tells of it.
      const marked = (this.#marks.get(key) ?? 0) !== marks[index]
      if (now?.status !== 'fulfilled' || !kept || marked || this.#stale.has(key)) return
      const position = now.value
      if (
        position.size === kept.size &&
        position.margin === kept.margin &&
        position.closeRequestedAt === kept.closeRequestedAt
      ) {
        return
      }
      known.position = position
      if (this.#unexplained.has(key)) return
      this.#unexplained.set(key, {
        account: known.account,
        symbolId: known.symbolId,
        atBlock: at,
        foundAtMs: nowMs,
      })
    })
  }

  /**
   * The changes audits found at `foundBy` or before that no event the index has heard tells of. Each is
   * handed out once.
   */
  unexplained(foundBy: number): UnexplainedChange[] {
    const out: UnexplainedChange[] = []
    for (const [key, found] of this.#unexplained) {
      if (found.foundAtMs > foundBy) continue
      out.push(found)
      this.#unexplained.delete(key)
    }
    return out
  }

  /**
   * Every position that is open, as of the events the watch has read and of what the service
   * marked itself. Reads only the positions that were touched since the last ask.
   *
   * @param upToNow Read the chain's events up to this moment first. For whoever needs the
   * book whole at one instant, such as the daily statement.
   */
  async open(reader: DeskReader, upToNow = false): Promise<OpenPosition[]> {
    if (upToNow) await this.#watch.look()
    const stale = [...this.#stale]
    this.#stale.clear()
    // Through the same request as whatever else is asked this turn, and never a remembered answer: the
    // block's number goes with each request, and says whether a read is as new as its event.
    const fresh = reader.fresh()
    const read = async (key: string): Promise<void> => {
      const known = this.#known.get(key)
      if (!known) return
      known.position = await fresh.position(known.account, known.symbolId)
    }
    // Asked for at once, so that they are one request, together with whatever else is asked this turn.
    // An index that has just started has every position to read: those go a few hundred to a request.
    const reads = (async () => {
      for (let from = 0; from < stale.length; from += READ_AT_ONCE) {
        const some = stale.slice(from, from + READ_AT_ONCE)
        const block = fresh.blockOfRead().catch(() => undefined)
        const done = await Promise.allSettled(some.map(([key]) => read(key)))
        const at = await block
        // Read, but of a block before its event: it is read again at the next ask.
        for (const [key, atLeast] of some) {
          if (atLeast > 0n && (at === undefined || at < atLeast)) this.#mark(key, atLeast)
        }
        const failed = done.find((one): one is PromiseRejectedResult => one.status === 'rejected')
        if (!failed) continue
        // Not read: they are still to be read, and so is everything after them.
        some.forEach(([key, atLeast], index) => {
          if (done[index]?.status === 'rejected') this.#mark(key, atLeast)
        })
        for (const [key, atLeast] of stale.slice(from + READ_AT_ONCE)) this.#mark(key, atLeast)
        throw failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason))
      }
    })()
    // Whoever asks while an earlier ask's reads are on their way waits for those too.
    const all = this.#reading ? Promise.all([this.#reading, reads]) : reads
    this.#reading = all
    try {
      await all
    } finally {
      if (this.#reading === all) this.#reading = undefined
    }
    const open: OpenPosition[] = []
    for (const { account, symbolId, position } of this.#known.values()) {
      if (position && position.size !== 0n) open.push({ account, symbolId, position })
    }
    return open
  }

  /**
   * A takeover book, read again only after an event that changed it, or after it was marked. Every other book that is
   * marked and not on its way is read in the same request: after a block gone past that is every book the index knows,
   * in one request, not one a book, however the books are asked for, one after another or all at once.
   */
  async takeoverBook(reader: DeskReader, symbolId: bigint, isLong: boolean): Promise<TakeoverBook> {
    const key = `${symbolId}:${isLong}`
    const known = this.#books.get(key)
    if (known) return known
    // A read on its way is joined unless the book was marked again since it was asked for.
    const current = (one: string): boolean => {
      const onItsWay = this.#booksReading.get(one)
      return onItsWay !== undefined && (this.#booksFrom.get(one) ?? 0n) <= onItsWay.from
    }
    const onItsWay = this.#booksReading.get(key)
    if (onItsWay && current(key)) return onItsWay.read
    const keys = [
      key,
      ...[...this.#booksFrom.keys()].filter(
        (one) => one !== key && !this.#books.get(one) && !current(one),
      ),
    ]
    const fresh = reader.fresh()
    // Every read asked for before any is awaited: one request, and all of one block.
    const block = fresh.blockOfRead().catch(() => undefined)
    const reads = keys.map((one) => {
      const [symbol = '0', long] = one.split(':')
      const asked = this.#booksFrom.get(one) ?? 0n
      const read = (async (): Promise<TakeoverBook> => {
        const [book, at] = await Promise.all([
          fresh.takeoverBook(BigInt(symbol), long === 'true'),
          block,
        ])
        // Kept only if it is as new as the event that changed it. Otherwise it is read again at the next ask.
        const from = this.#booksFrom.get(one) ?? 0n
        if (from === 0n || (at !== undefined && at >= from)) {
          this.#books.set(one, book)
          this.#booksFrom.delete(one)
        }
        return book
      })()
      this.#booksReading.set(one, { read, from: asked })
      read
        .finally(() => {
          if (this.#booksReading.get(one)?.read === read) this.#booksReading.delete(one)
        })
        .catch(() => undefined)
      return read
    })
    // A book read along with this one that fails is read again at its own next ask.
    for (const other of reads.slice(1)) other.catch(() => undefined)
    const [wanted] = reads
    if (!wanted) throw new Error('no takeover book was asked for')
    return wanted
  }
}
