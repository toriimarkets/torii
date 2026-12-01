import {
  hedgeLevels,
  midOf,
  sweep,
  unitCost,
  type HedgeLeg,
  type Mark,
  type MarketView,
  type PriceSource,
  type SourceBook,
  type Sweep,
} from '@desk/marketdata'
import {
  clockAt,
  divCeil,
  divFloor,
  hedgesByClass,
  INSTRUMENTS,
  inventoryCapUnits,
  nextLimitStepPx,
  notionalUsd,
  RISK,
  shareRoom,
  STARTING_VALUES,
  toUsdDown,
  toUsdUp,
  USD_UNITS,
  type AssetClass,
  type ClassHedges,
  type ClockConfig,
  type HedgeHolding,
  type Instrument,
  type Px,
} from '@desk/params'
import type { RelayApi } from '@desk/relayer'
import type { ForcedExecutor, LockEnd, Reservation, RiskApi, StressLevel } from '@desk/risk'
import {
  memoryStore,
  settledWithin,
  type Logger,
  type Scheduler,
  type Store,
  type Journal,
} from '@desk/runtime'
import {
  failingOf,
  FORCED_ACTION,
  hashFill,
  hashForced,
  hashLockRelease,
  hashOrder,
  hashOrderLock,
  hashQuote,
  hedgeRefOf,
  internalRecord,
  InvalidRequestError,
  NoLongerKeptError,
  NotSentError,
  PATH,
  REDUCTION_LOCK,
  signerOf,
  WouldRevertError,
  type ChainWatch,
  type DeskCalls,
  type DeskEvent,
  type DeskReader,
  type DeskExecution,
  type Domains,
  type Fill,
  type Forced,
  type HedgeExecution,
  type HedgeRecord,
  type HedgeVenue,
  type Order,
  type OrderLock,
  type PathId,
  type PositionIndex,
  type Quote,
  type RejectReason,
  type Rejection,
  type SendRequest,
  type SentTransaction,
  type SignedQuote,
  type WatchFailing,
} from '@desk/sdk'
import { zeroAddress, zeroHash, type Address, type Hex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { Books } from './books.ts'
import { Declarations, type DeclarationKept } from './declarations.ts'
import { Levels, type LevelsKept } from './levels.ts'
import { Depositors, type DepositorKept } from './depositors.ts'
import { Remembered, type RememberedKept } from './remembered.ts'
import { Financing } from './financing.ts'
import { History, type ActivityRecord, type HistoryEntry } from './history.ts'
import { ClientScores, InventoryLedger, SlippageBudget } from './instant.ts'
import { clientPrice, hedgeLimit, pastWorst } from './pricing.ts'
import {
  EngineLog,
  type FillPlan,
  type MadeLock,
  type HedgePurpose,
  type Posting,
  type SentOrder,
  type Unfinished,
} from './record.ts'
import { route, type RoutePiece } from './route.ts'
import { inventorySkewPx, quotePrice, SpreadEngine, type SpreadFactors } from './spread.ts'
import { FaucetHour, type FaucetHourKept } from './faucet-hour.ts'
import { TurnedAway, type TurnedAwayKept } from './turned-away.ts'
import {
  DEFAULT_ENGINE_CONFIG,
  type BooksNow,
  type EngineConfig,
  type FillReport,
  type FirstPiece,
  type OrderResult,
} from './types.ts'

export interface EngineOptions {
  readonly reader: DeskReader
  readonly domains: Domains
  readonly calls: DeskCalls
  /** Signs fills. */
  readonly deskKey: PrivateKeyAccount
  readonly risk: RiskApi
  readonly relay: RelayApi
  readonly venue: HedgeVenue
  /** The engine's own view of the market. */
  readonly view: MarketView
  /** The engine's own index of every open position. Overnight interest is charged on them. */
  readonly positions: PositionIndex
  /**
   * The engine's own watch of the chain's events. A client who leaves through the escape hatch
   * closes a position without the engine: this is how the engine hears of it.
   */
  readonly watch: ChainWatch
  readonly clock: ClockConfig
  readonly scheduler: Scheduler
  readonly logger: Logger
  readonly config?: EngineConfig
  /**
   * Where the engine writes down what it is about to do, so that a restart loses nothing.
   * Default: memory, which lasts as long as the process does.
   */
  readonly store?: Store
}

const BY_ID = new Map(INSTRUMENTS.map((instrument) => [BigInt(instrument.id), instrument]))
const FX_SYMBOL = 1
const abs = (value: bigint): bigint => (value < 0n ? -value : value)

/**
 * The three reductions of a client's position that the desk makes without an order, by why: the
 * margin no longer reaches, the position's side stands over its budget, or its owner asked the
 * desk to close it. Each is a fill of the desk's own that names its action.
 */
const FORCED_REDUCTION = {
  margin: {
    action: FORCED_ACTION.forceReduce,
    call: 'forceReduce',
    kind: 'forced',
    note: 'forced reduction',
    name: 'a forced reduction',
  },
  budget: {
    action: FORCED_ACTION.reduceForBudget,
    call: 'reduceForBudget',
    kind: 'budget',
    note: 'reduction for the budget',
    name: 'a reduction for the budget',
  },
  request: {
    action: FORCED_ACTION.closeOnRequest,
    call: 'closeOnRequest',
    kind: 'request',
    note: 'closed at the request of its owner',
    name: 'a close on request',
  },
} as const
/**
 * The locks of the three reductions, which the desk makes onchain before it closes its hedge for one.
 * Whatever margin lands after the lock stops neither a reduction by force nor one for the budget, and a
 * request taken back after it does not stop the close it asked for. Each lock holds the profit its fill
 * can pay against the hour's ceiling on credit, as an order's lock does, so that nobody else's profit
 * makes that fill fail after its hedge: its fill is held to the lock's price or worse for the client, and
 * to its FX rate.
 */
const LOCKED_FIRST = {
  margin: {
    action: FORCED_ACTION.lockReduction,
    call: 'lockReduction',
    kind: REDUCTION_LOCK.byForce,
  },
  budget: {
    action: FORCED_ACTION.lockBudgetReduction,
    call: 'lockBudgetReduction',
    kind: REDUCTION_LOCK.forTheBudget,
  },
  request: {
    action: FORCED_ACTION.lockCloseOnRequest,
    call: 'lockCloseOnRequest',
    kind: REDUCTION_LOCK.onRequest,
  },
} as const
/** A lock of a reduction that stands on a position: until when, and the price and FX rate its fill is held to. */
interface ReductionLocked {
  readonly until: bigint
  readonly price: Px
  readonly fxRate: Px
}
/** A lock of a reduction that still stands for this long is used again, and no new one is made. */
const STANDING_LOCK_SECONDS = 5n
/** The events after which a client's position, or the request to close it, is no longer what it was. */
const POSITION_EVENTS: ReadonlySet<string> = new Set([
  'Filled',
  'ForceReduced',
  'TakenOver',
  'EscapeClosed',
  'MarginAdded',
  'InterestCharged',
  'CloseRequested',
  'CloseRequestTakenBack',
])
const reject = (reason: RejectReason, detail: string): Rejection => ({ ok: false, reason, detail })
/** What an order is told that was worked already and is sent again, whoever sends it. */
export const WORKED_ALREADY =
  'This order was worked already. An order is worked once: sign a new one.'
/** An order that was worked already and is sent again. */
const USED = reject('ORDER_USED', WORKED_ALREADY)
/** The vault's events that change what it holds for an account: its collateral, or a withdrawal of it. */
const VAULT_ACCOUNT_EVENTS: ReadonlySet<string> = new Set([
  'Deposited',
  'WithdrawRequested',
  'WithdrawCancelled',
  'Withdrawn',
  'EscapeWithdrawn',
])
/** An order stays noted as worked this long past its expiry: longer than any fill of it may take to settle. */
const WORKED_KEPT_MS = 60_000

/** A leg of a hedge on its way to its provider: sent and not answered, or executed and in no posting yet. */
interface LegOnTheWay {
  readonly venue: string
  readonly symbolId: number
  /** Units, positive where the desk buys. */
  readonly units: bigint
}

/** The units of a symbol on their way to a provider. */
function unitsOnTheWay(legs: readonly LegOnTheWay[], venue: string, symbolId: number): bigint {
  let units = 0n
  for (const leg of legs) {
    if (leg.venue === venue && leg.symbolId === symbolId) units += leg.units
  }
  return units
}
/** The most orders that wait in the line of one position. An order is valid for seconds, so a longer line is no use to its sender. */
const MOST_ORDERS_WAITING = 4

/** A session key the desk saw registered or retired, as the engine writes it down. */
type SessionRecord =
  | {
      readonly t: 'registered'
      readonly trader: Address
      readonly key: Address
      readonly validUntil: bigint
    }
  | { readonly t: 'retired'; readonly trader: Address; readonly key: Address }

const sessionKeyOf = (trader: Address, key: Address): string =>
  `${trader.toLowerCase()}:${key.toLowerCase()}`

/**
 * The line of one position: one piece of work at a time, in the order it came, except that
 * what the desk does by force goes ahead of every order that waits.
 */
export class PositionLine {
  readonly #forced: (() => void)[] = []
  readonly #orders: (() => void)[] = []
  readonly #onEmpty: () => void
  #busy = false

  /** @param onEmpty Called when nothing is being worked on and nothing waits. */
  constructor(onEmpty: () => void) {
    this.#onEmpty = onEmpty
  }

  get ordersWaiting(): number {
    return this.#orders.length
  }

  take<T>(work: () => Promise<T>, forced: boolean): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        work().then(
          (value) => {
            resolve(value)
            this.#next()
          },
          (error: unknown) => {
            reject(error instanceof Error ? error : new Error(String(error)))
            this.#next()
          },
        )
      }
      if (this.#busy) (forced ? this.#forced : this.#orders).push(start)
      else {
        this.#busy = true
        start()
      }
    })
  }

  #next(): void {
    const next = this.#forced.shift() ?? this.#orders.shift()
    if (next) next()
    else {
      this.#busy = false
      this.#onEmpty()
    }
  }
}

/** What one source shows, as the engine's view hands it out. */
interface ProviderBook {
  readonly source: PriceSource
  readonly book: SourceBook
}

/** A book as far as the first units of one side reach: what a provider may take of a hedge and no more. */
function upTo(book: SourceBook, isBuy: boolean, units: bigint): SourceBook {
  let left = units
  const cut = (levels: SourceBook['asks']): SourceBook['asks'] =>
    levels.flatMap((level) => {
      const size = level.size < left ? level.size : left
      left -= size
      return size > 0n ? [{ ...level, size }] : []
    })
  // To hedge a client's buy the desk buys, so it takes asks.
  return isBuy ? { ...book, asks: cut(book.asks) } : { ...book, bids: cut(book.bids) }
}

/** What a hedge came to: the records of it, and what it cost. */
interface Hedged {
  readonly records: HedgeRecord[]
  /** The engine's id of the order behind each record, in the same order. */
  readonly orders: string[]
  readonly size: bigint
  readonly notionalPx: bigint
  readonly commissionPx: bigint
  /** The providers that filled nothing of what they were sent. */
  readonly refusedBy: readonly string[]
}

/**
 * The engine: it prices, hedges and fills.
 *
 * Each order takes one of four paths, by one decision made when it arrives. On two of them
 * the hedge is done before the client is filled: the engine reads what a hedge would cost,
 * asks the risk kernel whether a fill like that fits, sends the hedge, and fills the client
 * at the hedge price plus its markup, never past the order's worst price. On the other two
 * the desk's own book takes the other side, after a fixed delay and at the hedgeable price
 * of that moment, within a cap on what the desk may hold.
 *
 * Either way the desk and the risk kernel both sign the fill and the relayer submits it.
 * The client is told at once: the settlement follows. If a hedge fills and its fill cannot
 * be settled, the hedge is an error and is closed at once.
 */
export class Engine implements ForcedExecutor {
  readonly books = new Books()
  /** What the chain has taken of clients' fills, forced reductions, takeovers and interest: for a client's own history and for the public numbers. */
  readonly history: History
  /**
   * The addresses that are turned away from the open API: by the operator for a day, by the desk itself
   * for an hour. Kept through a restart.
   */
  readonly turnedAway: TurnedAway
  /** The faucet's grants of the last hour, which the open API holds to its most. Kept through a restart. */
  readonly faucetHour: FaucetHour
  /**
   * The session keys registered through the desk in the last hour, by the network address that asked:
   * counted as the faucet's grants are, in a slot of their own, so that a restart keeps the hour.
   */
  readonly sessionHour: FaucetHour
  /**
   * The accounts that the chain's events showed to have deposited, on the vault directly too. An account that is
   * not among them, and that the desk keeps nothing of, holds nothing. Kept through a restart.
   */
  readonly depositors: Depositors
  /** The accounts the faucet paid, or found paid, that neither deposited nor traded: kept through a restart. */
  readonly remembered: Remembered
  /**
   * The accounts whose owners declared that they are not U.S. persons and not in the United States: the open API
   * takes the first opening of an account after its declaration. Kept through a restart.
   */
  readonly declarations: Declarations
  /**
   * The take profits and stop losses of positions, each holding a close request its account's own key signed. The open
   * API sends one when the reference price reaches its level. Kept through a restart.
   */
  readonly levels: Levels
  /** What the desk holds for itself, lot by lot. */
  readonly inventory = new InventoryLedger()
  readonly scores = new ClientScores()
  readonly slippage: SlippageBudget
  /** Overnight interest: what was charged, and the charging of each new day. */
  readonly financing: Financing
  /** How much each price has been moving, and what widens each spread right now. */
  readonly spread: SpreadEngine
  readonly #o: EngineOptions
  readonly #config: EngineConfig
  /** Per provider: when the engine last said that its margin account is as full as the desk lets it get. */
  readonly #fullSaidAtMs = new Map<string, number>()
  /** Per provider: when the engine last said that it holds as much of an asset class's hedges as one provider may. */
  readonly #shareSaidAtMs = new Map<string, number>()
  /** How many providers the hedges of each asset class can be sent to. Read once. */
  #providerCounts: Record<AssetClass, number> | undefined
  readonly #hedgingInventory = new Set<number>()
  /** Per position: the order or forced action that is being worked on, and those waiting behind it. */
  readonly #lines = new Map<string, PositionLine>()
  /** Who waits for the line of a position to be empty, by the position. */
  readonly #whenFree = new Map<string, (() => void)[]>()
  /**
   * The session keys the desk has seen registered, as `trader:key` in lower case, with the
   * second each ends in. Written down, so that an engine that starts again still knows them.
   */
  readonly #sessions = new Map<string, bigint>()
  /** The session keys that were retired. An event of the chain that is heard a second time does not bring one back. */
  readonly #retired = new Set<string>()
  readonly #sessionLog: Journal<SessionRecord>
  /** Per position: its last fill that was sent to the chain, until a block has taken it. */
  readonly #settling = new Map<string, Promise<void>>()
  /**
   * The transaction the relayer sent each client's fill in, by the fill's digest, while the fill is on its
   * way: reconciliation asks the node for it. Not written down: the chain says what became of the fill.
   */
  readonly #sentIn = new Map<Hex, Hex>()
  /**
   * Orders the engine has worked, by hash, with the moment each can no longer be filled. An order
   * and its signature are public once a fill of it is in a block, and anybody may send them again.
   */
  readonly #worked = new Map<Hex, number>()
  /** The network address each order came from through the open API, by its key, for as long as the order is worked. */
  readonly #sourceOf = new WeakMap<Order, string>()
  /** The exits through the escape hatch that are in the books, each by its transaction, account and symbol. */
  readonly #exits = new Set<string>()
  #lookedForExitsAtMs = 0
  /**
   * Per position, the block of the newest event of it that the engine has heard: a reading of the position
   * of a block before that one is older than what the engine knows of it.
   */
  readonly #heardOf = new Map<string, bigint>()
  /**
   * The newest block whose events an engine before this one had heard when this one was made: as far as
   * the watch's cursor says. Nothing heard before it is heard again, so no reading of a block before it
   * counts as current for any position.
   */
  readonly #heardBefore: bigint
  /**
   * The latest block the watch went past without its events: any position may have changed in it, so no reading of
   * a block before it counts as current for any position.
   */
  #passedFloor = -1n
  /** The engine's own record: what it is about to do, and what came of it. */
  readonly #log: EngineLog
  /** The executions that providers reported to the desk in the last simulated days, in the order the reports came. */
  readonly #executions: DeskExecution[] = []
  /** From when on the engine keeps executions. Asked for older ones, it says that it does not have them. */
  #executionsFromMs = Number.NEGATIVE_INFINITY
  #quoteSequence = 0
  /** How many times the engine has started before. Part of every id it gives an order, so that none comes twice. */
  readonly #boot: number
  /** What the record left unfinished when this engine was made. Dealt with when it starts. */
  #unfinished: Unfinished
  /** Starting up on what an earlier engine left: until that is finished and the books balance, nothing is opened. */
  #recovering = false
  /** The look of the events that closes on request last waited for, and since when. */
  #awaitedLook: { readonly look: Promise<void>; readonly sinceMs: number } | undefined
  /** Hedge orders whose answer never came. The provider is asked what became of them. */
  readonly #unanswered = new Map<string, SentOrder>()
  /**
   * Locks that no fill followed and whose release did not go through, each with when the engine tries
   * again. A lock stays written down as not ended until the chain shows it gone: once its time is over
   * it is released with `releaseLock`, which needs nobody's signature.
   */
  readonly #leftToTime = new Map<Hex, { readonly made: MadeLock; atMs: number }>()
  #releasingLeft = false
  #askingAboutOrders = false
  #sweepingErrors = false
  #errorsSweptAtMs = 0
  #started = false
  #running = false
  #orderSequence = 0
  #forcedSequence = 0
  #lastFx: Px | null = null

  constructor(options: EngineOptions) {
    this.#o = options
    this.#config = options.config ?? DEFAULT_ENGINE_CONFIG
    this.financing = new Financing(options, this.books, this.#config.overnight, (item, txHash) => {
      this.history.append({
        timeMs: options.scheduler.now(),
        kind: 'interest',
        account: item.account,
        symbolId: Number(item.symbolId),
        isBuy: item.amount > 0n,
        size: 0n,
        price: 0n,
        fxRate: 0n,
        amount: item.amount < 0n ? -item.amount : item.amount,
        txHash,
      })
    })
    this.spread = new SpreadEngine(this.#config.spread)
    this.slippage = new SlippageBudget(
      STARTING_VALUES.dailySlippageBudgetBps,
      this.#config.slippageFloorUsd,
    )
    // What an earlier engine wrote down is read first: the books, the desk's own lots, the day's figures and
    // the scores are where it left them before this one does anything.
    const store = options.store ?? memoryStore()
    this.history = new History(store.segments<HistoryEntry>('history'), {
      dayOf: (timeMs) => clockAt(Math.max(timeMs, options.clock.epochMs), options.clock).day,
      days: store.segments<ActivityRecord>('activity'),
    })
    this.turnedAway = new TurnedAway(
      store.slot<TurnedAwayKept>('turned-away'),
      options.scheduler.now,
    )
    this.faucetHour = new FaucetHour(
      store.slot<FaucetHourKept>('faucet-hour'),
      options.scheduler.now,
    )
    this.sessionHour = new FaucetHour(
      store.slot<FaucetHourKept>('session-hour'),
      options.scheduler.now,
    )
    this.#sessionLog = store.journal<SessionRecord>('sessions')
    for (const record of this.#sessionLog.read()) this.#takeSession(record)
    this.depositors = new Depositors(store.journal<DepositorKept>('depositors'))
    this.remembered = new Remembered(store.journal<RememberedKept>('remembered'))
    this.declarations = new Declarations(store.journal<DeclarationKept>('declarations'))
    this.levels = new Levels(store.slot<Readonly<Record<string, LevelsKept>>>('levels'))
    // Every change of a position reaches the history: a fill that opens or adds takes the position's levels away.
    this.history.on((entry) => {
      this.levels.heard(entry)
    })
    this.levels.onDropped((levels, why) => {
      options.logger.info('the take profit and stop loss of a position were taken away', {
        symbolId: levels.symbolId,
        why,
      })
    })
    this.#log = new EngineLog(store.segments('engine'), store.slot('engine-state'))
    // The executions of the last days first: they are older than what the state was written down with.
    this.#log.earlierExecutions((record, commissionPx) => {
      this.#executions.push({ record, commissionPx })
    })
    this.#unfinished = this.#log.replay({
      restore: (state) => {
        this.books.restore(state.books)
        for (const exit of state.exits) this.#exits.add(exit)
        this.inventory.restore(state.inventory)
        this.slippage.restore(state.slippage)
        this.scores.restore(state.scores)
      },
      posting: (posting) => {
        this.#apply(posting)
      },
      score: (account, bps) => {
        this.scores.record(account, bps)
      },
      execution: (record, commissionPx) => {
        this.#executions.push({ record, commissionPx })
      },
    })
    this.#executionsFromMs = this.#log.keptFromMs
    this.#forgetOldExecutions()
    this.#boot = this.#unfinished.boots
    this.#heardBefore = options.watch.nextBlock - 1n
    // Heard from here on, and first of all at the start: what the hatch did while no engine ran.
    options.watch.on((events) => {
      this.#heard(events)
    })
    options.watch.onPassed((block) => {
      if (block > this.#passedFloor) this.#passedFloor = block
    })
  }

  /** The blocks the engine's watch went past because the node would not serve their events, the latest last. */
  get eventsPassed(): readonly {
    readonly block: number
    readonly atMs: number
    readonly unread: readonly string[]
  }[] {
    return this.#o.watch.passed.map((one) => ({
      block: Number(one.block),
      atMs: one.atMs,
      unread: one.unread,
    }))
  }

  /**
   * Since when every look of the engine's watch at the chain's events has failed, and the block it stands at. Null while
   * its last look read through. The engine looks when it needs the events, and at the least every ten minutes.
   */
  get eventsFailing(): WatchFailing | null {
    return failingOf(this.#o.watch.failing)
  }

  /**
   * Every execution at a liquidity provider that the desk has in its records, by the
   * provider's time: from `fromMs` up to, but not including, `toMs`. This is the desk's side
   * of what reconciliation holds against the providers' statements.
   *
   * The engine keeps the executions of the last simulated days, and says so when it is asked for
   * older ones: an empty answer would read as "the desk did nothing then".
   * @throws {NoLongerKeptError} if the stretch begins before what the engine still keeps.
   */
  executions(fromMs: number, toMs: number): DeskExecution[] {
    if (fromMs < this.#executionsFromMs) {
      throw new NoLongerKeptError(
        'the engine no longer keeps the executions of that time: it keeps those of the last days',
      )
    }
    return this.#executions.filter(
      ({ record }) => record.timeMs >= BigInt(fromMs) && record.timeMs < BigInt(toMs),
    )
  }

  /**
   * The books of every symbol at this moment, with what is on its way.
   *
   * The books, the chain and the providers never say the same thing at one instant while orders are
   * worked: a fill is in the books when it is sent and on the chain a block later, a forced action
   * the other way round, and a hedge is at its provider before its posting. Whoever holds the three
   * against each other must know what is between them, or takes two fills that are on their way at
   * two looks for one difference that stands.
   */
  booksNow(): BooksNow[] {
    const { fills, executions, unanswered } = this.#log.onTheWay()
    // What the relayer said of fills that are no longer on their way is let go of.
    const onTheWay = new Set(fills.map(({ plan }) => plan.digest))
    for (const digest of this.#sentIn.keys()) {
      if (!onTheWay.has(digest)) this.#sentIn.delete(digest)
    }
    return INSTRUMENTS.map((instrument) => {
      const { client, hedge } = this.books.of(instrument.id)
      const symbolId = BigInt(instrument.id)
      return {
        symbolId: instrument.id,
        client,
        hedge,
        fills: fills.flatMap(({ plan, posted }) => {
          const change = plan.posting.entries
            .filter((entry) => entry.symbolId === instrument.id)
            .reduce((sum, entry) => sum + entry.client, 0n)
          if (change === 0n) return []
          const txHash = this.#sentIn.get(plan.digest)
          return [{ client: change, posted, digest: plan.digest, ...(txHash ? { txHash } : {}) }]
        }),
        hedges: [
          ...executions
            .filter((record) => record.symbolId === symbolId)
            .map((record) => ({
              venue: record.venue,
              size: record.isBuy ? record.size : -record.size,
              upTo: false,
              id: record.reportId,
            })),
          ...unanswered
            .filter((order) => order.symbolId === instrument.id)
            .map((order) => ({
              venue: order.venue,
              size: order.isBuy ? order.size : -order.size,
              upTo: true,
              id: order.orderId,
            })),
        ],
      }
    })
  }

  /** Lets go of the executions that are older than the engine keeps them. */
  #forgetOldExecutions(): void {
    const { scheduler, clock } = this.#o
    const from = scheduler.now() - EXECUTIONS_KEPT_DAYS * clock.daySeconds * 1_000
    if (from <= this.#executionsFromMs) return
    let drop = 0
    while ((this.#executions[drop]?.record.timeMs ?? BigInt(from)) < BigInt(from)) drop += 1
    if (drop > 0) this.#executions.splice(0, drop)
    this.#executionsFromMs = from
  }

  /**
   * Writes down where the books, the lots, the day's figures and the scores stand, and begins a new
   * part of the journal: once a simulated day, and sooner if the journal has taken very many records.
   * An engine that starts reads that and what came after it, however long the desk has run.
   */
  #writeDownIfDue(): void {
    const { scheduler, clock } = this.#o
    const now = scheduler.now()
    if (now < clock.epochMs) return
    const written = this.#log.writtenAtMs
    const dueByDay =
      this.#log.sinceWritten > 0 &&
      (written === null || written < clock.epochMs
        ? clockAt(now, clock).day > 0
        : clockAt(now, clock).day > clockAt(written, clock).day)
    if (!dueByDay && this.#log.sinceWritten < RECORDS_BEFORE_WRITING_DOWN) return
    this.#log.writeDown(
      {
        books: this.books.snapshot(),
        exits: [...this.#exits],
        inventory: this.inventory.snapshot(),
        slippage: this.slippage.snapshot(),
        scores: this.scores.snapshot(),
      },
      now,
    )
    this.books.beginAnew()
    this.#forgetOldExecutions()
    this.#o.logger.info('the engine wrote its state down and began a new part of its journal', {
      day: clockAt(now, clock).day,
    })
  }

  /** The chain has taken a fill: that is written down, and the client's history shows it from now on. */
  #taken(plan: FillPlan, txHash: Hex | null): void {
    this.#log.append({ t: 'closed', digest: plan.digest, settled: true })
    if (plan.told) this.history.append({ ...plan.told, txHash })
  }

  /**
   * Writes down what a provider made of an order, and keeps the execution if there was one. What it
   * executed counts against its provider's room from here until a posting accounts for it.
   */
  #answered(orderId: string, execution: HedgeExecution | undefined): void {
    const record = execution?.record ?? null
    const commissionPx = execution?.commissionPx ?? 0n
    this.#log.append({ t: 'answered', orderId, record, commissionPx })
    if (record) this.#executions.push({ record, commissionPx })
  }

  /** Whether the engine is still finishing what an earlier one left. Until it has, nothing is opened. */
  get recovering(): boolean {
    return this.#recovering
  }

  /**
   * Books the exits through the escape hatch that the chain's events tell of.
   *
   * `escapeClose` takes a position off the chain with nobody's signature, so no fill of the
   * engine's goes with it. The clients' book goes down by the position, and the hedge that
   * covered it covers nobody: it is the desk's own from here, in the error book, and the sweep
   * of that book closes it. Without this entry the books never agree with the chain again.
   *
   * The watch may hand an event out twice, and an engine that starts again hears events it
   * heard before. The posting names the exit, and an exit that is named in the books is left
   * alone.
   */
  #heard(events: readonly DeskEvent[]): void {
    const { scheduler, logger } = this.#o
    for (const event of events) {
      if (event.contract === 'vault') {
        this.#heardOfTheVault(event)
        continue
      }
      if (event.contract !== 'settlement') continue
      if (POSITION_EVENTS.has(event.eventName)) {
        const args = event.args as { trader?: Address; account?: Address; symbolId?: bigint }
        const account = args.trader ?? args.account
        if (account !== undefined && args.symbolId !== undefined) {
          const key = `${account.toLowerCase()}:${args.symbolId}`
          if ((this.#heardOf.get(key) ?? -1n) < event.blockNumber) {
            this.#heardOf.set(key, event.blockNumber)
          }
        }
      }
      // A session key that the chain knows and the engine does not: one that was registered with the
      // contract directly, or every key in use for an engine that has lost its record. The contract
      // registers a key once, so its owner could not register it again through the desk. The chain's
      // own event is as good as the desk's having seen the registration.
      if (event.eventName === 'SessionRegistered') {
        const { trader, key, validUntil } = event.args
        if (this.#sessions.get(sessionKeyOf(trader, key)) !== validUntil) {
          this.noteSession(trader, key, validUntil)
        }
        continue
      }
      if (event.eventName === 'SessionRevoked') {
        const { trader, key } = event.args
        if (!this.#retired.has(sessionKeyOf(trader, key))) this.forgetSession(trader, key)
        continue
      }
      if (event.eventName !== 'EscapeClosed') continue
      const { account, symbolId, size, mark, fxMark } = event.args
      const exit = `${event.transactionHash}:${account.toLowerCase()}:${symbolId}`
      if (size === 0n || this.#exits.has(exit)) continue
      const now = scheduler.now()
      this.#post({
        timeMs: now,
        exit,
        entries: [
          {
            timeMs: now,
            kind: 'escape',
            symbolId: Number(symbolId),
            client: -size,
            hedge: 0n,
            own: 'error',
            clientPx: mark,
            note: 'a client left through the escape hatch',
          },
        ],
      })
      this.history.append({
        timeMs: now,
        kind: 'escape',
        account,
        symbolId: Number(symbolId),
        // From the client's side: a long that leaves is sold.
        isBuy: size < 0n,
        size: abs(size),
        price: mark,
        fxRate: fxMark,
        amount: fxMark > 0n ? usdOf(mark * abs(size), fxMark) : 0n,
        txHash: event.transactionHash,
      })
      logger.warn('a client left through the escape hatch: the hedge behind it is closed', {
        symbolId: Number(symbolId),
        size: size.toString(),
      })
    }
  }

  /**
   * What the vault's events say of an account. Deposits that reach the least margin make the account one that
   * holds something, which is written down, whether the desk sent them or the account's owner sent them to the
   * vault directly, and a payment out of the vault ends that, which is written down as well. And whatever
   * moves an account's collateral or its withdrawal tells whoever keeps what it read of the account to read it
   * again, at the event's block or later.
   */
  #heardOfTheVault(event: DeskEvent): void {
    if (!VAULT_ACCOUNT_EVENTS.has(event.eventName)) return
    const { trader } = event.args as { trader?: Address }
    if (trader === undefined) return
    // A read of a block before this event says nothing of what it did: the record takes no verdict of it.
    this.depositors.heard(trader, event.blockNumber)
    if (event.eventName === 'Deposited') {
      const { amount } = event.args as { amount?: bigint }
      this.depositors.note(trader, amount ?? 0n, event.blockNumber)
    }
    // Money out of the vault ends the record's vouching for the account, not its knowing: the open API reads it, and
    // the read decides. Only for an account the record names or that traded: a millionth in and out by a wallet made
    // for the purpose makes nobody one the desk knows.
    if (
      (event.eventName === 'Withdrawn' || event.eventName === 'EscapeWithdrawn') &&
      (this.depositors.names(trader) || this.history.of(trader, 1).length > 0)
    ) {
      this.depositors.paidOut(trader, event.blockNumber)
    }
    this.history.touch(trader, event.blockNumber)
  }

  /**
   * Reads the chain's events up to now. An exit through the escape hatch among them is booked
   * as it is heard, and a deposit made on the vault directly is known from then on. The risk kernel
   * asks for this when its own watch has seen either.
   */
  lookForExits = async (): Promise<void> => {
    this.#lookedForExitsAtMs = this.#o.scheduler.now()
    await this.#o.watch.look()
  }

  /** Writes a posting down, then makes it. */
  #post(posting: Posting): void {
    this.#log.append({ t: 'post', posting })
    this.#apply(posting)
  }

  /** Makes a posting: the books, the desk's own lots and the day's slippage figures move together. */
  #apply(posting: Posting): void {
    const { clock } = this.#o
    for (const entry of posting.entries) this.books.post(entry)
    if (posting.exit) this.#exits.add(posting.exit)
    const day = posting.timeMs >= clock.epochMs ? clockAt(posting.timeMs, clock).day : 0
    for (const lot of posting.lots ?? []) {
      const result = this.inventory.apply(lot.symbolId, lot.change, lot.px, posting.timeMs)
      if (lot.fxPx > 0n) this.slippage.addResult(day, usdOf(result, lot.fxPx))
    }
    if (posting.incomeUsd !== undefined) this.slippage.addIncome(day, posting.incomeUsd)
  }

  /** An id for an order or an entry that no engine before this one has given. */
  #id(prefix: string): string {
    const number = (this.#orderSequence += 1)
    return this.#boot === 0 ? `${prefix}${number}` : `${prefix}${this.#boot}-${number}`
  }

  /** Starts looking after the desk's own book: what it holds unhedged is hedged when it is too much or too old. */
  start(): void {
    if (this.#running) return
    this.#running = true
    if (!this.#started) {
      this.#started = true
      this.#log.append({ t: 'boot', timeMs: this.#o.scheduler.now() })
      // An engine that ran before may have left something unfinished. And any engine, the first one too,
      // holds its books against the chain and the providers before it opens anything: one that has lost
      // its record finds positions there that its books do not know.
      this.#recovering = true
      this.#o.scheduler.spawn(() => this.#recover())
    }
    const tick = (): void => {
      if (!this.#running) return
      this.#o.scheduler.setTimeout(tick, 1_000)
      // The risk kernel must know the engine is there: it closes every symbol if it stops hearing this.
      this.#o.risk.heartbeat()
      // The desk's own book and the error book are looked after once the engine knows what an earlier one
      // left: before that it would hedge a book that an unanswered order is about to change.
      if (!this.#recovering) {
        if (this.inventory.symbols.length > 0)
          this.#o.scheduler.spawn(() => this.#manageInventory())
        this.#o.scheduler.spawn(() => this.#sweepErrors())
      }
      if (this.#unanswered.size > 0) this.#o.scheduler.spawn(() => this.#askAboutOrders())
      // A lock whose release did not go through holds a client's margin for nothing until it is released.
      if (this.#leftToTime.size > 0) this.#o.scheduler.spawn(() => this.#releaseLeftToTime())
      // The kernel says when it has seen an exit through the hatch. This look is for a kernel that is away.
      if (this.#o.scheduler.now() - this.#lookedForExitsAtMs >= EXIT_LOOK_MS) {
        this.#o.scheduler.spawn(() => this.lookForExits().catch(() => undefined))
      }
      this.financing.tick()
      this.#writeDownIfDue()
      if (this.#o.scheduler.now() >= this.#o.clock.epochMs) {
        // A simulated day that is over is written down for the public numbers, and the history begins a new part.
        this.history.turnTo(clockAt(this.#o.scheduler.now(), this.#o.clock).day)
      }
      // The spread engine measures how much each price moves from one look a second.
      const now = this.#o.scheduler.now()
      if (now >= this.#o.clock.epochMs) {
        for (const instrument of INSTRUMENTS) {
          this.spread.sample(instrument, now, this.#o.view.mark(instrument.id).px)
        }
      }
    }
    tick()
  }

  /** Stops answering. To everything else this looks like the process being gone. */
  stop(): void {
    this.#running = false
  }

  /** Whether the engine takes orders and carries out what the risk kernel decides. */
  get running(): boolean {
    return this.#running
  }

  #mustRun(): void {
    if (!this.#running) throw new Error('the engine is not running')
  }

  /**
   * Takes a client's order and fills what it can of it at once.
   * @throws {InvalidRequestError} for an order that is malformed: no market condition explains it.
   */
  /**
   * @param source The network address the order came from through the open API, by its key: the risk kernel holds the
   * positions that the orders of one address open to that address's share. Left out for an order sent otherwise.
   * @param barred Why the order may open nothing, as the open API found for where it came from or for its account:
   * what it closes is filled, and the rest is refused for this. Left out for an order that may open.
   */
  async submitOrder(
    order: Order,
    clientSig: Hex,
    source?: string,
    barred?: Rejection,
  ): Promise<OrderResult> {
    this.#mustRun()
    const instrument = this.#validate(order)
    if (source !== undefined) this.#sourceOf.set(order, source)
    const orderHash = hashOrder(this.#o.domains.settlement, order)
    // Who signed is recovered here, from the order and the signature alone, before the order costs the desk
    // anything: no request to a node, no call to the risk kernel, no place in the line of its trader's position.
    this.#mustBeSignedFor(order, orderHash, clientSig)
    if (!this.#o.risk.alive()) {
      return {
        ...reject(
          'RISK_KERNEL_UNAVAILABLE',
          'The risk kernel is not running. Nothing settles without it.',
        ),
        status: 'rejected',
      }
    }
    if (!this.#o.relay.alive()) {
      return {
        ...reject('FROZEN', 'The relayer is not running. Nothing can reach the chain.'),
        status: 'rejected',
      }
    }
    if (this.#isWorked(orderHash)) return { ...USED, status: 'rejected' }
    if (this.#waiting(order.trader, order.symbolId) >= MOST_ORDERS_WAITING) {
      return {
        ...reject(
          'RATE_LIMIT',
          'Too many orders of this account in this symbol are waiting. Send it again in a moment.',
        ),
        status: 'rejected',
      }
    }
    return this.#inTurn(order.trader, order.symbolId, () =>
      // It may have been worked while this sending of it waited in the line.
      this.#isWorked(orderHash)
        ? Promise.resolve<OrderResult>({ ...USED, status: 'rejected' })
        : this.#work(instrument, order, clientSig, order.reduceOnly ? undefined : barred),
    )
  }

  /** Where an order came from, as the risk kernel is told it with the order: nothing for one sent otherwise. */
  #sourceFor(order: Order): { readonly source?: string } {
    const source = this.#sourceOf.get(order)
    return source === undefined ? {} : { source }
  }

  /**
   * Holds an order to what `submitOrder` asks of it before it costs anything: that it is well formed,
   * and that its trader's own key signed it or a session key the desk knows. For whoever counts
   * something against the trader before the order is worked: without this, anybody could have it
   * counted against an address that signed nothing.
   * @throws {InvalidRequestError} otherwise.
   */
  mustBeSigned(order: Order, clientSig: Hex): void {
    this.#validate(order)
    this.#mustBeSignedFor(order, hashOrder(this.#o.domains.settlement, order), clientSig)
  }

  /**
   * Whether a key signs for a trader as far as the desk knows: it is the trader's own, or a session key
   * that was registered for the trader through the desk and has not ended. A key the desk does not know
   * may still be one the contracts take, such as a smart account's: this says only what is known here.
   */
  signsFor(trader: Address, signer: Address): boolean {
    if (signer.toLowerCase() === trader.toLowerCase()) return true
    const until = this.#sessions.get(sessionKeyOf(trader, signer))
    return until !== undefined && BigInt(Math.floor(this.#o.scheduler.now() / 1_000)) <= until
  }

  /**
   * Whether the engine is working on a position, or has work waiting for it. What is kept of the
   * position elsewhere is then about to change.
   */
  busyWith(account: Address, symbolId: bigint): boolean {
    return this.#lines.has(`${account.toLowerCase()}:${symbolId}`)
  }

  /**
   * Whether an order was worked already, from the moment the risk kernel held room for a fill of it until no
   * fill of it can settle any more. Sent again then, it is a replay, whoever sends it: an order and its signature
   * are public once a fill of it is in a block. Asks nothing, and is kept by this engine alone: one that starts
   * again knows of none, and the risk kernel's count of each order holds the fills.
   */
  workedAlready(order: Order): boolean {
    return this.#isWorked(hashOrder(this.#o.domains.settlement, order))
  }

  /** Whether an order was worked already. An order is worked once, whoever sends it again. */
  #isWorked(orderHash: Hex): boolean {
    const now = this.#o.scheduler.now()
    for (const [hash, untilMs] of this.#worked) {
      if (untilMs < now) this.#worked.delete(hash)
    }
    return this.#worked.has(orderHash)
  }

  /**
   * Notes an order as worked, from the moment the risk kernel has held room for a fill of it:
   * by then the kernel has seen that its trader signed it. Kept until no fill of it can settle
   * any more. The kernel keeps its own count of each order, which a restart of the engine
   * does not lose.
   */
  #works(order: Order): void {
    this.#worked.set(
      hashOrder(this.#o.domains.settlement, order),
      Number(order.expiry) * 1_000 + WORKED_KEPT_MS,
    )
  }

  /**
   * Works on one thing at a time for a position: an order, or a forced action. What comes
   * while another is under way waits for it.
   *
   * An order is split by what the position is, and each of its fills is tried against the
   * latest block before it is sent. Two pieces of work on one position at once would each
   * read a position that the other is about to change.
   *
   * What the desk must do to a position by force goes ahead of the orders that wait: a client
   * must not be able to put off a reduction of its own position by sending orders.
   */
  #inTurn<T>(
    account: Address,
    symbolId: bigint,
    work: () => Promise<T>,
    forced = false,
  ): Promise<T> {
    const key = `${account.toLowerCase()}:${symbolId}`
    let line = this.#lines.get(key)
    if (!line) {
      line = new PositionLine(() => {
        this.#lines.delete(key)
        const waiting = this.#whenFree.get(key) ?? []
        this.#whenFree.delete(key)
        for (const wake of waiting) wake()
      })
      this.#lines.set(key, line)
    }
    return line.take(work, forced)
  }

  /**
   * Waits until nothing is worked on in a position and nothing waits in its line, for `withinMs` at the
   * most. Whoever judges an order by what is kept of a position waits for it: until then what is kept is
   * about to change.
   * @returns Whether the position is free.
   */
  whenFree(account: Address, symbolId: bigint, withinMs: number): Promise<boolean> {
    const key = `${account.toLowerCase()}:${symbolId}`
    if (!this.#lines.has(key)) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      let told = false
      const tell = (free: boolean): void => {
        if (told) return
        told = true
        resolve(free)
      }
      this.#whenFree.set(key, [
        ...(this.#whenFree.get(key) ?? []),
        () => {
          tell(true)
        },
      ])
      this.#o.scheduler.setTimeout(() => {
        tell(false)
      }, withinMs)
    })
  }

  /** How many orders wait in the line of a position. */
  #waiting(account: Address, symbolId: bigint): number {
    return this.#lines.get(`${account.toLowerCase()}:${symbolId}`)?.ordersWaiting ?? 0
  }

  // ------------------------------------------------------------------ who may sign for a trader

  /**
   * An order is taken if its trader's own key signed it, or a session key that the desk has
   * seen registered for that trader and that outlives the order. Anything else is refused as
   * malformed, at no cost.
   *
   * The risk kernel checks the same against the chain before it holds room, and the
   * contract checks it when the fill settles. This first look is the one that costs nothing.
   * A smart account trades through a session key, which it registers with its own kind of
   * signature.
   *
   * @throws {InvalidRequestError} otherwise.
   */
  #mustBeSignedFor(order: Order, orderHash: Hex, clientSig: Hex): void {
    let signer: Address
    try {
      signer = signerOf(orderHash, clientSig)
    } catch {
      throw new InvalidRequestError('the signature on the order cannot be read')
    }
    if (signer.toLowerCase() === order.trader.toLowerCase()) return
    const until = this.#sessions.get(sessionKeyOf(order.trader, signer))
    if (until !== undefined && order.expiry <= until) return
    throw new InvalidRequestError(
      'the order is not signed by its trader, nor by a session key that was registered through the desk',
    )
  }

  /**
   * What the engine knows of a session key of a trader: live, registered and not retired, whatever its time;
   * retired; or unknown. The chain's events tell it of a key registered or retired on the contract directly when
   * it reads them, every ten minutes by itself and at once when the kernel hears of a deposit or an exit, and its
   * record outlives a restart.
   */
  sessionOf(trader: Address, key: Address): 'live' | 'retired' | 'unknown' {
    const id = sessionKeyOf(trader, key)
    if (this.#retired.has(id)) return 'retired'
    return this.#sessions.has(id) ? 'live' : 'unknown'
  }

  /** A session key was registered for a trader through the desk: its orders are taken until it ends. */
  noteSession(trader: Address, key: Address, validUntil: bigint): void {
    const record: SessionRecord = { t: 'registered', trader, key, validUntil }
    this.#sessionLog.append(record)
    this.#takeSession(record)
  }

  /** A session key was retired through the desk. */
  forgetSession(trader: Address, key: Address): void {
    const record: SessionRecord = { t: 'retired', trader, key }
    this.#sessionLog.append(record)
    this.#takeSession(record)
  }

  #takeSession(record: SessionRecord): void {
    const key = sessionKeyOf(record.trader, record.key)
    if (record.t === 'retired') {
      this.#sessions.delete(key)
      this.#retired.add(key)
      // A key that was retired is never taken again: the contract registers a key once.
    } else if (!this.#retired.has(key)) this.#sessions.set(key, record.validUntil)
  }

  /**
   * Resolves once the last fill of a position that was sent to the chain is in a block.
   *
   * A fill is tried against the latest block before it is sent. A fill of the same position
   * that is still on its way is not in that block, so the second half of an order that turns
   * a position around would look larger than the position and be refused. A position's fills
   * therefore reach the chain a block apart.
   */
  #settled(account: Address, symbolId: bigint): Promise<void> {
    return this.#settling.get(`${account.toLowerCase()}:${symbolId}`) ?? Promise.resolve()
  }

  /** Notes a fill of a position that was just sent, until a block has taken it or it is known to have failed. */
  #settles(account: Address, symbolId: bigint, mined: Promise<unknown>): void {
    const key = `${account.toLowerCase()}:${symbolId}`
    const done = mined.then(
      () => undefined,
      () => undefined,
    )
    this.#settling.set(key, done)
    void done.then(() => {
      if (this.#settling.get(key) === done) this.#settling.delete(key)
    })
  }

  async #work(
    instrument: Instrument,
    order: Order,
    clientSig: Hex,
    barred: Rejection | undefined,
  ): Promise<OrderResult> {
    await this.#settled(order.trader, order.symbolId)
    // An order that waited behind another may have run out of time.
    if (order.expiry * 1_000n < BigInt(this.#o.scheduler.now())) {
      return {
        ...reject(
          'RATE_LIMIT',
          'Another order of this account in this symbol was still settling. Send it again.',
        ),
        status: 'rejected',
      }
    }
    // A fill never takes a position through zero: an order against a position closes first, then opens.
    const position = await this.#o.reader.position(order.trader, order.symbolId)
    const against = position.size !== 0n && position.size > 0n !== order.isBuy
    const closing = against
      ? abs(position.size) < order.size
        ? abs(position.size)
        : order.size
      : 0n
    // An engine that is still finishing what an earlier one left opens nothing, and nor does an order that the open
    // API bars from opening: what such an order closes is filled, as the position stands in the chain now, and the
    // rest is refused.
    const startingUp = this.#recovering
      ? reject('CLOSE_ONLY', 'The desk is starting up. For a moment positions can only be reduced.')
      : undefined
    const opensNothing = barred ?? startingUp
    const opening = order.reduceOnly || opensNothing ? 0n : order.size - closing
    const parts = [closing, opening].filter((size) => size > 0n)
    if (parts.length === 0) {
      if (opensNothing) return { ...opensNothing, status: 'rejected' }
      throw new InvalidRequestError('a reduce-only order needs a position to reduce')
    }

    const fills: FillReport[] = []
    let rest: Rejection | undefined =
      opensNothing && !order.reduceOnly && closing < order.size ? opensNothing : undefined
    route: for (const size of parts) {
      for (const piece of this.#route(instrument, order, size)) {
        // A piece is worked once the piece before it is in a block. The risk kernel judges what a fill does
        // to a position against the position as the chain has it, and against it with every fill on its
        // way: while the two differ, the last odd lot of an order would be held to the margin of a
        // position that starts with it.
        await this.#settled(order.trader, order.symbolId)
        // The pieces of an order reach the chain a block apart, and a hedged piece is locked first. An order
        // that runs out of time between two of them keeps what was filled, and says what was not.
        if (fills.length > 0 && order.expiry * 1_000n < BigInt(this.#o.scheduler.now())) {
          rest = reject(
            'ORDER_USED',
            'The order ran out of time before all of it was filled. Sign a new one for the rest.',
          )
          break route
        }
        const outcome = await this.#fillPiece(instrument, order, clientSig, piece)
        if ('ok' in outcome) {
          rest = outcome
          break route
        }
        fills.push(outcome)
        if (outcome.size < piece.size) break route
      }
    }
    const filled = fills.reduce((sum, fill) => sum + fill.size, 0n)
    if (fills.length === 0) {
      const why = rest ?? reject('HEDGE_UNAVAILABLE', 'The desk could not cover the order.')
      return { ...why, status: 'rejected' }
    }
    return { status: 'filled', fills, unfilled: order.size - filled, ...(rest ? { rest } : {}) }
  }

  /**
   * What the engine would try first of an order that only opens, as things stand: the first piece of the
   * order's route, how much of that piece it could fill now, and at what price. A piece the desk's own
   * book takes is taken whole, at the price the desk quotes for it. One that is hedged, and one the desk's
   * own book cannot price, is taken as far as the providers show room for it, and a provider whose share
   * the whole of it would take past what the desk allows itself shows none. The engine works an order's
   * pieces in turn and stops at the first that fills nothing, so an order whose first piece fills nothing
   * fills nothing. It reads nothing of the chain, and it is an indication: an order is worked against what
   * the providers show when it is worked.
   * @returns Null if no symbol has the order's id.
   */
  firstPiece(order: Order): FirstPiece | null {
    const instrument = BY_ID.get(order.symbolId)
    if (!instrument) return null
    const [piece] = this.#route(instrument, order, order.size)
    if (!piece) return null
    if (piece.path === PATH.internalOffset || piece.path === PATH.inventoryBuffer) {
      const skewPx =
        piece.path === PATH.inventoryBuffer ? this.#skew(instrument, order.isBuy, piece.size) : 0n
      const priced = this.#priceNow(instrument, order.isBuy, piece.size, skewPx)
      if (priced)
        return { path: piece.path, size: piece.size, takes: piece.size, price: priced.price }
    }
    const { mark, books } = this.#o.view.look(instrument.id)
    const side = order.isBuy ? 'buy' : 'sell'
    const open = this.#withRoom(instrument, order.isBuy, piece.size, books)
    const planned =
      piece.path === PATH.firmQuote
        ? firmQuoteFor(order.isBuy, open, piece.size)
        : sweep(hedgeLevels(side, open), piece.size)
    if (!planned || planned.size === 0n) {
      return { path: piece.path, size: piece.size, takes: 0n, price: null }
    }
    return {
      path: piece.path,
      size: piece.size,
      takes: planned.size,
      price: this.#quote(instrument, order.isBuy, unitCost(side, planned), mark.px, 0n),
    }
  }

  /**
   * What the desk would fill a size at right now: the cost of hedging it plus the markup.
   * Null if nothing can be hedged. It is an indication. The fill is priced off the hedge
   * that is actually done, or off the hedgeable price at the moment of the fill.
   */
  indicate(symbolId: number, isBuy: boolean, size: bigint): Px | null {
    const instrument = BY_ID.get(BigInt(symbolId))
    if (!instrument) throw new InvalidRequestError(`no symbol has the id ${symbolId}`)
    return this.#priceNow(instrument, isBuy, size)?.price ?? null
  }

  /**
   * A two-way quote for one size, signed with the desk's key: what a client who sells that
   * size would get and what one who buys it would pay, right now. A side the desk cannot
   * hedge shows zero.
   *
   * On alert a quote stands half as long. The client's software sets an order's worst price
   * from it. The fill itself is priced off the hedge that is done.
   */
  async quote(symbolId: number, size: bigint): Promise<SignedQuote> {
    const instrument = BY_ID.get(BigInt(symbolId))
    if (!instrument) throw new InvalidRequestError(`no symbol has the id ${symbolId}`)
    if (size <= 0n || size % instrument.sizeStep !== 0n) {
      throw new InvalidRequestError('the size is not one this symbol trades in')
    }
    const { scheduler, risk, deskKey, domains } = this.#o
    const now = scheduler.now()
    const life =
      risk.stressOf(symbolId) >= 1 ? STARTING_VALUES.alertQuoteLifeMs : STARTING_VALUES.quoteLifeMs
    const quote: Quote = {
      symbolId: BigInt(symbolId),
      size,
      bid: this.#priceNow(instrument, false, size)?.price ?? 0n,
      ask: this.#priceNow(instrument, true, size)?.price ?? 0n,
      issuedAt: BigInt(now),
      validUntil: BigInt(now + life),
      // The start it was given in, and its number in that start: no two quotes share both.
      quoteId: (BigInt(this.#boot) << 48n) | BigInt((this.#quoteSequence += 1)),
    }
    const signature = await deskKey.sign({ hash: hashQuote(domains.settlement, quote) })
    return { quote, signature }
  }

  /** How strained the risk kernel says a symbol is, as the engine was last told. Without the kernel: 1. */
  stressOf(symbolId: number): StressLevel {
    return this.#o.risk.stressOf(symbolId)
  }

  /**
   * The sizes the desk quotes a symbol in right now, smallest first. On alert the largest
   * are not quoted.
   */
  quoteSizes(symbolId: number): readonly bigint[] {
    const instrument = BY_ID.get(BigInt(symbolId))
    if (!instrument) throw new InvalidRequestError(`no symbol has the id ${symbolId}`)
    const sizes = STARTING_VALUES.quoteSizes[instrument.kind]
    return this.#o.risk.stressOf(symbolId) >= 1
      ? sizes.slice(0, STARTING_VALUES.alertQuoteSizes)
      : sizes
  }

  /**
   * The largest size the desk quotes a side of a symbol in right now, in steps of the smallest
   * size it quotes: what its providers' books can hedge (`hedge`), up to the largest size it
   * quotes at all (`sizes`), which is smaller on alert. `by` says which of the two holds it. A
   * hedge that a size can take, a smaller one can take too. Null: not even the smallest.
   */
  largestQuote(
    symbolId: number,
    isBuy: boolean,
  ): { readonly size: bigint; readonly by: 'hedge' | 'sizes' } | null {
    const instrument = BY_ID.get(BigInt(symbolId))
    if (!instrument) throw new InvalidRequestError(`no symbol has the id ${symbolId}`)
    const sizes = this.quoteSizes(symbolId)
    const step = sizes[0] ?? instrument.sizeStep
    const top = sizes.at(-1) ?? step
    const hedged = (steps: bigint): boolean =>
      this.#priceNow(instrument, isBuy, steps * step) !== null
    if (hedged(top / step)) return { size: top, by: 'sizes' }
    if (!hedged(1n)) return null
    // The largest number of steps that can be hedged: one that can, and one that cannot.
    let can = 1n
    let cannot = top / step
    while (cannot - can > 1n) {
      const middle = (can + cannot) / 2n
      if (hedged(middle)) can = middle
      else cannot = middle
    }
    return { size: can * step, by: 'hedge' }
  }

  /**
   * The reference price of a symbol as the engine sees it right now, with the sources that
   * entered it, those dropped for being off the market, and those that show nothing.
   */
  markOf(symbolId: number): Mark {
    return this.#o.view.mark(symbolId)
  }

  /** The hedge cost of a size right now and the client's price that follows from it. Null if the size cannot be covered. */
  #priceNow(
    instrument: Instrument,
    isBuy: boolean,
    size: bigint,
    skewPx: Px = 0n,
  ): { cost: Px; price: Px } | null {
    const side = isBuy ? 'buy' : 'sell'
    const { mark, books } = this.#o.view.look(instrument.id)
    const planned = sweep(hedgeLevels(side, this.#withRoom(instrument, isBuy, size, books)), size)
    if (planned.size < size) return null
    const cost = unitCost(side, planned)
    return { cost, price: this.#quote(instrument, isBuy, cost, mark.px, skewPx) }
  }

  /**
   * The providers a hedge may go to. Two limits keep the desk from leaning on one provider
   * more than it has decided to.
   *
   * Its margin account: a provider takes the hedge if its account would still be inside the
   * share the desk allows itself after the whole hedge, or if the hedge takes margin off it.
   * The provider's own limit is further out. This one keeps the desk away from it.
   *
   * Its share of the hedges of the asset class: a provider takes of a hedge only what leaves it, once
   * its own leg has landed, with no more than half of the class with that leg in it, or than the floor
   * if that is more (`shareRoom`): its book is cut to that, and a provider with no room takes none of
   * it. In a class of any size that enough providers hedge. A hedge that takes exposure off it still
   * goes there. A forced action does not come through here at all.
   */
  #withRoom(
    instrument: Instrument,
    isBuy: boolean,
    size: bigint,
    books: readonly ProviderBook[],
  ): readonly ProviderBook[] {
    const roomOf = this.#roomFor(instrument, isBuy, size)
    return books.flatMap((one): ProviderBook[] => {
      const units = roomOf(one.source)
      if (units === null) return [one]
      if (units === 0n) return []
      return [{ source: one.source, book: upTo(one.book, isBuy, units) }]
    })
  }

  /**
   * How much of a hedge of `size` each provider may take by the two limits of `#withRoom`, at this
   * moment: null where neither binds, otherwise the most units, nothing where it may take none. The legs
   * on their way to a provider, sent and not answered or executed and in no posting yet, are judged as if
   * they land and the other providers' do not, for as long as they are on their way.
   */
  #roomFor(
    instrument: Instrument,
    isBuy: boolean,
    size: bigint,
  ): (source: PriceSource) => bigint | null {
    const { venue, logger, scheduler } = this.#o
    const change = { symbolId: BigInt(instrument.id), size: isBuy ? size : -size }
    const held = this.books.of(instrument.id).hedge
    const ofClass = this.hedgeShares()[instrument.kind]
    const providers = this.#providersOf(instrument.kind)
    const floor = this.shareFloor
    const legs = this.#legsOnTheWay()
    /** Says something about a provider, once a minute at most. */
    const say = (saidAt: Map<string, number>, id: string, what: string, fields: object): void => {
      const now = scheduler.now()
      if (now - (saidAt.get(id) ?? -60_000) < 60_000) return
      saidAt.set(id, now)
      logger.warn(what, { venue: id, ...fields })
    }
    // What the whole hedge is worth, for the share it would leave each provider with.
    const markPx = this.#o.view.mark(instrument.id).px
    const fxPx =
      instrument.id === FX_SYMBOL ? markPx : (this.#o.view.mark(FX_SYMBOL).px ?? this.#lastFx)
    const hedge = markPx === null || fxPx === null ? null : notionalUsd(size, markPx, fxPx)
    return (source) => {
      if (!source.tradable) return null
      const before = venue.margin(source.id)
      const after = venue.margin(source.id, change)
      const fits =
        after.usedPx <= before.usedPx ||
        after.usedPx * 10_000n <= after.limitPx * RISK.lpMaxMarginUseBps
      if (!fits) {
        say(
          this.#fullSaidAtMs,
          source.id,
          'a provider is at the share of its margin account the desk allows itself',
          { usedPx: before.usedPx, limitPx: before.limitPx },
        )
        return 0n
      }
      // What it holds, and what it will hold once the legs on their way to it land: the leg adds to either.
      const posted = held.get(source.id) ?? 0n
      const addsTo = (now: bigint): boolean => {
        const then = now + change.size
        return (then < 0n ? -then : then) > (now < 0n ? -now : now)
      }
      const coming = unitsOnTheWay(legs, source.id, instrument.id)
      if (!addsTo(posted) && !addsTo(posted + coming)) return null
      // Legs on their way to it count in its part and in the class.
      const comingNotional = this.#notionalOnTheWay(legs, source.id, instrument.kind)
      const part = (ofClass.byVenue.get(source.id) ?? 0n) + comingNotional
      const full = (): bigint => {
        say(
          this.#shareSaidAtMs,
          source.id,
          'a provider holds as much of the hedges of its asset class as one provider may',
          { assetClass: instrument.kind, held: part, ofAll: ofClass.total },
        )
        return 0n
      }
      // Its own leg must leave it with no more than its share, or the floor: it takes what fits, and the
      // rest of the hedge goes to the others.
      const room = shareRoom(part, ofClass.total + comingNotional, providers, floor)
      if (room === null) return null
      if (room === 0n) return full()
      if (hedge === null || room >= hedge) return null
      const most = (room * size) / hedge
      const units = most - (most % source.lotSize)
      return units > 0n ? units : full()
    }
  }

  /**
   * The size a planned leg may be sent for now, by its provider's room of this moment with the legs on
   * their way to it: as planned where nothing binds, less where the room is less, nothing where it has none.
   */
  #sizeWithRoom(instrument: Instrument, isBuy: boolean, leg: HedgeLeg): bigint {
    const source = this.#o.view.sourcesFor(instrument.id).find((one) => one.id === leg.sourceId)
    if (!source) return leg.size
    const units = this.#roomFor(instrument, isBuy, leg.size)(source)
    if (units === null) return leg.size
    return units < leg.size ? units : leg.size
  }

  /**
   * The legs of hedges on their way to the providers, as the journal has them: an order sent and not
   * answered, at its size, and what an answered one executed, until a posting accounts for it, the fill's
   * or the error book's when the fill does not settle. However long that takes: a fill whose path stalls
   * leaves its leg at the provider all the while. An engine that starts again reads them from the journal.
   */
  #legsOnTheWay(): readonly LegOnTheWay[] {
    const { executions, unanswered } = this.#log.onTheWay()
    return [
      ...unanswered.map((order) => ({
        venue: order.venue,
        symbolId: order.symbolId,
        units: order.isBuy ? order.size : -order.size,
      })),
      ...executions.map((record) => ({
        venue: record.venue,
        symbolId: Number(record.symbolId),
        units: record.isBuy ? record.size : -record.size,
      })),
    ]
  }

  /**
   * What the legs on their way to a provider in an asset class are worth, gross, at the marks of this
   * moment: each counts in full, as if it adds to what the provider holds.
   */
  #notionalOnTheWay(legs: readonly LegOnTheWay[], venue: string, assetClass: AssetClass): bigint {
    const { view } = this.#o
    const bySymbol = new Map<number, bigint>()
    for (const leg of legs) {
      if (leg.venue !== venue || BY_ID.get(BigInt(leg.symbolId))?.kind !== assetClass) continue
      const units = leg.units < 0n ? -leg.units : leg.units
      bySymbol.set(leg.symbolId, (bySymbol.get(leg.symbolId) ?? 0n) + units)
    }
    const fxNow = view.mark(FX_SYMBOL).px ?? this.#lastFx
    let notional = 0n
    for (const [symbolId, units] of bySymbol) {
      const markPx = view.mark(symbolId).px
      const fxPx = symbolId === FX_SYMBOL ? markPx : fxNow
      if (markPx !== null && fxPx !== null) notional += notionalUsd(units, markPx, fxPx)
    }
    return notional
  }

  /**
   * What one provider may hold of an asset class's hedges whatever its share of the class, in
   * collateral: the floor of `shareRoom`.
   */
  get shareFloor(): bigint {
    return this.#config.lpShareFloorUsd * USD_UNITS
  }

  /**
   * What the desk holds at each provider by asset class, as gross open hedge notional at the
   * marks of this moment, from the desk's own books.
   */
  hedgeShares(): Record<AssetClass, ClassHedges> {
    const { view } = this.#o
    const holdings: HedgeHolding[] = []
    for (const instrument of INSTRUMENTS) {
      for (const [venue, size] of this.books.of(instrument.id).hedge) {
        holdings.push({ venue, symbolId: instrument.id, size })
      }
    }
    const fxNow = view.mark(FX_SYMBOL).px ?? this.#lastFx
    return hedgesByClass(
      holdings,
      (symbolId) => BY_ID.get(BigInt(symbolId))?.kind,
      (symbolId) => {
        const markPx = view.mark(symbolId).px
        const fxPx = symbolId === FX_SYMBOL ? markPx : fxNow
        return markPx === null || fxPx === null ? null : { markPx, fxPx }
      },
    )
  }

  /** How many providers the hedges of an asset class can be sent to. */
  providersOf(assetClass: AssetClass): number {
    return this.#providersOf(assetClass)
  }

  #providersOf(assetClass: AssetClass): number {
    if (!this.#providerCounts) {
      const ids: Record<AssetClass, Set<string>> = {
        fx: new Set(),
        index: new Set(),
        stock: new Set(),
      }
      for (const instrument of INSTRUMENTS) {
        for (const source of this.#o.view.sourcesFor(instrument.id)) {
          if (source.tradable) ids[instrument.kind].add(source.id)
        }
      }
      this.#providerCounts = {
        fx: ids.fx.size,
        index: ids.index.size,
        stock: ids.stock.size,
      }
    }
    return this.#providerCounts[assetClass]
  }

  /** What the desk's own inventory adds to the price of a fill on its own book. */
  #skew(instrument: Instrument, isBuy: boolean, size: bigint): Px {
    const { view } = this.#o
    const midPx = view.mark(instrument.id).px
    const fxPx = instrument.kind === 'fx' ? midPx : (view.mark(FX_SYMBOL).px ?? this.#lastFx)
    if (midPx === null || fxPx === null) return 0n
    return inventorySkewPx(
      midPx,
      this.inventory.sizeOf(instrument.id),
      // A client's buy takes from the desk.
      isBuy ? -size : size,
      inventoryCapUnits(instrument, midPx, fxPx),
      this.#config.spread.maxSkewCentiBps[instrument.kind],
    )
  }

  /** What widens a symbol's spread right now: volatility, session and event. */
  spreadOf(symbolId: number): SpreadFactors {
    const instrument = BY_ID.get(BigInt(symbolId))
    if (!instrument) throw new InvalidRequestError(`no symbol has the id ${symbolId}`)
    const { scheduler, clock, risk } = this.#o
    const now = scheduler.now()
    return this.spread.factors(
      instrument,
      clockAt(now, clock).phase,
      now,
      risk.stressOf(instrument.id),
    )
  }

  /**
   * The client's price for a hedge cost: the cost plus the markup, widened by what the
   * spread engine says and by what the desk's inventory adds. Never better than the cost
   * plus the markup.
   * @param midPx The reference price. Without one the price is the cost plus the markup.
   */
  #quote(instrument: Instrument, isBuy: boolean, unitCostPx: Px, midPx: Px | null, skewPx: Px): Px {
    const { kind } = instrument
    const factors = this.spreadOf(instrument.id)
    if (this.spread.changed(instrument.id, factors.pct)) {
      this.#o.logger.info('spread changed', { symbolId: instrument.id, ...factors })
    }
    return quotePrice({
      isBuy,
      unitCostPx,
      midPx: midPx ?? unitCostPx,
      markupCentiBps: this.#config.markupCentiBps[kind],
      floorCentiBps: midPx === null ? 0n : this.#config.spread.floorCentiBps[kind],
      factorPct: midPx === null ? 100n : factors.pct,
      skewPx,
      maxOverHedgeCentiBps: this.#config.spread.maxOverHedgeCentiBps[kind],
      gridPx: this.#config.priceGridPx[kind],
    })
  }

  // ------------------------------------------------------------------ which path

  /** The one decision that sends each piece of an order down a path. */
  #route(instrument: Instrument, order: Order, size: bigint): RoutePiece[] {
    const { view, scheduler, clock } = this.#o
    const state = clockAt(scheduler.now(), clock)
    const { mark, books } = view.look(instrument.id)
    const fxPx = instrument.kind === 'fx' ? mark.px : (view.mark(FX_SYMBOL).px ?? this.#lastFx)
    const isStock = instrument.kind === 'stock'
    // The buffer is for calm times: every kind of source in line, the market open in full, the day's budget intact.
    const calm = mark.px !== null && !mark.held && mark.outliers.length === 0 && mark.classes >= 2
    const sessionOpen = isStock ? state.stocks === 'open' : state.indexFx === 'open'
    const bufferOpen = calm && sessionOpen && this.slippage.intact(state.day)
    const inventoryCap =
      mark.px !== null && fxPx !== null ? inventoryCapUnits(instrument, mark.px, fxPx) : 0n
    // A firm quote is filled as shown, for the size of its first level, and whole: by a provider that has
    // room for all of it. Where none has, the order is hedged first, with what each provider has room for.
    let firmSize = 0n
    for (const { source, book } of isStock
      ? []
      : this.#withRoom(instrument, order.isBuy, size, books)) {
      if (!source.firm || !source.tradable) continue
      const first = (order.isBuy ? book.asks : book.bids)[0]
      if (first && first.size > firmSize) firmSize = first.size
    }
    let smallSize = 0n
    if (!isStock && mark.px !== null && fxPx !== null) {
      smallSize =
        instrument.kind === 'fx'
          ? this.#config.smallOrderUsd
          : (this.#config.smallOrderUsd * fxPx) / mark.px
    }
    return route({
      kind: instrument.kind,
      isBuy: order.isBuy,
      size,
      inventory: this.inventory.sizeOf(instrument.id),
      inventoryCap,
      // On alert nothing is filled without a hedge: neither against the desk's own book nor into it.
      clientNormal:
        this.scores.isNormal(order.trader) && this.#o.risk.stressOf(instrument.id) === 0,
      bufferOpen,
      boardLot: isStock ? RISK.boardLotShares : 0n,
      firmSize,
      smallSize,
    })
  }

  #fillPiece(
    instrument: Instrument,
    order: Order,
    clientSig: Hex,
    piece: RoutePiece,
  ): Promise<FillReport | Rejection> {
    if (piece.path === PATH.hedgeFirst || piece.path === PATH.firmQuote) {
      return this.#hedged(instrument, order, clientSig, piece.size, piece.path === PATH.firmQuote)
    }
    return this.#instant(instrument, order, clientSig, piece.size, piece.path)
  }

  // ------------------------------------------------------------------ the hedge goes first

  /**
   * Fills a piece of an order after its hedge: by sweeping what the providers show, or by
   * taking one provider's firm quote.
   */
  async #hedged(
    instrument: Instrument,
    order: Order,
    clientSig: Hex,
    size: bigint,
    firm: boolean,
  ): Promise<FillReport | Rejection> {
    const { view, risk, scheduler } = this.#o
    // The piece is locked before its hedge. A lock sent in the order's last second can reach a block of the
    // next one, and is refused there for its time after the desk has paid for it: nothing is asked of
    // anybody for an order whose last second has begun.
    const nowSeconds = BigInt(Math.floor(scheduler.now() / 1_000))
    if (order.expiry < nowSeconds + this.#config.leastValidityToLockSeconds) {
      return reject(
        'ORDER_USED',
        'The order has too little time left to be locked before its hedge. Sign a new one.',
      )
    }
    const kind = instrument.kind
    const { mark, books } = view.look(instrument.id)
    const side = order.isBuy ? 'buy' : 'sell'
    const open = this.#withRoom(instrument, order.isBuy, size, books)
    const quote = firm ? firmQuoteFor(order.isBuy, open, size) : null
    if (firm && !quote)
      return reject('HEDGE_UNAVAILABLE', 'No firm quote covers the size any more.')
    const planned = quote ?? sweep(hedgeLevels(side, open), size)
    if (planned.size === 0n) {
      return reject(
        'HEDGE_UNAVAILABLE',
        'No liquidity provider shows a price the desk could hedge at.',
      )
    }
    const expected = this.#quote(instrument, order.isBuy, unitCost(side, planned), mark.px, 0n)
    if (pastWorst(order.isBuy, expected, order.worstPrice)) {
      return reject('PRICE_MOVED', 'The price has moved past the worst price of the order.')
    }
    const fxRate = this.#fxRate(instrument, expected)
    if (fxRate === null || mark.px === null) {
      return reject('HEDGE_UNAVAILABLE', 'Too few sources show a price right now.')
    }

    const reserved = await this.#kernel(
      risk.preTrade({
        order,
        clientSig,
        size: planned.size,
        price: expected,
        fxRate,
        locked: true,
        ...this.#sourceFor(order),
      }),
    )
    if (!reserved.ok) return reserved
    this.#works(order)
    // Locked before the hedge: from here nothing in the client's hands can make the fill fail.
    const locked = await this.#lock(
      instrument,
      order,
      clientSig,
      reserved,
      planned.size,
      expected,
      fxRate,
    )
    if ('ok' in locked) return locked

    // No hedge, no fill.
    const limitFor = (commissionBps: bigint): Px =>
      hedgeLimit(order.isBuy, order.worstPrice, commissionBps, this.#config.minProfitCentiBps[kind])
    // Planned within the providers' room before the lock: held to it once more as each leg is sent.
    const hedged = quote
      ? await this.#sendLegs(instrument, order.isBuy, planned.legs, limitFor, 'covered', {
          quotedAtMs: mark.timeMs,
          held: true,
        })
      : await this.#hedgeWithOneRetry(instrument, order.isBuy, planned, limitFor, 'covered', true)
    if (hedged.size === 0n) {
      // The lock is given back at once. If the market has left the order's worst price, that was the
      // order's own doing, and the kernel counts it against the account. A provider that did not fill is not.
      const now = this.#priceNow(instrument, order.isBuy, planned.size)
      const left = now !== null && pastWorst(order.isBuy, now.price, order.worstPrice)
      await this.#endLock(locked, left ? 'the price left the order' : 'no hedge')
      return left
        ? reject('PRICE_MOVED', 'The price has moved past the worst price of the order.')
        : reject('HEDGE_UNAVAILABLE', 'The liquidity providers did not fill the hedge.')
    }
    const cost = order.isBuy
      ? divCeil(hedged.notionalPx + hedged.commissionPx, hedged.size)
      : divFloor(hedged.notionalPx - hedged.commissionPx, hedged.size)
    const wanted = this.#quote(instrument, order.isBuy, cost, mark.px, 0n)
    // Never past the client's worst price: the hedge's own limit left room for that. And no better for the
    // client than the lock allows: the lock set margin and room aside for prices from there on.
    const { lock } = locked
    const price = pastWorst(order.isBuy, wanted, order.worstPrice)
      ? order.worstPrice
      : pastWorst(order.isBuy, lock.price, wanted)
        ? lock.price
        : wanted
    const path = firm ? PATH.firmQuote : PATH.hedgeFirst
    const fill: Fill = {
      // A fill under a lock converts at the lock's rate, and one of the currency pair at its own price.
      ...this.#clientFill(
        order,
        price,
        hedged.size,
        instrument.kind === 'fx' ? price : lock.fxRate,
        path,
        hedged.records,
      ),
      deadline: lock.deadline,
    }
    const now = this.#o.scheduler.now()
    const digest = hashFill(this.#o.domains.settlement, fill)
    const forClient = (size: bigint): bigint => (order.isBuy ? size : -size)
    const plan: FillPlan = {
      digest,
      deadline: fill.deadline,
      position: { account: order.trader, symbolId: order.symbolId },
      symbolId: instrument.id,
      posting: {
        timeMs: now,
        entries: hedged.records.map((record) => ({
          timeMs: now,
          kind: 'clientHedged',
          symbolId: instrument.id,
          client: forClient(record.size),
          hedge: forClient(record.size),
          venue: record.venue,
          clientPx: price,
          hedgePx: record.notionalPx / record.size,
        })),
        // What the client paid over the cost of the hedge is the day's income.
        incomeUsd: usdOf((order.isBuy ? price - cost : cost - price) * hedged.size, fill.fxRate),
        orders: hedged.orders,
        digest,
      },
      // If the chain turns the fill down after the client was told, the client's side is taken back out of
      // the books, and the hedge, which is the desk's own then, is closed.
      undo: {
        timeMs: now,
        entries: hedged.records.map((record) => ({
          timeMs: now,
          kind: 'error',
          symbolId: instrument.id,
          client: forClient(-record.size),
          hedge: 0n,
          own: 'error',
          clientPx: price,
          note: 'the settlement reverted',
        })),
      },
      hedge: planHedge(hedged),
      hedgeWasBuy: order.isBuy,
      told: {
        timeMs: now,
        kind: 'fill',
        account: order.trader,
        symbolId: instrument.id,
        isBuy: order.isBuy,
        size: hedged.size,
        price,
        fxRate: fill.fxRate,
        amount: usdOf(price * hedged.size, fill.fxRate),
        path,
        opening: reserved.opening,
        originId: order.originId,
      },
      lockHash: locked.lockHash,
    }
    let settled: { txHash: Hex } | Rejection
    try {
      settled = await this.#signAndSettle(
        order,
        clientSig,
        fill,
        reserved.reservationId,
        hedged.records,
        plan,
        lock,
      )
    } catch (error) {
      // Whatever went wrong after the hedge was done, the hedge does not stay, and neither does the lock.
      await this.#endLock(locked, 'no hedge')
      await this.#unwind(instrument, order.isBuy, hedged, 'the fill could not be signed')
      throw error
    }
    if ('ok' in settled) {
      await this.#endLock(locked, 'no hedge')
      await this.#unwind(instrument, order.isBuy, hedged, settled.detail)
      return settled
    }
    this.#markouts(instrument, order, price)
    return {
      price,
      size: hedged.size,
      fxRate: fill.fxRate,
      path,
      opening: reserved.opening,
      hedge: {
        size: hedged.size,
        avgPx: order.isBuy
          ? divCeil(hedged.notionalPx, hedged.size)
          : divFloor(hedged.notionalPx, hedged.size),
        venues: [...new Set(hedged.records.map((record) => record.venue))],
      },
      txHash: settled.txHash,
    }
  }

  // ------------------------------------------------------------------ the desk's own book takes the other side

  /**
   * Fills a piece of an order on the desk's own book: an order that reduces what the desk
   * holds, or one small enough for the buffer.
   *
   * The client waits a fixed delay and is filled at the hedgeable price after it, not at
   * the price that was on the screen. If the price moved during the delay, the piece goes
   * hedge-first instead. That is what makes it pointless to send an order just ahead of a
   * move one has seen coming.
   */
  async #instant(
    instrument: Instrument,
    order: Order,
    clientSig: Hex,
    size: bigint,
    path: PathId,
  ): Promise<FillReport | Rejection> {
    const { risk, scheduler } = this.#o
    // A fill that adds to what the desk holds costs a little more, the more it already holds.
    const skewPx = path === PATH.inventoryBuffer ? this.#skew(instrument, order.isBuy, size) : 0n
    const before = this.#priceNow(instrument, order.isBuy, size, skewPx)
    if (!before) return this.#hedged(instrument, order, clientSig, size, false)
    const seenBefore = this.#sourceMids(instrument)
    await scheduler.sleep(STARTING_VALUES.instantPathDelayMs)
    const after = this.#priceNow(instrument, order.isBuy, size, skewPx)
    if (!after || this.#movedSince(instrument, before.price, after.price, seenBefore)) {
      return this.#hedged(instrument, order, clientSig, size, false)
    }
    if (pastWorst(order.isBuy, after.price, order.worstPrice)) {
      return reject('PRICE_MOVED', 'The price has moved past the worst price of the order.')
    }
    const fxRate = this.#fxRate(instrument, after.price)
    if (fxRate === null)
      return reject('HEDGE_UNAVAILABLE', 'Too few sources show a price right now.')

    const reserved = await this.#kernel(
      risk.preTrade({
        order,
        clientSig,
        size,
        price: after.price,
        fxRate,
        ...this.#sourceFor(order),
      }),
    )
    if (!reserved.ok) return reserved
    this.#works(order)
    const now = scheduler.now()
    const entryId = this.#id('i')
    const record = internalRecord(
      entryId,
      order.symbolId,
      order.isBuy,
      size,
      after.price,
      BigInt(now),
    )
    const fill = this.#clientFill(order, after.price, size, fxRate, path, [record])
    const digest = hashFill(this.#o.domains.settlement, fill)
    const forClient = order.isBuy ? size : -size
    const plan: FillPlan = {
      digest,
      deadline: fill.deadline,
      position: { account: order.trader, symbolId: order.symbolId },
      symbolId: instrument.id,
      posting: {
        timeMs: now,
        entries: [
          {
            timeMs: now,
            kind: 'clientInternal',
            symbolId: instrument.id,
            client: forClient,
            hedge: 0n,
            own: 'inventory',
            clientPx: after.price,
            note: entryId,
          },
        ],
        // The desk's book takes the lot at what hedging it would cost right now. What the client paid over that is income.
        lots: [{ symbolId: instrument.id, change: -forClient, px: after.cost, fxPx: fxRate }],
        incomeUsd: usdOf(
          (order.isBuy ? after.price - after.cost : after.cost - after.price) * size,
          fxRate,
        ),
        digest,
      },
      // The chain turned the fill down after the client was told: the desk's own book gives the lot back.
      undo: {
        timeMs: now,
        entries: [
          {
            timeMs: now,
            kind: 'clientInternal',
            symbolId: instrument.id,
            client: -forClient,
            hedge: 0n,
            own: 'inventory',
            clientPx: after.price,
            note: `${entryId}: the settlement reverted`,
          },
        ],
        lots: [{ symbolId: instrument.id, change: forClient, px: after.cost, fxPx: 0n }],
      },
      hedge: [],
      hedgeWasBuy: order.isBuy,
      told: {
        timeMs: now,
        kind: 'fill',
        account: order.trader,
        symbolId: instrument.id,
        isBuy: order.isBuy,
        size,
        price: after.price,
        fxRate,
        amount: usdOf(after.price * size, fxRate),
        path,
        opening: reserved.opening,
        originId: order.originId,
      },
    }
    const settled = await this.#signAndSettle(
      order,
      clientSig,
      fill,
      reserved.reservationId,
      [record],
      plan,
    )
    if ('ok' in settled) return settled
    this.#markouts(instrument, order, after.price)
    scheduler.spawn(() => this.#manageInventory())
    return {
      price: after.price,
      size,
      fxRate,
      path,
      opening: reserved.opening,
      hedge: null,
      txHash: settled.txHash,
    }
  }

  /** The middle of what each source shows right now. */
  #sourceMids(instrument: Instrument): Map<string, Px> {
    const mids = new Map<string, Px>()
    for (const { source, book } of this.#o.view.look(instrument.id).books) {
      const mid = midOf(book)
      if (mid !== null) mids.set(source.id, mid)
    }
    return mids
  }

  /**
   * Whether the market moved during the fixed delay. The cheapest price may not show it:
   * after a move up, the cheapest ask is the one a slow provider has not changed yet, and a
   * desk that filled against it would hedge at the new price. So a move counts when the
   * desk's own price changed, or when several sources changed theirs.
   */
  #movedSince(
    instrument: Instrument,
    priceBefore: Px,
    priceAfter: Px,
    seenBefore: ReadonlyMap<string, Px>,
  ): boolean {
    const threshold = this.#config.instantMoveCentiBps[instrument.kind]
    const moved = (from: Px, to: Px): boolean => abs(to - from) * 1_000_000n > from * threshold
    if (moved(priceBefore, priceAfter)) return true
    let sources = 0
    for (const [sourceId, mid] of this.#sourceMids(instrument)) {
      const was = seenBefore.get(sourceId)
      if (was !== undefined && moved(was, mid)) sources += 1
    }
    // A stock has three sources and the exchange leads them. The others have twelve.
    return sources >= (instrument.kind === 'stock' ? 1 : 3)
  }

  /** Hedges what the desk holds for itself where it is too much or has been held too long. */
  async #manageInventory(): Promise<void> {
    const { scheduler, view } = this.#o
    for (const symbolId of this.inventory.symbols) {
      if (this.#hedgingInventory.has(symbolId)) continue
      const instrument = BY_ID.get(BigInt(symbolId))
      const held = this.inventory.sizeOf(symbolId)
      const since = this.inventory.heldSince(symbolId)
      if (!instrument || held === 0n || since === null) continue
      const tooOld = scheduler.now() - since >= STARTING_VALUES.stockHedgeLongestWaitMs
      let size = 0n
      if (instrument.kind === 'stock') {
        // One board lot once it brings the desk closer to flat, which is from 51 shares on. The exact rest after 30 s.
        if (abs(held) > STARTING_VALUES.stockHedgeTriggerShares) size = RISK.boardLotShares
        else if (tooOld) size = abs(held)
      } else {
        const mark = view.mark(symbolId).px
        const fxPx = instrument.kind === 'fx' ? mark : view.mark(FX_SYMBOL).px
        const cap = mark !== null && fxPx !== null ? inventoryCapUnits(instrument, mark, fxPx) : 0n
        if (tooOld || abs(held) * 2n > cap) size = abs(held)
      }
      if (size === 0n) continue
      this.#hedgingInventory.add(symbolId)
      try {
        await this.#hedgeInventory(instrument, held < 0n, size)
      } finally {
        this.#hedgingInventory.delete(symbolId)
      }
    }
  }

  async #hedgeInventory(instrument: Instrument, isBuy: boolean, size: bigint): Promise<void> {
    const { reader, view } = this.#o
    const planned = sweep(
      hedgeLevels(
        isBuy ? 'buy' : 'sell',
        this.#withRoom(instrument, isBuy, size, view.look(instrument.id).books),
      ),
      size,
    )
    if (planned.size === 0n) return
    const terms = await reader.terms(BigInt(instrument.id))
    const hedged = await this.#hedgeWithOneRetry(
      instrument,
      isBuy,
      planned,
      () => (isBuy ? terms.high : terms.low),
      'inventory',
      true,
    )
    if (hedged.size > 0n) this.#postInventoryHedge(instrument, isBuy, hedged)
  }

  /** The books' side of a hedge of what the desk holds for itself. */
  #postInventoryHedge(instrument: Instrument, isBuy: boolean, hedged: Hedged): void {
    const now = this.#o.scheduler.now()
    const cost = isBuy
      ? divCeil(hedged.notionalPx + hedged.commissionPx, hedged.size)
      : divFloor(hedged.notionalPx - hedged.commissionPx, hedged.size)
    this.#post({
      timeMs: now,
      entries: hedged.records.map((record) => ({
        timeMs: now,
        kind: 'ownHedge',
        symbolId: instrument.id,
        client: 0n,
        hedge: isBuy ? record.size : -record.size,
        venue: record.venue,
        own: 'inventory',
        hedgePx: record.notionalPx / record.size,
      })),
      lots: [
        {
          symbolId: instrument.id,
          change: isBuy ? hedged.size : -hedged.size,
          px: cost,
          fxPx: this.#fxRate(instrument, cost) ?? 0n,
        },
      ],
      orders: hedged.orders,
    })
  }

  // ------------------------------------------------------------------ shared by the paths

  #clientFill(
    order: Order,
    price: Px,
    size: bigint,
    fxRate: Px,
    path: PathId,
    hedge: readonly HedgeRecord[],
  ): Fill {
    const issuedAt = BigInt(Math.floor(this.#o.scheduler.now() / 1_000))
    return {
      orderHash: hashOrder(this.#o.domains.settlement, order),
      price,
      size,
      fxRate,
      path,
      hedgeRef: hedgeRefOf(hedge),
      issuedAt,
      deadline: issuedAt + this.#config.settleWindowSeconds,
    }
  }

  /** Looks later at where the market went after a fill, for the account's score. */
  #markouts(instrument: Instrument, order: Order, price: Px): void {
    const { scheduler, view } = this.#o
    for (const laterMs of MARKOUT_MS) {
      scheduler.setTimeout(() => {
        const mark = view.mark(instrument.id).px
        if (mark === null) return
        const moved = (Number(mark - price) / Number(price)) * 10_000
        const bps = order.isBuy ? moved : -moved
        this.#log.append({ t: 'score', account: order.trader, bps })
        this.scores.record(order.trader, bps)
      }, laterMs)
    }
  }

  /**
   * Sends the hedge, and what the providers did not fill once more to whoever shows the
   * best price then, leaving out those that just turned it down. After that the rest is
   * given up: nothing is filled beyond what was hedged.
   *
   * @param limitFor The worst price a leg may fill at, given its provider's commission. A
   * provider fills at what it shows when the order arrives, which may have ticked since
   * the desk looked, so this is a bound and not the price that was planned.
   * @param held Whether the hedge was planned within the providers' room (`#withRoom`): its legs are
   *   held to that room once more as they are sent. A forced action and the closing of an error are not.
   */
  async #hedgeWithOneRetry(
    instrument: Instrument,
    isBuy: boolean,
    planned: Sweep,
    limitFor: (commissionBps: bigint) => Px,
    purpose: HedgePurpose,
    held = false,
  ): Promise<Hedged> {
    const first = await this.#sendLegs(instrument, isBuy, planned.legs, limitFor, purpose, {
      held,
    })
    if (first.size >= planned.size) return first
    const refused = new Set(first.refusedBy)
    const side = isBuy ? 'buy' : 'sell'
    const rest = planned.size - first.size
    const shown = this.#o.view.look(instrument.id).books
    const books = held ? this.#withRoom(instrument, isBuy, rest, shown) : shown
    const elsewhere = sweep(
      hedgeLevels(
        side,
        books.filter((entry) => !refused.has(entry.source.id)),
      ),
      rest,
    )
    // If nobody else shows the rest, the one that turned it down is asked once more.
    const again = elsewhere.size > 0n ? elsewhere : sweep(hedgeLevels(side, books), rest)
    if (again.size === 0n) return first
    const second = await this.#sendLegs(instrument, isBuy, again.legs, limitFor, purpose, {
      held,
    })
    return {
      records: [...first.records, ...second.records],
      orders: [...first.orders, ...second.orders],
      size: first.size + second.size,
      notionalPx: first.notionalPx + second.notionalPx,
      commissionPx: first.commissionPx + second.commissionPx,
      refusedBy: [...first.refusedBy, ...second.refusedBy],
    }
  }

  /**
   * Sends the legs of a hedge, each to its provider.
   *
   * Each order is written down before it is sent and again when it is answered. An order
   * that gets no answer counts as not executed here, and the provider is asked afterwards
   * what became of it: if it was executed after all, the execution is dealt with then.
   *
   * A hedge that was planned within the providers' room is planned before its order is locked, and other
   * hedges may have gone to the same provider since. So each of its legs is held to its provider's room
   * once more as it is sent, with the legs on their way there: it is cut to what fits, and not sent at
   * all where nothing does. What is left over is the rest of the hedge. A firm quote is taken whole or not
   * at all.
   */
  async #sendLegs(
    instrument: Instrument,
    isBuy: boolean,
    legs: readonly HedgeLeg[],
    limitFor: (commissionBps: bigint) => Px,
    purpose: HedgePurpose,
    how: { readonly quotedAtMs?: number; readonly held?: boolean } = {},
  ): Promise<Hedged> {
    const { venue, view, logger } = this.#o
    const { quotedAtMs, held = false } = how
    const sources = new Map(view.sourcesFor(instrument.id).map((source) => [source.id, source]))
    const answers = await Promise.all(
      legs.map(async (leg) => {
        // Judged in the turn it is sent in, with every leg sent before it on its way.
        const room = held ? this.#sizeWithRoom(instrument, isBuy, leg) : leg.size
        const size = quotedAtMs !== undefined && room < leg.size ? 0n : room
        if (size === 0n) return { orderId: '', execution: undefined, sent: false }
        const sent: SentOrder = {
          orderId: this.#id('h'),
          venue: leg.sourceId,
          symbolId: instrument.id,
          isBuy,
          size,
          purpose,
          sentAtMs: this.#o.scheduler.now(),
        }
        // Written down, and so held against its provider's room from now until it is answered, and then
        // until a posting accounts for what it executed.
        this.#log.append({ t: 'sent', ...sent })
        let execution: HedgeExecution
        try {
          execution = await venue.execute({
            venue: leg.sourceId,
            symbolId: BigInt(instrument.id),
            isBuy,
            size,
            limitPx: limitFor(sources.get(leg.sourceId)?.commissionBps ?? 0n),
            orderId: sent.orderId,
            ...(quotedAtMs === undefined ? {} : { quotedAtMs }),
          })
        } catch (error) {
          this.#unanswered.set(sent.orderId, sent)
          logger.warn('a hedge order was not answered', {
            orderId: sent.orderId,
            venue: sent.venue,
            error: error instanceof Error ? error.message : String(error),
          })
          return { orderId: sent.orderId, execution: undefined, sent: true }
        }
        this.#answered(sent.orderId, execution)
        return { orderId: sent.orderId, execution, sent: true }
      }),
    )
    const records: HedgeRecord[] = []
    const orders: string[] = []
    const refusedBy: string[] = []
    let size = 0n
    let notionalPx = 0n
    let commissionPx = 0n
    for (const [index, { orderId, execution, sent }] of answers.entries()) {
      // A leg that its provider had no room for was not sent: that provider refused nothing.
      if (!sent) continue
      const sourceId = legs[index]?.sourceId ?? ''
      const record = execution?.record ?? null
      view.recordFill(sourceId, record !== null)
      if (!record) {
        refusedBy.push(sourceId)
        continue
      }
      records.push(record)
      orders.push(orderId)
      size += record.size
      notionalPx += record.notionalPx
      commissionPx += execution?.commissionPx ?? 0n
    }
    return { records, orders, size, notionalPx, commissionPx, refusedBy }
  }

  /**
   * The desk signs, the risk kernel signs, the relayer submits.
   *
   * The fill is written down, with what it does to the books, before it is sent: from then
   * on only the chain can say whether it happened. The books take it when it is on its way,
   * and the client is told then.
   *
   * @param plan What the fill does to the books, and what takes it back out if the chain
   * turns it down after the client was told.
   */
  async #signAndSettle(
    order: Order,
    clientSig: Hex,
    fill: Fill,
    reservationId: string,
    hedge: readonly HedgeRecord[],
    plan: FillPlan,
    lock?: OrderLock,
  ): Promise<{ txHash: Hex } | Rejection> {
    const { risk, relay, calls, deskKey, logger, scheduler } = this.#o
    const { digest } = plan
    const deskSig = await deskKey.sign({ hash: digest })
    const signed = await this.#kernel(
      risk.cosign({
        reservationId,
        order,
        clientSig,
        fill,
        deskSig,
        hedge,
        ...(lock ? { lock } : {}),
      }),
    )
    if (!signed.ok) return signed
    this.#log.append({ t: 'fill', plan })
    let sent: SentTransaction
    try {
      await this.#settled(order.trader, order.symbolId)
      sent = await relay.submit(
        lock
          ? calls.settleLocked(order, lock, fill, deskSig, signed.riskSig)
          : calls.settle(order, clientSig, fill, deskSig, signed.riskSig),
      )
    } catch (error) {
      if (error instanceof WouldRevertError) {
        // Tried and refused: it was not sent, and it will not happen.
        this.#log.append({ t: 'closed', digest, settled: false })
        logger.warn('the contracts would refuse a fill', {
          refusal: error.refusal?.name,
          trader: order.trader,
        })
        return reject(
          reasonOfRefusal(error.refusal?.name),
          `The contracts would refuse this fill: ${error.refusal?.name ?? 'unknown'}.`,
        )
      }
      logger.error('a fill could not be sent to the chain', {
        trader: order.trader,
        error: error instanceof Error ? error.message : String(error),
      })
      if (error instanceof NotSentError) {
        // The relayer says it did not send it.
        this.#log.append({ t: 'closed', digest, settled: false })
        return reject('FROZEN', 'The fill could not be sent to the chain. Nothing was filled.')
      }
      // No answer from the relayer says nothing about the fill: it may be on its way. The chain decides,
      // and whoever sent the order waits for that.
      if (await this.#outcomeOf(plan)) {
        this.#post(plan.posting)
        this.#taken(plan, null)
        return { txHash: zeroHash }
      }
      this.#log.append({ t: 'closed', digest, settled: false })
      return reject('FROZEN', 'The fill could not be sent to the chain. Nothing was filled.')
    }
    // The client is told now. The settlement is watched from here.
    this.#sentIn.set(digest, sent.hash)
    this.#post(plan.posting)
    // If nobody can say what became of the transaction, the chain's own record of the fill decides, and that
    // can say "no" only once the fill's time is up.
    const taken = sent.wait().then(
      (outcome) => outcome.status === 'success',
      () => this.#outcomeOf(plan),
    )
    // The position is left alone until then.
    this.#settles(order.trader, order.symbolId, taken)
    scheduler.spawn(async () => {
      if (await taken) {
        this.#taken(plan, sent.hash)
        return
      }
      logger.error('a settlement reverted after its fill was reported', {
        hash: sent.hash,
        trader: order.trader,
      })
      await this.#takeBack(plan)
    })
    return { txHash: sent.hash }
  }

  /**
   * Has a piece of an order locked onchain, before the desk hedges it.
   *
   * The contract checks the client's authority here, for the last time, and sets aside the
   * margin and the room of every fill the lock allows. Until this was done before the hedge, a
   * client could make its own hedged order fail at settlement, by moving its free collateral
   * or retiring its session key in between, and the desk paid the hedge's round trip.
   *
   * The lock's price is the best a fill may be for the client: a little better than what is
   * expected, so that a hedge that trades better than planned is the client's gain. The engine
   * waits for the lock to be in a block before it hedges.
   *
   * @returns The lock, or why there is none. Nothing is hedged without one.
   */
  async #lock(
    instrument: Instrument,
    order: Order,
    clientSig: Hex,
    reserved: Reservation,
    size: bigint,
    expected: Px,
    fxRate: Px,
  ): Promise<(MadeLock & { readonly lock: OrderLock }) | Rejection> {
    const { risk, relay, calls, deskKey, domains, scheduler, logger } = this.#o
    const room = (expected * this.#config.lockRoomBps[instrument.kind]) / 10_000n
    let wanted = order.isBuy ? expected - room : expected + room
    if (instrument.kind === 'stock' && !order.isBuy) {
      // A seller's best price lies above the market. Where the exchange's limit steps up in between, the
      // scenario from there is far worse than the one the side is counted against, and the contract would
      // refuse the lock for a price the market has not reached. The lock stays under the step.
      const step = nextLimitStepPx(expected)
      if (step !== null && wanted >= step) wanted = step - 1n
    }
    const best =
      wanted < reserved.band.low
        ? reserved.band.low
        : wanted > reserved.band.high
          ? reserved.band.high
          : wanted
    const issuedAt = BigInt(Math.floor(scheduler.now() / 1_000))
    const lock: OrderLock = {
      orderHash: hashOrder(domains.settlement, order),
      size,
      price: best,
      // The currency pair's price is its rate: a lock on it names its price as its rate.
      fxRate: instrument.kind === 'fx' ? best : fxRate,
      issuedAt,
      deadline: issuedAt + this.#config.lockWindowSeconds,
    }
    const lockHash = hashOrderLock(domains.settlement, lock)
    const made: MadeLock = {
      account: order.trader,
      symbolId: order.symbolId,
      lockHash,
      deadline: lock.deadline,
      orderExpiry: order.expiry,
    }
    const deskSig = await deskKey.sign({ hash: lockHash })
    const signed = await this.#kernel(
      risk.cosignLock({ reservationId: reserved.reservationId, order, clientSig, lock, deskSig }),
    )
    if (!signed.ok) {
      risk.release(reserved.reservationId)
      return signed
    }
    // Written down before it is sent: an engine that starts again releases a lock that no fill followed.
    this.#log.append({ t: 'lock', ...made })
    const notLocked = (reason: RejectReason, detail: string): Rejection => {
      risk.lockEnded(lockHash, 'no hedge')
      return reject(reason, detail)
    }
    try {
      await this.#settled(order.trader, order.symbolId)
      const sent = await relay.submit(calls.lock(order, clientSig, lock, deskSig, signed.riskSig))
      const outcome = await sent.wait()
      if (outcome.status === 'success') {
        // The margin has left the account's free collateral: whoever shows the account reads it again.
        this.history.touch(order.trader)
        return { ...made, lock }
      }
      // The chain turned it down: there is no lock, and nothing is hedged.
      logger.error('a lock reverted', { hash: sent.hash, trader: order.trader })
      this.#log.append({ t: 'unlocked', lockHash })
      return notLocked('FROZEN', 'The order could not be locked onchain. Nothing was filled.')
    } catch (error) {
      if (error instanceof WouldRevertError) {
        // Tried and refused: it was not sent, and there is no lock.
        this.#log.append({ t: 'unlocked', lockHash })
        logger.warn('the contracts would refuse a lock', {
          refusal: error.refusal?.name,
          trader: order.trader,
        })
        return notLocked(
          reasonOfRefusal(error.refusal?.name),
          `The contracts would refuse to lock this order: ${error.refusal?.name ?? 'unknown'}.`,
        )
      }
      logger.error('a lock could not be sent to the chain', {
        trader: order.trader,
        error: error instanceof Error ? error.message : String(error),
      })
      if (error instanceof NotSentError) {
        this.#log.append({ t: 'unlocked', lockHash })
        return notLocked('FROZEN', 'The order could not be locked onchain. Nothing was filled.')
      }
    }
    // Nobody can say what became of it: nothing is hedged. If the chain takes it after all, it is released,
    // and the position is left alone until then.
    this.#settles(order.trader, order.symbolId, this.#endLockOnceKnown(made))
    return reject('FROZEN', 'The order could not be locked onchain. Nothing was filled.')
  }

  /**
   * Ends a lock of which nobody can say whether the chain has it. The chain is asked every second
   * until it has the lock, which is then released, or until the order's time is well over: a lock
   * is taken only while its order is valid, so after that it cannot come any more.
   */
  async #endLockOnceKnown(made: MadeLock): Promise<void> {
    const { reader, scheduler } = this.#o
    while (this.#running) {
      if (await reader.used(made.lockHash).catch(() => false)) break
      // A few seconds past the order's last, for a clock that is not the chain's.
      if (BigInt(Math.floor(scheduler.now() / 1_000)) > made.orderExpiry + 5n) break
      await scheduler.sleep(1_000)
    }
    if (this.#running) await this.#endLock(made, 'no hedge')
  }

  /**
   * Ends a lock that no fill follows: says so to the kernel, and has the lock released onchain
   * with the desk's signature, so that the client's margin and the side's room are free again
   * at once.
   *
   * The lock is written down as ended once the chain shows it gone. The contract ends a lock whose
   * time is over only when something touches the position or somebody sends `releaseLock`, so a
   * release that does not go through is no end: the lock stays among those that are not ended, and
   * the engine releases it with `releaseLock` once its time is over. That needs nobody's signature.
   * An engine that starts again does the same with every lock it finds not ended.
   */
  async #endLock(made: MadeLock, why: LockEnd): Promise<void> {
    this.#o.risk.lockEnded(made.lockHash, why)
    if ((await this.#release(made, 'early')) === 'gone') return
    // Tried again a second after its time is over by this clock, which may be a little ahead of the chain's.
    this.#leftToTime.set(made.lockHash, { made, atMs: (Number(made.deadline) + 1) * 1_000 })
  }

  /**
   * Has a lock released onchain, unless the chain shows it gone already: before its time is over
   * with the desk's signature, and after it with nobody's.
   * @returns `gone` if the chain shows the lock gone, which is then written down as ended. `not over`
   * if the release needs nobody's signature and the lock's time is not over by the chain's clock yet.
   */
  async #release(made: MadeLock, when: 'early' | 'over'): Promise<'gone' | 'not over' | 'failed'> {
    const { relay, calls, deskKey, domains, reader, logger } = this.#o
    try {
      // The lock that stands on the position, and the chain's time: one request.
      const chain = reader.once()
      const [standing, chainNow] = await Promise.all([
        chain.lockOf(made.account, made.symbolId),
        chain.timeOfRead(),
      ])
      if (standing.lockHash === made.lockHash) {
        // Until its time is over only the desk's signature ends it: the contract would refuse.
        if (when === 'over' && chainNow <= BigInt(standing.deadline)) return 'not over'
        const request =
          when === 'early'
            ? calls.releaseLockEarly(
                made.account,
                made.symbolId,
                await deskKey.sign({ hash: hashLockRelease(domains.settlement, made.lockHash) }),
              )
            : calls.releaseLock(made.account, made.symbolId)
        const outcome = await (await relay.submit(request)).wait()
        this.history.touch(made.account)
        // A release that the chain turned down leaves the lock standing for all the engine knows.
        if (outcome.status !== 'success') return 'failed'
      }
    } catch (error) {
      logger.warn(
        when === 'early'
          ? 'a lock could not be released early: it is released once its time is over'
          : 'a lock whose time is over could not be released: it is tried again',
        {
          account: made.account,
          symbolId: made.symbolId,
          error: error instanceof Error ? error.message : String(error),
        },
      )
      return 'failed'
    }
    this.#log.append({ t: 'unlocked', lockHash: made.lockHash })
    return 'gone'
  }

  /**
   * Releases every lock whose release did not go through, once its time is over: a lock holds the
   * client's margin and the room on its side until the chain ends it, and the chain ends one whose
   * time is over only when it is asked to. One at a time, each in its position's turn, and each
   * again some seconds later until the chain shows it gone.
   */
  async #releaseLeftToTime(): Promise<void> {
    const { scheduler, relay } = this.#o
    if (this.#releasingLeft) return
    this.#releasingLeft = true
    try {
      for (const [lockHash, left] of this.#leftToTime) {
        if (!this.#running) return
        // Without a relayer nothing can be sent: nothing is asked of the node for it either.
        if (left.atMs > scheduler.now() || !relay.alive()) continue
        const { account, symbolId } = left.made
        const released = await this.#inTurn(
          account,
          symbolId,
          () => this.#release(left.made, 'over'),
          true,
        )
        if (released === 'gone') this.#leftToTime.delete(lockHash)
        else left.atMs = scheduler.now() + (released === 'not over' ? 1_000 : RELEASE_AGAIN_MS)
      }
    } finally {
      this.#releasingLeft = false
    }
  }

  /**
   * An answer of the risk kernel, or, if none came, the refusal that stands for that: without
   * the kernel nothing settles. A request the kernel calls malformed is still an error.
   */
  async #kernel<T extends { readonly ok: true }>(
    asked: Promise<T | Rejection>,
  ): Promise<T | Rejection> {
    try {
      return await asked
    } catch (error) {
      if (error instanceof InvalidRequestError) throw error
      this.#o.logger.error('the risk kernel did not answer', {
        error: error instanceof Error ? error.message : String(error),
      })
      return reject(
        'RISK_KERNEL_UNAVAILABLE',
        'The risk kernel did not answer. Nothing settles without it.',
      )
    }
  }

  /**
   * Whether the chain has taken a fill: asked every second until it has, or until the fill's
   * last second is well past. After that the chain takes it no more.
   */
  async #outcomeOf(plan: FillPlan): Promise<boolean> {
    const { reader, scheduler } = this.#o
    for (;;) {
      const used = await reader.used(plan.digest).catch(() => false)
      if (used) return true
      // A few seconds past the deadline, for a clock that is not the chain's.
      if (BigInt(Math.floor(scheduler.now() / 1_000)) > plan.deadline + 5n) {
        return reader.used(plan.digest)
      }
      await scheduler.sleep(1_000)
    }
  }

  /**
   * Takes a fill back out of the books that the chain turned down after the client was told:
   * the client's side goes, and the hedge behind it, the desk's own now, is closed.
   */
  async #takeBack(plan: FillPlan): Promise<void> {
    // One record: the fill is closed and the books say so, or neither.
    this.#log.append({
      t: 'closed',
      digest: plan.digest,
      settled: false,
      ...(plan.undo ? { posting: plan.undo } : {}),
    })
    if (plan.undo) this.#apply(plan.undo)
    if (plan.hedge.length > 0) {
      await this.#closeError(this.#instrumentOf(BigInt(plan.symbolId)), plan.hedgeWasBuy, {
        ...hedgedOf(plan.hedge),
      })
    }
    await this.#endLockOf(plan)
  }

  /** A hedge whose fill did not settle goes to the error book and is closed at once. */
  async #unwind(
    instrument: Instrument,
    wasBuy: boolean,
    hedged: Hedged,
    why: string,
  ): Promise<void> {
    const { scheduler, logger } = this.#o
    const now = scheduler.now()
    this.#post({
      timeMs: now,
      entries: hedged.records.map((record) => ({
        timeMs: now,
        kind: 'error',
        symbolId: instrument.id,
        client: 0n,
        hedge: wasBuy ? record.size : -record.size,
        venue: record.venue,
        own: 'error',
        hedgePx: record.notionalPx / record.size,
        note: why,
      })),
      orders: hedged.orders,
    })
    await this.#closeError(instrument, wasBuy, hedged)
    logger.warn('a hedge went to the error book', {
      symbolId: instrument.id,
      size: hedged.size,
      why,
    })
  }

  /** Closes what the error book holds of a hedge, each part where it was done. */
  async #closeError(instrument: Instrument, wasBuy: boolean, hedged: Hedged): Promise<void> {
    const { view } = this.#o
    for (const record of hedged.records) {
      // Out at whatever the provider shows, down to the end of what it shows.
      const book = view
        .look(instrument.id)
        .books.find((entry) => entry.source.id === record.venue)?.book
      const levels = wasBuy ? book?.bids : book?.asks
      const limitPx = levels?.[levels.length - 1]?.px
      // Nothing shown there right now: the look at the error book each few seconds closes it elsewhere.
      if (limitPx === undefined) continue
      const closed = await this.#sendLegs(
        instrument,
        !wasBuy,
        [{ sourceId: record.venue, size: record.size, limitPx }],
        () => limitPx,
        'errorClose',
      )
      if (closed.size > 0n) this.#postErrorClose(instrument, !wasBuy, closed)
    }
  }

  /** The books' side of closing something in the error book. */
  #postErrorClose(instrument: Instrument, isBuy: boolean, closed: Hedged): void {
    const now = this.#o.scheduler.now()
    this.#post({
      timeMs: now,
      entries: closed.records.map((record) => ({
        timeMs: now,
        kind: 'error',
        symbolId: instrument.id,
        client: 0n,
        hedge: isBuy ? record.size : -record.size,
        venue: record.venue,
        own: 'error',
        hedgePx: record.notionalPx / record.size,
        note: 'closed',
      })),
      orders: closed.orders,
    })
  }

  /**
   * Looks at the error book and closes what is still in it, with whoever shows a price.
   *
   * A hedge that lost its fill is closed at once where it was done. If that provider shows
   * nothing at that moment, or the engine stops in between, the position is still in the
   * error book. Nothing may stay there, so the book is looked at every few seconds.
   */
  async #sweepErrors(): Promise<void> {
    const { scheduler, view, reader } = this.#o
    const now = scheduler.now()
    if (this.#sweepingErrors || now - this.#errorsSweptAtMs < ERROR_SWEEP_MS) return
    this.#errorsSweptAtMs = now
    this.#sweepingErrors = true
    try {
      for (const instrument of INSTRUMENTS) {
        const held = this.books.of(instrument.id).own.error
        if (held === 0n) continue
        // A long is sold, a short is bought back.
        const isBuy = held < 0n
        const planned = sweep(
          hedgeLevels(isBuy ? 'buy' : 'sell', view.look(instrument.id).books),
          abs(held),
        )
        if (planned.size === 0n) continue
        const terms = await reader.terms(BigInt(instrument.id))
        const closed = await this.#hedgeWithOneRetry(
          instrument,
          isBuy,
          planned,
          () => (isBuy ? terms.high : terms.low),
          'errorClose',
        )
        if (closed.size > 0n) this.#postErrorClose(instrument, isBuy, closed)
      }
    } finally {
      this.#sweepingErrors = false
    }
  }

  // ------------------------------------------------------------------ after a restart

  /**
   * Asks the providers what became of the hedge orders that were never answered, and deals
   * with what was executed. An order that a provider cannot be asked about now is asked
   * about again a second later.
   *
   * A provider keeps what it made of an order for some days. Asked about an older one that it
   * does not find, it says that it no longer keeps such orders, and asking again would find the
   * same. The order is then written down as one that nothing is known of. Whether it was
   * executed shows in the provider's account: an engine that starts holds its books against the
   * providers' before it opens anything, and reconciliation holds them against each other at
   * every look, which closes the symbol if they differ.
   */
  async #askAboutOrders(): Promise<void> {
    if (this.#askingAboutOrders) return
    this.#askingAboutOrders = true
    try {
      for (const order of [...this.#unanswered.values()]) {
        let execution: HedgeExecution | undefined
        try {
          execution = await this.#o.venue.orderOf(order.venue, order.orderId, order.sentAtMs)
        } catch (error) {
          if (!(error instanceof Error && error.name === 'NoLongerKeptError')) continue
          this.#o.logger.error(
            'a provider no longer keeps what it made of a hedge order that got no answer: its account shows whether it was executed',
            { orderId: order.orderId, venue: order.venue, symbolId: order.symbolId },
          )
        }
        this.#unanswered.delete(order.orderId)
        this.#answered(order.orderId, execution)
        if (execution?.record) {
          await this.#account(order, execution.record, execution.commissionPx)
        }
      }
    } finally {
      this.#askingAboutOrders = false
    }
  }

  /**
   * Deals with an execution that no posting accounts for, by what its order was for: a hedge
   * of the desk's own book and the closing of an error are posted as what they are, and a
   * hedge that was to cover a fill has no fill, so it is undone.
   */
  async #account(order: SentOrder, record: HedgeRecord, commissionPx: bigint): Promise<void> {
    const instrument = this.#instrumentOf(BigInt(order.symbolId))
    const hedged: Hedged = {
      records: [record],
      orders: [order.orderId],
      size: record.size,
      notionalPx: record.notionalPx,
      commissionPx,
      refusedBy: [],
    }
    if (order.purpose === 'inventory') this.#postInventoryHedge(instrument, order.isBuy, hedged)
    else if (order.purpose === 'errorClose') this.#postErrorClose(instrument, order.isBuy, hedged)
    else {
      await this.#unwind(
        instrument,
        order.isBuy,
        hedged,
        'a hedge was executed and no fill was made for it',
      )
    }
  }

  /**
   * Finishes what an earlier engine left unfinished, then checks the books against the chain
   * and the providers. Until both are done the engine opens nothing.
   *
   * The record says what was begun and not ended. The truth about each is outside the
   * engine: a provider knows what became of an order, the chain knows whether it took a fill.
   */
  async #recover(): Promise<void> {
    const { logger, scheduler } = this.#o
    const { unanswered, unaccounted, fills, locks } = this.#unfinished
    this.#unfinished = {
      boots: this.#boot,
      unanswered: [],
      unaccounted: [],
      fills: [],
      locks: [],
    }
    // A lock whose fill may still land waits for the chain's word on that fill, and is released if it says
    // no. The others are locks that no fill followed.
    const awaited = new Set(fills.map(({ plan }) => plan.lockHash))
    const loose = locks.filter((lock) => !awaited.has(lock.lockHash))
    if (this.#boot > 0) {
      logger.warn('the engine starts on what an earlier one left', {
        ordersNotAnswered: unanswered.length,
        executionsNotPosted: unaccounted.length,
        fillsNotClosed: fills.length,
        locksNotEnded: loose.length,
      })
    }
    // A lock that no fill followed holds a client's margin and a side's room for nothing: it is released.
    // The hedge that may have been done for it shows below as an execution that nothing accounts for. An
    // engine that was killed with the lock on its way cannot say whether the chain took it: it asks.
    const ending = loose.map((lock) => {
      const done = this.#endLockOnceKnown(lock)
      this.#settles(lock.account, lock.symbolId, done)
      return done
    })
    // A fill that may still land: its position is left alone until the chain has said.
    const closing = fills.map(({ plan, posted }) => {
      const done = this.#finish(plan, posted)
      if (plan.position) this.#settles(plan.position.account, plan.position.symbolId, done)
      return done
    })
    for (const order of unanswered) this.#unanswered.set(order.orderId, order)
    for (const { order, record, commissionPx } of unaccounted) {
      await this.#account(order, record, commissionPx)
    }
    await Promise.all([...closing, ...ending])
    while (this.#unanswered.size > 0 && this.#running) {
      await this.#askAboutOrders()
      if (this.#unanswered.size > 0) await scheduler.sleep(1_000)
    }
    // The identity, against figures from outside the books: what clients hold onchain, what the providers hold.
    // A client who left through the escape hatch while the engine was away is in the chain's events: they
    // are read first, and again at every look while the books do not balance.
    for (let look = 0; this.#running; look += 1) {
      // Waited for half a minute at the most, whether the reading fails or is only slow: the books are held against
      // the chain's own counts all the same, and an engine whose events are slow still finishes starting.
      await settledWithin(scheduler, this.lookForExits(), EVENTS_WAITED_MS)
      const off = await this.#outOfBalance().catch(() => null)
      if (off?.length === 0) break
      if (off && look % 12 === 2) {
        logger.error('the books do not balance: nothing is opened until they do', {
          symbols: off,
        })
      }
      await scheduler.sleep(5_000)
    }
    if (!this.#running) return
    this.#recovering = false
    if (this.#boot > 0) logger.info('the engine has finished what was left, and its books balance')
  }

  /** Closes a fill that an earlier engine wrote down and did not close. */
  async #finish(plan: FillPlan, posted: boolean): Promise<void> {
    if (await this.#outcomeOf(plan)) {
      if (!posted) this.#post(plan.posting)
      this.#taken(plan, null)
      return
    }
    if (posted) {
      await this.#takeBack(plan)
      return
    }
    this.#log.append({ t: 'closed', digest: plan.digest, settled: false })
    if (plan.hedge.length > 0) {
      await this.#unwind(
        this.#instrumentOf(BigInt(plan.symbolId)),
        plan.hedgeWasBuy,
        hedgedOf(plan.hedge),
        'the chain did not take the fill this hedge was for',
      )
    }
    await this.#endLockOf(plan)
  }

  /**
   * Releases the lock a fill was to settle under, once the chain has not taken the fill: what the
   * lock holds of the client's collateral and of the side's room is held for nothing then.
   */
  async #endLockOf(plan: FillPlan): Promise<void> {
    if (!plan.lockHash || !plan.position) return
    await this.#endLock(
      {
        account: plan.position.account,
        symbolId: plan.position.symbolId,
        lockHash: plan.lockHash,
        deadline: plan.deadline,
        // The fill's time is over, and with it the time in which the chain takes its lock.
        orderExpiry: plan.deadline,
      },
      'no hedge',
    )
  }

  /** The symbols whose books do not agree with the chain and the providers. */
  async #outOfBalance(): Promise<number[]> {
    const { reader, venue } = this.#o
    const [positions, ...nets] = await Promise.all([
      venue.positions(),
      ...INSTRUMENTS.map((instrument) => reader.clientNet(BigInt(instrument.id))),
    ])
    const hedged = new Map<number, bigint>()
    for (const { symbolId, size } of positions) {
      hedged.set(Number(symbolId), (hedged.get(Number(symbolId)) ?? 0n) + size)
    }
    return INSTRUMENTS.filter(
      (instrument, index) =>
        !this.books.balances(instrument.id, nets[index] ?? 0n, hedged.get(instrument.id) ?? 0n),
    ).map((instrument) => instrument.id)
  }

  // ------------------------------------------------------------------ what the risk kernel instructs

  /**
   * Reduces a client's position without the client's order, because the risk kernel says it
   * must be. The desk closes that much of its hedge first, at a real price, and the client
   * is reduced at that price: no markup, only the fee the contract takes for the insurance
   * fund.
   */
  forceReduce = (account: Address, symbolId: bigint, size: bigint): Promise<void> =>
    this.#inTurn(
      account,
      symbolId,
      () => this.#forceReduce(account, symbolId, size, 'margin'),
      true,
    )

  /**
   * Reduces a client's position because its side stands over its budget and the risk kernel says
   * this position owes that much of the side's share. The hedge is closed first, at a real price,
   * and the client is reduced at that price: no markup, and no fee either.
   */
  reduceForBudget = (account: Address, symbolId: bigint, size: bigint): Promise<void> =>
    this.#inTurn(
      account,
      symbolId,
      () => this.#forceReduce(account, symbolId, size, 'budget'),
      true,
    )

  /**
   * What closing so many units of a position would pay its owner at the mark of this moment, in
   * collateral, with a hundredth more for where the hedge may trade. Nought for a position that
   * loses, and where there is no mark: then nothing is known, and nothing is held back.
   */
  #profitAtTheMark(instrument: Instrument, isLong: boolean, size: bigint, entryPx: Px): bigint {
    const { view } = this.#o
    const mark = view.look(instrument.id).mark.px
    const fx = instrument.kind === 'fx' ? mark : view.look(FX_SYMBOL).mark.px
    if (mark === null || fx === null) return 0n
    const gainPx = (isLong ? mark - entryPx : entryPx - mark) * size
    if (gainPx <= 0n) return 0n
    return (usdOf(gainPx, fx) * 101n) / 100n
  }

  /**
   * Resolves once no fill of a position that the engine sent is on its way: each is in a block,
   * or known to have failed. What the chain took of one is written down first, in the client's
   * history and in whatever listens to it, such as the levels: a fill's receipt writes it down
   * before whoever waits here goes on.
   */
  async settledOf(account: Address, symbolId: bigint): Promise<void> {
    await this.#settled(account, symbolId)
  }

  /**
   * Runs what changes a position from outside the engine in the position's own turn: a request
   * of the client's that the desk's relayer sends. What the engine is doing to the position is
   * finished first, so that a request the desk relays itself does not land between a hedge and
   * its fill.
   */
  inTurnOf<T>(account: Address, symbolId: bigint, work: () => Promise<T>): Promise<T> {
    return this.#inTurn(account, symbolId, work, true)
  }

  /**
   * Closes a client's position, or part of it, because the client asked the desk to and the risk
   * kernel says so. A client asks when an order cannot do it: the symbol is frozen, or the desk
   * takes no order. The hedge is closed first, at a real price, and the client is closed at that
   * price: no markup and no fee. Like the desk's other actions it goes ahead of the client's own
   * orders that wait for the position.
   */
  closeOnRequest = (account: Address, symbolId: bigint, size: bigint): Promise<void> =>
    this.#inTurn(
      account,
      symbolId,
      () => this.#forceReduce(account, symbolId, size, 'request'),
      true,
    )

  async #forceReduce(
    account: Address,
    symbolId: bigint,
    size: bigint,
    why: 'margin' | 'budget' | 'request',
  ): Promise<void> {
    this.#mustRun()
    const instrument = this.#instrumentOf(symbolId)
    await this.#settled(account, symbolId)
    // A close on request is dated with the reading in which the request stood, and the contract settles a
    // fill dated no later than the request was taken back. A reading of a node that is behind would show a
    // request that its owner took back seconds ago, and the desk would close the position all the same. So
    // the engine first reads the chain's events up to now, and closes nothing on a reading older than the
    // newest event of the position that it has heard. Events that cannot be read do not hold the close up for
    // good: it goes on from the reading of the position, held to every event that was heard, and the lock that
    // goes first onchain refuses a request that no longer stands.
    if (why === 'request') await this.#eventsRead(account, symbolId)
    // The position, what the last lock of a reduction on it holds, what the vault may still turn into
    // clients' profit this hour, and the chain's own time and block of this reading: one request.
    const chain = this.#o.reader.once()
    const [position, hold, ceiling, credited, readAt, readBlock] = await Promise.all([
      chain.position(account, symbolId),
      chain.reductionHold(account, symbolId),
      chain.creditCeiling(),
      chain.creditedLastHour(),
      chain.timeOfRead(),
      chain.blockOfRead(),
    ])
    if (position.size === 0n || size <= 0n) return
    if (why === 'request') {
      const heard = this.#heardOfPosition(account, symbolId)
      if (readBlock < heard) {
        this.#o.logger.warn(
          'a reading of a position is older than an event of it that the engine has heard: no close on request is made on it',
          { account, symbolId, readBlock, heard },
        )
        return
      }
      // A request can be taken back. The hedge is not closed for one that no longer stands.
      if (position.closeRequestedAt === 0) return
    }
    const isLong = position.size > 0n
    const wanted = size < abs(position.size) ? size : abs(position.size)
    // A reduction that pays its client a profit counts against the hour's ceiling, and the contract refuses
    // one that would pass it. That refusal comes after the hedge is closed, and the kernel would order the
    // same again at its next look: the hedge is not closed for it.
    const profit = this.#profitAtTheMark(instrument, isLong, wanted, position.entryPrice)
    if (profit > 0n && credited + profit > ceiling) {
      this.#o.logger.warn(
        "a reduction would pay more profit than the hour's ceiling has room for",
        {
          account,
          symbolId,
          why,
          profit,
          room: ceiling > credited ? ceiling - credited : 0n,
        },
      )
      return
    }
    // Every reduction is locked onchain before its hedge is closed, as an order is. Margin that lands after
    // the lock does not undo what the desk has traded for by then, on the position or, for the budget,
    // anywhere on its side, and a request taken back after it does not undo its close: the time for
    // either is before the lock. The lock holds the profit its fill can pay under the hour's ceiling, so
    // that another account's profit in between does not make that fill fail after the hedge. Without a
    // lock nothing is hedged, and the kernel orders again if it is still due.
    // No lock for a hedge that cannot be closed now: at night, or in a stock that sits at its limit, the
    // providers show nothing on that side, and a lock would be a transaction for nothing at every look.
    if (!this.#canClose(instrument, !isLong, wanted)) return
    const locked =
      this.#standingLock(instrument, position, hold, readAt, wanted, why) ??
      (await this.#lockReduction(instrument, account, symbolId, wanted, readAt, why))
    if (locked === undefined) return
    const lockedUntil = locked.until
    // The lock's end is the chain's time and the fill's date is this clock's. Where the two differ by so
    // much that the fill would be dated at the lock's end or after it, nothing is hedged under it.
    const byThisClock = BigInt(Math.floor(this.#o.scheduler.now() / 1_000))
    if (lockedUntil < byThisClock + STANDING_LOCK_SECONDS) {
      this.#o.logger.warn('the lock of a reduction is nearly over by this clock', {
        account,
        symbolId,
        lockedUntil,
      })
      return
    }
    // A long is reduced by selling: the desk sells that much of its hedge.
    const closed = await this.#closeHedge(instrument, !isLong, wanted)
    if (!closed) return
    // The fill under the lock carries the lock's FX rate, which the lock holds it to; the currency pair's
    // rate is its price. Its price is the hedge's. Where the market moved past the lock's price in the
    // client's favour while the hedge was closed, the fill is not under the lock: it settles only if the
    // reduction is still due without one, and otherwise its hedge is put back.
    const fxRate = instrument.kind === 'fx' ? closed.fxRate : locked.fxRate
    const forced: Forced = {
      action: FORCED_REDUCTION[why].action,
      account,
      symbolId,
      nonce: this.#nonce(),
    }
    const fill = this.#forcedFill(
      forced,
      closed.price,
      closed.hedged.size,
      fxRate,
      closed.hedged.records,
      PATH.hedgeFirst,
      {
        // A close on request is dated with the reading in which the request stood, by the chain's clock.
        // Its owner can take the request back, and the contract settles a fill that was issued before that.
        ...(why === 'request' ? { issuedAt: readAt } : {}),
        // A fill under a lock is over before the lock is.
        until: lockedUntil,
      },
    )
    const now = this.#o.scheduler.now()
    const digest = hashFill(this.#o.domains.settlement, fill)
    const plan: FillPlan = {
      digest,
      deadline: fill.deadline,
      position: { account, symbolId },
      symbolId: instrument.id,
      posting: {
        timeMs: now,
        entries: closed.hedged.records.map((record) => ({
          timeMs: now,
          kind: 'clientHedged',
          symbolId: instrument.id,
          client: isLong ? -record.size : record.size,
          hedge: isLong ? -record.size : record.size,
          venue: record.venue,
          clientPx: closed.price,
          hedgePx: record.notionalPx / record.size,
          note: FORCED_REDUCTION[why].note,
        })),
        orders: closed.hedged.orders,
        digest,
      },
      hedge: planHedge(closed.hedged),
      hedgeWasBuy: !isLong,
      told: {
        timeMs: now,
        kind: FORCED_REDUCTION[why].kind,
        account,
        symbolId: instrument.id,
        // A long is reduced by selling.
        isBuy: !isLong,
        size: closed.hedged.size,
        price: closed.price,
        fxRate,
        amount: usdOf(closed.price * closed.hedged.size, fxRate),
      },
    }
    const sent = await this.#signAndSettleForced(
      forced,
      fill,
      closed.hedged.records,
      (deskSig, riskSig) =>
        this.#o.calls[FORCED_REDUCTION[why].call](
          account,
          symbolId,
          forced.nonce,
          fill,
          deskSig,
          riskSig,
        ),
      plan,
    )
    if (!sent) {
      await this.#unwind(
        instrument,
        !isLong,
        closed.hedged,
        `${FORCED_REDUCTION[why].name} was not signed or not settled`,
      )
    }
  }

  /**
   * Reads the chain's events up to the latest block that the node of the events has, so that the engine
   * has heard of every change of a position that is in a block there: what it then reads of the position
   * is held to that.
   * @returns False if the events could not be read: a reading of the position is then held to the events heard.
   */
  async #eventsRead(account: Address, symbolId: bigint): Promise<boolean> {
    const { scheduler, watch, logger } = this.#o
    this.#lookedForExitsAtMs = scheduler.now()
    const look = watch.look()
    // A look is waited for `EVENTS_WAITED_MS` from when a close first waited for it, by every close: one that comes
    // while a late look is still under way goes on at once.
    if (this.#awaitedLook?.look !== look) this.#awaitedLook = { look, sinceMs: scheduler.now() }
    const leftMs = this.#awaitedLook.sinceMs + EVENTS_WAITED_MS - scheduler.now()
    const looked = await settledWithin(scheduler, look, leftMs)
    if (looked.outcome === 'done') return true
    logger.warn(
      "the chain's events could not be read in time: a close on request goes on from a reading of the position",
      {
        account,
        symbolId,
        looked: looked.outcome,
        ...(looked.outcome === 'failed'
          ? { error: looked.error instanceof Error ? looked.error.message : String(looked.error) }
          : {}),
      },
    )
    return false
  }

  /**
   * The block of the newest event of a position that the engine has heard, or the newest block whose
   * events an engine before it had heard, whichever is later: a reading of the position of an earlier
   * block is behind what the desk knows.
   */
  #heardOfPosition(account: Address, symbolId: bigint): bigint {
    const heard = this.#heardOf.get(`${account.toLowerCase()}:${symbolId}`) ?? -1n
    const floor = this.#passedFloor > this.#heardBefore ? this.#passedFloor : this.#heardBefore
    return heard > floor ? heard : floor
  }

  /**
   * Takes over a client's whole position in a stock that is locked at its limit against it.
   * Nothing is traded: there is no price to trade at. The position is closed at the limit
   * price, the client loses the margin and no more, and the hedge that covered the client
   * becomes the desk's own, in the takeover book.
   */
  takeOver = (account: Address, symbolId: bigint): Promise<void> =>
    this.#inTurn(account, symbolId, () => this.#takeOver(account, symbolId), true)

  async #takeOver(account: Address, symbolId: bigint): Promise<void> {
    this.#mustRun()
    const instrument = this.#instrumentOf(symbolId)
    await this.#settled(account, symbolId)
    const [position, terms] = await Promise.all([
      this.#o.reader.position(account, symbolId),
      this.#o.reader.terms(symbolId),
    ])
    if (position.size === 0n) return
    const isLong = position.size > 0n
    const limit = isLong ? terms.low : terms.high
    const fxRate = this.#fxRate(instrument, limit)
    if (fxRate === null) return
    const forced: Forced = {
      action: FORCED_ACTION.takeOver,
      account,
      symbolId,
      nonce: this.#nonce(),
    }
    // Path 0: nothing was executed.
    const fill = this.#forcedFill(forced, limit, abs(position.size), fxRate, [], 0)
    const now = this.#o.scheduler.now()
    const digest = hashFill(this.#o.domains.settlement, fill)
    const plan: FillPlan = {
      digest,
      deadline: fill.deadline,
      position: { account, symbolId },
      symbolId: instrument.id,
      posting: {
        timeMs: now,
        entries: [
          {
            timeMs: now,
            kind: 'takeover',
            symbolId: instrument.id,
            // The client's position leaves the client book. The hedge behind it stays, as the desk's own.
            client: -position.size,
            hedge: 0n,
            own: 'takeover',
            clientPx: limit,
            note: account,
          },
        ],
        digest,
      },
      hedge: [],
      hedgeWasBuy: isLong,
      told: {
        timeMs: now,
        kind: 'takeover',
        account,
        symbolId: instrument.id,
        isBuy: !isLong,
        size: abs(position.size),
        price: limit,
        fxRate,
        amount: usdOf(limit * abs(position.size), fxRate),
      },
    }
    await this.#signAndSettleForced(
      forced,
      fill,
      [],
      (deskSig, riskSig) =>
        this.#o.calls.takeOver(account, symbolId, forced.nonce, fill, deskSig, riskSig),
      plan,
    )
  }

  /** Closes part of a takeover book at a real price, once the stock can be traded again. */
  settleTakeover = async (symbolId: bigint, isLong: boolean, size: bigint): Promise<void> => {
    this.#mustRun()
    const instrument = this.#instrumentOf(symbolId)
    // The chain says how much there is to close, not the instruction.
    const book = await this.#o.reader.takeoverBook(symbolId, isLong)
    const wanted = size < book.size ? size : book.size
    if (wanted <= 0n) return
    // What a taken-over long left behind is a long hedge: it is sold.
    const closed = await this.#closeHedge(instrument, !isLong, wanted)
    if (!closed) return
    const forced: Forced = {
      action: isLong ? FORCED_ACTION.settleTakeoverLong : FORCED_ACTION.settleTakeoverShort,
      account: zeroAddress,
      symbolId,
      nonce: this.#nonce(),
    }
    const fill = this.#forcedFill(
      forced,
      closed.price,
      closed.hedged.size,
      closed.fxRate,
      closed.hedged.records,
    )
    const now = this.#o.scheduler.now()
    const digest = hashFill(this.#o.domains.settlement, fill)
    const plan: FillPlan = {
      digest,
      deadline: fill.deadline,
      position: null,
      symbolId: instrument.id,
      posting: {
        timeMs: now,
        entries: closed.hedged.records.map((record) => ({
          timeMs: now,
          kind: 'ownHedge',
          symbolId: instrument.id,
          client: 0n,
          hedge: isLong ? -record.size : record.size,
          venue: record.venue,
          own: 'takeover',
          hedgePx: record.notionalPx / record.size,
          note: 'takeover closed',
        })),
        orders: closed.hedged.orders,
        digest,
      },
      hedge: planHedge(closed.hedged),
      hedgeWasBuy: !isLong,
    }
    const sent = await this.#signAndSettleForced(
      forced,
      fill,
      closed.hedged.records,
      (deskSig, riskSig) =>
        this.#o.calls.settleTakeover(symbolId, isLong, forced.nonce, fill, deskSig, riskSig),
      plan,
    )
    if (!sent) {
      // The book onchain did not move, so the desk's own position must not either.
      await this.#unwind(
        instrument,
        !isLong,
        closed.hedged,
        'closing a takeover book was not signed or not settled',
      )
    }
  }

  /** Whether the providers show anything at this moment that a close of the desk's hedge could trade against. */
  #canClose(instrument: Instrument, isBuy: boolean, size: bigint): boolean {
    const levels = hedgeLevels(isBuy ? 'buy' : 'sell', this.#o.view.look(instrument.id).books)
    return sweep(levels, size).size > 0n
  }

  /**
   * Closes `size` of the desk's hedge at whatever the providers show inside the band, and
   * says what one unit came to, commission included, on the price grid, against the other
   * side. Null if nothing could be traded.
   */
  async #closeHedge(
    instrument: Instrument,
    isBuy: boolean,
    size: bigint,
  ): Promise<{ hedged: Hedged; price: Px; fxRate: Px } | null> {
    const terms = await this.#o.reader.terms(BigInt(instrument.id))
    const planned = sweep(
      hedgeLevels(isBuy ? 'buy' : 'sell', this.#o.view.look(instrument.id).books),
      size,
    )
    if (planned.size === 0n) return null
    // A forced action is bounded by the band and by nothing else.
    const hedged = await this.#hedgeWithOneRetry(
      instrument,
      isBuy,
      planned,
      () => (isBuy ? terms.high : terms.low),
      'covered',
    )
    if (hedged.size === 0n) return null
    const cost = isBuy
      ? divCeil(hedged.notionalPx + hedged.commissionPx, hedged.size)
      : divFloor(hedged.notionalPx - hedged.commissionPx, hedged.size)
    const onGrid = clientPrice(isBuy, cost, 0n, this.#config.priceGridPx[instrument.kind])
    const price = onGrid > terms.high ? terms.high : onGrid < terms.low ? terms.low : onGrid
    const fxRate = this.#fxRate(instrument, price)
    if (fxRate === null) {
      await this.#unwind(instrument, isBuy, hedged, 'no FX rate to settle a forced action at')
      return null
    }
    return { hedged, price, fxRate }
  }

  #forcedFill(
    forced: Forced,
    price: Px,
    size: bigint,
    fxRate: Px,
    hedge: readonly HedgeRecord[],
    path: number = PATH.hedgeFirst,
    dated: { readonly issuedAt?: bigint; readonly until?: bigint } = {},
  ): Fill {
    const issuedAt = dated.issuedAt ?? BigInt(Math.floor(this.#o.scheduler.now() / 1_000))
    const deadline = issuedAt + this.#config.settleWindowSeconds
    return {
      orderHash: hashForced(this.#o.domains.settlement, forced),
      price,
      size,
      fxRate,
      path,
      hedgeRef: hedgeRefOf(hedge),
      issuedAt,
      deadline: dated.until !== undefined && dated.until < deadline ? dated.until : deadline,
    }
  }

  /**
   * A lock that still stands from a try whose hedge did not trade, if it serves this reduction: one lock a
   * position in the time a lock lasts, however often the providers turn the hedge down. It serves the
   * reduction it was made for and no other, and a market that has moved past its price in the client's
   * favour takes a fill out from under it: then a new lock is made, at the price of the moment.
   */
  #standingLock(
    instrument: Instrument,
    position: {
      readonly size: bigint
      readonly reduceUntil: number
      readonly reduceUnits: bigint
      readonly lockedFor: number
    },
    hold: { readonly price: bigint; readonly fxRate: bigint },
    readAt: bigint,
    wanted: bigint,
    why: keyof typeof LOCKED_FIRST,
  ): ReductionLocked | undefined {
    const until = BigInt(position.reduceUntil)
    if (until < readAt + STANDING_LOCK_SECONDS || position.reduceUnits < wanted) return undefined
    if (position.lockedFor !== LOCKED_FIRST[why].kind || hold.price === 0n) return undefined
    const mark = this.#o.view.look(instrument.id).mark.px
    if (mark === null || (position.size > 0n ? mark > hold.price : mark < hold.price))
      return undefined
    return { until, price: hold.price, fxRate: hold.fxRate }
  }

  /**
   * Locks a reduction onchain, by force, for the budget or on request, before the hedge is closed for it.
   *
   * The desk closes its hedge before the reduction's fill is sent. A client whose margin landed in
   * between made that fill fail, and the desk put its hedge back at its own cost: margin on the
   * position for the margin rule, and margin anywhere on its side for the budget. A request taken back
   * did the same to a close on request, and so did another account's profit when the hour's ceiling on
   * credit was nearly full. With the lock the contract takes the reduction as it was locked, whatever
   * margin comes after it and whether or not the request still stands, and it holds the profit a fill at
   * the lock's price pays under the ceiling.
   * @param readAt The chain's time in the reading the reduction rests on. The lock is dated with it, so
   * that its deadline is the lock's end by the chain's own clock: the contract ends a lock with the
   * deadline of its fill, or half a minute after its block if that is earlier, and a block is never
   * earlier than a reading before it.
   * @returns Until when the lock stands, in Unix seconds, and the price and FX rate its fill is held to.
   * Undefined if there is none: there is no price, the risk kernel did not sign it, or the chain did not
   * take it because the position is no longer under-margined, its side no longer over its budget, its
   * request no longer stands, or the hour's ceiling has no room for the profit it would hold.
   */
  async #lockReduction(
    instrument: Instrument,
    account: Address,
    symbolId: bigint,
    units: bigint,
    readAt: bigint,
    why: keyof typeof LOCKED_FIRST,
  ): Promise<ReductionLocked | undefined> {
    const { risk, relay, deskKey, calls, domains, logger, view } = this.#o
    const mark = view.look(instrument.id).mark.px
    const fxRate = mark === null ? null : this.#fxRate(instrument, mark)
    if (mark === null || fxRate === null) return undefined
    const forced: Forced = {
      action: LOCKED_FIRST[why].action,
      account,
      symbolId,
      nonce: this.#nonce(),
    }
    // Path 0 and no hedge: nothing is executed yet. The size is the most the reduction may take.
    const lock = this.#forcedFill(forced, mark, units, fxRate, [], 0, { issuedAt: readAt })
    try {
      const deskSig = await deskKey.sign({ hash: hashFill(domains.settlement, lock) })
      const signed = await risk.cosignForced({ forced, fill: lock, deskSig, hedge: [] })
      if (!signed.ok) {
        logger.warn('the risk kernel did not sign the lock of a reduction', {
          account,
          symbolId,
          for: why,
          why: signed.detail,
        })
        return undefined
      }
      const sent = await relay.submit(
        calls[LOCKED_FIRST[why].call](
          account,
          symbolId,
          forced.nonce,
          lock,
          deskSig,
          signed.riskSig,
        ),
      )
      if ((await sent.wait()).status !== 'success') return undefined
    } catch (error) {
      logger.warn('a reduction was not locked', {
        account,
        symbolId,
        for: why,
        why:
          error instanceof WouldRevertError
            ? (error.refusal?.name ?? 'refused')
            : error instanceof Error
              ? error.message
              : String(error),
      })
      return undefined
    }
    return { until: lock.deadline, price: lock.price, fxRate: lock.fxRate }
  }

  /**
   * The desk signs a forced fill, the risk kernel signs it, the relayer submits it and the
   * block is awaited. The books take it once the chain has: the plan says how.
   * @returns Whether the chain took it. If not, the caller undoes the hedge.
   */
  async #signAndSettleForced(
    forced: Forced,
    fill: Fill,
    hedge: readonly HedgeRecord[],
    call: (deskSig: Hex, riskSig: Hex) => SendRequest,
    plan: FillPlan,
  ): Promise<boolean> {
    const { risk, relay, deskKey, logger } = this.#o
    const why = (error: unknown): string =>
      error instanceof WouldRevertError
        ? (error.refusal?.name ?? 'refused')
        : error instanceof Error
          ? error.message
          : String(error)
    let request: SendRequest
    try {
      const deskSig = await deskKey.sign({ hash: plan.digest })
      const signed = await risk.cosignForced({ forced, fill, deskSig, hedge })
      if (!signed.ok) {
        logger.warn('the risk kernel did not sign a forced action', {
          action: forced.action,
          why: signed.detail,
        })
        return false
      }
      request = call(deskSig, signed.riskSig)
    } catch (error) {
      // Not signed: it did not happen, and the caller undoes the hedge.
      logger.warn('a forced action did not settle', { action: forced.action, why: why(error) })
      return false
    }
    // Written down before it is sent: from here on only the chain can say whether it happened.
    this.#log.append({ t: 'fill', plan })
    let settled: boolean
    let txHash: Hex | null = null
    try {
      const sent = await relay.submit(request)
      txHash = sent.hash
      // Named with its transaction while it is on its way: reconciliation takes its size from that.
      this.#sentIn.set(plan.digest, sent.hash)
      settled = (await sent.wait()).status === 'success'
    } catch (error) {
      logger.warn('a forced action did not settle', { action: forced.action, why: why(error) })
      // Refused in the dry run, or not sent by the relayer's own word: it did not happen. Anything else says
      // nothing, and the chain decides.
      settled =
        error instanceof WouldRevertError || error instanceof NotSentError
          ? false
          : await this.#outcomeOf(plan)
    }
    if (settled) {
      this.#post(plan.posting)
      this.#taken(plan, txHash)
    } else {
      this.#log.append({ t: 'closed', digest: plan.digest, settled: false })
    }
    return settled
  }

  /** A number no other forced instruction of this engine carries. */
  #nonce(): bigint {
    return BigInt(this.#o.scheduler.now()) * 1_000n + BigInt((this.#forcedSequence += 1) % 1_000)
  }

  #instrumentOf(symbolId: bigint): Instrument {
    const instrument = BY_ID.get(symbolId)
    if (!instrument) throw new InvalidRequestError(`no symbol has the id ${symbolId}`)
    return instrument
  }

  // ------------------------------------------------------------------ small things

  #validate(order: Order): Instrument {
    const instrument = BY_ID.get(order.symbolId)
    if (!instrument) throw new InvalidRequestError(`no symbol has the id ${order.symbolId}`)
    if (order.size <= 0n || order.size % instrument.sizeStep !== 0n) {
      throw new InvalidRequestError(`${instrument.name} trades in steps of ${instrument.sizeStep}`)
    }
    const now = BigInt(Math.floor(this.#o.scheduler.now() / 1_000))
    if (order.expiry < now) throw new InvalidRequestError('the order has expired')
    if (order.expiry > now + this.#config.maxOrderValiditySeconds) {
      throw new InvalidRequestError(
        `an order is valid for at most ${this.#config.maxOrderValiditySeconds} s`,
      )
    }
    return instrument
  }

  /**
   * The FX rate a fill converts at. For the currency pair it is the fill's own price. For
   * anything else it is the engine's mark of the pair, or the last one while the pair pauses.
   */
  #fxRate(instrument: Instrument, price: Px): Px | null {
    if (instrument.kind === 'fx') return price
    const mark = this.#o.view.mark(FX_SYMBOL).px
    if (mark !== null) this.#lastFx = mark
    return this.#lastFx
  }
}

/** The reason a client is given when the contracts would refuse a fill. */
function reasonOfRefusal(name: string | undefined): RejectReason {
  switch (name ?? '') {
    case 'BudgetFull':
    case 'AccountShareExceeded':
    case 'GlobalCapExceeded':
      return 'BUDGET_FULL'
    case 'MarginInsufficient':
    case 'InsufficientFree':
      return 'MARGIN_INSUFFICIENT'
    case 'SymbolNotOpen':
    case 'OutsideDaySession':
    case 'BandNotCurrent':
    case 'AttestationLate':
    case 'CloseRequestStands':
      return 'CLOSE_ONLY'
    case 'SymbolFrozen':
    case 'IsPaused':
      return 'FROZEN'
    // Too much in one second, or more profit than an hour may pay out of desk capital: both have room
    // again soon, the second within the hour.
    case 'PerSecondCapExceeded':
    case 'CreditCeilingReached':
      return 'RATE_LIMIT'
    default:
      return 'PRICE_MOVED'
  }
}

/** When the desk looks at where the market went after a fill. */
const MARKOUT_MS = [1_000, 10_000] as const
/** The error book is looked at this often. */
const ERROR_SWEEP_MS = 5_000
/**
 * How often the engine reads the chain's events for an exit through the escape hatch when
 * nobody told it of one. The risk kernel tells it within half a minute; this is for a kernel
 * that is away, so that a hedge that covers nobody is closed within ten minutes all the same.
 */
const EXIT_LOOK_MS = 600_000
/**
 * How long a close on request waits for the chain's events to be read up to now, whether the reading fails or is only
 * slow. Then it goes on from a reading of the position: the escape hatch waits for no node.
 */
const EVENTS_WAITED_MS = 30_000
/**
 * How long the engine waits before it tries again to release a lock whose time is over and whose
 * release did not go through: each try is a request to the node, and a transaction if it gets that far.
 */
const RELEASE_AGAIN_MS = 10_000

/**
 * How many simulated days of executions the engine keeps, in memory and in the parts of its journal
 * that are not dropped. Reconciliation asks for the day that has just ended, and for the days it
 * missed while it was away.
 */
const EXECUTIONS_KEPT_DAYS = 4

/**
 * The engine writes its state down whole once a simulated day. If its journal has taken this many
 * records before the day is over, it does so at once: a start reads no more than this, and a day of
 * orders at the most the open API lets through is some of these.
 */
const RECORDS_BEFORE_WRITING_DOWN = 20_000

/** A hedge as a plan names it: each execution with the engine's id of its order. */
function planHedge(hedged: Hedged): FillPlan['hedge'] {
  return hedged.records.map((record, index) => ({ orderId: hedged.orders[index] ?? '', record }))
}

/** The hedge behind a fill, as it came back from the providers. */
function hedgedOf(hedge: FillPlan['hedge']): Hedged {
  return {
    records: hedge.map(({ record }) => record),
    orders: hedge.map(({ orderId }) => orderId),
    size: hedge.reduce((sum, { record }) => sum + record.size, 0n),
    notionalPx: hedge.reduce((sum, { record }) => sum + record.notionalPx, 0n),
    commissionPx: 0n,
    refusedBy: [],
  }
}

/** An amount in JPY x 1e4 as collateral, rounded against the desk: a gain down, a loss up. */
function usdOf(amountPx: bigint, fxRate: Px): bigint {
  return amountPx >= 0n ? toUsdDown(amountPx, fxRate) : -toUsdUp(-amountPx, fxRate)
}

/**
 * The best firm quote that covers a size on its first level, as a hedge of one leg. Null
 * if no firm provider shows that much.
 */
function firmQuoteFor(
  isBuy: boolean,
  books: readonly { readonly source: PriceSource; readonly book: SourceBook }[],
  size: bigint,
): Sweep | null {
  let best: { sourceId: string; px: Px } | null = null
  for (const { source, book } of books) {
    if (!source.firm || !source.tradable) continue
    const first = (isBuy ? book.asks : book.bids)[0]
    if (!first || first.size < size) continue
    if (!best || (isBuy ? first.px < best.px : first.px > best.px))
      best = { sourceId: source.id, px: first.px }
  }
  if (!best) return null
  return {
    size,
    notionalPx: best.px * size,
    commissionPx: 0n,
    legs: [{ sourceId: best.sourceId, size, limitPx: best.px }],
  }
}
