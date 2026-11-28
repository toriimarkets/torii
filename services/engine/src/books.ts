/**
 * The desk's books: an append-only journal, and what follows from it.
 *
 * Positions are kept per symbol in several books: what clients hold, what the desk holds
 * at each liquidity provider, and what the desk holds for itself, split by why it holds
 * it. One identity ties them together and is checked after every entry:
 *
 *   hedge position - client net position = the desk's own position
 *                                        = inventory + night + takeover + error
 *
 * Every entry moves a quantity into two books at once, so the identity cannot break
 * without an entry that shows where.
 */

/** Why the desk holds a position of its own. */
export type OwnBook = 'inventory' | 'night' | 'takeover' | 'error'

export type EntryKind =
  /** A client's fill that a hedge covers: the client book and a hedge book move together. */
  | 'clientHedged'
  /** A client's fill the desk took on its own book. */
  | 'clientInternal'
  /** A hedge for the desk's own book: inventory reaching its trigger, a takeover being closed. */
  | 'ownHedge'
  /** A client's position the desk took over at a price limit. */
  | 'takeover'
  /** A hedge whose fill did not settle. It is closed at once. */
  | 'error'
  /**
   * A client left through the escape hatch: the position is gone from the chain with nobody's
   * signature. The clients' book goes down, and the hedge that covered the position is the
   * desk's own from then on. It goes to the error book, which is closed like any error.
   */
  | 'escape'

export interface Entry {
  readonly id: string
  readonly timeMs: number
  readonly kind: EntryKind
  readonly symbolId: number
  /** Units the clients' net position moves by. Positive: clients bought. */
  readonly client: bigint
  /** Units the desk's position at a provider moves by. */
  readonly hedge: bigint
  readonly venue?: string
  /** The own book that takes the difference, if there is one. */
  readonly own?: OwnBook
  /** Price of the client's side and of the hedge's side, in JPY x 1e4. */
  readonly clientPx?: bigint
  readonly hedgePx?: bigint
  readonly note?: string
}

export interface SymbolBooks {
  readonly client: bigint
  readonly hedge: ReadonlyMap<string, bigint>
  readonly own: Readonly<Record<OwnBook, bigint>>
}

export class IdentityBrokenError extends Error {
  constructor(symbolId: number, entry: Entry) {
    super(`the books of symbol ${symbolId} do not balance after entry ${entry.id} (${entry.kind})`)
    this.name = 'IdentityBrokenError'
  }
}

interface Mutable {
  client: bigint
  hedge: Map<string, bigint>
  own: Record<OwnBook, bigint>
}

/** The books as they are written down whole: every symbol's books, and how many entries were ever posted. */
export interface BooksKept {
  readonly sequence: number
  readonly symbols: readonly {
    readonly symbolId: number
    readonly client: bigint
    readonly hedge: readonly (readonly [venue: string, size: bigint])[]
    readonly own: Readonly<Record<OwnBook, bigint>>
  }[]
}

export class Books {
  #journal: Entry[] = []
  readonly #symbols = new Map<number, Mutable>()
  #sequence = 0

  /**
   * The entries since the books were last written down whole, oldest first. Nothing in it is ever
   * changed. What the books hold follows from every entry that was ever posted: the entries before
   * these are in the figures, and no longer in memory.
   */
  get journal(): readonly Entry[] {
    return this.#journal
  }

  /** The books as they stand, to be written down whole. */
  snapshot(): BooksKept {
    return {
      sequence: this.#sequence,
      symbols: [...this.#symbols].map(([symbolId, books]) => ({
        symbolId,
        client: books.client,
        hedge: [...books.hedge],
        own: { ...books.own },
      })),
    }
  }

  /** Lets go of the entries in memory: the books were written down whole, and the journal begins anew. */
  beginAnew(): void {
    this.#journal = []
  }

  /** Takes up books that were written down whole. Only books that have no entry yet can. */
  restore(kept: BooksKept): void {
    if (this.#sequence !== 0) throw new Error('books that hold entries cannot be replaced')
    this.#sequence = kept.sequence
    for (const { symbolId, client, hedge, own } of kept.symbols) {
      this.#symbols.set(symbolId, { client, hedge: new Map(hedge), own: { ...own } })
    }
  }

  /** The id the next entry will get. A fill the desk takes on its own book is named by it. */
  nextId(): string {
    return `e${this.#sequence + 1}`
  }

  /**
   * Posts an entry. What the hedge moves and the clients do not is the desk's own, and goes
   * to the own book the entry names.
   * @throws {IdentityBrokenError} if an entry leaves a difference with no book to hold it.
   */
  post(entry: Omit<Entry, 'id'>): Entry {
    const posted: Entry = { ...entry, id: `e${(this.#sequence += 1)}` }
    const books = this.#of(entry.symbolId)
    books.client += entry.client
    if (entry.hedge !== 0n) {
      const venue = entry.venue ?? ''
      books.hedge.set(venue, (books.hedge.get(venue) ?? 0n) + entry.hedge)
    }
    const difference = entry.hedge - entry.client
    if (difference !== 0n) {
      if (!entry.own) throw new IdentityBrokenError(entry.symbolId, posted)
      books.own[entry.own] += difference
    }
    this.#journal.push(posted)
    return posted
  }

  /** The books of one symbol. */
  of(symbolId: number): SymbolBooks {
    return this.#of(symbolId)
  }

  /** The desk's position over all providers. */
  hedgeTotal(symbolId: number): bigint {
    let total = 0n
    for (const size of this.#of(symbolId).hedge.values()) total += size
    return total
  }

  /** The desk's own position: what its hedges cover that no client holds. */
  ownTotal(symbolId: number): bigint {
    const { own } = this.#of(symbolId)
    return own.inventory + own.night + own.takeover + own.error
  }

  /** Whether the identity holds for a symbol, against figures from outside the books. */
  balances(symbolId: number, clientNetOnChain: bigint, hedgeAtProviders: bigint): boolean {
    const books = this.#of(symbolId)
    return (
      books.client === clientNetOnChain &&
      this.hedgeTotal(symbolId) === hedgeAtProviders &&
      this.hedgeTotal(symbolId) - books.client === this.ownTotal(symbolId)
    )
  }

  #of(symbolId: number): Mutable {
    let books = this.#symbols.get(symbolId)
    if (!books) {
      books = {
        client: 0n,
        hedge: new Map(),
        own: { inventory: 0n, night: 0n, takeover: 0n, error: 0n },
      }
      this.#symbols.set(symbolId, books)
    }
    return books
  }
}
