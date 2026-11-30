import {
  clockAt,
  divCeil,
  INSTRUMENTS,
  overnightInterestUsd,
  type OvernightRates,
  type Px,
} from '@desk/params'
import { settledWithin } from '@desk/runtime'
import { hashInterest, type InterestItem } from '@desk/sdk'
import type { Hex } from 'viem'
import type { Books } from './books.ts'
import type { EngineOptions } from './engine.ts'

const FX_SYMBOL = 1
/**
 * How long the charge of a night waits for the chain's events to be read up to now, whether the reading fails or is only
 * slow. Then it goes on from every position that stands, read again, with those the risk kernel says stand.
 */
const EVENTS_WAITED_MS = 30_000
const BY_ID = new Map(INSTRUMENTS.map((instrument) => [BigInt(instrument.id), instrument]))
/** One transaction carries the interest of this many positions. */
/**
 * What a client's short share is charged a year for borrowing, in basis points, rounded up: the
 * cost of what the desk has borrowed at its providers, spread over the shares the clients are
 * short or over the shares borrowed, whichever are more.
 * @param hedges The desk's position at each provider, with what that provider charges a year for lending.
 */
export function borrowBpsOf(
  hedges: readonly { readonly size: bigint; readonly feeBps: bigint }[],
  clientShort: bigint,
): bigint {
  let cost = 0n
  let borrowed = 0n
  for (const { size, feeBps } of hedges) {
    if (size >= 0n) continue
    cost += -size * feeBps
    borrowed -= size
  }
  const over = borrowed > clientShort ? borrowed : clientShort
  return over === 0n ? 0n : divCeil(cost, over)
}

const BATCH = 40
/** How many of the latest charges the engine keeps in memory. */
const MOST_CHARGES_KEPT = 5_000
/** A day that was refused is tried again after this long. */
const RETRY_MS = 30_000
/** A day whose bands are not set yet is looked at again after this long. */
const WAIT_MS = 2_000

const abs = (value: bigint): bigint => (value < 0n ? -value : value)

/** One position's interest for one night, as it was charged. Positive: the client paid. */
export interface InterestCharge {
  readonly day: number
  readonly account: string
  readonly symbolId: number
  readonly amount: bigint
}

/**
 * Overnight interest.
 *
 * A position that is carried into a new simulated day is charged once for the night, in
 * collateral, on its notional at the close: a long pays the yen benchmark rate plus the
 * desk's markup, a short receives the rate less the markup and less what borrowing the
 * stock costs the desk, and pays if that is negative. There is no overnight risk fee.
 *
 * The engine computes the amounts and signs the batch. The risk kernel computes them again
 * from its own prices before it signs, and the contract takes no charge above its own
 * bound. A position opened and closed inside one day pays nothing.
 */
export class Financing {
  readonly #o: EngineOptions
  readonly #books: Books
  readonly #rates: Pick<OvernightRates, 'benchmarkBps' | 'markupBps'>
  /** The latest charges, for whoever looks: a night charges every open position, and the chain keeps them all. */
  readonly #charges: InterestCharge[] = []
  readonly #charged: ((item: InterestItem, txHash: Hex) => void) | undefined
  /** The last day whose interest is in. */
  #day = -1
  /**
   * When this engine last noted the positions the risk kernel says stand, by its clock. Never, until it first asks: the
   * blocks a watch went past are kept in no store, so an engine that starts again knows nothing of those it went past
   * before, and asks at its first charge.
   */
  #learnedAtMs = Number.NEGATIVE_INFINITY
  #busy = false
  #retryAtMs = 0

  /** @param charged Told of each charge once the chain has taken it, with the transaction. */
  constructor(
    options: EngineOptions,
    books: Books,
    rates: Pick<OvernightRates, 'benchmarkBps' | 'markupBps'>,
    charged?: (item: InterestItem, txHash: Hex) => void,
  ) {
    this.#o = options
    this.#books = books
    this.#rates = rates
    this.#charged = charged
  }

  /** Every charge this engine has had settled, oldest first. */
  get charges(): readonly InterestCharge[] {
    return this.#charges
  }

  /** Looks whether a new day has started, and charges the night before it once its bands are set. */
  tick(): void {
    const { scheduler, clock, logger } = this.#o
    const now = scheduler.now()
    if (this.#busy || now < clock.epochMs || now < this.#retryAtMs) return
    const today = clockAt(now, clock).day
    if (today <= this.#day) return
    this.#busy = true
    scheduler.spawn(async () => {
      try {
        const outcome = await this.#charge(today)
        if (outcome === 'done') this.#day = today
        else this.#retryAtMs = scheduler.now() + (outcome === 'wait' ? WAIT_MS : RETRY_MS)
      } catch (error) {
        logger.error('overnight interest was not charged', {
          day: today,
          error: error instanceof Error ? error.message : String(error),
        })
        this.#retryAtMs = scheduler.now() + RETRY_MS
      } finally {
        this.#busy = false
      }
    })
  }

  /**
   * What borrowing a stock costs the desk a year for the shares its clients are short, spread
   * over those shares, in basis points, rounded up. The desk passes its cost on and no more:
   * where a client's short is covered by another client's long, nothing is borrowed and
   * nothing is charged for it.
   *
   * And it passes on no more than the clients' shorts cost. The desk can have borrowed more
   * shares than its clients are short: a takeover book, or a short of its own. Those shares are
   * the desk's to pay for. So what was borrowed is spread over the shares that were borrowed,
   * if they are more than the clients' shorts: a client then pays the price of borrowing a
   * share, which is never above the dearest provider's, and that is the most the risk kernel
   * signs.
   * @param clientShort The shares all clients together are short in the stock.
   */
  #borrowBps(symbolId: number, clientShort: bigint): bigint {
    if (clientShort === 0n) return 0n
    return borrowBpsOf(
      [...this.#books.of(symbolId).hedge].map(([venue, size]) => ({
        size,
        feeBps: this.#o.venue.borrowFeeBps(venue),
      })),
      clientShort,
    )
  }

  /**
   * @returns `done` when the night is charged for, or there was nothing to charge. `wait`
   * while the bands of the day are not set or something the charge needs is not there.
   * `refused` when the risk kernel or the contract said no.
   */
  async #charge(today: number): Promise<'done' | 'wait' | 'refused'> {
    const { reader, positions, view, risk, relay, calls, domains, deskKey, logger, scheduler } =
      this.#o
    // Nothing was carried into the first day.
    if (today === 0) return 'done'
    // The risk kernel signs for a day whose bands it has set.
    if ((await reader.terms(BigInt(FX_SYMBOL))).bandDay !== BigInt(today)) return 'wait'
    if (!risk.alive() || !relay.alive()) return 'wait'
    const fxPx = view.mark(FX_SYMBOL).px
    if (fxPx === null) return 'wait'

    // The whole book as the chain has it at this moment: the events are read up to now first, for half a minute at the
    // most, whether the reading fails or is only slow. Then every position that stands is read again: a night is
    // charged on its day, whatever the node of the events does.
    const looked = await settledWithin(scheduler, positions.sync(), EVENTS_WAITED_MS)
    if (looked.outcome !== 'done') {
      logger.warn(
        "the night's interest is charged without the latest events: from every position that stands, read again now",
        { day: today, looked: looked.outcome },
      )
      positions.everythingChanged()
    }
    // The engine's index hears of a position from the chain's events alone. A fill in a block whose events it went past,
    // or has not read, may have opened one that it holds as closed or never heard of. The kernel signed that fill and
    // says which positions stand: it is asked without the latest events, after a block gone past, and at the first
    // charge of an engine that started, which may have gone past one before. A night that is not charged is not charged
    // later.
    const lastPassed = positions.passed.at(-1)?.atMs
    if (
      looked.outcome !== 'done' ||
      this.#learnedAtMs === Number.NEGATIVE_INFINITY ||
      (lastPassed !== undefined && lastPassed >= this.#learnedAtMs)
    ) {
      const askedAtMs = scheduler.now()
      let keys: readonly string[]
      try {
        keys = await risk.standing()
      } catch (error) {
        logger.warn(
          "the risk kernel could not say which positions stand: the night's interest waits",
          {
            day: today,
            error: error instanceof Error ? error.message : String(error),
          },
        )
        return 'wait'
      }
      const learned = positions.learn(keys)
      this.#learnedAtMs = askedAtMs
      if (learned > 0) {
        logger.warn('positions that no event told the engine of, learned from the risk kernel', {
          day: today,
          learned,
        })
      }
    }
    const open = await positions.open(reader)
    const clientShort = new Map<bigint, bigint>()
    for (const { symbolId, position } of open) {
      if (position.size < 0n) {
        clientShort.set(symbolId, (clientShort.get(symbolId) ?? 0n) - position.size)
      }
    }
    const items: InterestItem[] = []
    for (const { account, symbolId, position } of open) {
      const instrument = BY_ID.get(symbolId)
      // Opened today, or charged already: the contract would skip it too.
      if (!instrument || position.interestDay >= today) continue
      const isStock = instrument.kind === 'stock'
      const markPx: Px | null =
        (isStock ? view.officialClose(instrument.id, today - 1) : null) ??
        view.mark(instrument.id).px
      if (markPx === null) {
        logger.warn('no price to charge interest at', { symbolId: instrument.id })
        continue
      }
      const side = position.size > 0n ? 'long' : 'short'
      const computed = overnightInterestUsd(
        side,
        abs(position.size),
        markPx,
        instrument.kind === 'fx' ? markPx : fxPx,
        {
          ...this.#rates,
          borrowBps:
            isStock && side === 'short'
              ? this.#borrowBps(instrument.id, clientShort.get(symbolId) ?? 0n)
              : 0n,
        },
      )
      // The contract refuses a batch with one item above its bound.
      const { maxInterestBps } = await reader.terms(symbolId)
      const bound = (position.notional * maxInterestBps) / 10_000n
      const amount = computed > bound ? bound : computed < -bound ? -bound : computed
      if (amount !== 0n) items.push({ account, symbolId, amount })
    }

    for (let from = 0; from < items.length; from += BATCH) {
      const batch = items.slice(from, from + BATCH)
      const day = BigInt(today)
      const deskSig = await deskKey.sign({ hash: hashInterest(domains.settlement, day, batch) })
      const signed = await risk.cosignInterest({ day, items: batch, deskSig })
      if (!signed.ok) {
        logger.warn('the risk kernel did not sign the interest of the day', {
          day: today,
          why: signed.detail,
        })
        return 'refused'
      }
      const sent = await relay.submit(calls.chargeInterest(day, batch, deskSig, signed.riskSig))
      if ((await sent.wait()).status !== 'success') return 'refused'
      for (const item of batch) {
        this.#charges.push({
          day: today,
          account: item.account,
          symbolId: Number(item.symbolId),
          amount: item.amount,
        })
        this.#charged?.(item, sent.hash)
      }
      // The latest are enough for a look: a charge is in the client's history and onchain.
      if (this.#charges.length > MOST_CHARGES_KEPT) {
        this.#charges.splice(0, this.#charges.length - MOST_CHARGES_KEPT)
      }
    }
    logger.info('overnight interest charged', {
      day: today,
      positions: items.length,
      net: items.reduce((sum, item) => sum + item.amount, 0n),
    })
    return 'done'
  }
}
