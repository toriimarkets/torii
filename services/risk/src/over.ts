import {
  budgetCutUnits,
  DEFAULT_SIM_DAY_SECONDS,
  deploymentParams,
  divCeil,
  INSTRUMENTS,
  maxOf,
  minOf,
  onchainSymbols,
  overBps,
  PRE_CLOSE_SECONDS,
  sideUsageByRateUsd,
  sideWeight,
  type Instrument,
  type PositionSide,
  type Px,
} from '@desk/params'
import type { Slot, Store } from '@desk/runtime'
import {
  WouldRevertError,
  type DeskReader,
  type OnchainPosition,
  type OpenPosition,
  type TakeoverBook,
  type Terms,
} from '@desk/sdk'
import type { Address } from 'viem'
import { rateCountOf } from './book.ts'
import type { DayKeeper } from './day.ts'
import { hedgeLot, type OverdueAction } from './forced.ts'
import type { KernelOptions } from './kernel.ts'
import type { ForcedExecutor } from './types.ts'

const BPS = 10_000n
const FX_SYMBOL = 1
const SIDES: readonly PositionSide[] = ['long', 'short']
const ALL_SIDES = INSTRUMENTS.flatMap((instrument) => SIDES.map((side) => ({ instrument, side })))
const BY_ID = new Map(INSTRUMENTS.map((instrument) => [instrument.id, instrument]))
/** Each symbol's share of the capital, as the deployment lists it. */
const SHARE_BPS = new Map(onchainSymbols().map((symbol) => [symbol.id, symbol.budgetBps]))
/** The share of the capital each side of a stock may use in the disaster scenario: its second cap. No key changes it. */
const SECOND_CAP_BPS = deploymentParams().secondCapBps

/**
 * Whether the capital the chain shows is one the kernel stands behind, and the figure it stands behind
 * at this moment: the budget book's word.
 */
export interface CapitalStanding {
  capitalBehind(onchain: bigint): Promise<{ readonly stands: boolean; readonly own: bigint }>
}

/** The two caps of a side, or what a side uses of each. The second is a stock's only. */
interface Caps {
  readonly first: bigint
  readonly second: bigint
}

/** By how much a side stands over its caps, and which of the two it stands over. */
interface Standing {
  readonly bps: bigint
  readonly first: boolean
  readonly second: boolean
}

/**
 * The budgets a symbol's sides are held to. Where the chain's are ones the kernel stands behind they are
 * the chain's; where a statement or one key lowered the capital or the symbol's share, they are the
 * kernel's own: its figure of the capital, and the symbol's share as the deployment lists it or the
 * timelock raised it.
 */
interface HeldBudgets {
  readonly stands: boolean
  readonly own: Caps
}

/**
 * The share by which the desk reduces each position of a side for the budget, and against which of the two
 * caps: the contract's, or no more than the kernel's own figures ask.
 */
interface Share {
  readonly giveUpBps: bigint
  readonly first: boolean
  readonly second: boolean
}
/** The kernel looks at the sides that stand over this often. */
const LOOK_EVERY_MS = 5_000
/** After the contract refused to hold a side against its caps, it is asked again this much later. */
const ASK_AGAIN_MS = 30_000
/** A side that is being counted is held against its caps again this much later. */
const COUNTING_MS = 10_000
/** After a run of reductions that took nothing off a side, the next run waits this long. */
const NO_PROGRESS_MS = 30_000

type OnchainSide = Awaited<ReturnType<DeskReader['side']>>

const abs = (value: bigint): bigint => (value < 0n ? -value : value)
const keyOf = (symbolId: number, side: PositionSide): string => `${symbolId}:${side}`
const sideOf = (position: OnchainPosition): PositionSide => (position.size > 0n ? 'long' : 'short')

/** What a position was counted for when its side was found over: against each of the two caps. */
interface Counted {
  readonly first: bigint
  readonly second: bigint
}

/** A side that the contracts hold over a cap, as the kernel wrote it down when it found it so. */
interface KeptSide {
  /** The count the share was written in: the one a stock's side counts from, or the count of the symbol. */
  readonly number: bigint
  /** The share by which the side stood over, in basis points of what it used. */
  readonly giveUpBps: bigint
  /** Which of the two caps it stood over. */
  readonly first: boolean
  readonly second: boolean
  /** From when the desk reduces. Before that the side's clients can bring it back themselves. */
  readonly startsAtMs: number
  readonly counted: Readonly<Record<string, Counted>>
  /**
   * By how much the side stood over by the kernel's own figures, the most it was found to in this count.
   * Where the chain's budget is not one the kernel stands behind, the desk reduces by this and no more
   * than the contract's share. Missing where a kernel that kept none wrote the side down.
   */
  readonly own?: Standing
}

/** What a position on a side that stands over has to give up, as the kernel shows it. */
export interface BudgetCut {
  readonly account: Address
  /** Units the desk will take off the position, in a lot that can be hedged right now. */
  readonly units: bigint
  /** For a stock: the margin that, added before the desk reduces, leaves the position whole. Null for the others. */
  readonly margin: bigint | null
}

/** A side that stands over its budget, as the kernel shows it. */
export interface OverSide {
  readonly symbolId: number
  readonly side: PositionSide
  /**
   * The share each of its positions gives up, in basis points of what it was counted for: the one by
   * which the side stood over when it was counted, or, where the budget onchain is not one the kernel
   * stands behind, the one the kernel's own figures ask. Nothing where those ask none.
   */
  readonly giveUpBps: bigint
  /** When the desk starts to reduce. Before that the side's clients can bring it back themselves. */
  readonly reducesAtMs: number
  /** The count's close is not one this kernel named: it reduces nobody for it. */
  readonly foreignClose: boolean
  /**
   * The budget the side is held to onchain is not one the kernel stands behind: the capital the chain
   * shows is clearly under what the kernel's own sources give at this moment, or the symbol's share of it
   * under its parameter. A statement or one key lowered it, or the kernel did and its own figure has risen
   * since. The kernel reduces the side's positions only as far as its own figures ask, and the cuts are
   * those: none while the side stands inside the budgets of the kernel's own figures.
   */
  readonly foreignBudget: boolean
  readonly cuts: readonly BudgetCut[]
}

/** How a side stands against two caps, from what it uses of each. Only a stock has a second. */
function standingOf(stock: boolean, caps: Caps, uses: Caps): Standing {
  const first = overBps(uses.first, caps.first)
  const second = stock ? overBps(uses.second, caps.second) : 0n
  return { bps: first > second ? first : second, first: first > 0n, second: second > 0n }
}

/** What a side uses of its two caps, as the chain counts it. */
const usesOf = (side: OnchainSide, used: bigint): Caps => ({
  first: used,
  second: side.secondTotal + side.lockedSecond,
})

/** How a side stands against its two caps as the chain holds them. */
function standing(instrument: Instrument, terms: Terms, side: OnchainSide, used: bigint): Standing {
  return standingOf(
    instrument.kind === 'stock',
    { first: terms.budget, second: terms.secondBudget },
    usesOf(side, used),
  )
}

/** The higher of two standings against the same caps: a share within one count only rises. */
function higher(kept: Standing | undefined, now: Standing): Standing {
  if (!kept) return now
  return {
    bps: maxOf(kept.bps, now.bps),
    first: kept.first || now.first,
    second: kept.second || now.second,
  }
}

/** The number of the count a side's share belongs to. */
const countOf = (instrument: Instrument, terms: Terms, side: OnchainSide): bigint =>
  instrument.kind === 'stock' ? BigInt(side.since) : terms.countNumber

/** What a position is counted for now: a stock's use of the two caps, the size of the others. */
const countedNow = (instrument: Instrument, position: OnchainPosition): Counted =>
  instrument.kind === 'stock'
    ? { first: position.usage, second: position.secondUsage }
    : { first: abs(position.size), second: 0n }

/** What is still owed of a figure that was `counted` and is `now`, at a share: nothing if that much was given up. */
function owed(counted: bigint, now: bigint, giveUpBps: bigint): bigint {
  const left = divCeil(counted * giveUpBps, BPS) - (counted - now)
  return left > 0n ? left : 0n
}

/**
 * Brings a side that stands over its budget back inside it.
 *
 * The contracts count each side of a symbol against the scenario it will meet. A count
 * against a worse scenario can find a side over a cap that it was inside of before, and so
 * can a fall of the capital. No fill takes such a side further. The contracts then let each
 * of its positions be reduced once, by the share by which the side is over, at a price near
 * the close the count was made from, with both keys and a real hedge close, and no fee.
 *
 * The kernel decides when and whom. Whenever the limits contract has changed it holds every
 * side against its caps: one request. For a side that stands over it has the contract write
 * the share down, and writes down itself what each position was counted for at that moment.
 * A position's owner may give its share up without the desk: with margin, which lowers what
 * a stock position uses one for one, or by reducing. That is taken off what the position
 * owes, and the desk reduces for the rest: the position that owes most first, one after
 * another, until the side is inside.
 *
 * A side that the first announcement before the close leaves over is given a while first:
 * its clients see what they owe and when the desk will reduce. At every other time the
 * reductions follow at once: a count by day comes from a price that is moving against the
 * side.
 *
 * Two things stop it. While the desk's own takeover book on the side holds anything, no
 * client is reduced: the desk closes its own book first. And where the close the count was
 * made from is not one this kernel named, nobody is reduced: whoever held the risk signer's
 * key could name a false close, and clients must not be reduced for that.
 *
 * One thing holds it to its own figures. Where the capital onchain, or the symbol's share of
 * it, is lower than the kernel stands behind, because a statement or one key lowered it, the
 * desk reduces as far as the kernel's own figures ask and no further: by the share by which
 * the side stands over the budgets of those figures, never more than the contract's share,
 * and not once the side is inside them. So such a key has nobody reduced beyond what the
 * kernel's figures ask, and does not keep the desk from reducing what they ask after a loss
 * that is real.
 *
 * What it writes down outlives it. A kernel that starts again gives nobody more time than
 * was promised, and takes from nobody what was given up already.
 */
export class BudgetReducer {
  readonly #o: KernelOptions
  readonly #day: DayKeeper
  readonly #slot: Slot<Readonly<Record<string, KeptSide>>>
  readonly #over = new Map<string, KeptSide>()
  /** The sides whose reductions are running. */
  readonly #working = new Set<string>()
  /** Since when a side has held a position that the desk could reduce for the budget, and has not. */
  readonly #dueSince = new Map<string, number>()
  /** The sides on which the last look found somebody to reduce. */
  readonly #reducible = new Set<string>()
  /** Before when the reductions of a side are not tried again: its last run took nothing off it. */
  readonly #restUntil = new Map<string, number>()
  #shown: OverSide[] = []
  #executor: ForcedExecutor | undefined
  #running = false
  #busy = false
  /** Every side is held against its caps when the limits contract has changed, and when something says so. */
  #heldVersion = -1
  #again = true
  #notBeforeMs = 0
  /** Has the kernel drop the fills the chain has taken in, so that their positions are read as they now are. */
  readonly #settle: () => Promise<void>
  readonly #capital: CapitalStanding

  constructor(
    options: KernelOptions,
    day: DayKeeper,
    store: Store,
    settle: () => Promise<void>,
    capital: CapitalStanding,
  ) {
    this.#o = options
    this.#day = day
    this.#settle = settle
    this.#capital = capital
    this.#slot = store.slot<Readonly<Record<string, KeptSide>>>('over')
    for (const [key, kept] of Object.entries(this.#slot.read() ?? {})) this.#over.set(key, kept)
  }

  /** Who carries the decisions out. Until there is one, the kernel only watches. */
  setExecutor(executor: ForcedExecutor): void {
    this.#executor = executor
  }

  start(): void {
    if (this.#running) return
    this.#running = true
    this.#again = true
    this.#tick()
  }

  stop(): void {
    this.#running = false
  }

  /** Something may have taken a side over a cap: the next look holds every side against its caps. */
  due(): void {
    this.#again = true
  }

  #tick(): void {
    if (!this.#running) return
    const { scheduler, logger } = this.#o
    scheduler.setTimeout(() => {
      this.#tick()
    }, LOOK_EVERY_MS)
    if (this.#busy) return
    this.#busy = true
    scheduler.spawn(async () => {
      try {
        await this.look()
      } catch (error) {
        // The node could not be asked, or the engine not reached. The next look tries again.
        this.#again = true
        logger.warn('the sides could not be held against their budgets', {
          error: error instanceof Error ? error.message : String(error),
        })
      } finally {
        this.#busy = false
      }
    })
  }

  /** The sides that stand over a cap, with what each of their positions still owes. As of the last look. */
  over(): readonly OverSide[] {
    return this.#shown
  }

  /**
   * Whether the desk reduces a position for the budget now: its side stands over, the time its
   * clients had is over, and the position still owes units, as of the last look.
   */
  reducing(account: Address, symbolId: number, isLong: boolean): boolean {
    const side = this.#shown.find(
      (one) => one.symbolId === symbolId && one.side === (isLong ? 'long' : 'short'),
    )
    if (!side || side.foreignClose) return false
    if (this.#o.scheduler.now() < side.reducesAtMs) return false
    return side.cuts.some(
      (cut) => cut.units > 0n && cut.account.toLowerCase() === account.toLowerCase(),
    )
  }

  /**
   * The sides on which a position could have been reduced for a whole pre-close window and still
   * is not. Empty while the desk does what the kernel decides.
   */
  overdue(): OverdueAction[] {
    const { scheduler, clock } = this.#o
    const longMs = (PRE_CLOSE_SECONDS * clock.daySeconds * 1_000) / DEFAULT_SIM_DAY_SECONDS
    const now = scheduler.now()
    return [...this.#dueSince]
      .filter(([, sinceMs]) => now - sinceMs >= longMs)
      .map(([key, sinceMs]) => ({
        kind: 'reduce for the budget' as const,
        symbolId: Number(key.split(':')[0]),
        sinceMs,
      }))
  }

  /**
   * Whether the budget a symbol's sides are held to onchain is one the kernel stands behind, and the
   * budgets of its own figures: its share of the capital is the deployment's, and the capital is one the
   * kernel's own sources bear out at this moment, asked anew each time. Its own figures are the capital it
   * stands behind and the symbol's share as the deployment lists it, or as the timelock raised it. One
   * key's statement or tightening that lowered either has the desk reduce no further than those figures
   * ask, and the operator is told.
   */
  async #budgets(instrument: Instrument): Promise<HeldBudgets> {
    const { limits } = this.#o
    const [capital, symbol] = await Promise.all([
      limits.capital(),
      limits.symbol(BigInt(instrument.id)),
    ])
    const share = BigInt(symbol.config.budgetBps)
    const listed = SHARE_BPS.get(instrument.id) ?? 0n
    const behind = await this.#capital.capitalBehind(capital)
    const bps = maxOf(share, listed)
    return {
      stands: behind.stands && share >= listed,
      own: { first: (behind.own * bps) / BPS, second: (behind.own * SECOND_CAP_BPS) / BPS },
    }
  }

  /**
   * The share by which the desk reduces the positions of a side for the budget now, and against which of
   * its two caps, or null where it reduces nobody. Where the budget onchain is one the kernel stands
   * behind, that is the contract's share. Where it is not, it is the share by which the side stands over
   * the budgets of the kernel's own figures, the most found in this count and never more than the
   * contract's, and nothing once the side stands inside those budgets.
   *
   * @param uses What the side uses of its two caps now: as the chain counts it where the caller read it,
   * and else from what the kernel keeps of its positions.
   * @param budgets The symbol's budgets as `#budgets` gives them, where the caller has them already.
   */
  async #shareOf(
    key: string,
    instrument: Instrument,
    kept: KeptSide,
    uses: Caps,
    budgets?: HeldBudgets,
  ): Promise<Share | null> {
    budgets ??= await this.#budgets(instrument)
    if (budgets.stands) {
      return { giveUpBps: kept.giveUpBps, first: kept.first, second: kept.second }
    }
    const now = standingOf(instrument.kind === 'stock', budgets.own, uses)
    if (now.bps === 0n) return null
    const own = higher(kept.own, now)
    if (
      own.bps !== kept.own?.bps ||
      own.first !== kept.own.first ||
      own.second !== kept.own.second
    ) {
      // Written down at once: a kernel that starts again reduces by what this one found, not by less.
      this.#over.set(key, { ...kept, own })
      this.#keep()
    }
    return { giveUpBps: minOf(own.bps, kept.giveUpBps), first: own.first, second: own.second }
  }

  /**
   * What a side of a symbol uses of its two caps, by what the kernel keeps: the positions with the figures
   * of their last count, and what the desk took over. For the index and the currency pair the line in the
   * side's weight.
   */
  async #keptUses(
    instrument: Instrument,
    side: PositionSide,
    open: readonly OpenPosition[],
    book: TakeoverBook | null,
  ): Promise<Caps> {
    const mine = open.filter(
      ({ symbolId, position }) => Number(symbolId) === instrument.id && sideOf(position) === side,
    )
    if (instrument.kind !== 'stock') {
      const terms = await this.#o.limits.terms(BigInt(instrument.id))
      const pairLong = terms.isCurrencyPair && side === 'long'
      const weight = mine.reduce(
        (sum, { position }) => sum + sideWeight(pairLong, abs(position.size), position.entryPrice),
        0n,
      )
      return { first: sideUsageByRateUsd(side, weight, rateCountOf(terms)), second: 0n }
    }
    return {
      first: mine.reduce((sum, { position }) => sum + position.usage, book?.usage ?? 0n),
      second: mine.reduce(
        (sum, { position }) => sum + position.secondUsage,
        book?.secondUsage ?? 0n,
      ),
    }
  }

  /** Whether the close a symbol is counted from is one this kernel named. A stock's count takes the pair's rate as well. */
  async #own(instrument: Instrument, terms: Terms): Promise<boolean> {
    if (this.#day.namedClose(instrument.id) !== terms.countClose) return false
    if (instrument.kind !== 'stock') return true
    const pair = await this.#o.limits.terms(BigInt(FX_SYMBOL))
    return this.#day.namedClose(FX_SYMBOL) === pair.countClose
  }

  /**
   * One look: holds the sides against their caps if that is due, and starts the reductions that
   * may run.
   *
   * Whether somebody on a side can be reduced is decided from what the kernel keeps: the
   * positions, the desk's own book, the limits. So a side that stands over and has nobody to
   * reduce, such as one that holds only what the desk took over in a locked stock, asks the
   * chain nothing while it waits.
   */
  async look(): Promise<void> {
    const { limits, scheduler, clock, logger, reader, positions } = this.#o
    if (scheduler.now() < clock.epochMs) return
    const due = this.#again || limits.version !== this.#heldVersion
    if (due && scheduler.now() >= this.#notBeforeMs) await this.#hold()
    if (this.#over.size === 0) {
      this.#shown = []
      this.#dueSince.clear()
      this.#reducible.clear()
      return
    }
    const now = scheduler.now()
    const open = await positions.open(reader)
    for (const [key, kept] of this.#over) {
      const ready = now >= kept.startsAtMs && (await this.#someoneToReduce(key, kept, open))
      if (ready) {
        this.#reducible.add(key)
        if (!this.#dueSince.has(key)) this.#dueSince.set(key, now)
      } else {
        this.#dueSince.delete(key)
        // The last of them is reduced, or gave its share up: the side is held against its caps once more.
        if (this.#reducible.delete(key)) this.#again = true
      }
      if (!ready || this.#working.has(key) || !this.#executor) continue
      if (now < (this.#restUntil.get(key) ?? 0)) continue
      this.#working.add(key)
      scheduler.spawn(async () => {
        let progress = false
        try {
          progress = await this.#reduce(key)
        } catch (error) {
          logger.error('the reductions of a side that stands over its budget failed', {
            side: key,
            error: error instanceof Error ? error.message : String(error),
          })
        } finally {
          // A run that takes nothing off the side found nothing to hedge with, or no engine to do it. The
          // next one waits a while, so that a side that cannot be reduced does not ask the node and the
          // providers every few seconds.
          if (progress) this.#restUntil.delete(key)
          else this.#restUntil.set(key, scheduler.now() + NO_PROGRESS_MS)
          this.#working.delete(key)
        }
      })
    }
    for (const gone of [this.#dueSince, this.#reducible, this.#restUntil]) {
      for (const key of [...gone.keys()]) if (!this.#over.has(key)) gone.delete(key)
    }
    this.#shown = await this.#show(open)
  }

  /**
   * Whether the desk could reduce a position of this side for the budget right now, by what the
   * kernel keeps: the close is its own, the desk's own book on the side is empty, and a position
   * owes at least a lot.
   */
  async #someoneToReduce(
    key: string,
    kept: KeptSide,
    open: readonly OpenPosition[],
  ): Promise<boolean> {
    const { limits, positions, reader } = this.#o
    const [id, side] = key.split(':') as [string, PositionSide]
    const instrument = BY_ID.get(Number(id))
    if (!instrument) return false
    const terms = await limits.terms(BigInt(instrument.id))
    if (terms.paused || !(await this.#own(instrument, terms))) return false
    let book: TakeoverBook | null = null
    if (instrument.kind === 'stock') {
      book = await positions.takeoverBook(reader, BigInt(instrument.id), side === 'long')
      if (book.size !== 0n) return false
    }
    const share = await this.#shareOf(
      key,
      instrument,
      kept,
      await this.#keptUses(instrument, side, open, book),
    )
    if (!share) return false
    return open.some(
      ({ account, symbolId, position }) =>
        Number(symbolId) === instrument.id &&
        sideOf(position) === side &&
        this.#order(instrument, terms, kept, share, account, position).units > 0n,
    )
  }

  // ------------------------------------------------------------------ every side against its caps

  /**
   * Holds every side against its caps as the contracts have them: one request. A side that
   * stands over and whose share the contract has not written down for the count of the moment
   * is sent to be held there. A side whose share is written is written down here, with what
   * each of its positions was counted for.
   */
  async #hold(): Promise<void> {
    const { reader, limits, positions, scheduler } = this.#o
    this.#again = false
    this.#heldVersion = limits.version
    // Only a side that holds a client's position can be brought back by reducing one, and what the kernel
    // keeps says which of those may stand over: the positions with the figures of their last count, what
    // the desk took over, and the caps. So the chain is asked about a side only when that says it may, or
    // when it was found over before. On an ordinary day that is no side at all.
    await this.#settle()
    const chain = reader.once()
    const open = await positions.open(chain)
    // What the desk took over, for every side of a stock that holds a position: kept, and where it is not,
    // read together.
    const held = ALL_SIDES.filter(({ instrument, side }) =>
      open.some(
        ({ symbolId, position }) => Number(symbolId) === instrument.id && sideOf(position) === side,
      ),
    )
    const books = await Promise.all(
      held.map(({ instrument, side }) =>
        instrument.kind === 'stock'
          ? positions.takeoverBook(chain, BigInt(instrument.id), side === 'long')
          : Promise.resolve(null),
      ),
    )
    const asked: typeof ALL_SIDES = ALL_SIDES.filter(
      ({ instrument, side }) =>
        this.#over.has(keyOf(instrument.id, side)) &&
        !held.some((one) => one.instrument.id === instrument.id && one.side === side),
    )
    for (const [index, one] of held.entries()) {
      const known = this.#over.has(keyOf(one.instrument.id, one.side))
      const book = books[index] ?? null
      if (known || (await this.#mayStandOver(one.instrument, one.side, open, book))) asked.push(one)
    }
    if (asked.length === 0) return
    const facts = await Promise.all(
      asked.map(async ({ instrument, side }) => {
        const [onchain, used] = await Promise.all([
          chain.side(BigInt(instrument.id), side === 'long'),
          chain.budgetUsed(BigInt(instrument.id), side),
        ])
        return { instrument, side, onchain, used }
      }),
    )
    let changed = false
    for (const { instrument, side, onchain, used } of facts) {
      const key = keyOf(instrument.id, side)
      const terms = await limits.terms(BigInt(instrument.id))
      const stock = instrument.kind === 'stock'
      if (stock && !onchain.complete) {
        // It is being counted, and the counter is on it. Held again when that is done.
        this.#again = true
        this.#notBeforeMs = scheduler.now() + COUNTING_MS
        continue
      }
      const over = standing(instrument, terms, onchain, used)
      if (over.bps === 0n) {
        changed = this.#over.delete(key) || changed
        continue
      }
      const number = countOf(instrument, terms, onchain)
      const held = stock || BigInt(onchain.since) === terms.countNumber
      if (!held || BigInt(onchain.giveUpBps) < over.bps) {
        await this.#haveWritten(instrument, side)
        this.#again = true
        continue
      }
      const kept = this.#over.get(key)
      const giveUpBps = BigInt(onchain.giveUpBps)
      // By how much it stands over by the kernel's own figures as well, whoever's budget it is held to now:
      // should the chain's stop being one the kernel stands behind, what its own ask was found before
      // anybody was reduced.
      const ownNow = standingOf(stock, (await this.#budgets(instrument)).own, usesOf(onchain, used))
      if (kept?.number === number) {
        const own = higher(kept.own, ownNow)
        if (
          giveUpBps > kept.giveUpBps ||
          (over.first && !kept.first) ||
          (over.second && !kept.second) ||
          own.bps !== kept.own?.bps ||
          own.first !== kept.own.first ||
          own.second !== kept.own.second
        ) {
          this.#over.set(key, {
            ...kept,
            giveUpBps,
            first: kept.first || over.first,
            second: kept.second || over.second,
            own,
          })
          changed = true
        }
        continue
      }
      const counted: Record<string, Counted> = {}
      for (const { account, symbolId, position } of open) {
        if (Number(symbolId) !== instrument.id || sideOf(position) !== side) continue
        counted[account.toLowerCase()] = countedNow(instrument, position)
      }
      const now = scheduler.now()
      this.#over.set(key, {
        number,
        giveUpBps,
        first: over.first,
        second: over.second,
        startsAtMs: now < this.#day.cureUntilMs ? this.#day.cureUntilMs : now,
        counted,
        own: ownNow,
      })
      changed = true
      this.#o.logger.warn('a side stands over its budget', {
        symbolId: instrument.id,
        side,
        giveUpBps,
        positions: Object.keys(counted).length,
      })
    }
    if (changed) this.#keep()
  }

  /**
   * Whether a side may stand over a cap, by what the kernel keeps. A stock: the sum of what its
   * positions were last counted for, with what the desk took over. The index and the currency
   * pair: the line in the side's size. What locks hold is not in it: a lock is refused where it
   * would take a side over, and it is gone in half a minute.
   */
  async #mayStandOver(
    instrument: Instrument,
    side: PositionSide,
    open: readonly OpenPosition[],
    book: TakeoverBook | null,
  ): Promise<boolean> {
    const terms = await this.#o.limits.terms(BigInt(instrument.id))
    const uses = await this.#keptUses(instrument, side, open, book)
    const caps = { first: terms.budget, second: terms.secondBudget }
    return standingOf(instrument.kind === 'stock', caps, uses).bps > 0n
  }

  /** Has the contract hold a side against its caps and write down the share by which it stands over. */
  async #haveWritten(instrument: Instrument, side: PositionSide): Promise<void> {
    const { sender, calls, logger, scheduler } = this.#o
    try {
      await sender.sendAndWait(calls.recount(BigInt(instrument.id), side === 'long', []))
    } catch (error) {
      if (!(error instanceof WouldRevertError)) throw error
      this.#notBeforeMs = scheduler.now() + ASK_AGAIN_MS
      logger.error('a side could not be held against its budget', {
        symbolId: instrument.id,
        side,
        error: error.message,
      })
    }
  }

  #keep(): void {
    this.#slot.write(Object.fromEntries(this.#over))
  }

  // ------------------------------------------------------------------ what each position owes

  /**
   * What a position still owes of its side's share: in units of its size, never more than the
   * contract allows, and in collateral. Nothing if it has given its share up already, by
   * margin or by reducing, or was reduced for the budget in this count.
   *
   * @param share The share the desk reduces the side by, and against which caps (`#shareOf`).
   * @param size The position's size with every fill that is signed and on its way.
   */
  #owes(
    instrument: Instrument,
    terms: Terms,
    kept: KeptSide,
    share: Share,
    account: Address,
    position: OnchainPosition,
    size: bigint,
  ): { units: bigint; owed: bigint } {
    const nothing = { units: 0n, owed: 0n }
    const was = kept.counted[account.toLowerCase()]
    if (!was || size === 0n) return nothing
    const stock = instrument.kind === 'stock'
    if (position.budgetReduced && (stock || BigInt(position.countNumber) === terms.countNumber)) {
      return nothing
    }
    // A fill of the position that is signed and on its way has taken its part of what the position uses.
    const held = abs(position.size)
    const scaled = (figure: bigint): bigint => (held === 0n ? 0n : (figure * size) / held)
    const now = stock
      ? { first: scaled(position.usage), second: scaled(position.secondUsage) }
      : { first: size, second: 0n }
    const cutFor = (counted: bigint, figure: bigint): bigint =>
      budgetCutUnits(size, counted, figure, share.giveUpBps)
    const first = share.first ? cutFor(was.first, now.first) : 0n
    const second = share.second ? cutFor(was.second, now.second) : 0n
    const owedFirst = share.first ? owed(was.first, now.first, share.giveUpBps) : 0n
    const owedSecond = share.second ? owed(was.second, now.second, share.giveUpBps) : 0n
    return {
      units: first > second ? first : second,
      owed: owedFirst > owedSecond ? owedFirst : owedSecond,
    }
  }

  /**
   * What the desk orders taken off a position: what it owes, in whole lots of the smallest lot
   * that can be hedged right now. The contract takes no more than the share, so a reduction is
   * rounded down to a lot and not up: a position that owes less than a lot is left as it is.
   */
  #order(
    instrument: Instrument,
    terms: Terms,
    kept: KeptSide,
    share: Share,
    account: Address,
    position: OnchainPosition,
  ): { units: bigint; owed: bigint } {
    const owes = this.#owes(instrument, terms, kept, share, account, position, abs(position.size))
    const lot = hedgeLot(this.#o.view, instrument, sideOf(position))
    return { units: (owes.units / lot) * lot, owed: owes.owed }
  }

  /** What is shown of the sides that stand over, from what the kernel keeps of the positions. */
  async #show(open: readonly OpenPosition[]): Promise<OverSide[]> {
    const { positions, reader } = this.#o
    const shown: OverSide[] = []
    for (const [key, kept] of this.#over) {
      const [id, side] = key.split(':') as [string, PositionSide]
      const instrument = BY_ID.get(Number(id))
      if (!instrument) continue
      const terms = await this.#o.limits.terms(BigInt(instrument.id))
      const book =
        instrument.kind === 'stock'
          ? await positions.takeoverBook(reader, BigInt(instrument.id), side === 'long')
          : null
      const uses = await this.#keptUses(instrument, side, open, book)
      const budgets = await this.#budgets(instrument)
      const share = await this.#shareOf(key, instrument, kept, uses, budgets)
      const cuts: BudgetCut[] = []
      for (const { account, symbolId, position } of open) {
        if (!share || Number(symbolId) !== instrument.id || sideOf(position) !== side) continue
        const cut = this.#order(instrument, terms, kept, share, account, position)
        if (cut.owed === 0n) continue
        cuts.push({
          account,
          units: cut.units,
          margin: instrument.kind === 'stock' ? cut.owed : null,
        })
      }
      // The share each position gives up, also once they have: as far as the kernel's own figures ask.
      const latest = this.#over.get(key) ?? kept
      shown.push({
        symbolId: instrument.id,
        side,
        giveUpBps: budgets.stands ? kept.giveUpBps : minOf(latest.own?.bps ?? 0n, kept.giveUpBps),
        reducesAtMs: kept.startsAtMs,
        foreignClose: !(await this.#own(instrument, terms)),
        foreignBudget: !budgets.stands,
        cuts,
      })
    }
    return shown
  }

  // ------------------------------------------------------------------ the reductions of a side

  /**
   * Reduces the positions of one side, the one that owes most first, until the side is inside
   * its caps or nobody is left to reduce. Before each reduction the side is read again: one
   * request. A position is tried once in a run. What the engine could not hedge is tried
   * again with a later look.
   *
   * @returns Whether the run took anything off the side, or found nothing left for it to do.
   */
  async #reduce(key: string): Promise<boolean> {
    const { reader, limits, positions } = this.#o
    const [id, side] = key.split(':') as [string, PositionSide]
    const instrument = BY_ID.get(Number(id))
    const executor = this.#executor
    if (!instrument || !executor) return false
    const symbolId = BigInt(instrument.id)
    const tried = new Set<string>()
    /** What the side used when the run began. A run that leaves it there has taken nothing off. */
    let usedAtFirst: bigint | undefined
    // Margin that a client added a moment ago is on the chain before the kernel has heard of it. The run
    // starts from the positions as the chain has them now, read with its first request.
    positions.noteSymbol(symbolId)
    while (this.#running) {
      const kept = this.#over.get(key)
      if (!kept) return true
      await this.#settle()
      const chain = reader.once()
      const [onchain, used, book, open, terms] = await Promise.all([
        chain.side(symbolId, side === 'long'),
        chain.budgetUsed(symbolId, side),
        chain.takeoverBook(symbolId, side === 'long'),
        positions.open(chain),
        limits.terms(symbolId),
      ])
      usedAtFirst ??= used
      const progress = used < usedAtFirst
      // A pause stops forced actions too.
      if (terms.paused) return progress
      const stock = instrument.kind === 'stock'
      if (stock && !onchain.complete) {
        this.#again = true
        return true
      }
      if (standing(instrument, terms, onchain, used).bps === 0n) {
        this.#over.delete(key)
        this.#keep()
        return true
      }
      if (countOf(instrument, terms, onchain) !== kept.number) {
        // A new count: the side is held against its caps again before anybody is reduced.
        this.#again = true
        return true
      }
      if (!(await this.#own(instrument, terms))) return progress
      // The desk closes its own book first. The liquidator does that as soon as the stock trades.
      if (stock && book.size !== 0n) return progress
      // Where the budget onchain is not one the kernel stands behind, no further than its own figures ask.
      const share = await this.#shareOf(key, instrument, kept, usesOf(onchain, used))
      if (!share) return progress
      const next = open
        .filter(
          ({ account, symbolId: of, position }) =>
            of === symbolId && sideOf(position) === side && !tried.has(account.toLowerCase()),
        )
        .map(({ account, position }) => ({
          account,
          ...this.#order(instrument, terms, kept, share, account, position),
        }))
        .filter((one) => one.units > 0n)
        .sort((a, b) =>
          a.owed === b.owed ? (a.account < b.account ? -1 : 1) : a.owed > b.owed ? -1 : 1,
        )[0]
      if (!next) return progress
      tried.add(next.account.toLowerCase())
      await executor.reduceForBudget(next.account, symbolId, next.units)
    }
    return true
  }

  // ------------------------------------------------------------------ at the signature

  /**
   * How many units the desk may take off a position for the budget right now, at a price. Zero
   * if no reduction is due. The kernel signs no reduction for the budget larger than this.
   *
   * @param position The position as the chain has it.
   * @param size Its size with every fill that is signed and on its way.
   * @param chain The request the signature's other facts are read in.
   */
  async allowed(
    instrument: Instrument,
    terms: Terms,
    account: Address,
    position: OnchainPosition,
    size: bigint,
    pricePx: Px,
    chain: DeskReader,
  ): Promise<bigint> {
    if (position.size === 0n || size === 0n) return 0n
    const side = sideOf(position)
    const kept = this.#over.get(keyOf(instrument.id, side))
    if (!kept || this.#o.scheduler.now() < kept.startsAtMs) return 0n
    const symbolId = BigInt(instrument.id)
    const [onchain, used, book] = await Promise.all([
      chain.side(symbolId, side === 'long'),
      chain.budgetUsed(symbolId, side),
      chain.takeoverBook(symbolId, side === 'long'),
    ])
    const stock = instrument.kind === 'stock'
    if (stock && (!onchain.complete || book.size !== 0n)) return 0n
    if (countOf(instrument, terms, onchain) !== kept.number) return 0n
    if (standing(instrument, terms, onchain, used).bps === 0n) return 0n
    if (!(await this.#own(instrument, terms))) return 0n
    const key = keyOf(instrument.id, side)
    const share = await this.#shareOf(key, instrument, kept, usesOf(onchain, used))
    if (!share) return 0n
    // Near the close the count was made from, as the contract holds it.
    const away =
      pricePx > terms.countClose ? pricePx - terms.countClose : terms.countClose - pricePx
    if (away > terms.quarterLimit) return 0n
    return this.#owes(instrument, terms, kept, share, account, position, size).units
  }
}
