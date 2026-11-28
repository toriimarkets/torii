import { INSTRUMENTS, type PositionSide } from '@desk/params'
import { WouldRevertError } from '@desk/sdk'
import type { KernelOptions } from './kernel.ts'

const STOCKS = INSTRUMENTS.filter((instrument) => instrument.kind === 'stock')
const SIDES: readonly PositionSide[] = ['long', 'short']
/** How long the kernel waits for what it promised in a stock before it starts a count there anyway. */
const QUIET_MOST_MS = 15_000
const QUIET_LOOK_MS = 1_000
/** A count that could not be finished is tried again this often. */
const RETRY_MS = 5_000
/**
 * The most positions whose count goes into one transaction with other sides'. A side by itself
 * holds 700 at most, and one count of those takes 11.4 million gas of the 16.8 million a
 * transaction may use.
 */
const MOST_AT_ONCE = 600

interface Side {
  readonly symbolId: number
  readonly side: PositionSide
}

const keyOf = ({ symbolId, side }: Side): string => `${symbolId}:${side}`

/**
 * What the counter must know of the fills the kernel has promised or signed: whether a fill
 * that opens in one of these stocks is reserved, or signed and not on the chain yet.
 */
export type OpeningsOnTheWay = (stocks: readonly number[]) => Promise<boolean>

/**
 * Has the sides of the stocks counted, with the risk signer's key.
 *
 * The settlement contract counts a stock's side position by position. When the scenario
 * prices of a side have become worse, by the day's roll, an announcement, a step of the
 * price, or a lower rate of the currency pair, the contract takes no opening on that side
 * until every position of it is counted again. The kernel is who makes those things happen,
 * so it is the kernel that sends the count right behind them.
 *
 * Two things follow for what the kernel signs. A fill that opens and reaches the chain
 * between the start of a count and its end does not settle, and its hedge is done by then.
 * So before the kernel sends anything that can start a count in a stock, it promises nothing
 * new there and waits until what it promised has landed or lapsed. And while a count is
 * going on it promises nothing either: `closedFor` says so to the checks of an order.
 *
 * Which sides are due it sees in what it keeps of the limits contract, which is read again
 * after each of its own transactions anyway: the number of the count that each side has to
 * carry. A side on which nobody holds anything has nothing to count, and costs nothing. A
 * side that was counted is looked at once, to see that the contract has it complete.
 *
 * The counter keeps nothing through a restart. A kernel that starts looks at every side
 * once, counts what is due, and promises nothing in a stock before it has.
 */
export class SideCounter {
  readonly #o: KernelOptions
  readonly #onTheWay: OpeningsOnTheWay
  /** Stocks in which the kernel promises nothing that opens: a count is about to start, is going on, or was never looked at. */
  readonly #closed = new Set<number>(STOCKS.map((stock) => stock.id))
  /** Of those, the stocks in which a count may have started: there the kernel signs nothing that opens either. */
  readonly #started = new Set<number>(STOCKS.map((stock) => stock.id))
  /** For each side, the number of the count the contract was last seen to have it complete in. */
  readonly #complete = new Map<string, bigint>()
  /** Whether the next look asks the contract itself about every side: at the start, and once with every day. */
  #whole = true
  #counting = false
  /** A kernel that starts has every side to look at. */
  #again = true
  #retryAtMs = 0

  constructor(options: KernelOptions, onTheWay: OpeningsOnTheWay) {
    this.#o = options
    this.#onTheWay = onTheWay
    // A count that somebody else started, such as the admin's new band for a symbol, is heard from the chain.
    options.watch.on((events) => {
      const started = events.some(
        (event) =>
          event.contract === 'limits' &&
          (event.eventName === 'CountStarted' || event.eventName === 'ReferenceSet'),
      )
      if (started) this.due()
    })
    // A block the watch went past without its events may have started one.
    options.watch.onPassed(() => {
      this.due()
    })
  }

  /** Whether the kernel promises no opening in a stock right now. */
  closedFor(symbolId: number): boolean {
    return this.#closed.has(symbolId)
  }

  /**
   * Whether a count may have started in a stock. What the kernel promised before it closed
   * the stock it still signs until then: the hedge of such a fill may be done.
   */
  startedFor(symbolId: number): boolean {
    return this.#started.has(symbolId)
  }

  /** Something may have started a count: the next look counts what is due. */
  due(): void {
    this.#again = true
  }

  /** The next look asks the contract itself about every side, whatever the kernel keeps. Once with every day. */
  lookAtAll(): void {
    this.#whole = true
    this.#again = true
  }

  /** Whether a look at the sides is due: something said so, or the last count did not finish. */
  get pending(): boolean {
    return this.#again && this.#o.scheduler.now() >= this.#retryAtMs
  }

  /**
   * Before a transaction that can start a count in these symbols: promises nothing new in the
   * stocks among them, and waits until what was promised there has reached the chain or
   * lapsed. A new rate of the currency pair is a count of every stock.
   */
  async quiet(symbolIds: readonly number[]): Promise<void> {
    const { scheduler, logger } = this.#o
    const all = symbolIds.some((id) => !STOCKS.some((stock) => stock.id === id))
    const stocks = STOCKS.map((stock) => stock.id).filter((id) => all || symbolIds.includes(id))
    for (const id of stocks) this.#closed.add(id)
    this.#again = true
    const since = scheduler.now()
    while (await this.#onTheWay(stocks)) {
      if (scheduler.now() - since >= QUIET_MOST_MS) {
        logger.warn('a count starts while a fill that opens is still on its way', { stocks })
        break
      }
      await scheduler.sleep(QUIET_LOOK_MS)
    }
    for (const id of stocks) this.#started.add(id)
  }

  /**
   * Has counted every side that is due, and opens the stocks whose two sides are complete.
   * For each side that holds something and is due: one transaction. Then one request to see
   * that the contract has those sides complete.
   */
  async count(): Promise<void> {
    if (this.#counting) return
    this.#counting = true
    this.#again = false
    try {
      const due = this.#whole ? await this.#incomplete(this.#all()) : await this.#moved()
      this.#whole = false
      if (due.length > 0) await this.#send(due)
      const left = due.length > 0 ? await this.#incomplete(due) : []
      const open = new Set(STOCKS.map((stock) => stock.id))
      for (const { symbolId } of left) open.delete(symbolId)
      for (const id of open) {
        this.#closed.delete(id)
        this.#started.delete(id)
      }
      if (left.length > 0) {
        this.#o.logger.error('a count is not complete', { sides: left.map(keyOf) })
        this.#again = true
        this.#whole = true
        this.#retryAtMs = this.#o.scheduler.now() + RETRY_MS
      }
    } finally {
      this.#counting = false
    }
  }

  #all(): Side[] {
    return STOCKS.flatMap((stock) => SIDES.map((side) => ({ symbolId: stock.id, side })))
  }

  /** The number of the count each side has to carry, by what the kernel keeps of the limits contract. */
  async #numbers(): Promise<Map<string, bigint>> {
    const numbers = new Map<string, bigint>()
    await Promise.all(
      STOCKS.map(async (stock) => {
        const terms = await this.#o.limits.terms(BigInt(stock.id))
        numbers.set(keyOf({ symbolId: stock.id, side: 'long' }), terms.sinceLong)
        numbers.set(keyOf({ symbolId: stock.id, side: 'short' }), terms.sinceShort)
      }),
    )
    return numbers
  }

  /**
   * The sides that have to carry a newer count than the one the contract was last seen to have
   * them complete in, and that hold something to count: a client's position, or the desk's
   * takeover book. A side that holds nothing is complete as it stands.
   */
  async #moved(): Promise<Side[]> {
    const { reader, positions } = this.#o
    const numbers = await this.#numbers()
    const moved = this.#all().filter(
      (side) => numbers.get(keyOf(side)) !== this.#complete.get(keyOf(side)),
    )
    if (moved.length === 0) return []
    const chain = reader.once()
    const [open, books] = await Promise.all([
      // Every position opens with the kernel's signature, and the kernel marks it then: none is missing here.
      positions.open(chain),
      Promise.all(
        moved.map(({ symbolId, side }) =>
          positions.takeoverBook(chain, BigInt(symbolId), side === 'long'),
        ),
      ),
    ])
    return moved.filter(({ symbolId, side }, index) => {
      const held =
        (books[index]?.size ?? 0n) !== 0n ||
        open.some(
          ({ symbolId: id, position }) =>
            Number(id) === symbolId && position.size > 0n === (side === 'long'),
        )
      // Nothing to count: the contract has such a side complete by itself.
      if (!held)
        this.#complete.set(keyOf({ symbolId, side }), numbers.get(keyOf({ symbolId, side })) ?? 0n)
      return held
    })
  }

  /** Of these sides, the ones the contract does not have complete. What it has complete is written down. */
  async #incomplete(sides: readonly Side[]): Promise<Side[]> {
    const chain = this.#o.reader.once()
    const [numbers, seen] = await Promise.all([
      this.#numbers(),
      Promise.all(
        sides.map(async (side) => ({
          side,
          complete: (await chain.side(BigInt(side.symbolId), side.side === 'long')).complete,
        })),
      ),
    ])
    for (const { side, complete } of seen) {
      if (complete) this.#complete.set(keyOf(side), numbers.get(keyOf(side)) ?? 0n)
    }
    return seen.filter((one) => !one.complete).map((one) => one.side)
  }

  /**
   * Sends the count of these sides: all of them in one transaction, or in as few as the gas one
   * transaction may use allows.
   */
  async #send(due: readonly Side[]): Promise<void> {
    const { reader, positions, sender, calls, logger } = this.#o
    const open = await positions.open(reader.once())
    const sides = due.map(({ symbolId, side }) => ({
      symbolId: BigInt(symbolId),
      isLong: side === 'long',
      accounts: open
        .filter(
          ({ symbolId: id, position }) =>
            Number(id) === symbolId && position.size > 0n === (side === 'long'),
        )
        .map(({ account }) => account),
    }))
    let batch: typeof sides = []
    const batches = [batch]
    for (const side of sides) {
      const held = batch.reduce((sum, one) => sum + one.accounts.length, 0)
      if (batch.length > 0 && held + side.accounts.length > MOST_AT_ONCE) {
        batch = []
        batches.push(batch)
      }
      batch.push(side)
    }
    for (const some of batches) {
      const [only] = some
      if (!only) continue
      const request =
        some.length === 1
          ? calls.recount(only.symbolId, only.isLong, only.accounts)
          : calls.recountSides(some)
      try {
        const outcome = await sender.sendAndWait(request)
        // Every position of a counted side carries new figures, and so does what the desk took over on it:
        // what the kernel keeps of them is read again.
        for (const one of some) positions.noteSymbol(one.symbolId)
        logger.info('sides counted', {
          sides: some.map((one) => `${one.symbolId}:${one.isLong ? 'long' : 'short'}`),
          positions: some.reduce((sum, one) => sum + one.accounts.length, 0),
          gasUsed: outcome.gasUsed,
          status: outcome.status,
        })
      } catch (error) {
        if (!(error instanceof WouldRevertError)) throw error
        logger.error('a count was refused', { error: error.message })
      }
    }
  }
}
