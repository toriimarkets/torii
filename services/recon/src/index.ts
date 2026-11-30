import type { MarketView } from '@desk/marketdata'
import {
  capitalOf,
  clockAt,
  dayStartMs,
  INSTRUMENTS,
  ONCHAIN,
  type Capital,
  type ClockConfig,
  type ProviderAccount,
  type Px,
} from '@desk/params'
import {
  memoryStore,
  settledWithin,
  type Journal,
  type Logger,
  type Scheduler,
  type Slot,
  type Store,
} from '@desk/runtime'
import {
  domainsOf,
  failingOf,
  hashFill,
  LOCK,
  settlementAbi,
  WouldRevertError,
  type DeskCalls,
  type DeskExecution,
  type DeskReader,
  type Fill,
  type OpenPosition,
  type Order,
  type PositionIndex,
  type SymbolReport,
  type TxSender,
  type WatchFailing,
} from '@desk/sdk'
import { decodeFunctionData, keccak256, toHex, type Address, type Hex } from 'viem'
import {
  breakKey,
  interestOf,
  matchStatement,
  threeWayLook,
  vaultCheck,
  type Break,
  type FinancingTerms,
  type ProviderStatement,
  type SymbolCounts,
} from './layers.ts'

export * from './layers.ts'

/** The desk's accounts with its liquidity providers, as reconciliation reads them from the providers. */
export interface ProviderBooks {
  /** The providers the desk has an account with. */
  readonly ids: readonly string[]
  /** Each provider's account: cash and open lots, in JPY x 1e4. The providers are asked, so it takes a moment. */
  readonly accounts: () => Promise<
    readonly {
      readonly lpId: string
      readonly cashPx: bigint
      readonly positions: readonly { symbolId: number; size: bigint; costPx: bigint }[]
    }[]
  >
  /** A provider's statement for a day that is over, as the provider wrote it. */
  readonly statement: (lpId: string, day: number) => Promise<ProviderStatement>
  /** What the desk and a provider agreed for carrying a position overnight. */
  readonly terms: (lpId: string) => FinancingTerms
}

/** A fill that the desk names as on its way: what it moves the clients' net position by, and what names it. */
export interface NamedFill {
  readonly client: bigint
  /** Whether the books hold it already. */
  readonly posted: boolean
  /** Its digest, which the chain marks as used once it takes the fill. A fill without one explains nothing. */
  readonly digest?: Hex
  /** The transaction the relayer sent it in, once the relayer has said so. */
  readonly txHash?: Hex
}

/** The desk's own records, as reconciliation reads them from the engine. */
export interface DeskRecords {
  /** The executions at liquidity providers that the desk has in its records, by the providers' time. */
  readonly executions: (fromMs: number, toMs: number) => Promise<readonly DeskExecution[]>
  /**
   * The desk's books at this moment: the clients' net position and the desk's position at each provider,
   * with the fills and the hedges that were on their way at that moment. What is on its way explains a
   * difference between the books, the chain and the providers, as far as the chain and the relayer bear
   * it out. What it does not explain is one.
   */
  readonly books: () => Promise<
    readonly {
      readonly symbolId: number
      readonly client: bigint
      readonly hedge: ReadonlyMap<string, bigint>
      readonly fills?: readonly NamedFill[]
      readonly hedges?: readonly {
        readonly venue: string
        readonly size: bigint
        readonly upTo: boolean
        /** What names it: the provider's id for an execution, the engine's for an order. */
        readonly id?: string
      }[]
    }[]
  >
}

/**
 * Who is told in which symbols a difference stands: the risk kernel. While one stands, the
 * kernel signs nothing that opens in that symbol.
 */
export interface BreakSink {
  readonly breaks: (symbolIds: readonly number[]) => Promise<void>
  /**
   * The positions the risk kernel knows to stand, or may, as `account:symbol`: it noted every one whose fill it signed.
   * Reconciliation learns of a position from the event of its first fill, and asks for these when it may have missed one.
   */
  readonly standing?: () => Promise<readonly string[]>
}

export interface ReconOptions {
  readonly reader: DeskReader
  readonly calls: DeskCalls
  /** Sends the statement, with the attestor's key. */
  readonly sender: TxSender
  readonly positions: PositionIndex
  readonly providers: ProviderBooks
  /** The desk's own records. Without them the statement still goes out, and says that it was not checked. */
  readonly desk?: DeskRecords
  readonly risk?: BreakSink
  /** Reconciliation's own view of the market. */
  readonly view: MarketView
  readonly clock: ClockConfig
  readonly scheduler: Scheduler
  readonly logger: Logger
  /** Where the statements are kept, and the differences that stand. Default: memory, which a restart loses. */
  readonly store?: Store
  /**
   * A difference counts once it is found a second time, this long after the first: a fill
   * that was on its way between two of the counts has arrived by then. Default: five seconds.
   */
  readonly settleMs?: number
  /** The three-way check runs this often between two statements. Default: ten minutes. */
  readonly checkEveryMs?: number
  /**
   * The relayer's address. A fill that the books hold and the chain has not taken explains a difference
   * only if the node shows a transaction from it that carries the fill. Without it none does.
   */
  readonly relayer?: Address
  /**
   * How long a piece that the desk names as on its way explains a difference after reconciliation first
   * saw it named: as long as a fill may take to settle. Default: the contracts' 30 seconds.
   */
  readonly onTheWayMs?: number
  /**
   * A difference that what is on its way explained at every look for this long stands all the same.
   * While one is explained, the counts are looked at every minute. Default: three minutes.
   */
  readonly standAfterMs?: number
}

/** The full statement of a day. Its hash goes onchain. */
export interface DailyReport {
  readonly day: number
  readonly capital: Capital
  readonly symbols: readonly SymbolReport[]
  /**
   * Whether the providers' statements and the three counts of every position were held
   * against the desk's records. False if the desk's records could not be read.
   */
  readonly checked: boolean
  /** How many lines of the providers' statements were held against the desk's records. */
  readonly statementLines: number
  /** The differences found: in the providers' statements of the day, and between the three counts when the statement was made. */
  readonly breaks: readonly Break[]
  readonly reportHash: Hex
}

/** What reconciliation shows of itself. */
export interface ReconLatest {
  /** The last statement posted. Null: none yet. */
  readonly report: DailyReport | null
  /**
   * The transaction that posted it. Null if there is no statement, or if a reconciliation
   * that stopped before it heard of the block sent it: the chain has the statement all the same.
   */
  readonly txHash: Hex | null
  /** The differences that stand now. */
  readonly breaks: readonly Break[]
  /**
   * The days whose statement went out without the providers' statements held against the desk's
   * records, because the desk could not be read, and that have not been held since. Oldest first.
   */
  readonly unchecked: readonly number[]
  /** How many statements this reconciliation holds. */
  readonly days: number
  /** The statements of the last simulated days, newest first: enough for a real day of them. */
  readonly recent: readonly StatementLine[]
  /**
   * The days left without a statement in the last hour, because the providers no longer kept theirs of them when
   * reconciliation came to post it, newest first, each with when. A person is told of them: such a day has no
   * statement for good.
   */
  readonly leftOut: readonly { readonly day: number; readonly atMs: number }[]
  /**
   * The blocks reconciliation's watch went past because the node of the events would not serve them, not even alone,
   * the latest last, each with when. Empty on every ordinary day.
   */
  readonly eventsPassed: readonly {
    readonly block: number
    readonly atMs: number
    readonly unread: readonly string[]
  }[]
  /**
   * Since when every look of reconciliation's watch at the chain's events has failed, and the block it stands at. Null
   * while its last look read through: on every ordinary day.
   */
  readonly eventsFailing: WatchFailing | null
  /**
   * Work of reconciliation's that has failed since `sinceMs` and not yet gone through: a statement it could not build
   * or post, or a check of the books. It is tried again every minute. Null on every ordinary day.
   */
  readonly failing: {
    readonly what: 'statement' | 'check'
    readonly sinceMs: number
    readonly error: string
  } | null
}

/** One posted statement, as a line of a list. */
export interface StatementLine {
  readonly day: number
  readonly reportHash: Hex
  /** The transaction that posted it, where reconciliation knows it. */
  readonly txHash: Hex | null
  /** Whether the providers' statements and the three counts were held against the desk's records. */
  readonly checked: boolean
  readonly statementLines: number
  /** How many differences the statement carried. */
  readonly breaks: number
  /** The desk's capital as the statement reported it. */
  readonly capital: bigint
}

/** What reconciliation writes down of its statements. */
type StatementRecord =
  | { readonly t: 'built'; readonly report: DailyReport }
  | { readonly t: 'posted'; readonly day: number; readonly reportHash: Hex; readonly txHash?: Hex }
  /** A day left without a statement, because the providers no longer kept theirs of it, and when. */
  | { readonly t: 'leftOut'; readonly day: number; readonly atMs: number }

/** The differences that stand, the days whose statements have one, and the days that were never held. */
interface KeptBreaks {
  readonly breaks: readonly Break[]
  readonly days: readonly number[]
  readonly unchecked?: readonly number[]
  /** When reconciliation first saw each piece named as on its way, by what names it. */
  readonly seen?: readonly (readonly [piece: string, firstMs: number])[]
  /** Since when what is on its way has explained each difference, at every look, by its key. */
  readonly explained?: readonly (readonly [key: string, sinceMs: number])[]
}

const FX_SYMBOL = 1
/** While a difference stands, it is looked at again this often. */
const RECHECK_EVERY_MS = 60_000
/** How long a fill may take to settle, by the contracts: a piece on its way explains a difference for no longer. */
const ON_THE_WAY_MS = ONCHAIN.maxSettleDelaySeconds * 1_000
/** A difference that what is on its way explained at every look for this long stands. */
const STAND_AFTER_MS = 180_000
/**
 * The most fills named as on their way that a look holds against the chain, all symbols together. Each is a
 * read in the request of the chain's counts, and where a count differs a request of its own for the relayer's
 * transaction. A fill explains a difference in its own symbol or nowhere, so where the desk names more, only
 * those named in a symbol whose counts differ are held. The engine works one order or forced action of a
 * position at a time, and a fill is on the chain a block after it is sent: more than this where the counts
 * differ, at two looks five seconds apart, takes a chain that stalls with that many on their way, and is a
 * difference of its own.
 */
const MOST_NAMED_FILLS = 16
/** How many of the fills that the desk names can be held against the chain: those with a digest. */
const withDigest = (named: readonly { readonly fill: NamedFill }[]): number =>
  named.filter(({ fill }) => fill.digest !== undefined).length
/** The calls of the settlement contract that carry a forced action's fill: account, symbol, nonce, fill. */
const FORCED_CALLS: ReadonlySet<string> = new Set([
  'forceReduce',
  'reduceForBudget',
  'closeOnRequest',
  'takeOver',
])
/** What names a fill on its way, for when it was first seen: its digest. */
const pieceOfFill = (fill: NamedFill): string => `fill:${fill.digest ?? ''}`
/** What names a hedge on its way: its provider, its symbol and its id. */
const pieceOfHedge = (
  symbolId: number,
  hedge: { readonly venue: string; readonly id?: string },
): string => `hedge:${hedge.venue}:${String(symbolId)}:${hedge.id ?? ''}`
/** How many statements the list of recent ones holds: a real day of simulated days. */
const RECENT_STATEMENTS = 48
/**
 * How long a day left without a statement stands in what reconciliation shows: an hour, two simulated days. The alert
 * says it when it comes and when it goes, and such a day has no statement for good.
 */
const LEFT_OUT_SAID_MS = 3_600_000
/** Work that failed is tried again this long after. */
const AGAIN_AFTER_FAILURE_MS = 60_000
/**
 * How long the statement and the checks wait for the chain's events to be read up to now, whether the reading fails or
 * is only slow. Then they go on from every position reconciliation and the risk kernel know, each read again: the
 * escape hatch waits for no node.
 */
const EVENTS_WAITED_MS = 30_000
const STOCKS = new Set(
  INSTRUMENTS.filter((instrument) => instrument.kind === 'stock').map(
    (instrument) => instrument.id,
  ),
)
/** The first line of what was thrown, for a log. */
const firstLineOf = (thrown: unknown): string =>
  thrown instanceof Error ? (thrown.message.split('\n')[0] ?? thrown.name) : String(thrown)
const clamp = (value: Px, low: Px, high: Px): Px =>
  value < low ? low : value > high ? high : value

/**
 * Reconciliation.
 *
 * When a simulated day is over it posts, for each symbol, what clients hold, what the
 * desk holds against it at its liquidity providers, and the mark, with the desk's capital.
 * The statement of one day is what lets positions be opened on the next, so it goes out
 * as soon as the day has turned. If it cannot go out, nothing new is opened, and after two
 * simulated days clients may leave without the desk.
 *
 * Before the statement goes out, each provider's statement of the day is held against the
 * desk's records, line by line, and three counts of every position are held against each
 * other: the chain's, the desk's books and the providers' accounts. A difference is a
 * break. It is in the statement, the risk kernel is told, and nothing new is opened in its
 * symbol until a later look finds the records in agreement again.
 *
 * Each statement is written down before it is sent, and marked once the chain has it. A
 * reconciliation that starts again has every statement it posted, and the breaks that stand.
 */
export class Recon {
  readonly #o: ReconOptions
  readonly #journal: Journal<StatementRecord>
  readonly #slot: Slot<KeptBreaks>
  readonly #reports = new Map<number, DailyReport>()
  /** The transaction that posted each statement, where this reconciliation or one before it knew it. */
  readonly #postedBy = new Map<number, Hex>()
  /**
   * Statements that were written down and not yet known to have reached the chain, by their hash. A day
   * can have several: one that was sent and not heard of again, and one that was built after it. The
   * chain holds one of them, and its hash says which.
   */
  readonly #built = new Map<Hex, DailyReport>()
  #running = false
  #busy = false
  /** Work that failed and is tried again from `#againAtMs`. */
  #failing: ReconLatest['failing'] = null
  #againAtMs = 0
  /**
   * When reconciliation last asked the risk kernel which positions stand: a block gone past after that asks again. Never,
   * until it first asks: one that starts again knows nothing of the blocks gone past before, and asks at its first look.
   */
  #learnedAtMs = Number.NEGATIVE_INFINITY
  /** The oldest day that has no statement, as far as this process knows. */
  #nextDay: number | undefined
  /** The differences that stand, and the days whose statements have one. */
  #open: readonly Break[] = []
  #openDays = new Set<number>()
  /** Days whose statement went out unchecked and that have not been held against the desk's records since. */
  #unchecked = new Set<number>()
  /** Days with a difference whose records the desk no longer keeps: their differences stand as they were found. */
  readonly #beyondReach = new Set<number>()
  /** The latest day that was left without a statement because the providers no longer keep theirs of it. -1: none. */
  #leftOut = -1
  /** When each day was left without a statement, as written down. */
  readonly #leftOutAt = new Map<number, number>()
  /** Whether the risk kernel has been told of the differences as they stand now. */
  #told = false
  #checkedAtMs = 0
  /**
   * The side of each open position, by `account:symbol`, as the last look read it: a forced action takes
   * a position toward nothing, and one that it closed whole is no longer open when the next look reads.
   */
  #sides = new Map<string, bigint>()
  /**
   * When each piece that the desk named as on its way was first seen named, by what names it: a piece
   * explains a difference for as long as a fill may take to settle after that, and no longer, however
   * often the desk names it. Written down with the differences, so that a restart does not make it new.
   */
  readonly #seen = new Map<string, number>()
  /**
   * Since when what is on its way has explained each difference, at every look, by the difference's key.
   * One that it has explained for some minutes stands. A look that finds the records agree ends it.
   */
  readonly #explained = new Map<string, number>()

  constructor(options: ReconOptions) {
    this.#o = options
    const store = options.store ?? memoryStore()
    this.#journal = store.journal<StatementRecord>('statements')
    this.#slot = store.slot<KeptBreaks>('breaks')
    for (const record of this.#journal.read()) {
      if (record.t === 'leftOut') {
        this.#leftOutAt.set(record.day, record.atMs)
        if (record.day > this.#leftOut) this.#leftOut = record.day
        continue
      }
      if (record.t === 'built') {
        this.#built.set(record.report.reportHash, record.report)
        continue
      }
      const report = this.#built.get(record.reportHash)
      if (!report) continue
      this.#reports.set(record.day, report)
      if (record.txHash) this.#postedBy.set(record.day, record.txHash)
      this.#forgetBuilt(record.day)
    }
    const kept = this.#slot.read()
    if (kept) {
      this.#open = kept.breaks
      this.#openDays = new Set(kept.days)
      this.#unchecked = new Set(kept.unchecked ?? [])
      for (const [piece, firstMs] of kept.seen ?? []) this.#seen.set(piece, firstMs)
      for (const [key, sinceMs] of kept.explained ?? []) this.#explained.set(key, sinceMs)
    }
  }

  start(): void {
    if (this.#running) return
    this.#running = true
    this.#checkedAtMs = this.#o.scheduler.now()
    this.#tick()
  }

  /** Stops posting. To everything else this looks like the process being gone. */
  stop(): void {
    this.#running = false
  }

  /** The statement posted for a day, if this reconciliation or one before it posted it. */
  reportOf(day: number): DailyReport | undefined {
    return this.#reports.get(day)
  }

  /** The differences that stand. Nothing new is opened in their symbols. */
  get breaks(): readonly Break[] {
    return this.#open
  }

  /** The last statement that was posted, and the differences that stand now. For the page of the books. */
  latest(): ReconLatest {
    let last: DailyReport | null = null
    for (const report of this.#reports.values()) {
      if (!last || report.day > last.day) last = report
    }
    const recent = [...this.#reports.values()]
      .sort((a, b) => b.day - a.day)
      .slice(0, RECENT_STATEMENTS)
      .map((report): StatementLine => ({
        day: report.day,
        reportHash: report.reportHash,
        txHash: this.#postedBy.get(report.day) ?? null,
        checked: report.checked,
        statementLines: report.statementLines,
        breaks: report.breaks.length,
        capital: report.capital.total,
      }))
    return {
      report: last,
      txHash: last ? (this.#postedBy.get(last.day) ?? null) : null,
      breaks: this.#open,
      unchecked: [...this.#unchecked].sort((a, b) => a - b),
      days: this.#reports.size,
      recent,
      leftOut: [...this.#leftOutAt]
        .filter(([, atMs]) => this.#o.scheduler.now() - atMs < LEFT_OUT_SAID_MS)
        .sort(([a], [b]) => b - a)
        .map(([day, atMs]) => ({ day, atMs })),
      eventsPassed: this.#o.positions.passed.map((one) => ({
        block: Number(one.block),
        atMs: one.atMs,
        unread: one.unread,
      })),
      eventsFailing: failingOf(this.#o.positions.eventsFailing),
      failing: this.#failing,
    }
  }

  #tick(): void {
    if (!this.#running) return
    const { scheduler } = this.#o
    scheduler.setTimeout(() => {
      this.#tick()
    }, 1_000)
    const now = scheduler.now()
    if (now < this.#o.clock.epochMs || this.#busy || now < this.#againAtMs) return
    // A day has ended that has no statement yet, or it is time to look at the counts again. The clock says when.
    const statementDue =
      this.#nextDay === undefined || this.#nextDay < clockAt(now, this.#o.clock).day
    // A difference that what is on its way explains is looked at again soon too: it stands if it lasts.
    const every =
      this.#open.length > 0 || this.#unchecked.size > 0 || !this.#told || this.#explained.size > 0
        ? RECHECK_EVERY_MS
        : (this.#o.checkEveryMs ?? 600_000)
    const checkDue = now - this.#checkedAtMs >= every
    if (!statementDue && !checkDue) return
    this.#busy = true
    scheduler.spawn(async () => {
      try {
        if (statementDue) await this.attestIfDue()
        else await this.recheck()
        this.#failing = null
      } catch (error) {
        // Work that fails does not end reconciliation: it is tried again a minute later, and the status says so.
        const what = statementDue ? 'statement' : 'check'
        const said =
          error instanceof Error ? (error.message.split('\n')[0] ?? error.name) : String(error)
        const at = scheduler.now()
        this.#failing = { what, sinceMs: this.#failing?.sinceMs ?? at, error: said }
        this.#againAtMs = at + AGAIN_AFTER_FAILURE_MS
        this.#o.logger.error(
          what === 'statement'
            ? 'the statement could not be built or posted: it is tried again in a minute'
            : 'the books could not be checked: they are checked again in a minute',
          { error: said },
        )
      } finally {
        this.#busy = false
      }
    })
  }

  /** Posts the statement of the oldest day that is over and has none. */
  async attestIfDue(): Promise<DailyReport | null> {
    const { reader, scheduler, clock, sender, calls, logger } = this.#o
    const now = scheduler.now()
    if (now < clock.epochMs) return null
    const today = clockAt(now, clock).day
    const last = await reader.lastAttestedDay()
    // A day whose statements the providers no longer keep can have no statement any more: the one after it is due.
    const day = Math.max(last === null ? 0 : Number(last) + 1, this.#leftOut + 1)
    this.#nextDay = day
    await this.#settleBuilt(day)
    if (day >= today) return null

    let report: DailyReport
    try {
      report = await this.#build(day)
    } catch (error) {
      if (!(error instanceof Error && error.name === 'NoLongerKeptError')) throw error
      // A provider keeps its statements for some days. A reconciliation that was away for longer cannot say
      // what the desk held with it when that day ended, and posts nothing that it cannot say. The contract
      // takes the statement of any later day, and the latest one is what lets positions be opened. Written down,
      // so that a reconciliation that starts again still says it, and a person is told.
      this.#journal.append({ t: 'leftOut', day, atMs: now })
      this.#leftOutAt.set(day, now)
      this.#leftOut = day
      logger.error(
        'the providers no longer keep their statements of a day that has no statement onchain: the day stays without one',
        { day },
      )
      return null
    }
    // Written down before it is sent: a statement that reached the chain is never one that nobody has.
    this.#journal.append({ t: 'built', report })
    this.#built.set(report.reportHash, report)
    let txHash: Hex
    try {
      const outcome = await sender.sendAndWait(
        calls.attest(
          BigInt(day),
          report.capital.total > 0n ? report.capital.total : 0n,
          report.symbols,
          report.reportHash,
        ),
      )
      if (outcome.status !== 'success') return null
      txHash = outcome.hash
    } catch (error) {
      // The contract would not take it: a day that is not over on the chain's clock, or a count that differs.
      // The next look builds it again.
      if (error instanceof WouldRevertError) {
        logger.warn('the statement was not accepted', { day, refusal: error.refusal?.name })
        return null
      }
      throw error
    }
    this.#posted(report, txHash)
    this.#nextDay = day + 1
    logger.info('day attested', {
      day,
      txHash,
      capital: report.capital.total,
      reportHash: report.reportHash,
      checked: report.checked,
      statementLines: report.statementLines,
      breaks: report.breaks.length,
    })
    await this.#standStatement(report)
    return report
  }

  /**
   * Takes a statement that the chain has for what it says of the records.
   *
   * One that was held against the desk's records stands its differences, beside the differences of
   * other days' statements that still stand: a statement says nothing of another day's lines. One that
   * went out unchecked, because the desk could not be read, is written down as a day still to be held.
   */
  async #standStatement(report: DailyReport): Promise<void> {
    if (!this.#o.desk) return
    if (!report.checked) {
      this.#unchecked.add(report.day)
      this.#o.logger.error('a statement is onchain that was held against no record of the desk', {
        day: report.day,
      })
      await this.#stand(this.#open, this.#openDays)
      return
    }
    this.#unchecked.delete(report.day)
    const others = this.#open.filter((one) => one.day !== undefined && one.day !== report.day)
    const days = new Set([...this.#openDays].filter((one) => one !== report.day))
    if (report.breaks.some((one) => one.day !== undefined)) days.add(report.day)
    await this.#stand([...others, ...report.breaks], days)
  }

  /** Lets go of every statement of a day that was written down and not marked: the day is settled. */
  #forgetBuilt(day: number): void {
    for (const [hash, report] of this.#built) {
      if (report.day === day) this.#built.delete(hash)
    }
  }

  /**
   * Statements of days before `nextDay` that were written down and never marked: the chain
   * says whether it has them. A reconciliation that stopped between sending a statement
   * and hearing of its block finds out here.
   */
  async #settleBuilt(nextDay: number): Promise<void> {
    const days = new Set([...this.#built.values()].map((report) => report.day))
    for (const day of [...days].sort((a, b) => a - b)) {
      if (day >= nextDay) continue
      const { reportHash } = await this.#o.reader.attestationOf(BigInt(day))
      // Whichever of the day's statements the chain holds is the day's statement. The others never were.
      const report = this.#built.get(reportHash)
      this.#forgetBuilt(day)
      if (!report) continue
      this.#posted(report)
      // What it says of the records stands from here, as if this reconciliation had heard of its block.
      await this.#standStatement(report)
    }
  }

  #posted(report: DailyReport, txHash?: Hex): void {
    this.#journal.append({
      t: 'posted',
      day: report.day,
      reportHash: report.reportHash,
      ...(txHash ? { txHash } : {}),
    })
    this.#reports.set(report.day, report)
    if (txHash) this.#postedBy.set(report.day, txHash)
    this.#forgetBuilt(report.day)
  }

  /** The desk's capital right now, by the one identity. */
  async capital(): Promise<Capital> {
    const marks = await this.#marks(clockAt(this.#o.scheduler.now(), this.#o.clock).day)
    return this.#capitalAt(marks)
  }

  /**
   * Looks at the differences again: the three counts of every position now, and the
   * statements of the days that had a difference. What agrees again is cleared, and the
   * risk kernel is told how things stand.
   * @returns The differences that stand.
   */
  async recheck(): Promise<readonly Break[]> {
    const { desk, logger, scheduler } = this.#o
    this.#checkedAtMs = scheduler.now()
    if (!desk) return this.#open
    try {
      const breaks = [...(await this.#twice(() => this.#countsOnce()))]
      const days = new Set<number>()
      // The days that have a difference, and the days whose statement went out before the desk could be read.
      for (const day of [...new Set([...this.#openDays, ...this.#unchecked])].sort(
        (a, b) => a - b,
      )) {
        let found: readonly Break[]
        try {
          found = this.#beyondReach.has(day)
            ? this.#open.filter((one) => one.day === day)
            : await this.#twice(async () => (await this.#statementsOnce(day)).breaks)
        } catch (error) {
          // The desk keeps its records of the last days. A day that is older can never be held again.
          const gone = error instanceof Error && error.name === 'NoLongerKeptError'
          if (this.#unchecked.has(day)) {
            if (gone) {
              this.#unchecked.delete(day)
              logger.error(
                'a day whose statement went out unchecked can no longer be held: the desk does not keep its records of that day',
                { day },
              )
            } else {
              // Still not to be read: the day stays one that was never held.
              logger.warn('a day whose statement went out unchecked can still not be held', {
                day,
                error: error instanceof Error ? error.message : String(error),
              })
            }
            continue
          }
          if (!gone) throw error
          // What was found in it stands as it was found, and is asked for no more.
          this.#beyondReach.add(day)
          found = this.#open.filter((one) => one.day === day)
        }
        if (this.#unchecked.delete(day)) {
          logger.info('a day whose statement went out unchecked was held against the records', {
            day,
            breaks: found.length,
          })
        }
        if (found.length > 0) days.add(day)
        breaks.push(...found)
      }
      await this.#stand(breaks, days)
    } catch (error) {
      // What could not be looked at again stands as it stood.
      logger.error('the records could not be held against each other', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
    return this.#open
  }

  /** Takes the differences as they now stand, writes them down and tells the risk kernel. */
  async #stand(breaks: readonly Break[], days: ReadonlySet<number>): Promise<void> {
    const { risk, logger } = this.#o
    const before = new Set(this.#open.map(breakKey))
    const after = new Set(breaks.map(breakKey))
    for (const one of breaks) {
      if (!before.has(breakKey(one))) logger.error('reconciliation found a difference', { ...one })
    }
    for (const one of this.#open) {
      if (!after.has(breakKey(one))) logger.warn('a difference is cleared', { ...one })
    }
    this.#open = breaks
    this.#openDays = new Set(days)
    this.#slot.write({
      breaks,
      days: [...days],
      unchecked: [...this.#unchecked],
      seen: [...this.#seen],
      explained: [...this.#explained],
    })
    if (!risk) return
    // A difference in the vault is in every symbol. One in a day's interest is in none.
    const everywhere = breaks.some((one) => one.kind === 'vault')
    const symbols = everywhere
      ? INSTRUMENTS.map((instrument) => instrument.id)
      : [...new Set(breaks.flatMap((one) => (one.symbolId === null ? [] : [one.symbolId])))]
    try {
      await risk.breaks(symbols.sort((a, b) => a - b))
      this.#told = true
    } catch (error) {
      this.#told = false
      logger.error('the risk kernel could not be told of the differences', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /** What a look finds twice, the second time after whatever was on its way has arrived. */
  async #twice(look: () => Promise<readonly Break[]>): Promise<readonly Break[]> {
    const first = await look()
    if (first.length === 0) return first
    await this.#o.scheduler.sleep(this.#o.settleMs ?? 5_000)
    const again = new Set(first.map(breakKey))
    return (await look()).filter((one) => again.has(breakKey(one)))
  }

  /** The second layer, once: every provider's statement of a day against the desk's records of that day. */
  async #statementsOnce(day: number): Promise<{ breaks: Break[]; lines: number }> {
    const { desk, providers, clock } = this.#o
    if (!desk) return { breaks: [], lines: 0 }
    const [executions, statements] = await Promise.all([
      desk.executions(dayStartMs(day, clock), dayStartMs(day + 1, clock)),
      Promise.all(providers.ids.map((lpId) => providers.statement(lpId, day))),
    ])
    const breaks: Break[] = []
    let lines = 0
    for (const statement of statements) {
      lines += statement.trades.length
      breaks.push(
        ...matchStatement(
          statement,
          executions,
          interestOf(statement.positions, providers.terms(statement.lpId), (symbolId) =>
            STOCKS.has(symbolId),
          ),
          // Named by its day: a later day's statement says nothing of it, and must not clear it.
        ).map((one) => ({ ...one, day })),
      )
    }
    return { breaks, lines }
  }

  /**
   * The third layer, once: the chain's count, the desk's books and the providers' accounts, and the vault.
   *
   * What the desk names as on its way is held against the chain and the relayer, not taken at its word. The
   * books are read first and the chain after them, in one request: whether the chain has taken each fill
   * the books name is of the block of the chain's own counts. A fill counts by what the relayer's
   * transaction that carries it moves the clients' net position by, as the node shows the transaction: the
   * desk names the transaction, and its size is the chain's. A fill the books hold and the chain has not
   * taken counts only so. Every piece explains a difference for as long as a fill may take to settle after
   * it was first seen named, and a difference that pieces explained at every look for some minutes stands.
   *
   * What it asks is bounded. A fill explains a difference in its own symbol or nowhere, and a symbol whose
   * counts agree needs nothing explained. A transaction is asked for only in a symbol whose counts differ,
   * and a look holds no more than `MOST_NAMED_FILLS` fills against the chain. Where the desk names more, the
   * chain's counts are read once first, one request more, and only the fills named in a symbol whose counts
   * differ are held; where those are more than the bound, each such symbol whose counts still differ is a
   * difference, and none of them is read or asked for. Nothing named in a symbol whose counts agree is a
   * difference, however many.
   */
  async #countsOnce(): Promise<Break[]> {
    const { reader, desk, providers, scheduler } = this.#o
    if (!desk) return []
    const open = await this.#openPositions('the check')
    const [books, accounts] = await Promise.all([desk.books(), providers.accounts()])
    const positionsNetOf = (symbolId: number): bigint =>
      open
        .filter((one) => Number(one.symbolId) === symbolId)
        .reduce((total, one) => total + one.position.size, 0n)
    /** The symbols whose counts differ by one read of the chain: its own two, or the books from it. */
    const differing = (nets: readonly bigint[]): Set<number> =>
      new Set(
        INSTRUMENTS.filter((instrument, index) => {
          const onchain = nets[index] ?? 0n
          const book = books.find((one) => one.symbolId === instrument.id)
          return positionsNetOf(instrument.id) !== onchain || (book?.client ?? 0n) !== onchain
        }).map((instrument) => instrument.id),
      )
    const all = books.flatMap((book) =>
      (book.fills ?? []).map((fill) => ({ symbolId: book.symbolId, fill })),
    )
    // More named than a look holds: only those in a symbol whose counts differ, by a first read, are held.
    const differedFirst =
      withDigest(all) > MOST_NAMED_FILLS ? differing(await this.#nets(reader.once())) : null
    const candidates =
      differedFirst === null ? all : all.filter(({ symbolId }) => differedFirst.has(symbolId))
    const tooMany = withDigest(candidates) > MOST_NAMED_FILLS
    const named = tooMany ? [] : candidates
    const chain = reader.once()
    const [held, accounted, nets, used] = await Promise.all([
      chain.vaultHeld(),
      chain.vaultAccounted(),
      this.#nets(chain),
      Promise.all(
        named.map(({ fill }) => (fill.digest ? chain.used(fill.digest) : Promise.resolve(false))),
      ),
    ])
    const now = scheduler.now()
    // What is not held is not written down as seen either: what is kept stays as small as a look.
    const heldFills = new Set(named.map(({ fill }) => fill))
    const young = this.#youngPieces(
      books.map((book) => ({
        ...book,
        fills: (book.fills ?? []).filter((fill) => heldFills.has(fill)),
      })),
      now,
    )
    const sides = this.#sidesOf(open)
    // Only where the chain's two counts differ, or the books from the chain, is a transaction asked for.
    const differs = differing(nets)
    const byChain = await Promise.all(
      named.map(({ symbolId, fill }) =>
        differs.has(symbolId) && young.has(pieceOfFill(fill))
          ? this.#onChain(symbolId, fill, sides)
          : Promise.resolve(null),
      ),
    )
    const counts: SymbolCounts[] = INSTRUMENTS.map((instrument, index) => {
      const atProviders = new Map<string, bigint>()
      for (const account of accounts) {
        for (const position of account.positions) {
          if (position.symbolId === instrument.id && position.size !== 0n) {
            atProviders.set(account.lpId, position.size)
          }
        }
      }
      const book = books.find((one) => one.symbolId === instrument.id)
      // What each fill moves the clients' net position by, as the chain bears it out. One it does not explains nothing.
      const fills = named.flatMap(({ symbolId, fill }, at) => {
        const change = byChain[at]
        return symbolId === instrument.id && change !== null && change !== undefined
          ? [{ fill, used: used[at] === true, change }]
          : []
      })
      return {
        symbolId: instrument.id,
        onchainNet: nets[index] ?? 0n,
        positionsNet: positionsNetOf(instrument.id),
        bookClient: book?.client ?? 0n,
        bookHedge: new Map([...(book?.hedge ?? [])].filter(([, size]) => size !== 0n)),
        atProviders,
        booksAhead: fills.flatMap(({ fill, used: isUsed, change }) =>
          fill.posted && !isUsed ? [change] : [],
        ),
        chainAhead: fills.flatMap(({ fill, used: isUsed, change }) =>
          isUsed && !fill.posted ? [change] : [],
        ),
        taken: fills.flatMap(({ used: isUsed, change }) => (isUsed ? [change] : [])),
        hedgesOnTheWay: (book?.hedges ?? []).filter((hedge) =>
          young.has(pieceOfHedge(instrument.id, hedge)),
        ),
      }
    })
    const look = threeWayLook(counts)
    const overBound = tooMany ? this.#tooMany(candidates, differs) : []
    return [
      ...overBound,
      ...look.breaks,
      ...this.#lasting(look, now),
      ...vaultCheck(held, accounted),
    ]
  }

  /** The chain's count of every symbol's clients, in the request that `chain` makes. */
  #nets(chain: DeskReader): Promise<bigint[]> {
    return Promise.all(INSTRUMENTS.map((instrument) => chain.clientNet(BigInt(instrument.id))))
  }

  /**
   * A desk that names more fills as on its way, where the counts differ, than a look holds against the
   * chain: a difference in each such symbol whose counts still differ. None of them was read or asked for.
   */
  #tooMany(
    candidates: readonly { readonly symbolId: number; readonly fill: NamedFill }[],
    differs: ReadonlySet<number>,
  ): Break[] {
    const symbols = new Set(
      candidates
        .filter(({ symbolId, fill }) => fill.digest !== undefined && differs.has(symbolId))
        .map(({ symbolId }) => symbolId),
    )
    return [...symbols].map((symbolId) => ({
      kind: 'position' as const,
      symbolId,
      detail: `the desk names ${String(withDigest(candidates))} fills as on their way where the counts differ, more than the ${String(MOST_NAMED_FILLS)} that a look holds against the chain: none of them is taken`,
    }))
  }

  /**
   * The side of each position that this look reads open, by `account:symbol`, and of each that the look
   * before read open and this one does not, as that one read it: a forced action that closed a position
   * whole took it toward nothing from that side.
   */
  #sidesOf(open: readonly OpenPosition[]): ReadonlyMap<string, bigint> {
    const now = new Map<string, bigint>()
    for (const { account, symbolId, position } of open) {
      if (position.size !== 0n) {
        now.set(`${account.toLowerCase()}:${String(symbolId)}`, position.size > 0n ? 1n : -1n)
      }
    }
    const sides = new Map([...this.#sides, ...now])
    this.#sides = now
    return sides
  }

  /**
   * The pieces the desk names now that it has not named for longer than a fill may take to settle: they
   * may explain a difference. When reconciliation first saw each named is written down. A piece that is
   * named no more is let go of once that is longer ago than a difference that pieces explain may last;
   * one that is still named keeps its first sight, however long it is named.
   */
  #youngPieces(books: Awaited<ReturnType<DeskRecords['books']>>, now: number): Set<string> {
    const onTheWayMs = this.#o.onTheWayMs ?? ON_THE_WAY_MS
    const keepMs = Math.max(this.#o.standAfterMs ?? STAND_AFTER_MS, onTheWayMs)
    const pieces = new Set(
      books.flatMap((book) => [
        ...(book.fills ?? []).filter((fill) => fill.digest !== undefined).map(pieceOfFill),
        ...(book.hedges ?? [])
          .filter((hedge) => hedge.id !== undefined)
          .map((hedge) => pieceOfHedge(book.symbolId, hedge)),
      ]),
    )
    for (const [piece, firstMs] of this.#seen) {
      if (!pieces.has(piece) && now - firstMs > keepMs) this.#seen.delete(piece)
    }
    const young = new Set<string>()
    for (const piece of pieces) {
      const firstMs = this.#seen.get(piece) ?? now
      this.#seen.set(piece, firstMs)
      if (now - firstMs <= onTheWayMs) young.add(piece)
    }
    return young
  }

  /**
   * The differences that what is on its way has explained at every look for some minutes: they stand.
   * A difference keeps its time as long as every look finds it, explained or not.
   */
  #lasting(look: { readonly breaks: Break[]; readonly explained: Break[] }, now: number): Break[] {
    const standAfterMs = this.#o.standAfterMs ?? STAND_AFTER_MS
    const found = new Set([...look.breaks, ...look.explained].map(breakKey))
    for (const key of this.#explained.keys()) {
      if (!found.has(key)) this.#explained.delete(key)
    }
    const stand: Break[] = []
    for (const one of look.explained) {
      const key = breakKey(one)
      const since = this.#explained.get(key) ?? now
      this.#explained.set(key, since)
      if (now - since >= standAfterMs) {
        stand.push({
          ...one,
          detail: `${one.detail}: what the desk named as on its way has explained it at every look since ${new Date(since).toISOString()}`,
        })
      }
    }
    return stand
  }

  /**
   * What a fill that the desk names moves the clients' net position by, as the chain bears it out: the node
   * shows the relayer's transaction that carries it, sent from the relayer's address to the settlement
   * contract, with a fill of the digest the desk names in its symbol. The digest binds the fill's size, so
   * the size is the chain's, whichever transaction took the fill. A client's settlement says its side as
   * well. A forced action takes a position toward nothing, and its side is the position's as reconciliation
   * read it at this look, or at the one before for a position that it closed whole. The desk names the
   * transaction, and the node says what is in it: a transaction of somebody else's, one that carries another
   * fill, or a fill without one, explains nothing.
   * @returns Null where the chain does not bear the fill out.
   */
  async #onChain(
    symbolId: number,
    fill: NamedFill,
    sides: ReadonlyMap<string, bigint>,
  ): Promise<bigint | null> {
    const { reader, scheduler, relayer } = this.#o
    if (!relayer || !fill.txHash || !fill.digest) return null
    let transaction
    try {
      transaction = await scheduler.track(reader.client.getTransaction({ hash: fill.txHash }))
    } catch {
      // The node does not know it.
      return null
    }
    const { settlement } = reader.deployment.contracts
    if (transaction.from.toLowerCase() !== relayer.toLowerCase()) return null
    if (transaction.to?.toLowerCase() !== settlement.toLowerCase()) return null
    let call
    try {
      call = decodeFunctionData({ abi: settlementAbi, data: transaction.input })
    } catch {
      return null
    }
    const domain = domainsOf(reader.deployment).settlement
    if (call.functionName === 'settle' || call.functionName === 'settleLocked') {
      const [order, , carried] = call.args as unknown as readonly [Order, unknown, Fill]
      if (hashFill(domain, carried) !== fill.digest) return null
      if (order.symbolId !== BigInt(symbolId)) return null
      return order.isBuy ? carried.size : -carried.size
    }
    if (!FORCED_CALLS.has(call.functionName)) return null
    const [account, of, , carried] = call.args as unknown as readonly [
      Address,
      bigint,
      bigint,
      Fill,
    ]
    if (hashFill(domain, carried) !== fill.digest || of !== BigInt(symbolId)) return null
    const side = sides.get(`${account.toLowerCase()}:${String(symbolId)}`)
    if (side === undefined) return null
    return side > 0n ? -carried.size : carried.size
  }

  /**
   * Every open position as the chain has it now. The events are read up to now first, for `EVENTS_WAITED_MS` at the most,
   * whether the reading fails or is only slow: then every position reconciliation holds as standing, or has not read, is
   * read again. Without the latest events, after a block gone past, and at its first look since it started,
   * reconciliation also asks the risk kernel which positions stand: one opened in a block nobody heard, a first one or
   * one read closed before, would be missing from the count of its symbol, and close the symbol to everybody else.
   */
  async #openPositions(what: string): Promise<Awaited<ReturnType<PositionIndex['open']>>> {
    const { reader, positions, scheduler, logger } = this.#o
    const looked = await settledWithin(scheduler, positions.sync(), EVENTS_WAITED_MS)
    if (looked.outcome !== 'done') {
      logger.warn(
        `${what} goes on without the latest events: from every position that stands, read again now`,
        {
          looked: looked.outcome,
          ...(looked.outcome === 'failed' ? { error: firstLineOf(looked.error) } : {}),
        },
      )
      positions.everythingChanged()
    }
    // Asked also at the first look of a reconciliation that started: the blocks a watch went past are kept in no store,
    // and one gone past before may hold a fill that nothing will tell of.
    const lastPassed = positions.passed.at(-1)?.atMs
    if (
      looked.outcome !== 'done' ||
      this.#learnedAtMs === Number.NEGATIVE_INFINITY ||
      (lastPassed !== undefined && lastPassed >= this.#learnedAtMs)
    ) {
      await this.#learnFromTheKernel()
    }
    return positions.open(reader)
  }

  /** Notes every position the risk kernel knows to stand that reconciliation did not: each is read with the next ask. */
  async #learnFromTheKernel(): Promise<void> {
    const { risk, positions, scheduler, logger } = this.#o
    if (!risk?.standing) return
    const askedAtMs = scheduler.now()
    let keys: readonly string[]
    try {
      keys = await risk.standing()
    } catch (error) {
      logger.warn(
        'the risk kernel could not say which positions stand: reconciliation counts what it knows',
        {
          error: firstLineOf(error),
        },
      )
      return
    }
    const learned = positions.learn(keys)
    this.#learnedAtMs = askedAtMs
    if (learned > 0) {
      logger.warn('positions that no event told reconciliation of, learned from the risk kernel', {
        learned,
      })
    }
  }

  async #build(day: number): Promise<DailyReport> {
    const { reader, providers, desk, logger, view } = this.#o
    const marks = await this.#marks(day)
    const capital = await this.#capitalAt(marks)
    // The statement of a day says what stood when that day ended, on both sides: what the clients held, by
    // the contract's own record of that moment, and what the desk held with each provider, by the provider's
    // statement of that day. Neither moves with the fills of the day that has begun, so the statement can be
    // built at any time and no fill keeps it out.
    const statements = await Promise.all(
      providers.ids.map((lpId) => providers.statement(lpId, day)),
    )
    // Every symbol's line is asked for at once: one request, and all of one block.
    const chain = reader.once()
    const lines = await Promise.all(
      INSTRUMENTS.map((instrument) => {
        const symbolId = BigInt(instrument.id)
        return Promise.all([
          chain.clientNetAtEndOf(symbolId, BigInt(day)),
          chain.budgetUsed(symbolId, 'long'),
          chain.budgetUsed(symbolId, 'short'),
        ])
      }),
    )
    const symbols: SymbolReport[] = []
    for (const [index, instrument] of INSTRUMENTS.entries()) {
      const symbolId = BigInt(instrument.id)
      const [clientNet, budgetUsedLong, budgetUsedShort] = lines[index] ?? [0n, 0n, 0n]
      let hedgeNet = 0n
      for (const statement of statements) {
        for (const position of statement.positions) {
          if (position.symbolId === instrument.id) hedgeNet += position.size
        }
      }
      // Whether a stock closed locked at a limit, as the exchange closed it: the escape hatch takes the far end
      // of a band for a position frozen locked against it only where this line says so.
      const locked = instrument.kind === 'stock' ? view.closedLocked(instrument.id, day) : null
      symbols.push({
        symbolId,
        clientNet,
        hedgeNet,
        deskInventory: hedgeNet - clientNet,
        budgetUsedLong,
        budgetUsedShort,
        mark: marks.get(instrument.id) ?? 0n,
        closedLocked: locked === 'up' ? LOCK.up : locked === 'down' ? LOCK.down : LOCK.none,
      })
    }
    // The statement goes out whether or not the desk's records can be read: the chain waits for it.
    let checked = desk !== undefined
    let statementLines = 0
    let breaks: Break[] = []
    if (desk) {
      try {
        let lines = 0
        const inStatements = await this.#twice(async () => {
          const found = await this.#statementsOnce(day)
          lines = found.lines
          return found.breaks
        })
        statementLines = lines
        breaks = [...inStatements, ...(await this.#twice(() => this.#countsOnce()))]
      } catch (error) {
        checked = false
        logger.error('the statement goes out unchecked', {
          day,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    const text = JSON.stringify(
      { day, capital, symbols, checked, statementLines, breaks },
      (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
    )
    return {
      day,
      capital,
      symbols,
      checked,
      statementLines,
      breaks,
      reportHash: keccak256(toHex(text)),
    }
  }

  /**
   * The mark of each symbol for a day's statement: a stock's official close if the exchange
   * has one, otherwise where reconciliation sees the market now. Always inside the band the
   * contract holds, which is what the contract checks.
   */
  async #marks(day: number): Promise<Map<number, Px>> {
    const { reader, view } = this.#o
    const marks = new Map<number, Px>()
    const chain = reader.once()
    const bands = await Promise.all(
      INSTRUMENTS.map((instrument) => chain.symbol(BigInt(instrument.id))),
    )
    for (const [index, instrument] of INSTRUMENTS.entries()) {
      const onchain = bands[index]?.day
      if (!onchain) continue
      const seen =
        (instrument.kind === 'stock' ? view.officialClose(instrument.id, day) : null) ??
        view.mark(instrument.id).px
      marks.set(instrument.id, clamp(seen ?? onchain.base, onchain.low, onchain.high))
    }
    return marks
  }

  async #capitalAt(marks: ReadonlyMap<number, Px>): Promise<Capital> {
    const { reader, providers } = this.#o
    const fxPx = marks.get(FX_SYMBOL) ?? 1n
    const accounts: ProviderAccount[] = (await providers.accounts()).map((account) => ({
      cashPx: account.cashPx,
      positions: account.positions.flatMap((position) => {
        const markPx = marks.get(position.symbolId)
        // Every symbol has a mark here, its day's base at the least. A position without one is left out, not valued at nothing.
        return markPx === undefined
          ? []
          : [{ size: position.size, costPx: position.costPx, markPx }]
      }),
    }))
    // The whole book as the chain has it at this moment: the events are read up to now first, for a while at the most.
    const open = await this.#openPositions('the statement')
    return capitalOf({
      inVault: await reader.deskCapital(),
      providers: accounts,
      clients: open.map(({ symbolId, position }) => {
        const markPx = marks.get(Number(symbolId)) ?? position.entryPrice
        return {
          size: position.size,
          entryPx: position.entryPrice,
          margin: position.margin,
          markPx,
          fxPx: Number(symbolId) === FX_SYMBOL ? markPx : fxPx,
        }
      }),
      fxPx,
    })
  }
}
