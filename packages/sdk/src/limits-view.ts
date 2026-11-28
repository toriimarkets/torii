import { clockAt, inDaySession, type ClockConfig } from '@desk/params'
import type { Scheduler } from '@desk/runtime'
import type { DeskReader, OnchainSymbol, Terms } from './reader.ts'

/** How soon a read that is behind the change it was told of is made again. */
const BEHIND_AGAIN_MS = 1_000
/** How many reads it makes of a node that stays behind before it hands out what that node has. */
const BEHIND_TRIES = 5

interface Held {
  readonly atMs: number
  readonly terms: ReadonlyMap<bigint, Terms>
  readonly symbols: ReadonlyMap<bigint, OnchainSymbol>
  readonly capital: bigint
}

/**
 * What the limits contract holds for every symbol, kept from one read to the next.
 *
 * A band, a state or a budget changes only with a transaction: the day's roll, an
 * announcement, a tightening, a statement, a person reopening a symbol. So a service that
 * looks at every symbol every few seconds need not ask the chain each time. It keeps what
 * it read, and reads again when it is told that something changed, or when what it holds
 * is older than `maxAgeMs`. One read is one request for all symbols.
 *
 * Two things in a symbol's terms change with time alone: the simulated day, and whether
 * the stock market's day session is on. Those are worked out from the clock at each ask,
 * the way the contract works them out from the time of a block.
 *
 * This is for looking, not for signing. Whatever a service signs or sends, it checks
 * against a read of that moment.
 *
 * The change may be told from an event read at another node. A read of a block before that
 * event is not taken for the change: the view reads again a second later, a few times. A node
 * that is still behind then is believed for a second at a time, and read again after each.
 */
export class LimitsView {
  readonly #reader: DeskReader
  readonly #symbolIds: readonly bigint[]
  readonly #scheduler: Scheduler
  readonly #clock: ClockConfig
  readonly #maxAgeMs: number
  #held: Held | undefined
  #reading: Promise<void> | undefined
  /** Counts what it was told. A read that began before the last telling is not the last word. */
  #told = 0
  /** The block of the latest change it was told of: a read of an older block is not of that change. */
  #atLeast = 0n
  /** Reads that go into the same request as each read of the view: see `alongside`. */
  #alongside: (() => void) | undefined

  constructor(
    reader: DeskReader,
    symbolIds: readonly bigint[],
    scheduler: Scheduler,
    clock: ClockConfig,
    maxAgeMs = 60_000,
  ) {
    this.#reader = reader
    this.#symbolIds = symbolIds
    this.#scheduler = scheduler
    this.#clock = clock
    this.#maxAgeMs = maxAgeMs
  }

  /**
   * Something may have changed onchain: the next ask reads again.
   * @param atLeast The block of the event that said so, if one did.
   */
  changed(atLeast = 0n): void {
    this.#told += 1
    this.#held = undefined
    if (atLeast > this.#atLeast) this.#atLeast = atLeast
  }

  /**
   * How often the view was told of a change. Whoever shows what another service keeps of the
   * contract reads its own copy again when this number has moved.
   */
  get version(): number {
    return this.#told
  }

  /**
   * Has `work` run at the start of each read of the view, before anything of the read is sent. What it
   * asks for at once, through the same reader, goes into the view's own request: a service that wants to
   * read something now and then, and that reads the view about once a minute anyway, pays nothing more
   * for it. `work` decides itself whether this read is one it wants, and must not wait before it asks.
   */
  alongside(work: () => void): void {
    this.#alongside = work
  }

  async #fresh(): Promise<Held> {
    for (;;) {
      const held = this.#held
      if (held && this.#scheduler.now() - held.atMs <= this.#maxAgeMs) return held
      this.#reading ??= this.#read().finally(() => {
        this.#reading = undefined
      })
      await this.#reading
    }
  }

  async #read(): Promise<void> {
    for (let tried = 1; ; tried += 1) {
      const told = this.#told
      const atMs = this.#scheduler.now()
      this.#alongside?.()
      // In the same request as the reads: the number of the block they are of.
      const block = this.#reader.blockOfRead().catch(() => undefined)
      const [capital, ...rest] = await Promise.all([
        this.#reader.capital(),
        ...this.#symbolIds.map((id) => this.#reader.terms(id)),
        ...this.#symbolIds.map((id) => this.#reader.symbol(id)),
      ])
      const at = await block
      // Told of a change while reading: what came back may be from before it. Read again.
      if (told !== this.#told) return
      // Of a block before the change it was told of: the node is behind the one the event came from.
      const behind = this.#atLeast > 0n && (at === undefined || at < this.#atLeast)
      if (behind && tried < BEHIND_TRIES) {
        await this.#scheduler.sleep(BEHIND_AGAIN_MS)
        continue
      }
      const count = this.#symbolIds.length
      this.#held = {
        // Still behind after all the tries: believed for a second, and read again after it.
        atMs: behind ? atMs - this.#maxAgeMs + BEHIND_AGAIN_MS : atMs,
        capital,
        terms: new Map(this.#symbolIds.map((id, index) => [id, rest[index] as Terms])),
        symbols: new Map(
          this.#symbolIds.map((id, index) => [id, rest[count + index] as OnchainSymbol]),
        ),
      }
      return
    }
  }

  /** A symbol's terms as last read, with the day and the session of this moment. */
  async terms(symbolId: bigint): Promise<Terms> {
    const terms = (await this.#fresh()).terms.get(symbolId)
    if (!terms) throw new RangeError(`no symbol has the id ${symbolId}`)
    const now = this.#scheduler.now()
    // Before simulated day 0 opens there is no day to work out. The chain's own word stands.
    if (now < this.#clock.epochMs) return terms
    return {
      ...terms,
      today: BigInt(clockAt(now, this.#clock).day),
      daySession: inDaySession(now, this.#clock),
    }
  }

  /** A symbol's parameters, state and day, as last read. */
  async symbol(symbolId: bigint): Promise<OnchainSymbol> {
    const symbol = (await this.#fresh()).symbols.get(symbolId)
    if (!symbol) throw new RangeError(`no symbol has the id ${symbolId}`)
    return symbol
  }

  /** The capital the budgets are a share of, as last read. */
  async capital(): Promise<bigint> {
    return (await this.#fresh()).capital
  }
}
