import type { MarketView } from '@desk/marketdata'
import {
  carriedPrices,
  clockAt,
  countedAgainst,
  DEMO,
  INSTRUMENTS,
  inventoryCapUnits,
  leastMarginThatFits,
  leverageX100,
  marginOfFillUsd,
  minMarginBps,
  NO_LOSS,
  notionalUsd,
  overnightInterestUsd,
  rateLosses,
  requiredMarginUsd,
  scenarioFrom,
  shareFarOutPrices,
  sideUsageByRateUsd,
  sideWeight,
  STARTING_VALUES,
  stockFiguresUsd,
  stockLosses,
  worsePrices,
  type ClockConfig,
  type Instrument,
  type MarginTerms,
  type PositionSide,
  type Px,
  type ScenarioLosses,
  type StockScenarios,
} from '@desk/params'
import { memoryStore, type Logger, type Scheduler, type Slot, type Store } from '@desk/runtime'
import {
  failingOf,
  FORCED_ACTION,
  hashFill,
  hashForced,
  hashInterest,
  hashOrder,
  hashOrderLock,
  hedgeRefOf,
  INTERNAL_VENUE,
  accountPositionsFullDetail,
  addressPositionsFullDetail,
  InvalidRequestError,
  positionsFullDetail,
  REDUCTION_LOCK,
  signerOf,
  TRY_AGAIN,
  type ChainWatch,
  type DeskCalls,
  type DeskReader,
  type Domains,
  type Fill,
  type Forced,
  type HedgeRecord,
  type LimitsView,
  type Order,
  type OrderLock,
  type OnchainPosition,
  type PositionIndex,
  type RejectReason,
  type Rejection,
  type ReductionLockKind,
  type Terms,
  type TxSender,
  type WatchFailing,
} from '@desk/sdk'
import { getAddress, type Address, type Hex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { applyFill, opens, rateCountOf, type PositionBook } from './book.ts'
import { BudgetBook, type BudgetView } from './budget.ts'
import { SideCounter } from './count.ts'
import { DayKeeper } from './day.ts'
import { Liquidator, type OverdueAction } from './forced.ts'
import { BudgetReducer, type OverSide } from './over.ts'
import { SignedLog, type SignedFill, type SignedRecord } from './record.ts'
import { StressWatch, type AlertReason, type StressLevel } from './stress.ts'
import { Watchdog, type Health } from './watchdog.ts'
import {
  DEFAULT_KERNEL_CONFIG,
  type CosignRequest,
  type CosignResult,
  type ForcedExecutor,
  type ForcedRequest,
  type HedgeView,
  type InterestRequest,
  type KernelConfig,
  type LockEnd,
  type LockRequest,
  type PreTradeRequest,
  type PreTradeResult,
  type RiskApi,
} from './types.ts'

export interface KernelOptions {
  /**
   * What the desk may ask its node in a minute, held over ten minutes. The kernel's answers to requests to close have
   * a share of it of their own. Default: the starting value.
   */
  readonly nodeRequestsAMinute?: number
  readonly reader: DeskReader
  readonly domains: Domains
  readonly calls: DeskCalls
  /** Signs fills. */
  readonly riskKey: PrivateKeyAccount
  /** Sends the kernel's own transactions, from the same key. */
  readonly sender: TxSender
  /** The kernel's own view of the market. Not the engine's. */
  readonly view: MarketView
  readonly hedges: HedgeView
  readonly positions: PositionIndex
  /** The events of the contracts: how the kernel learns of what it did not do itself. */
  readonly watch: ChainWatch
  /** What the kernel keeps of the limits contract, for looking at every symbol without asking the chain each time. */
  readonly limits: LimitsView
  readonly clock: ClockConfig
  readonly scheduler: Scheduler
  readonly logger: Logger
  readonly config?: KernelConfig
  /**
   * Where the kernel writes down what must outlive it: what it signed, and what it knows of
   * the day that the chain does not hold. Default: memory, which a restart loses.
   */
  readonly store?: Store
  /**
   * The desk's own labelled bots, by address in lower case. Only they open positions in the
   * stock that the calendar's limit lock is played in. Default: none, so that nobody opens there.
   */
  readonly bots?: { readonly has: (account: string) => boolean }
}

/** The three budgets as figures that can be sent to another process: no maps. */
export interface BudgetNumbers {
  readonly bySymbol: readonly {
    readonly symbolId: number
    readonly up: ScenarioLosses
    readonly down: ScenarioLosses
  }[]
  readonly sameDirection: { readonly up: bigint; readonly down: bigint }
  readonly disaster: bigint
  readonly worstSingle: bigint
  readonly worstCase: bigint
}

/** What the risk kernel shows of itself. */
export interface KernelView {
  readonly timeMs: number
  readonly running: boolean
  /** Whether it has looked at every stock against its limit since it started. */
  readonly warm: boolean
  /** The last simulated day whose bands are onchain, as far as it knows. */
  readonly rolledDay: number
  /** Moves whenever the kernel has changed the limits contract or heard that somebody did. */
  readonly limitsVersion: number
  readonly health: Health
  readonly symbols: readonly {
    readonly symbolId: number
    readonly level: StressLevel
    readonly why: AlertReason | null
    readonly movesPct: bigint
    /** For a stock: the share of the day's limit the price has used, and on which side. */
    readonly limitUsedBps: bigint
    readonly limitSide: 'up' | 'down' | null
    /**
     * False for a stock that a kernel which started again outside a session has not seen, where nothing of the day's
     * last look was written down. Nothing opens in it until a look of the session.
     */
    readonly limitKnown: boolean
    /**
     * For a stock frozen onchain with a lock: the market trades it again, away from that lock's limit. The
     * freeze stands until the timelock lifts it, and while it stands a statement that says the stock closed
     * locked there sends a position's exit through the escape hatch to the far end of the band.
     */
    readonly lockEnded: boolean
    /** Whether reconciliation has a difference in it that is not cleared. */
    readonly broken: boolean
  }[]
  /**
   * Reductions and takeovers that the kernel has found due for more than a minute and that
   * are still not done. The kernel decides them and the engine carries them out.
   */
  readonly overdue: readonly OverdueAction[]
  /**
   * The positions that stand at the desk, one for each account and symbol, with those on their way, and how many may
   * stand at once (`STARTING_VALUES.positionsAtOnce`). While they all stand, nothing opens a new one.
   */
  readonly positions: { readonly standing: number; readonly atOnce: number }
  /**
   * The sides that stand over their budget, with when the desk starts to reduce and what each
   * position on them still owes. Empty on every ordinary day.
   */
  readonly over: readonly OverSide[]
  /**
   * The capital the chain shows and the figure the kernel stands behind, where the first is clearly under
   * the second: a statement or one key lowered it, or the kernel did and its own figure has risen since.
   * New positions are held to the lower figure, and while it lasts the kernel reduces for the budget only
   * as far as its own figure asks. Null on every ordinary day.
   */
  readonly capitalLowered: { readonly onchain: bigint; readonly own: bigint } | null
  /**
   * How long the kernel has read none of the chain's events, once that is three looks or more: it hears of
   * no request to close and no exit through the hatch, and opens nothing until it reads them again. Null
   * on every ordinary day.
   */
  readonly eventsUnreadForMs: number | null
  /**
   * When the kernel last found a position changed on the chain that none of the chain's events told it of,
   * if that is less than ten minutes ago: its node of the events answers, and without them. It opens
   * nothing until ten minutes are over. Null on every ordinary day.
   */
  readonly eventsMissedAtMs: number | null
  /**
   * The blocks the kernel's watch went past because its node of the events would not serve them, not even alone,
   * the latest last, each with when: whatever they changed the kernel read again from the chain. Empty on every
   * ordinary day.
   */
  readonly eventsPassed: readonly {
    readonly block: number
    readonly atMs: number
    /** What of the block could not be read, by contract or by contract and event. */
    readonly unread: readonly string[]
  }[]
  /**
   * Since when every look of the kernel's watch at the chain's events has failed, and the block it stands at. Null
   * while its last look read through: on every ordinary day.
   */
  readonly eventsFailing: WatchFailing | null
  /** The whole book against today's scenarios. Null if it could not be counted just now. */
  readonly budgets: {
    /** With the allowance for the cost of closing: what the kernel holds against the budgets. */
    readonly figures: BudgetNumbers
    /** At the scenario prices themselves. */
    readonly atScenario: BudgetNumbers
    readonly capital: bigint
    readonly disasterBudget: bigint
    readonly fxPx: bigint
  } | null
}

const numbers = (figures: BudgetView['figures']): BudgetNumbers => ({
  bySymbol: [...figures.bySymbol]
    .sort(([a], [b]) => a - b)
    .map(([symbolId, exposure]) => ({ symbolId, up: exposure.up, down: exposure.down })),
  sameDirection: figures.sameDirection,
  disaster: figures.disaster,
  worstSingle: figures.worstSingle,
  worstCase: figures.worstCase,
})

const flat = (view: BudgetView): NonNullable<KernelView['budgets']> => ({
  figures: numbers(view.figures),
  atScenario: numbers(view.atScenario),
  capital: view.capital,
  disasterBudget: view.disasterBudget,
  fxPx: view.fxPx,
})

/** Room the kernel holds for a fill it said it would sign. */
interface Held {
  readonly id: string
  readonly orderHash: Hex
  readonly account: Address
  readonly symbolId: bigint
  readonly isBuy: boolean
  readonly opening: boolean
  readonly size: bigint
  readonly price: Px
  readonly margin: bigint
  readonly notional: bigint
  readonly usage: bigint
  readonly second?: bigint
  /** What the fill would cost the desk in each scenario, by the kernel's own count. */
  readonly losses: ScenarioLosses
  readonly expiresAtMs: number
}

/** What a fill that opens adds to the contract's count of its side, and what the contract has left for it. */
interface ContractCount {
  /** What the fill adds to its side's use of the budget, and of the second cap. */
  readonly usage: bigint
  readonly second: bigint
  /** What the contract's own count leaves for the symbol's side and the account, and of the second cap. */
  readonly room: bigint
  readonly secondRoom: bigint
  /**
   * A stock: what the whole position would use at the worst scenario prices of the day, where a new
   * position is held to one account's share: from the band's upper end for a short, and for a long the
   * lowest that a base inside the band gives, which is stricter than the contract's lower end where a step
   * of the limits lies inside the band. Nothing for the index and the currency pair.
   */
  readonly farShare: bigint
}

/** Whether a fill that opens fits the budgets, and what is left of each. */
interface BudgetFit {
  /** What the contract's own count leaves for the symbol's side and the account. */
  readonly contractRoom: bigint
  readonly losses: ScenarioLosses
  readonly left: ScenarioLosses
  readonly scenarios: StockScenarios | null
  /** The allowance for the cost of closing that the figures carry, in basis points of notional. */
  readonly closingBps: bigint
  readonly fits: boolean
}

/** What a fill that opens is counted as, once it has passed every check of an opening. */
interface Opened {
  readonly margin: bigint
  readonly notional: bigint
  readonly usage: bigint
  readonly second: bigint
  readonly losses: ScenarioLosses
}

/** A fill the kernel signed that the chain may not have yet. */
type InFlight = SignedFill

/**
 * What the kernel writes down of the locks of orders that only reduced and that the market left
 * unfilled: how many each account had today, and until when each position takes no new lock.
 */
interface ReducingMissesKept {
  readonly accounts: Readonly<Record<string, { readonly day: number; readonly count: number }>>
  readonly pausedUntilMs: Readonly<Record<string, number>>
}

/**
 * A hedge execution stays in the kernel's memory for this long after the fill it covered was
 * signed, on top of the time an execution counts as fresh. After that it is too old to be
 * used again anyway.
 */
const REPORT_KEPT_MS = 60_000
/**
 * How long the place of an opening whose reservation was taken up for its fill or its lock stays counted while that is
 * signed: the hedge is checked and the chain read in between, seconds at the most.
 */
const TAKEN_UP_MS = 60_000
/** The cap on notional per second looks at this second and the one before. Older counts are dropped. */
const SECONDS_KEPT = 5

/** The kernel reads the contracts' events this often. Its own fills and forced actions it knows without them. */
const WATCH_EVERY_MS = 30_000
/**
 * The kernel learns of a request to close, of an exit through the hatch and of much that others do on the
 * chain from its events alone. When three looks in a row have read none, it opens nothing until one does,
 * and the status says so.
 */
const EVENTS_UNREAD_MS = 3 * WATCH_EVERY_MS + 10_000
/**
 * A node of the events can also answer, and with nothing. So the kernel reads its open positions again now
 * and then, those read longest ago first and 400 at a time, in the request of its read of the limits, which
 * it makes about once a minute anyway: it costs no request. This is how often at the most.
 */
const AUDIT_EVERY_MS = 60_000
/**
 * A change that such a read finds, and of which no event has told by the first look at the events that
 * begins this long after the read, is one that the node of the events did not hand out: by then a look
 * reads past the block of the read, though that node be some blocks behind the other.
 */
const EVENTS_BEHIND_MS = 10_000
/** After such a change, the kernel opens nothing for this long. */
const EVENTS_MISSED_HOLD_MS = 10 * 60_000
/** How often, and how many times, the kernel asks an engine again that it could not tell of an exit. */
const EXIT_TOLD_AGAIN_MS = 5_000
const EXIT_TOLD_AGAIN = 6

const STOCK_KIND = 1
const STATE_OPEN = 0
const STATE_FROZEN = 2
const FX_SYMBOL = 1n
const BY_ID = new Map(INSTRUMENTS.map((instrument) => [BigInt(instrument.id), instrument]))
const abs = (value: bigint): bigint => (value < 0n ? -value : value)
const reject = (
  reason: RejectReason,
  detail: string,
  extra: Partial<Rejection> = {},
): Rejection => ({
  ok: false,
  reason,
  detail,
  ...extra,
})

/**
 * The risk kernel.
 *
 * It signs every fill next to the desk, with its own key, after checking the fill against
 * its own view of the market, the chain's state and the liquidity providers' own records.
 * If it does not run, nothing settles.
 *
 * It answers in two steps. Before the engine hedges, it says whether a fill like the one
 * planned would fit, and holds the room for it. After the hedge, it checks the fill itself
 * and signs. What it signed stays counted until the chain has it.
 */
export class RiskKernel implements RiskApi {
  readonly #o: KernelOptions
  readonly #config: KernelConfig
  readonly #held = new Map<string, Held>()
  readonly #inFlight = new Map<Hex, InFlight>()
  /**
   * The places of openings whose reservation was taken up for a fill or a lock that is being signed, by
   * `account:symbol`, with until when each is counted: from the reservation to the signature they are in neither of
   * the two above.
   */
  readonly #takenUp = new Map<string, number>()
  /**
   * The network address whose order opened each position that stands, by `account:symbol`, as the open API named it: the
   * positions of one address are held to its share. Written down before the reservation that opens it is made, and
   * forgotten once the position no longer stands, so that a kernel that starts again holds every address to what its
   * orders opened.
   */
  readonly #openedFrom: Map<string, string>
  readonly #openedFromSlot: Slot<Readonly<Record<string, string>>>
  /** The hedge executions that already cover a fill, with when that fill was signed. */
  readonly #usedReports = new Map<string, number>()
  readonly #log: SignedLog
  /** How many kernels ran on this store before this one. */
  readonly #boot: number
  /** The symbols in which reconciliation has found a difference that is not cleared. Written down. */
  #broken = new Set<number>()
  readonly #brokenSlot: Slot<readonly number[]>
  readonly #day: DayKeeper
  readonly #counter: SideCounter
  readonly #liquidator: Liquidator
  readonly #reducer: BudgetReducer
  /** How often an account's locks ended today because the market had left the order's worst price. */
  readonly #lockMisses = new Map<string, { day: number; count: number }>()
  readonly #lockMissesSlot: Slot<Readonly<Record<string, { day: number; count: number }>>>
  /**
   * The same for locks of orders that only reduced, in a count of its own: it closes nothing to opening.
   * What holds such locks back is the pause of their position.
   */
  readonly #reducingMisses = new Map<string, { day: number; count: number }>()
  /** Until when a position takes no new lock, by `account:symbol`: one of its reducing locks missed. */
  readonly #lockPausedUntilMs = new Map<string, number>()
  readonly #reducingMissesSlot: Slot<ReducingMissesKept>
  readonly #budget: BudgetBook
  readonly #watchdog: Watchdog
  readonly #stress: StressWatch
  #running = false
  #stopWatch: (() => void) | undefined
  /** When this kernel started, by its clock: before its watch has read anything, the events are unread since. */
  #startedAtMs = 0
  /** When the kernel last had its open positions read again with its read of the limits. */
  #auditedAtMs = 0
  /**
   * When the kernel last found a position changed that no event told it of. Written down: a kernel that
   * starts again opens nothing either until the ten minutes are over.
   */
  #missedAtMs: number | undefined
  readonly #missedSlot: Slot<number>
  /** The engine, as the kernel has it carry out what the kernel decides. */
  #executor: ForcedExecutor | undefined
  #sequence = 0
  #maxSettleDelay = 30n
  /** Notional of the client fills signed in each recent second, by second. */
  readonly #perSecond = new Map<number, bigint>()

  constructor(options: KernelOptions) {
    this.#o = options
    this.#config = options.config ?? DEFAULT_KERNEL_CONFIG
    const store = options.store ?? memoryStore()
    const boots = store.slot<number>('boots')
    this.#boot = boots.read() ?? 0
    boots.write(this.#boot + 1)
    // What the kernel before this one signed is still on its way, for all this one knows.
    this.#log = new SignedLog(store, options.scheduler)
    this.#log.recent((record) => {
      this.#remember(record)
    })
    this.#brokenSlot = store.slot<readonly number[]>('breaks')
    this.#broken = new Set(this.#brokenSlot.read() ?? [])
    this.#openedFromSlot = store.slot<Readonly<Record<string, string>>>('positions-opened-from')
    this.#openedFrom = new Map(Object.entries(this.#openedFromSlot.read() ?? {}))
    this.#missedSlot = store.slot<number>('events-missed')
    this.#missedAtMs = this.#missedSlot.read()
    this.#lockMissesSlot = store.slot('misses')
    for (const [account, missed] of Object.entries(this.#lockMissesSlot.read() ?? {})) {
      this.#lockMisses.set(account, missed)
    }
    this.#reducingMissesSlot = store.slot('reducing-misses')
    const reducing = this.#reducingMissesSlot.read()
    for (const [account, missed] of Object.entries(reducing?.accounts ?? {})) {
      this.#reducingMisses.set(account, missed)
    }
    for (const [position, untilMs] of Object.entries(reducing?.pausedUntilMs ?? {})) {
      this.#lockPausedUntilMs.set(position, untilMs)
    }
    this.#counter = new SideCounter(options, (stocks) => this.#openingsOnTheWay(stocks))
    this.#day = new DayKeeper(options, store, this.#counter)
    this.#budget = new BudgetBook(options, this.#day, store)
    const settle = (): Promise<void> =>
      this.#inFlight.size === 0 ? Promise.resolve() : this.#refresh(options.reader.once())
    this.#liquidator = new Liquidator(options, this.#day, this.#budget, store, settle)
    this.#reducer = new BudgetReducer(options, this.#day, store, settle, this.#budget)
    this.#watchdog = new Watchdog(options, store)
    this.#stress = new StressWatch(options, this.#day, store, this.#boot > 0)
    // The kernel's own transactions are what changes the limits most often: the roll, an announcement, a tightening.
    // A read of the limits of a block before the transaction's own is not taken for what it changed.
    options.sender.onMined((outcome) => {
      options.limits.changed(outcome.blockNumber)
    })
    // The open positions are read again with the limits, in the same request: what no event told of shows.
    options.limits.alongside(() => {
      this.#audit()
    })
    // Money moves in and out of the desk's capital in the vault with the events of two contracts.
    options.watch.on((events) => {
      let vault = -1n
      for (const event of events) {
        if (event.contract !== 'settlement' && event.contract !== 'vault') continue
        const block = event.blockNumber
        if (block > vault) vault = block
      }
      if (vault >= 0n) this.#budget.vaultChanged(vault)
      // A client who leaves through the escape hatch needs no signature of the desk, so the engine made no
      // fill for it. The engine books the exit from the chain's own events: it is told to look. So it is for a
      // deposit: one sent to the vault directly is known to the open API, in the engine's process, from then on.
      const told = events.some(
        (event) =>
          (event.contract === 'settlement' && event.eventName === 'EscapeClosed') ||
          (event.contract === 'vault' && event.eventName === 'Deposited'),
      )
      if (told) options.scheduler.spawn(() => this.#tellOfAnExit(0))
    })
    // A block the watch went past without its events may have moved money in or out of the vault.
    options.watch.onPassed((block) => {
      this.#budget.vaultChanged(block)
    })
  }

  /**
   * Has the engine read the chain for an exit through the escape hatch, or a deposit. An engine that
   * cannot be reached is asked again a few times. One that stays away reads the chain when it starts,
   * and every ten minutes by itself.
   */
  async #tellOfAnExit(tried: number): Promise<void> {
    const { scheduler, logger } = this.#o
    try {
      await this.#executor?.lookForExits()
    } catch (error) {
      if (tried >= EXIT_TOLD_AGAIN) {
        logger.warn('the engine could not be told of an exit through the hatch', {
          error: error instanceof Error ? error.message : String(error),
        })
        return
      }
      scheduler.setTimeout(() => {
        scheduler.spawn(() => this.#tellOfAnExit(tried + 1))
      }, EXIT_TOLD_AGAIN_MS)
    }
  }

  /** Starts answering, and starts keeping the day: rolling it, and announcing tomorrow's band before the close. */
  async start(): Promise<void> {
    this.#maxSettleDelay = await this.#o.reader.maxSettleDelay()
    this.#running = true
    this.#startedAtMs = this.#o.scheduler.now()
    this.#stopWatch = this.#o.watch.start(WATCH_EVERY_MS)
    // The open positions are read again alongside the limits. While the events go unread nothing has the limits read,
    // so then the kernel reads its positions again by itself, once a minute: a request to close that no event told
    // of is answered from a read of the position.
    const auditAlone = (): void => {
      if (!this.#running) return
      this.#o.scheduler.setTimeout(auditAlone, AUDIT_EVERY_MS)
      const read = this.#o.watch.lastReadAtMs ?? this.#startedAtMs
      if (this.#o.scheduler.now() - read >= AUDIT_EVERY_MS) this.#audit()
    }
    this.#o.scheduler.setTimeout(auditAlone, AUDIT_EVERY_MS)
    this.#day.start()
    this.#liquidator.start()
    this.#reducer.start()
    this.#watchdog.start()
    this.#stress.start()
    this.#o.logger.info('risk kernel started', {
      signer: this.#o.riskKey.address,
      startsBefore: this.#boot,
      fillsOnTheirWay: this.#inFlight.size,
    })
  }

  /** Stops answering. To everything else this looks like the process being gone. */
  stop(): void {
    this.#running = false
    this.#stopWatch?.()
    this.#stopWatch = undefined
    this.#day.stop()
    this.#liquidator.stop()
    this.#reducer.stop()
    this.#watchdog.stop()
    this.#stress.stop()
    this.#o.logger.warn('risk kernel stopped')
  }

  readonly alive = (): boolean => this.#running

  readonly heartbeat = (): void => {
    if (this.#running) this.#watchdog.heard()
  }

  /**
   * What the kernel hears and does not hear: a price and a hedge channel for each symbol,
   * and the engine. What stays silent past its grace closes what depends on it, onchain.
   */
  health(): Health {
    return this.#watchdog.health()
  }

  /**
   * How strained a symbol is, from 0 to 3. A kernel that is not running says nothing calm
   * about a market it does not watch: it answers 1.
   */
  readonly stressOf = (symbolId: number): StressLevel =>
    this.#running ? this.#stress.levelOf(symbolId) : 1

  /** The stress level of a symbol with what is behind it, for the operator and the risk page. */
  stress(symbolId: number): {
    readonly level: StressLevel
    readonly why: AlertReason | null
    readonly movesPct: bigint
  } {
    return {
      level: this.stressOf(symbolId),
      why: this.#stress.whyOf(symbolId),
      movesPct: this.#stress.movesPct(symbolId),
    }
  }

  /** The day keeper, for the operator and for tests. */
  get day(): DayKeeper {
    return this.#day
  }

  /**
   * The whole book against today's scenarios, and the capital behind the budgets. The first
   * line of the risk page comes from here: if the worst case happened now, the desk would
   * lose `figures.worstCase`.
   */
  async budgets(): Promise<BudgetView> {
    const chain = this.#o.reader.once()
    const settled = this.#refresh(chain)
    const view = this.#budget.read((id) => this.#clientNetOnTheWay(BigInt(id)), chain)
    await settled
    return view
  }

  /**
   * What the kernel shows of itself: for the risk page, the status page and whoever operates
   * the desk. The budgets are counted from what the kernel keeps of the chain, so that
   * showing them asks the chain nothing while nothing has changed.
   */
  async view(): Promise<KernelView> {
    const { limits, logger } = this.#o
    let budgets: KernelView['budgets'] = null
    if (this.#running) {
      try {
        const chain = this.#o.reader.once()
        const settled = this.#refresh(chain)
        const counted = this.#budget.read(
          (id) => this.#clientNetOnTheWay(BigInt(id)),
          chain,
          () => limits.capital(),
        )
        await settled
        budgets = flat(await counted)
      } catch (error) {
        // A provider that cannot be asked leaves the figures out. Everything else is still shown.
        logger.warn('the budgets could not be counted for the view', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return { ...this.glance(), budgets }
  }

  /** The view without the budgets: what the kernel can say at once, asking nobody. */
  glance(): KernelView {
    return {
      timeMs: this.#o.scheduler.now(),
      running: this.#running,
      warm: this.#day.warm,
      rolledDay: this.#day.rolledDay,
      limitsVersion: this.#o.limits.version,
      health: this.health(),
      symbols: INSTRUMENTS.map((instrument) => {
        const watch = this.#day.watchOf(instrument.id)
        return {
          symbolId: instrument.id,
          ...this.stress(instrument.id),
          limitUsedBps: watch.usedBps,
          limitSide: watch.side,
          limitKnown: watch.known,
          lockEnded: this.#day.lockEnded(instrument.id),
          broken: this.#broken.has(instrument.id),
        }
      }),
      overdue: this.#running ? [...this.#liquidator.overdue(), ...this.#reducer.overdue()] : [],
      positions: this.positions(),
      over: this.#running ? this.#reducer.over() : [],
      capitalLowered: this.#running ? this.#budget.lowered() : null,
      eventsUnreadForMs: this.#running ? this.#eventsUnread() : null,
      eventsMissedAtMs: this.#running ? this.#eventsMissed() : null,
      eventsPassed: this.#o.watch.passed.map((one) => ({
        block: Number(one.block),
        atMs: one.atMs,
        unread: one.unread,
      })),
      eventsFailing: failingOf(this.#o.watch.failing),
      budgets: null,
    }
  }

  /**
   * The positions that stand at the desk, one for each account and symbol, with those on their way, and how many may
   * stand at once. Asks nothing: whoever refuses an opening at no cost goes by it, and the kernel holds every order to
   * the same count itself.
   */
  positions(): { readonly standing: number; readonly atOnce: number } {
    return { standing: this.#positionsStanding().size, atOnce: STARTING_VALUES.positionsAtOnce }
  }

  /**
   * For the open API, to refuse at no cost what the shares refuse: the positions that stand or are on their way, by
   * `account:symbol`, and the network addresses whose orders have opened as many as one address may. And `held`, the
   * tighter set: those read with a size and those on their way, so that an account that once held a position is not
   * taken for one that holds one in the kernel's first seconds. Asks nothing. The addresses are for the open API alone,
   * never for a page.
   */
  positionShares(): {
    readonly keys: readonly string[]
    readonly held: readonly string[]
    readonly fullSources: readonly string[]
  } {
    const keys = this.#positionsStanding()
    const bySource = new Map<string, number>()
    for (const key of keys) {
      const source = this.#openedFrom.get(key)
      if (source !== undefined) bySource.set(source, (bySource.get(source) ?? 0) + 1)
    }
    const fullSources = [...bySource]
      .filter(([, count]) => count >= STARTING_VALUES.positionsOfAnAddress)
      .map(([source]) => source)
    return { keys: [...keys], held: [...this.#positionsHeld()], fullSources }
  }

  /** What decides which positions the desk must act on, for the operator and for tests. */
  get liquidator(): Liquidator {
    return this.#liquidator
  }

  /**
   * Reconciliation says in which symbols a difference stands between two records of the same
   * thing. The kernel signs nothing that opens in them until reconciliation says otherwise.
   * It writes the list down: a kernel that starts again does not open what was closed.
   */
  readonly noteBreaks = (symbolIds: readonly number[]): void => {
    const next = new Set(symbolIds)
    const same = next.size === this.#broken.size && symbolIds.every((id) => this.#broken.has(id))
    if (same) return
    this.#brokenSlot.write([...next].sort((a, b) => a - b))
    this.#o.logger.warn('symbols with a difference in reconciliation', {
      symbols: [...next].sort((a, b) => a - b),
      before: [...this.#broken].sort((a, b) => a - b),
    })
    this.#broken = next
  }

  /**
   * The positions that stand, or may, as `account:symbol` with the account in lower case: those the kernel's index
   * holds or may hold, and every opening it reserved, is signing, locked, or signed and the chain does not have yet.
   * The kernel notes every position whose fill it signs before it signs, and reads it again until the chain has the
   * fill or its time is up. Reconciliation and the engine's charge of the night ask for them when they may have missed
   * the event of a fill, in a block nobody could read: one that opened a position they hold as closed, or a first one.
   */
  readonly standingPositions = (): string[] => [...this.#positionsStanding()].sort()

  /** The same, as the engine asks for them. */
  readonly standing = (): Promise<readonly string[]> => Promise.resolve(this.standingPositions())

  /** The symbols in which reconciliation's difference stands. */
  get broken(): readonly number[] {
    return [...this.#broken].sort((a, b) => a - b)
  }

  /** Names the engine that carries out what the kernel decides about under-margined positions. */
  setExecutor(executor: ForcedExecutor): void {
    this.#executor = executor
    this.#liquidator.setExecutor(executor)
    this.#reducer.setExecutor(executor)
  }

  release = (reservationId: string): void => {
    this.#held.delete(reservationId)
  }

  // ------------------------------------------------------------------ before the hedge

  preTrade = async (request: PreTradeRequest): Promise<PreTradeResult> => {
    if (!this.#running) return reject('RISK_KERNEL_UNAVAILABLE', 'The risk kernel is not running.')
    const { order } = request
    const instrument = this.#instrument(order.symbolId)
    const orderHash = hashOrder(this.#o.domains.settlement, order)
    const signer = this.#signerOf(
      orderHash,
      request.clientSig,
      'the signature on the order cannot be read',
    )
    // A position whose reducing lock missed a moment ago takes no lock: told before the chain is asked.
    const paused = request.locked ? this.#lockPaused(order.trader, order.symbolId) : null
    if (paused) return paused
    // So is an order that would open a position where the account holds none while every place stands, or the account's
    // share of them, or that of the network address it came from.
    const full = order.reduceOnly
      ? null
      : this.#positionsFull(order.trader, order.symbolId, request.source)
    if (full) return full
    // Everything the checks below may ask the chain is asked for now, together: one request, one block.
    const chain = this.#o.reader.once()
    this.#ask(chain, order.trader, order.symbolId, order.isBuy ? 'long' : 'short', signer)
    chain.orderFilled(orderHash).catch(() => undefined)
    const [terms, cap] = await Promise.all([
      chain.terms(order.symbolId),
      this.#clientAuthority(order, orderHash, request.clientSig, signer, chain),
    ])
    this.#checkShape(request, instrument)
    if (terms.paused) return reject('FROZEN', 'The desk is paused.')
    if (cap !== null && notionalUsd(order.size, request.price, request.fxRate) > cap) {
      throw new InvalidRequestError('the order is larger than its session key allows')
    }

    const moved = this.#priceCheck(instrument, terms, request.price, request.fxRate)
    if (moved) return moved

    const { book, opensAgainst } = await this.#booksOf(order.trader, order.symbolId, chain)
    // An order fills up to its size and no further, whoever sends it and however often. What the chain has
    // of it and what is held or signed for it are read in the same request as the position.
    const left =
      order.size - (await chain.orderFilled(orderHash)) - this.#onTheWayOfOrder(orderHash)
    if (request.size > left) {
      return reject(
        'ORDER_USED',
        left <= 0n
          ? 'This order is filled already. An order is worked once: sign a new one.'
          : 'What is left of this order is smaller than that.',
      )
    }
    // An opening against the position as the chain has it, or as it will be with every fill on its way.
    const against = opensAgainst(order.isBuy)
    const notional = notionalUsd(request.size, request.price, request.fxRate)
    if (!this.#fitsSecond(terms, notional)) {
      return reject('RATE_LIMIT', `Too much is trading this second. ${TRY_AGAIN}`)
    }
    const band = { low: terms.low, high: terms.high }

    if (against.length === 0) {
      if (request.size > abs(book.size)) {
        throw new InvalidRequestError('a fill never takes a position through zero')
      }
      if (terms.state === STATE_FROZEN) return reject('FROZEN', 'The symbol is frozen.')
      const little = leavesTooLittle(terms, book, request.size, left - request.size)
      if (little) return little
      return this.#hold(request, orderHash, band, false, 0n, notional, 0n, NO_LOSS)
    }

    if (order.reduceOnly)
      throw new InvalidRequestError('a reduce-only order cannot open a position')
    // An account that may lock nothing more today is told so here, before a lock is made for it.
    const missed = request.locked ? this.#missedTooOften(order.trader) : null
    if (missed) return missed
    // A piece that will be locked is held to the order's worst price first. The lock sets aside what a fill
    // there would need, and that is the most a fill anywhere in its range needs: a buyer who pays more and a
    // seller who gets less both have further to go to the scenario price. So an order that could not be
    // locked is refused here, before anything is signed or sent, and the margin it is told fits its lock.
    let held: Opened | null = null
    for (const one of against) {
      const far = request.locked
        ? await this.#opening(
            'before the hedge',
            order,
            instrument,
            terms,
            one,
            request.size,
            order.worstPrice,
            terms.isCurrencyPair ? order.worstPrice : request.fxRate,
            0n,
            chain,
            true,
          )
        : null
      if (far && 'ok' in far) return far
      const fit = await this.#opening(
        'before the hedge',
        order,
        instrument,
        terms,
        one,
        request.size,
        request.price,
        request.fxRate,
        0n,
        chain,
      )
      if ('ok' in fit) return fit
      held = mostOf(held, far ?? fit)
    }
    if (held === null) throw new Error('an opening was checked against no book')
    // Asked again with nothing awaited between it and the reservation: an opening of another account may have taken
    // the last place while the chain was read.
    const stillFull = this.#positionsFull(order.trader, order.symbolId, request.source)
    if (stillFull) return stillFull
    this.#noteOpenedFrom(order.trader, order.symbolId, request.source)
    return this.#hold(
      request,
      orderHash,
      band,
      true,
      held.margin,
      notional,
      held.usage,
      held.losses,
      held.second,
    )
  }

  /**
   * Everything a fill that opens must pass, by the kernel's own count: a symbol that is open
   * to new positions, the margin rule on the whole position, the collateral behind the
   * margin, the three budgets with what is on its way, and the cap on open notional.
   *
   * It runs twice for a fill: before the hedge, at the price that is planned, and when the
   * fill is signed, at the price it got and against the position as it is then. For an order
   * that is locked before its hedge it runs at each end of the lock's range of prices.
   *
   * @param hedgedAhead Units of this very fill whose hedge is done already, signed.
   * @param farEnd The price is the order's worst price, as an end of a lock's range: the position
   * is counted there, and a count that is behind that price refuses nothing, as in the contract.
   */
  async #opening(
    when: 'before the hedge' | 'at the signature',
    order: Order,
    instrument: Instrument,
    terms: Terms,
    book: PositionBook,
    size: bigint,
    price: Px,
    fxRate: Px,
    hedgedAhead: bigint,
    chain: DeskReader,
    farEnd = false,
  ): Promise<Rejection | Opened> {
    const side: PositionSide = order.isBuy ? 'long' : 'short'
    const closed = await this.#whyNotOpen(when, instrument, terms, side, book, chain)
    if (closed) return closed
    // The stock that the calendar's limit lock is played in takes new positions from the desk's own
    // labelled bots and from nobody else: whoever holds both sides of a stock that locks is paid the
    // move by the desk. No contract knows a bot from a client, so this rule is the kernel's.
    if (instrument.id === DEMO.drillStockId && !this.#o.bots?.has(order.trader.toLowerCase())) {
      return reject('CLOSE_ONLY', DRILL_STOCK)
    }
    // Nothing is added to a position whose owner asked the desk to close it, as in the contract: two
    // simulated days after the request the escape hatch is open for the position at the last mark, and a
    // position grown behind the request would leave there, at a price the market may have left. Taken
    // back, the request no longer stands.
    const onchain = await chain.position(order.trader, order.symbolId)
    if (
      onchain.closeRequestedAt !== 0 &&
      onchain.size !== 0n &&
      onchain.size > 0n === order.isBuy
    ) {
      return reject('CLOSE_ONLY', CLOSE_REQUESTED)
    }

    const notional = notionalUsd(size, price, fxRate)
    // What the fill posts, as the contract works it out: its share by the order's rate, and what the
    // position then still lacks of the least margin a position carries.
    const margin = marginOfFillUsd(book.margin, notional, order.marginBps, terms.minMargin)
    const marginTerms = marginTermsOf(terms)
    const after = applyFill(book, {
      isBuy: order.isBuy,
      size,
      price,
      margin,
      notional,
      usage: 0n,
    })
    const required = requiredMarginUsd(
      side,
      abs(after.size),
      after.entryPx,
      after.notional,
      marginTerms,
    )
    if (after.margin < required) {
      if (when === 'at the signature') {
        return reject('MARGIN_INSUFFICIENT', 'At the price of the fill the margin is too small.')
      }
      const least = minMarginBps(side, size, price, fxRate, marginTerms)
      return reject(
        'MARGIN_INSUFFICIENT',
        `This position needs margin of at least ${least} basis points.`,
        {
          minMarginBps: least,
        },
      )
    }

    const available = (await chain.available(order.trader)) - this.#marginOnTheWay(order.trader)
    if (available < margin) {
      return reject(
        'MARGIN_INSUFFICIENT',
        'There is not enough free collateral. A pending withdrawal counts as gone.',
      )
    }

    // The contract's count, and the kernel's own across the whole book.
    const counted = await this.#contractCount(
      instrument,
      terms,
      order,
      side,
      book,
      after,
      price,
      chain,
      farEnd,
    )
    if ('ok' in counted) return counted
    const fit = await this.#budgetFit(
      terms,
      order,
      side,
      size,
      price,
      fxRate,
      margin,
      notional,
      hedgedAhead,
      counted.room,
      chain,
    )
    const farOver = counted.farShare > terms.accountBudget
    if (
      counted.usage > counted.room ||
      counted.second > counted.secondRoom ||
      farOver ||
      !fit.fits
    ) {
      if (when === 'at the signature') {
        return reject('BUDGET_FULL', 'At the price of the fill the budget has no room.')
      }
      return this.#budgetFull(
        terms,
        side,
        size,
        price,
        fxRate,
        margin,
        notional,
        required,
        fit,
        counted,
      )
    }
    const openNotional = (await chain.openNotional()) + this.#comingToChain((item) => item.notional)
    if (openNotional + notional > terms.globalNotionalCap) {
      return reject('BUDGET_FULL', 'The cap on open notional over all symbols is reached.')
    }
    return { margin, notional, usage: counted.usage, second: counted.second, losses: fit.losses }
  }

  // ------------------------------------------------------------------ after the hedge

  cosign = async (request: CosignRequest): Promise<CosignResult> => {
    if (!this.#running) return reject('RISK_KERNEL_UNAVAILABLE', 'The risk kernel is not running.')
    if (request.lock) return this.#cosignLocked(request, request.lock)
    const { order, fill } = request
    const held = this.#held.get(request.reservationId)
    const orderHash = hashOrder(this.#o.domains.settlement, order)
    if (held?.orderHash !== orderHash || held.expiresAtMs < this.#o.scheduler.now()) {
      throw new InvalidRequestError('there is no reservation for this fill, or it has lapsed')
    }
    if (fill.orderHash !== orderHash) throw new InvalidRequestError('the fill is of another order')
    if (fill.size <= 0n || fill.size > held.size) {
      throw new InvalidRequestError('the fill is larger than what was reserved')
    }
    const instrument = this.#instrument(order.symbolId)
    // The hedge is done. What the fill is checked against is read now, in one request.
    const chain = this.#o.reader.once()
    // A reservation is used once, whatever comes of it. What it held is counted again below, from the fill, and the
    // place of an opening stays counted until then.
    this.#held.delete(held.id)
    this.#tookUp(held)
    // Whether the fill opens is decided again further down, so the facts an opening needs are asked for
    // with the others: one request either way.
    this.#ask(
      chain,
      order.trader,
      order.symbolId,
      order.reduceOnly ? null : order.isBuy ? 'long' : 'short',
    )
    // What the chain has filled of the order, for a fill that reduces: asked now, in the same request.
    chain.orderFilled(orderHash).catch(() => undefined)
    const terms = await chain.terms(order.symbolId)
    const digest = hashFill(this.#o.domains.settlement, fill)
    const deskSigner = this.#signerOf(digest, request.deskSig, 'the desk has not signed this')
    if (getAddress(deskSigner) !== getAddress(terms.deskSigner)) {
      throw new InvalidRequestError('the desk has not signed this fill')
    }

    // The client's terms.
    if (order.isBuy ? fill.price > order.worstPrice : fill.price < order.worstPrice) {
      return reject('PRICE_MOVED', 'The price is past the worst price of the order.')
    }
    const now = BigInt(Math.floor(this.#o.scheduler.now() / 1_000))
    const drift = fill.issuedAt > now ? fill.issuedAt - now : now - fill.issuedAt
    if (drift > this.#config.clockToleranceSeconds || fill.issuedAt > order.expiry) {
      return reject('PRICE_MOVED', 'The fill was not issued in time.')
    }
    if (fill.deadline < fill.issuedAt || fill.deadline - fill.issuedAt > this.#maxSettleDelay) {
      throw new InvalidRequestError('the fill allows itself too long to settle')
    }
    const moved = this.#priceCheck(instrument, terms, fill.price, fill.fxRate)
    if (moved) return moved

    // The hedge, from the providers' own records.
    const hedge = await this.#checkHedge(
      instrument,
      fill,
      request.hedge,
      order.isBuy,
      order.isBuy ? fill.size : -fill.size,
      this.#config.maxMarkupBps[instrument.kind],
      chain,
    )
    if (hedge) return hedge

    // What the fill does is decided now, from the position as it is with every fill on its way. The
    // reservation says what the order did to the position when it was made. Since then another fill of the
    // same account may have been signed: a second sale of a long that the first has taken away opens a short.
    const notional = notionalUsd(fill.size, fill.price, fill.fxRate)
    if (!this.#fitsSecond(terms, notional)) {
      return reject('RATE_LIMIT', `Too much is trading this second. ${TRY_AGAIN}`)
    }
    const { book, opensAgainst } = await this.#booksOf(order.trader, order.symbolId, chain)
    // The same against the position as the chain has it: a fill that was signed and never lands is on its
    // way for the kernel all the same, and a sale after such a purchase reduces nothing.
    const against = opensAgainst(order.isBuy)
    const opening = against.length > 0
    let margin = 0n
    let usage = 0n
    let second = 0n
    let losses: ScenarioLosses = NO_LOSS
    if (opening) {
      if (order.reduceOnly) {
        throw new InvalidRequestError('a reduce-only order cannot open a position')
      }
      // Everything a new position must pass, at the price the fill actually got, against each book.
      let most: Opened | null = null
      for (const one of against) {
        const fit = await this.#opening(
          'at the signature',
          order,
          instrument,
          terms,
          one,
          fill.size,
          fill.price,
          fill.fxRate,
          order.isBuy ? fill.size : -fill.size,
          chain,
        )
        if ('ok' in fit) return fit
        most = mostOf(most, fit)
      }
      if (most === null) throw new Error('an opening was checked against no book')
      ;({ margin, usage, second, losses } = most)
    } else {
      if (fill.size > abs(book.size)) {
        throw new InvalidRequestError('a fill never takes a position through zero')
      }
      if (terms.state === STATE_FROZEN) return reject('FROZEN', 'The symbol is frozen.')
      // What is left of the order once this fill has settled, as the contract will count it then: the
      // order, less what the chain has of it, what is signed and on its way, and this fill. A part that is
      // only reserved is still to come. The position is the one those signed fills leave, too.
      const leftOfTheOrder =
        order.size -
        (await chain.orderFilled(orderHash)) -
        this.#signedOfOrder(orderHash) -
        fill.size
      const little = leavesTooLittle(terms, book, fill.size, leftOfTheOrder)
      if (little) return little
    }

    const riskSig = await this.#o.riskKey.sign({ hash: digest })
    // Written down before the signature is given out: from here on the chain may take the fill.
    this.#sign(
      {
        ...held,
        digest,
        opening,
        size: fill.size,
        price: fill.price,
        margin,
        notional,
        usage,
        second,
        losses,
        expiresAtMs: Number(fill.deadline) * 1_000 + 2_000,
      },
      request.hedge,
      notional,
    )
    this.#o.positions.note(order.trader, order.symbolId)
    this.#o.logger.info('fill signed', {
      symbolId: order.symbolId,
      trader: order.trader,
      size: fill.size,
      price: fill.price,
      path: fill.path,
    })
    return { ok: true, riskSig }
  }

  // ------------------------------------------------------------------ the lock before the hedge

  /**
   * Signs a lock on a piece of an order, before the desk hedges it.
   *
   * The contract checks the client's authority when the lock is made, for the last time, and
   * sets aside what every fill under the lock could need. So the kernel decides here what it
   * decides for a fill before its hedge, and at each end of the lock's range of prices: what a
   * fill needs is a straight line in its price, so no fill between the ends needs more than the
   * larger of the two. The lock takes the reservation over, with the most of each figure.
   *
   * Five things are the kernel's own. It signs no lock that opens when tomorrow's band is
   * about to be announced or the day about to turn: a count would start with the lock still
   * standing, and nothing opens on a side while it is counted. It signs none for a position
   * the desk is about to reduce without its client: the reduction ends the lock, and the hedge
   * would have been for nothing. An account whose locks ended three times in a day because
   * the market had left the order's worst price opens nothing more that day, and a position
   * whose lock of an order that only reduced ended so takes no new lock for a few seconds. And it
   * signs no lock of an order that runs out in the second it is signed: the lock can reach a block
   * of the next second, where the chain refuses it for its time after the desk has paid for it.
   */
  cosignLock = async (request: LockRequest): Promise<CosignResult> => {
    if (!this.#running) return reject('RISK_KERNEL_UNAVAILABLE', 'The risk kernel is not running.')
    const { order, lock } = request
    const { settlement } = this.#o.domains
    const orderHash = hashOrder(settlement, order)
    const held = this.#held.get(request.reservationId)
    if (held?.orderHash !== orderHash || held.expiresAtMs < this.#o.scheduler.now()) {
      throw new InvalidRequestError('there is no reservation for this lock, or it has lapsed')
    }
    if (lock.orderHash !== orderHash) throw new InvalidRequestError('the lock is of another order')
    if (lock.size !== held.size) {
      throw new InvalidRequestError('the lock is not of the size that was reserved')
    }
    const instrument = this.#instrument(order.symbolId)
    const signer = this.#signerOf(
      orderHash,
      request.clientSig,
      'the signature on the order cannot be read',
    )
    // Both told before the chain is asked. A reservation is used once, whatever comes of it.
    const nowSeconds = BigInt(Math.floor(this.#o.scheduler.now() / 1_000))
    if (order.expiry < nowSeconds + this.#config.leastValidityToLockSeconds) {
      this.#held.delete(held.id)
      return reject('ORDER_USED', TOO_LITTLE_TIME_TO_LOCK)
    }
    const paused = this.#lockPaused(order.trader, order.symbolId)
    if (paused) {
      this.#held.delete(held.id)
      return paused
    }
    const chain = this.#o.reader.once()
    // A reservation is used once, whatever comes of it. What it held is counted again below, from the lock, and the
    // place of an opening stays counted until then.
    this.#held.delete(held.id)
    this.#tookUp(held)
    this.#ask(chain, order.trader, order.symbolId, order.isBuy ? 'long' : 'short', signer)
    chain.orderFilled(orderHash).catch(() => undefined)
    const [terms, cap] = await Promise.all([
      chain.terms(order.symbolId),
      this.#clientAuthority(order, orderHash, request.clientSig, signer, chain),
    ])
    if (terms.paused) return reject('FROZEN', 'The desk is paused.')
    const digest = hashOrderLock(settlement, lock)
    const deskSigner = this.#signerOf(digest, request.deskSig, 'the desk has not signed this')
    if (getAddress(deskSigner) !== getAddress(terms.deskSigner)) {
      throw new InvalidRequestError('the desk has not signed this lock')
    }
    const range = this.#rangeOf(order, lock, terms)
    if ('ok' in range) return range
    // The lock's own price is the desk's: it is where the kernel sees the market, or the lock is not signed.
    const moved = this.#priceCheck(
      instrument,
      terms,
      lock.price,
      terms.isCurrencyPair ? lock.price : lock.fxRate,
    )
    if (moved) return moved
    if (cap !== null && notionalUsd(order.size, range.high, range.fxAtHigh) > cap) {
      throw new InvalidRequestError('the order is larger than its session key allows')
    }
    // The cap on one second counts the lock, at the far end of its range, and not its fill.
    const perSecond = notionalUsd(lock.size, range.high, range.fxAtHigh)
    if (!this.#fitsSecond(terms, perSecond)) {
      return reject('RATE_LIMIT', `Too much is trading this second. ${TRY_AGAIN}`)
    }

    const { book, opensAgainst } = await this.#booksOf(order.trader, order.symbolId, chain)
    const due = this.#dueWithoutItsClient(instrument, terms, order.trader, book)
    if (due) return due
    // What the lock does is decided now, as for a fill in one step: from the position as the chain has it,
    // and as it will be with every fill on its way. The reservation says what the order did to the position
    // when it was made, and the contract decides by the position it finds: a lock that was held as a
    // reduction, of a position that has gone since or never came, opens one, and must pass everything an
    // opening must.
    const against = opensAgainst(order.isBuy)
    const opening = against.length > 0
    let most: Opened = { margin: 0n, notional: perSecond, usage: 0n, second: 0n, losses: NO_LOSS }
    if (opening) {
      if (order.reduceOnly) {
        throw new InvalidRequestError('a reduce-only order cannot open a position')
      }
      const soon = this.#mayNotOpenNow(order.trader, Number(lock.deadline) * 1_000)
      if (soon) return soon
      // For a buyer the lock's own price is the low end of the range and the order's worst price the high
      // end. For a seller it is the other way round.
      const ends = [
        { price: range.low, fxRate: range.fxAtLow, farEnd: !order.isBuy },
        { price: range.high, fxRate: range.fxAtHigh, farEnd: order.isBuy },
      ]
      for (const one of against) {
        for (const { price, fxRate, farEnd } of ends) {
          const fit = await this.#opening(
            'before the hedge',
            order,
            instrument,
            terms,
            one,
            lock.size,
            price,
            fxRate,
            0n,
            chain,
            farEnd,
          )
          if ('ok' in fit) return fit
          // The lock counts against the second at the far end of its range, whatever a fill comes to.
          most = { ...mostOf(most, fit), notional: perSecond }
        }
      }
    } else {
      if (lock.size > abs(book.size)) {
        throw new InvalidRequestError('a fill never takes a position through zero')
      }
      if (terms.state === STATE_FROZEN) return reject('FROZEN', 'The symbol is frozen.')
      // What the lock's whole size leaves of the position carries the least margin, or the rest of the order
      // takes the rest of the position: the contract holds a lock to that, so that the fill cannot be
      // refused for it after the hedge. The lock spends its size of the order.
      const leftOfTheOrder =
        order.size -
        (await chain.orderFilled(orderHash)) -
        this.#signedOfOrder(orderHash) -
        lock.size
      const little = leavesTooLittle(terms, book, lock.size, leftOfTheOrder)
      if (little) return little
    }

    const riskSig = await this.#o.riskKey.sign({ hash: digest })
    // Written down before the signature is given out: from here on the chain may take the lock.
    this.#sign(
      {
        ...held,
        opening,
        id: this.#id('l'),
        digest,
        price: order.worstPrice,
        ...most,
        expiresAtMs: Number(lock.deadline) * 1_000 + 2_000,
        lock: 'sent',
      },
      [],
      perSecond,
    )
    return { ok: true, riskSig }
  }

  /**
   * A lock's range of prices, as the contract takes it: from the lock's price to the order's
   * worst price, inside the bands, and for the currency pair with each price as its own rate.
   */
  #rangeOf(
    order: Order,
    lock: OrderLock,
    terms: Terms,
  ): { low: Px; high: Px; fxAtLow: Px; fxAtHigh: Px } | Rejection {
    const now = BigInt(Math.floor(this.#o.scheduler.now() / 1_000))
    const drift = lock.issuedAt > now ? lock.issuedAt - now : now - lock.issuedAt
    if (drift > this.#config.clockToleranceSeconds || now > order.expiry) {
      return reject('PRICE_MOVED', 'The lock was not issued in time.')
    }
    if (lock.deadline < lock.issuedAt || lock.deadline - lock.issuedAt > this.#maxSettleDelay) {
      throw new InvalidRequestError('the lock allows itself too long')
    }
    if (order.isBuy ? lock.price > order.worstPrice : lock.price < order.worstPrice) {
      throw new InvalidRequestError('the lock is past the worst price of the order')
    }
    if (terms.isCurrencyPair && lock.fxRate !== lock.price) {
      throw new InvalidRequestError('a lock on the currency pair names its price as its rate')
    }
    const [low, high] = order.isBuy
      ? [lock.price, order.worstPrice]
      : [order.worstPrice, lock.price]
    const fxAt = (price: Px): Px => (terms.isCurrencyPair ? price : lock.fxRate)
    for (const price of [low, high]) {
      if (price < terms.low || price > terms.high) {
        return reject('PRICE_MOVED', 'The price is outside the band of the day.')
      }
      if (fxAt(price) < terms.fxLow || fxAt(price) > terms.fxHigh) {
        return reject('PRICE_MOVED', 'The FX rate is outside its band.')
      }
    }
    return { low, high, fxAtLow: fxAt(low), fxAtHigh: fxAt(high) }
  }

  /**
   * Whether the desk is about to act on a position without its client. A forced reduction, a
   * takeover and a reduction for the budget end a lock that stands on the position, and the
   * lock's fill then no longer settles.
   */
  #dueWithoutItsClient(
    instrument: Instrument,
    terms: Terms,
    account: Address,
    book: PositionBook,
  ): Rejection | null {
    if (book.size === 0n) return null
    const mark = this.#o.view.mark(instrument.id).px
    const fx = instrument.kind === 'fx' ? mark : this.#o.view.mark(Number(FX_SYMBOL)).px
    const reduced =
      mark !== null &&
      fx !== null &&
      (this.#liquidator.takeoverDue(instrument.id, terms, book, fx) ||
        this.#liquidator.reductionSize(instrument, terms, book, mark, fx) > 0n)
    if (!reduced && !this.#reducer.reducing(account, instrument.id, book.size > 0n)) return null
    return reject(
      'CLOSE_ONLY',
      'The desk is reducing this position itself right now. Try again when it has.',
    )
  }

  /**
   * Why an account may not have a lock that opens right now, if it may not: a count is about to
   * start, or its locks have missed too often today.
   */
  #mayNotOpenNow(account: Address, lockEndsAtMs: number): Rejection | null {
    if (this.#day.countsBefore(lockEndsAtMs)) {
      return reject(
        'CLOSE_ONLY',
        `Tomorrow's band is about to be announced, or the day to turn, and every position is counted against the new scenario then. Nothing new is opened until it is. ${TRY_AGAIN}`,
      )
    }
    return this.#missedTooOften(account)
  }

  /**
   * An account whose locked orders could not be filled inside their own worst price three times in a
   * day locks nothing more that day: each of them held room on a side and cost the desk two
   * transactions for nothing. Reducing is not affected.
   */
  #missedTooOften(account: Address): Rejection | null {
    const today = clockAt(this.#o.scheduler.now(), this.#o.clock).day
    const missed = this.#lockMisses.get(account.toLowerCase())
    if (missed?.day === today && missed.count >= STARTING_VALUES.lockMissesADay) {
      return reject(
        'RATE_LIMIT',
        'Three orders of this account were locked today and could not be filled inside their worst price. It can open again tomorrow. Reducing is not affected.',
      )
    }
    return null
  }

  /**
   * A lock ended without a fill: the engine released it, or lets its time run out. What it held
   * is free again. One that ended because the market had left the order's worst price counts
   * against the account for the day: a lock that opens in the count that closes the account to
   * opening, and a lock that only reduces in a count of its own, which pauses its position.
   */
  lockEnded = (lockHash: Hex, why: LockEnd): void => {
    const lock = this.#inFlight.get(lockHash)
    if (!lock?.lock) return
    this.#inFlight.delete(lockHash)
    if (why !== 'the price left the order') return
    const today = clockAt(this.#o.scheduler.now(), this.#o.clock).day
    const key = lock.account.toLowerCase()
    const counted = lock.opening ? this.#lockMisses : this.#reducingMisses
    const before = counted.get(key)
    counted.set(key, { day: today, count: before?.day === today ? before.count + 1 : 1 })
    for (const [account, missed] of counted) {
      if (missed.day !== today) counted.delete(account)
    }
    if (lock.opening) {
      this.#lockMissesSlot.write(Object.fromEntries(this.#lockMisses))
      return
    }
    // A reduction is never closed off for the day. Its position waits a few seconds before the next lock,
    // so that such misses cannot follow each other block after block at the desk's cost.
    const now = this.#o.scheduler.now()
    this.#lockPausedUntilMs.set(`${key}:${lock.symbolId}`, now + this.#config.reducingMissPauseMs)
    for (const [position, untilMs] of this.#lockPausedUntilMs) {
      if (untilMs <= now) this.#lockPausedUntilMs.delete(position)
    }
    this.#reducingMissesSlot.write({
      accounts: Object.fromEntries(this.#reducingMisses),
      pausedUntilMs: Object.fromEntries(this.#lockPausedUntilMs),
    })
    this.#o.logger.info(
      "a lock of an order that only reduced missed the order's worst price: its position takes no new lock for a moment",
      {
        account: lock.account,
        symbolId: lock.symbolId,
        missesToday: this.#reducingMisses.get(key)?.count ?? 0,
        pauseMs: this.#config.reducingMissPauseMs,
      },
    )
  }

  /**
   * How often an account's locks ended today because the market had left the order's worst price: those
   * of orders that open, three of which close the account to opening for the day, and those of orders
   * that only reduce, which pause their position.
   */
  lockMisses(account: Address): { readonly opening: number; readonly reducing: number } {
    const today = clockAt(this.#o.scheduler.now(), this.#o.clock).day
    const of = (counted: ReadonlyMap<string, { day: number; count: number }>): number => {
      const missed = counted.get(account.toLowerCase())
      return missed?.day === today ? missed.count : 0
    }
    return { opening: of(this.#lockMisses), reducing: of(this.#reducingMisses) }
  }

  /**
   * Why a position may take no new lock right now, if it may not: a lock of one of its orders that only
   * reduced ended unfilled a moment ago, because the market had left the order's worst price.
   */
  #lockPaused(account: Address, symbolId: bigint): Rejection | null {
    const untilMs = this.#lockPausedUntilMs.get(`${account.toLowerCase()}:${symbolId}`)
    const now = this.#o.scheduler.now()
    if (untilMs === undefined || untilMs <= now) return null
    return reject(
      'RATE_LIMIT',
      `A locked order of this account in this symbol could not be filled inside its worst price a moment ago. The position takes no new lock for ${Math.ceil((untilMs - now) / 1_000)} seconds. ${TRY_AGAIN}`,
    )
  }

  /**
   * Signs the fill of a locked order, after its hedge.
   *
   * The lock decided everything that could refuse the fill, and the desk has hedged since: the
   * symbol's state does not stop it, nor a budget that is full, nor anything of the client. The
   * kernel signs a fill that is inside its lock, at a price where it sees the market, and that
   * rests on a hedge the providers confirm. Only a pause stops it, and a lock that no longer
   * stands: a forced action ended it.
   */
  async #cosignLocked(request: CosignRequest, lock: OrderLock): Promise<CosignResult> {
    const { order, fill } = request
    const { settlement } = this.#o.domains
    const orderHash = hashOrder(settlement, order)
    if (lock.orderHash !== orderHash || fill.orderHash !== orderHash) {
      throw new InvalidRequestError('the fill is of another order')
    }
    const lockHash = hashOrderLock(settlement, lock)
    const instrument = this.#instrument(order.symbolId)
    const chain = this.#o.reader.once()
    this.#ask(chain, order.trader, order.symbolId, null)
    chain.lockOf(order.trader, order.symbolId).catch(() => undefined)
    const terms = await chain.terms(order.symbolId)
    if (terms.paused) return reject('FROZEN', 'The desk is paused.')
    const digest = hashFill(settlement, fill)
    const deskSigner = this.#signerOf(digest, request.deskSig, 'the desk has not signed this')
    if (getAddress(deskSigner) !== getAddress(terms.deskSigner)) {
      throw new InvalidRequestError('the desk has not signed this fill')
    }
    const standing = await chain.lockOf(order.trader, order.symbolId)
    // One fill a lock: the kernel signs under a lock that stands onchain and that it still holds as its
    // own. It holds none that a fill was signed under, and none that the engine has called ended.
    const counted = this.#inFlight.get(lockHash)
    if (standing.lockHash !== lockHash || !counted?.lock) {
      return reject('PRICE_MOVED', 'The lock of this order does not stand any more.')
    }

    // Inside the lock, as the contract holds it.
    const outside =
      fill.size <= 0n ||
      fill.size > lock.size ||
      (order.isBuy
        ? fill.price < lock.price || fill.price > order.worstPrice
        : fill.price > lock.price || fill.price < order.worstPrice) ||
      fill.fxRate !== (terms.isCurrencyPair ? fill.price : lock.fxRate)
    if (outside) throw new InvalidRequestError('the fill is not inside its lock')
    const now = BigInt(Math.floor(this.#o.scheduler.now() / 1_000))
    const drift = fill.issuedAt > now ? fill.issuedAt - now : now - fill.issuedAt
    if (drift > this.#config.clockToleranceSeconds || now > lock.deadline) {
      return reject('PRICE_MOVED', 'The fill was not issued in time.')
    }
    if (fill.deadline < fill.issuedAt || fill.deadline > lock.deadline) {
      throw new InvalidRequestError('the fill allows itself longer than its lock')
    }
    const moved = this.#priceCheck(instrument, terms, fill.price, fill.fxRate)
    if (moved) return moved
    const hedge = await this.#checkHedge(
      instrument,
      fill,
      request.hedge,
      order.isBuy,
      order.isBuy ? fill.size : -fill.size,
      this.#config.maxMarkupBps[instrument.kind],
      chain,
    )
    if (hedge) return hedge

    // What the fill makes of the position, for the kernel's own books until the chain has it. What the
    // lock was counted for stands for the fill: it is the most the fill can be.
    const book = await this.#bookOf(order.trader, order.symbolId, chain)
    const opening = opens(book, order.isBuy)
    const notional = notionalUsd(fill.size, fill.price, fill.fxRate)
    const riskSig = await this.#o.riskKey.sign({ hash: digest })
    this.#sign(
      {
        id: this.#id('s'),
        digest,
        orderHash,
        account: order.trader,
        symbolId: order.symbolId,
        isBuy: order.isBuy,
        opening,
        size: fill.size,
        price: fill.price,
        margin: opening
          ? marginOfFillUsd(book.margin, notional, order.marginBps, terms.minMargin)
          : 0n,
        notional,
        usage: counted.usage,
        ...(counted.second === undefined ? {} : { second: counted.second }),
        losses: counted.losses,
        expiresAtMs: Number(fill.deadline) * 1_000 + 2_000,
        underLock: lockHash,
      },
      request.hedge,
      0n,
    )
    this.#o.positions.note(order.trader, order.symbolId)
    this.#o.logger.info('fill signed', {
      trader: order.trader,
      symbolId: order.symbolId,
      size: fill.size,
      price: fill.price,
      path: fill.path,
      underLock: true,
    })
    return { ok: true, riskSig }
  }

  // ------------------------------------------------------------------ forced actions

  cosignForced = async (request: ForcedRequest): Promise<CosignResult> => {
    if (!this.#running) return reject('RISK_KERNEL_UNAVAILABLE', 'The risk kernel is not running.')
    const { forced, fill } = request
    const instrument = this.#instrument(forced.symbolId)
    const chain = this.#o.reader.once()
    this.#ask(chain, forced.account, forced.symbolId, null)
    const closesBook =
      forced.action === FORCED_ACTION.settleTakeoverLong ||
      forced.action === FORCED_ACTION.settleTakeoverShort
    const bookAsked = closesBook
      ? chain.takeoverBook(forced.symbolId, forced.action === FORCED_ACTION.settleTakeoverLong)
      : undefined
    bookAsked?.catch(() => undefined)
    const forBudget = forced.action === FORCED_ACTION.reduceForBudget
    const locksForBudget = forced.action === FORCED_ACTION.lockBudgetReduction
    const locksOnRequest = forced.action === FORCED_ACTION.lockCloseOnRequest
    // A reduction may settle under a lock of its own: what the last lock on the position holds, in the
    // same request.
    if (
      forced.action === FORCED_ACTION.forceReduce ||
      forBudget ||
      forced.action === FORCED_ACTION.closeOnRequest
    ) {
      chain.reductionHold(forced.account, forced.symbolId).catch(() => undefined)
    }
    if (forBudget || locksForBudget) {
      // How the position's side stands against its caps, asked now, in the same request. Which side that
      // is, the position says.
      for (const side of ['long', 'short'] as const) {
        chain.side(forced.symbolId, side === 'long').catch(() => undefined)
        chain.budgetUsed(forced.symbolId, side).catch(() => undefined)
        chain.takeoverBook(forced.symbolId, side === 'long').catch(() => undefined)
      }
    }
    const terms = await chain.terms(forced.symbolId)
    if (terms.paused) return reject('FROZEN', 'The desk is paused.')
    if (fill.orderHash !== hashForced(this.#o.domains.settlement, forced)) {
      throw new InvalidRequestError('the fill does not carry out this instruction')
    }
    const digest = hashFill(this.#o.domains.settlement, fill)
    const deskSigner = this.#signerOf(digest, request.deskSig, 'the desk has not signed this')
    if (getAddress(deskSigner) !== getAddress(terms.deskSigner)) {
      throw new InvalidRequestError('the desk has not signed this fill')
    }
    const now = BigInt(Math.floor(this.#o.scheduler.now() / 1_000))
    const onRequest = forced.action === FORCED_ACTION.closeOnRequest
    // The lock of a reduction, by force, for the budget or on request: nothing is traded yet and no
    // position changes.
    const locks = forced.action === FORCED_ACTION.lockReduction || locksForBudget || locksOnRequest
    // A fill is dated when it is made, give or take what two clocks differ. Two are dated with the engine's
    // reading of the chain instead, by the chain's clock, and may be older as long as their time is not
    // over: a close on request, which is dated before its hedge is closed so that a request taken back
    // meanwhile does not undo the hedge, and the lock of a reduction, whose deadline is the lock's end.
    const tolerance = this.#config.clockToleranceSeconds
    const tooOld = onRequest || locks ? fill.deadline < now : fill.issuedAt + tolerance < now
    if (fill.issuedAt > now + tolerance || tooOld || fill.deadline < fill.issuedAt) {
      return reject('PRICE_MOVED', 'The fill was not issued in time.')
    }
    if (fill.deadline - fill.issuedAt > this.#maxSettleDelay || fill.size <= 0n) {
      throw new InvalidRequestError('the fill is not one the contracts would take')
    }

    const isTakeover = forced.action === FORCED_ACTION.takeOver
    if (!isTakeover) {
      const moved = this.#priceCheck(instrument, terms, fill.price, fill.fxRate)
      if (moved) return moved
    } else if (fill.fxRate < terms.fxLow || fill.fxRate > terms.fxHigh) {
      return reject('PRICE_MOVED', 'The FX rate is outside its band.')
    }

    if (locks) {
      // A lock is made before the hedge is closed: it rests on no execution.
      if (request.hedge.length > 0 || fill.hedgeRef !== hedgeRefOf([])) {
        throw new InvalidRequestError('the lock of a reduction has no hedge')
      }
      // So its price is held against nothing but this kernel's own mark. Without one there is no lock,
      // and no reduction that goes ahead whatever the position's margin is by then.
      if (!this.#seesThePrice(instrument, terms)) {
        return reject(
          'PRICE_MOVED',
          'The risk kernel has no price of its own to lock a reduction at.',
        )
      }
    }
    let clientChange = 0n
    let account: Address = forced.account
    if (
      forced.action === FORCED_ACTION.forceReduce ||
      forBudget ||
      onRequest ||
      isTakeover ||
      locks
    ) {
      const book = await this.#bookOf(forced.account, forced.symbolId, chain)
      if (book.size === 0n) return reject('PRICE_MOVED', 'There is no position to act on.')
      const isLong = book.size > 0n
      clientChange = locks ? 0n : isLong ? -fill.size : fill.size
      if (isTakeover) {
        const limit = isLong ? terms.low : terms.high
        const whole =
          fill.size === abs(book.size) && fill.price === limit && request.hedge.length === 0
        if (!whole || !this.#liquidator.takeoverDue(instrument.id, terms, book, fill.fxRate)) {
          return reject('PRICE_MOVED', 'The position is not one to take over.')
        }
        if (fill.hedgeRef !== hedgeRefOf([]))
          throw new InvalidRequestError('a takeover has no hedge')
      } else {
        // A reduction for the budget is the kernel's own decision too: it signs what it would order now, by
        // its own reading of the side and of what the position still owes, and no more. A close on request
        // it signs for a position whose owner asked, as the chain says at this moment, and for no more than
        // the position: the engine's word that somebody asked is not enough.
        const allowed =
          forBudget || locksForBudget
            ? await this.#budgetAllowed(
                instrument,
                terms,
                forced.account,
                abs(book.size),
                fill,
                locksForBudget,
                chain,
              )
            : onRequest || locksOnRequest
              ? await this.#requestAllowed(
                  terms,
                  forced,
                  abs(book.size),
                  fill,
                  locksOnRequest,
                  chain,
                )
              : locks
                ? this.#liquidator.reductionSize(instrument, terms, book, fill.price, fill.fxRate)
                : this.#reductionAllowed(
                    instrument,
                    terms,
                    book,
                    fill,
                    await chain.position(forced.account, forced.symbolId),
                    await chain.reductionHold(forced.account, forced.symbolId),
                  )
        if (fill.size > allowed) {
          return reject(
            'PRICE_MOVED',
            onRequest || locksOnRequest
              ? 'The owner of the position has not asked for that much of it to be closed.'
              : 'The reduction is larger than the position calls for.',
          )
        }
        if (!locks) {
          const hedge = await this.#checkHedge(
            instrument,
            fill,
            request.hedge,
            !isLong,
            clientChange,
            this.#config.forcedMarkupBps[instrument.kind],
            chain,
          )
          if (hedge) return hedge
        }
      }
    } else {
      // Closing part of a takeover book: nobody's position, the desk's own.
      const isLong = forced.action === FORCED_ACTION.settleTakeoverLong
      account = '0x0000000000000000000000000000000000000000'
      const book = await chain.takeoverBook(forced.symbolId, isLong)
      if (fill.size > book.size)
        return reject('PRICE_MOVED', 'The takeover book holds less than that.')
      const hedge = await this.#checkHedge(
        instrument,
        fill,
        request.hedge,
        !isLong,
        0n,
        this.#config.forcedMarkupBps[instrument.kind],
        chain,
      )
      if (hedge) return hedge
    }

    const riskSig = await this.#o.riskKey.sign({ hash: digest })
    // Counted as on its way until the chain has it. A takeover and the closing of a takeover book change a
    // book of the symbol as well: that is read again once the chain has the fill.
    this.#sign(
      {
        id: this.#id('f'),
        digest,
        orderHash: fill.orderHash,
        account,
        symbolId: forced.symbolId,
        // As a change of the clients' net position: a long that shrinks is a sale.
        isBuy: clientChange > 0n,
        opening: false,
        size: clientChange === 0n ? 0n : fill.size,
        price: fill.price,
        margin: 0n,
        notional: 0n,
        usage: 0n,
        losses: NO_LOSS,
        expiresAtMs: Number(fill.deadline) * 1_000 + 2_000,
        touchesBooks: isTakeover || closesBook,
      },
      request.hedge,
      0n,
    )
    this.#o.logger.warn('forced action signed', {
      action: forced.action,
      symbolId: forced.symbolId,
      account: forced.account,
      size: fill.size,
      price: fill.price,
    })
    return { ok: true, riskSig }
  }

  /**
   * The most units a reduction by force may take of a position.
   *
   * A reduction that the desk locked goes ahead as it was locked: the lock is on the chain, where only
   * the desk's signature and this kernel's could have put it, and it was made while the position was
   * under-margined. The desk has closed its hedge since, and margin that came after the lock does not
   * undo that. The fill must be over before the lock is, and at the lock's price or worse for the client.
   * Without a lock the kernel signs what it would order now, by its own reading, and no more.
   */
  #reductionAllowed(
    instrument: Instrument,
    terms: Terms,
    book: PositionBook,
    fill: Fill,
    position: OnchainPosition,
    hold: ReductionHold,
  ): bigint {
    // A lock that was made for the budget or on request is none for a reduction by force, which takes a fee.
    if (lockCovers(position, hold, fill, REDUCTION_LOCK.byForce, terms.isCurrencyPair)) {
      const held = abs(book.size)
      return position.reduceUnits < held ? position.reduceUnits : held
    }
    return this.#liquidator.reductionSize(instrument, terms, book, fill.price, fill.fxRate)
  }

  /**
   * The most units a close on request may take of a position, or the lock of one.
   *
   * A lock of a close is made only while the request stands, as the contract has it. A close that the
   * desk locked goes ahead as it was locked, whether or not the request still stands, for the desk has
   * closed its hedge since; its fill must be at the lock's price or worse for the client. Without a lock
   * the kernel signs a close for a position whose owner asked, as the chain says at this moment or in the
   * second the fill was issued, and for no more than the position: the engine's word that somebody asked
   * is not enough.
   * @param held The position's size with every fill that is signed and on its way.
   */
  async #requestAllowed(
    terms: Terms,
    forced: Forced,
    held: bigint,
    fill: Fill,
    isLock: boolean,
    chain: DeskReader,
  ): Promise<bigint> {
    const [position, hold] = await Promise.all([
      chain.position(forced.account, forced.symbolId),
      chain.reductionHold(forced.account, forced.symbolId),
    ])
    if (isLock) return position.closeRequestedAt !== 0 ? held : 0n
    if (lockCovers(position, hold, fill, REDUCTION_LOCK.onRequest, terms.isCurrencyPair)) {
      return position.reduceUnits < held ? position.reduceUnits : held
    }
    return asked(position, fill.issuedAt) ? held : 0n
  }

  /**
   * The most units a reduction for the budget may take of a position, or the lock of one.
   *
   * A reduction that the desk locked goes ahead as it was locked, like one by force: the side stood
   * over when both keys signed the lock, the desk has closed its hedge since, and margin that anybody
   * on the side added after the lock does not undo that. Only the price is held again, near the close
   * the count was made from, as the contract holds it: it is the price of the hedge. A lock, and a
   * reduction without one, the kernel signs for what it would order now, by its own reading of the
   * side and of what the position still owes.
   * @param held The position's size with every fill that is signed and on its way.
   */
  async #budgetAllowed(
    instrument: Instrument,
    terms: Terms,
    account: Address,
    held: bigint,
    fill: Fill,
    isLock: boolean,
    chain: DeskReader,
  ): Promise<bigint> {
    const [position, hold] = await Promise.all([
      chain.position(account, BigInt(instrument.id)),
      isLock ? undefined : chain.reductionHold(account, BigInt(instrument.id)),
    ])
    if (
      hold === undefined ||
      !lockCovers(position, hold, fill, REDUCTION_LOCK.forTheBudget, terms.isCurrencyPair)
    ) {
      return this.#reducer.allowed(instrument, terms, account, position, held, fill.price, chain)
    }
    const away =
      fill.price > terms.countClose ? fill.price - terms.countClose : terms.countClose - fill.price
    if (away > terms.quarterLimit) return 0n
    return position.reduceUnits < held ? position.reduceUnits : held
  }

  // ------------------------------------------------------------------ overnight interest

  /**
   * Signs a day's overnight interest. The kernel computes each amount again, from its own
   * prices and the rates it was configured with, and signs only if every item lies between
   * the least and the most a client may be charged: with no borrow fee, and with the
   * dearest one any provider asks.
   */
  cosignInterest = async (request: InterestRequest): Promise<CosignResult> => {
    if (!this.#running) return reject('RISK_KERNEL_UNAVAILABLE', 'The risk kernel is not running.')
    const { reader, domains, view, hedges, clock, scheduler } = this.#o
    const today = clockAt(scheduler.now(), clock).day
    if (request.day !== BigInt(today) || this.#day.rolledDay !== today) {
      return reject('PRICE_MOVED', 'Interest is charged for a day once its bands are set.')
    }
    if (request.items.length === 0) throw new InvalidRequestError('there is nothing to charge')
    // The terms and every position on the list, in one request.
    const chain = reader.once()
    const [terms, ...positions] = await Promise.all([
      chain.terms(FX_SYMBOL),
      ...request.items.map((item) => chain.position(item.account, item.symbolId)),
    ])
    if (terms.paused) return reject('FROZEN', 'The desk is paused.')
    const digest = hashInterest(domains.settlement, request.day, request.items)
    const deskSigner = this.#signerOf(digest, request.deskSig, 'the desk has not signed this')
    if (getAddress(deskSigner) !== getAddress(terms.deskSigner)) {
      throw new InvalidRequestError('the desk has not signed this interest')
    }
    const fxPx = view.mark(Number(FX_SYMBOL)).px
    if (fxPx === null) return reject('PRICE_MOVED', 'There is no FX rate to convert interest at.')

    const { benchmarkBps, markupBps } = this.#config.overnight
    const dearestBorrowBps = await hedges.maxBorrowFeeBps()
    const room = (amount: bigint): bigint =>
      (abs(amount) * this.#config.interestToleranceBps) / 10_000n + 1n
    for (const [index, item] of request.items.entries()) {
      const instrument = this.#instrument(item.symbolId)
      const position = positions[index]
      // Closed since the engine read it: the contract skips the item.
      if (!position || position.size === 0n) continue
      const isStock = instrument.kind === 'stock'
      const markPx =
        (isStock ? view.officialClose(instrument.id, today - 1) : null) ??
        view.mark(instrument.id).px
      if (markPx === null) return reject('PRICE_MOVED', 'There is no price to charge interest at.')
      const side: PositionSide = position.size > 0n ? 'long' : 'short'
      const interestWith = (borrowBps: bigint): bigint =>
        overnightInterestUsd(
          side,
          abs(position.size),
          markPx,
          instrument.kind === 'fx' ? markPx : fxPx,
          { benchmarkBps, markupBps, borrowBps },
        )
      const least = interestWith(0n)
      const most = interestWith(isStock && side === 'short' ? dearestBorrowBps : 0n)
      if (item.amount < least - room(least) || item.amount > most + room(most)) {
        return reject('PRICE_MOVED', 'The interest is not what the risk kernel computes.')
      }
    }
    const riskSig = await this.#o.riskKey.sign({ hash: digest })
    // A charge moves a position's day of interest, and its margin where free collateral runs out.
    for (const item of request.items) this.#o.positions.note(item.account, item.symbolId)
    this.#o.logger.info('interest signed', { day: today, positions: request.items.length })
    return { ok: true, riskSig }
  }

  // ------------------------------------------------------------------ checks

  #instrument(symbolId: bigint): Instrument {
    const instrument = BY_ID.get(symbolId)
    if (!instrument) throw new InvalidRequestError(`no symbol has the id ${symbolId}`)
    return instrument
  }

  #checkShape(request: PreTradeRequest, instrument: Instrument): void {
    const { order, size } = request
    if (
      size <= 0n ||
      size > order.size ||
      order.size % instrument.sizeStep !== 0n ||
      size % instrument.sizeStep !== 0n
    ) {
      throw new InvalidRequestError('the size is not one this symbol trades in')
    }
    if (order.expiry * 1_000n < BigInt(this.#o.scheduler.now())) {
      throw new InvalidRequestError('the order has expired')
    }
  }

  /**
   * Who signed for the client: the wallet itself, or a session key the contract knows.
   * @returns The session key's cap on an order's notional, or null for the wallet.
   */
  /** Who signed a digest. @throws {InvalidRequestError} with `otherwise` if nobody can be recovered. */
  #signerOf(digest: Hex, signature: Hex, otherwise: string): Address {
    try {
      return signerOf(digest, signature)
    } catch {
      throw new InvalidRequestError(otherwise)
    }
  }

  /**
   * Asks the chain, in one request, for what the checks of a fill may need. Each check then
   * finds its facts there. A fact that is not asked for here is still read when a check
   * needs it, later and as a request of its own.
   *
   * @param side The side of a fill that may open a position. Null for one that cannot.
   * @param signer Who signed for the client, if that may be a session key.
   */
  #ask(
    chain: DeskReader,
    account: Address,
    symbolId: bigint,
    side: PositionSide | null,
    signer?: Address,
  ): void {
    const asked: Promise<unknown>[] = [
      chain.terms(symbolId),
      chain.position(account, symbolId),
      chain.clientNet(symbolId),
      // The fills on their way, and then the positions they touched: in this order, in this request.
      this.#refresh(chain),
      this.#o.positions.open(chain),
    ]
    if (side) {
      asked.push(
        chain.available(account),
        chain.openThrough(),
        chain.side(symbolId, side === 'long'),
        chain.budgetUsed(symbolId, side),
        chain.openNotional(),
        chain.capital(),
      )
    }
    if (signer && getAddress(signer) !== getAddress(account)) {
      asked.push(chain.session(account, signer))
    }
    // A read that fails is thrown where a check awaits it.
    for (const one of asked) one.catch(() => undefined)
  }

  async #clientAuthority(
    order: Order,
    orderHash: Hex,
    signature: Hex,
    signer: Address,
    chain: DeskReader,
  ): Promise<bigint | null> {
    if (getAddress(signer) === getAddress(order.trader)) return null
    const session = await chain.session(order.trader, signer)
    if (session.validUntil !== 0n && order.expiry <= session.validUntil)
      return session.maxNotionalPerOrder
    // A smart account signs in its own way. The contract's check is the one that counts.
    const bySmartAccount = await this.#o.scheduler.track(
      this.#o.reader.client
        .verifyHash({ address: order.trader, hash: orderHash, signature })
        .catch(() => false),
    )
    if (bySmartAccount) return null
    throw new InvalidRequestError(
      'the order is not signed by its trader or by a session key of theirs',
    )
  }

  /** Whether the kernel has a mark of its own for the symbol and for the rate its loss converts at. */
  #seesThePrice(instrument: Instrument, terms: Terms): boolean {
    const mark = this.#o.view.mark(instrument.id).px
    const fxMark = terms.isCurrencyPair ? mark : this.#o.view.mark(Number(FX_SYMBOL)).px
    return mark !== null && fxMark !== null
  }

  /** The price against the band and against the kernel's own mark. */
  #priceCheck(instrument: Instrument, terms: Terms, price: Px, fxRate: Px): Rejection | null {
    if (price < terms.low || price > terms.high)
      return reject('PRICE_MOVED', 'The price is outside the band of the day.')
    if (fxRate < terms.fxLow || fxRate > terms.fxHigh)
      return reject('PRICE_MOVED', 'The FX rate is outside its band.')
    if (terms.isCurrencyPair && price !== fxRate) {
      throw new InvalidRequestError('for the currency pair the price is the FX rate')
    }
    const near = (value: Px, mark: Px | null, toleranceBps: bigint): boolean =>
      mark === null || abs(value - mark) * 10_000n <= mark * toleranceBps
    const mark = this.#o.view.mark(instrument.id).px
    if (!near(price, mark, this.#config.priceToleranceBps[instrument.kind])) {
      return reject('PRICE_MOVED', 'The price is not where the risk kernel sees the market.')
    }
    const fxMark = terms.isCurrencyPair ? mark : this.#o.view.mark(Number(FX_SYMBOL)).px
    if (!near(fxRate, fxMark, this.#config.priceToleranceBps.fx)) {
      return reject('PRICE_MOVED', 'The FX rate is not where the risk kernel sees it.')
    }
    return null
  }

  /**
   * How long the kernel's watch has read none of the chain's events, if that is three looks or more: since
   * its last read up to the latest block, or since the kernel started if it has read none. Null otherwise.
   */
  #eventsUnread(): number | null {
    const since = this.#o.watch.lastReadAtMs ?? this.#startedAtMs
    const unread = this.#o.scheduler.now() - since
    return unread >= EVENTS_UNREAD_MS ? unread : null
  }

  /**
   * Has the open positions that were read longest ago read again, in the request of the read of the
   * limits that is being made now, at most once a minute. A position found changed is known as the chain
   * has it from then on, so a request to close that no event told of is answered all the same.
   */
  #audit(): void {
    const { scheduler, positions, reader, logger } = this.#o
    const now = scheduler.now()
    if (!this.#running || now - this.#auditedAtMs < AUDIT_EVERY_MS) return
    this.#auditedAtMs = now
    // Started in this turn: its reads go into the request of the limits.
    scheduler.spawn(async () => {
      try {
        await positions.audit(reader, now)
        this.#eventsMissed()
      } catch (error) {
        logger.warn('the open positions could not be read again', {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })
  }

  /**
   * When the kernel last found a position changed that none of the chain's events told it of, if that is
   * less than ten minutes ago: a look at the events that began ten seconds after the read that found it
   * has handed out no event of the position of that block or before. Null otherwise.
   */
  #eventsMissed(): number | null {
    const { watch, positions, scheduler, logger } = this.#o
    const now = scheduler.now()
    const read = watch.lastReadAtMs
    const missed = read === undefined ? [] : positions.unexplained(read - EVENTS_BEHIND_MS)
    if (missed.length > 0) {
      // Written down before anything is refused for it.
      this.#missedSlot.write(now)
      this.#missedAtMs = now
      logger.error("positions changed on the chain that none of the chain's events told of", {
        positions: missed.map((one) => `${one.account}:${one.symbolId}`),
        atBlock: missed[0]?.atBlock,
      })
    }
    const at = this.#missedAtMs
    return at !== undefined && now - at < EVENTS_MISSED_HOLD_MS ? at : null
  }

  /** Why a position cannot be opened in a symbol right now, if it cannot. */
  async #whyNotOpen(
    when: 'before the hedge' | 'at the signature',
    instrument: Instrument,
    terms: Terms,
    side: PositionSide,
    book: PositionBook,
    chain: DeskReader,
  ): Promise<Rejection | null> {
    if (terms.state === STATE_FROZEN) return reject('FROZEN', 'The symbol is frozen.')
    if (terms.state !== STATE_OPEN)
      return reject('CLOSE_ONLY', 'Positions in this symbol can only be reduced.')
    if (terms.kind === STOCK_KIND && !terms.daySession) {
      return reject('CLOSE_ONLY', 'Stocks open in the day session only.')
    }
    if (terms.bandDay !== terms.today || terms.fxDay !== terms.today) {
      return reject('CLOSE_ONLY', 'The band of the day is not set yet.')
    }
    // What the attestor's `upToDate` says, from the same block as the terms.
    if (terms.today > (await chain.openThrough())) {
      return reject('CLOSE_ONLY', 'The statement of the day before is not in yet.')
    }
    if (this.#broken.has(instrument.id)) {
      return reject(
        'CLOSE_ONLY',
        'Reconciliation found a difference in this symbol. Until it is cleared, positions can only be reduced.',
      )
    }
    if (this.#eventsUnread() !== null) {
      return reject(
        'CLOSE_ONLY',
        `The risk kernel has not heard the chain's events for a while, and opens nothing until it has. ${TRY_AGAIN}`,
      )
    }
    if (this.#eventsMissed() !== null) {
      return reject(
        'CLOSE_ONLY',
        `The risk kernel found a change on the chain that the chain's events did not tell it of, and opens nothing for a while. ${TRY_AGAIN}`,
      )
    }
    // A kernel that has just started has not looked at the stocks against their limits yet. What it would
    // refuse once it has, it does not sign before.
    if (!this.#day.warm) {
      return reject(
        'CLOSE_ONLY',
        'The risk kernel is starting up. For a moment positions can only be reduced.',
      )
    }
    if (this.#o.view.mark(instrument.id).px === null) {
      return reject('CLOSE_ONLY', 'Too few sources show a price for this symbol.')
    }
    if (this.#o.view.mark(Number(FX_SYMBOL)).px === null) {
      return reject('CLOSE_ONLY', 'Too few sources show the FX rate that everything converts at.')
    }
    const watch = this.#day.watchOf(instrument.id)
    // A kernel that started again outside a session, with nothing written down of how the stock stood at the day's last
    // look, opens nothing in it until a look of the session: the stock may stand at its limit.
    if (!watch.known) {
      return reject('CLOSE_ONLY', NOT_SEEN_SINCE_A_RESTART)
    }
    if (watch.stressLevel >= 2) {
      return reject(
        'NEAR_LIMIT',
        `The stock has used ${watch.usedBps / 100n}% of its daily limit. Nothing new is opened.`,
      )
    }
    if (terms.kind !== STOCK_KIND) return null
    return this.#whyNotThisSide(when, instrument, terms, side, book, chain)
  }

  /**
   * What the settlement contract asks of a side of a stock before a position is opened on it,
   * or added to: its count is complete, it is not the side that loses where the limit is four
   * times as wide today, and a new position finds a place.
   *
   * The count is also the kernel's own to keep out of the way of: before it starts one it
   * promises nothing new in the stock, so that no fill it signed arrives in the middle of it.
   */
  async #whyNotThisSide(
    when: 'before the hedge' | 'at the signature',
    instrument: Instrument,
    terms: Terms,
    side: PositionSide,
    book: PositionBook,
    chain: DeskReader,
  ): Promise<Rejection | null> {
    const counting = reject(
      'CLOSE_ONLY',
      `The positions of this stock are being counted against its new scenario. ${TRY_AGAIN}`,
    )
    const promised = when === 'at the signature'
    if (
      promised ? this.#counter.startedFor(instrument.id) : this.#counter.closedFor(instrument.id)
    ) {
      return counting
    }
    const onchain = await chain.side(BigInt(instrument.id), side === 'long')
    if (!onchain.complete) return counting
    if (side === 'long' ? terms.wideDown : terms.wideUp) {
      return reject(
        'CLOSE_ONLY',
        'After two days at its limit the stock has a limit four times as wide on this side today. Nothing is opened against it.',
      )
    }
    if (book.size !== 0n) return null
    // Every other account with a fill on its way that opens here may be a position the chain does not have yet.
    const coming = new Set<string>()
    for (const item of [...this.#held.values(), ...this.#inFlight.values()]) {
      // The place a standing lock holds is among the chain's locked places already.
      if (!item.opening || Number(item.symbolId) !== instrument.id || onChain(item)) continue
      if (item.isBuy === (side === 'long')) coming.add(item.account.toLowerCase())
    }
    const taken = BigInt(onchain.positions) + BigInt(onchain.lockedSlots) + BigInt(coming.size)
    if (taken + 1n > terms.sidePositions) {
      return reject(
        'SIDE_FULL',
        `Every place on this side of the stock is taken: ${onchain.positions} of ${terms.sidePositions}. A position there can be added to, and no new one opened.`,
      )
    }
    return null
  }

  /** Whether a fill that opens in one of these stocks is reserved, or signed and not on the chain yet. */
  async #openingsOnTheWay(stocks: readonly number[]): Promise<boolean> {
    const open = (): boolean =>
      [...this.#held.values(), ...this.#inFlight.values()].some(
        (item) => item.opening && stocks.includes(Number(item.symbolId)),
      )
    if (!open()) return false
    // What has landed since, and what has lapsed, is no longer on its way.
    await this.#refresh(this.#o.reader.once())
    return open()
  }

  /**
   * What a fill that opens does to the settlement contract's count of its side, worked out as
   * the contract will, and what the contract has left for it: of the side's budget, of the
   * account's share of it, and for a stock of the side's second cap.
   *
   * A stock position is counted whole, against the worse of the prices its side was counted
   * against and the scenario from the fill's own price. Where that scenario is more than a
   * quarter of the limit worse, the contract opens nothing before the side is counted from
   * the price of the moment: the kernel does that every few seconds, so the order is asked to
   * come again.
   */
  async #contractCount(
    instrument: Instrument,
    terms: Terms,
    order: Order,
    side: PositionSide,
    book: PositionBook,
    after: PositionBook,
    price: Px,
    chain: DeskReader,
    farEnd: boolean,
  ): Promise<ContractCount | Rejection> {
    const used = await chain.budgetUsed(order.symbolId, side)
    const onThisSide = (item: Held): boolean =>
      item.symbolId === order.symbolId && item.isBuy === order.isBuy
    const forSide = terms.budget - used - this.#comingToChain((item) => item.usage, onThisSide)
    // What is held for this account and not signed yet. What is signed is in the book already.
    const mine = this.#comingToChain(
      (item) => item.usage,
      (item) =>
        item.symbolId === order.symbolId &&
        item.account === order.trader &&
        !this.#inFlight.has((item as InFlight).digest),
    )
    if (instrument.kind !== 'stock') {
      const pairLong = terms.isCurrencyPair && side === 'long'
      const count = rateCountOf(terms)
      const before = sideWeight(pairLong, abs(book.size), book.entryPx)
      const weight = sideWeight(pairLong, abs(after.size), after.entryPx)
      const usage = sideUsageByRateUsd(side, weight - before, count)
      // The account's share is held against the whole position, by its weight.
      const forAccount = terms.accountBudget - sideUsageByRateUsd(side, before, count) - mine
      return {
        usage,
        second: 0n,
        room: forSide < forAccount ? forSide : forAccount,
        secondRoom: 0n,
        farShare: 0n,
      }
    }
    const counted =
      side === 'long'
        ? { singlePx: terms.countLow, disasterPx: terms.disasterLow }
        : { singlePx: terms.countHigh, disasterPx: terms.disasterHigh }
    const [onchain, position] = await Promise.all([
      chain.side(order.symbolId, side === 'long'),
      chain.position(order.trader, order.symbolId),
    ])
    const { against: fromFill, behindPx } = countedAgainst(
      side,
      counted,
      scenarioFrom(price, instrument.tickTable, side),
    )
    // A position that was counted beyond its side's prices in this count is counted there still, as the
    // contract keeps it: an increase is counted against the worse of those and the fill's own.
    const against = worsePrices(
      side,
      fromFill,
      carriedPrices(
        side,
        counted,
        position,
        side === 'long' ? terms.ownSinceLong : terms.ownSinceShort,
      ),
    )
    // An order's worst price may lie across a step of the limits from a market that has not passed it. The
    // contract counts a lock there and does not refuse it: only the lock's own price is held to the count.
    if (behindPx > terms.quarterLimit && !farEnd) {
      return reject(
        'CLOSE_ONLY',
        `The price has moved since this side of the stock was last counted. It is being counted again. ${TRY_AGAIN}`,
      )
    }
    const figures = stockFiguresUsd(
      side,
      abs(after.size),
      after.entryPx,
      after.margin,
      against,
      terms.fxCount,
      terms.closingBps,
    )
    const forAccount = terms.accountBudget - book.usage - mine
    // One account's share, held for the whole position against the worst scenario prices of the day: from the
    // band's upper end for a short, and for a long the lowest that any base inside the band gives.
    const far = stockFiguresUsd(
      side,
      abs(after.size),
      after.entryPx,
      after.margin,
      shareFarOutPrices(
        side,
        { lowPx: terms.low, highPx: terms.high },
        instrument.tickTable,
        against,
      ),
      terms.fxCount,
      terms.closingBps,
    )
    return {
      usage: figures.first > book.usage ? figures.first - book.usage : 0n,
      second: figures.second > book.second ? figures.second - book.second : 0n,
      room: forSide < forAccount ? forSide : forAccount,
      secondRoom:
        terms.secondBudget -
        onchain.secondTotal -
        onchain.lockedSecond -
        this.#comingToChain((item) => item.second ?? 0n, onThisSide),
      farShare: far.first,
    }
  }

  /**
   * Whether a fill that opens fits the budgets: the contract's own count for the symbol's
   * side and the account's share of it, and the kernel's count of the whole book against
   * today's scenarios, with what is on its way to the chain.
   *
   * @param hedgedAhead Units of this very fill whose hedge is done already, signed: the
   * desk holds them at a provider for a client position the chain does not have yet.
   */
  async #budgetFit(
    terms: Terms,
    order: Order,
    side: PositionSide,
    size: bigint,
    price: Px,
    fxRate: Px,
    margin: bigint,
    notional: bigint,
    hedgedAhead: bigint,
    contractRoom: bigint,
    chain: DeskReader,
  ): Promise<BudgetFit> {
    const symbolId = Number(order.symbolId)
    const view = await this.#budget.read(
      (id) => this.#clientNetOnTheWay(BigInt(id)) + (id === symbolId ? hedgedAhead : 0n),
      chain,
    )
    const symbol = view.symbols.get(symbolId)
    const closingBps =
      symbol?.closingBps ??
      STARTING_VALUES.closingAllowanceBps[this.#instrument(order.symbolId).kind]
    const losses =
      symbol?.kind === 'stock'
        ? stockLosses(side, size, price, margin, symbol.scenarios, fxRate, closingBps)
        : rateLosses(notional, terms.scenarioBps, terms.mmBps, closingBps)
    const direction = side === 'long' ? 'down' : 'up'
    const exact = this.#budget.left(view, symbolId, direction, terms.budget)
    // What is signed or promised and not on the chain yet counts as if it were.
    let single = 0n
    let sameDirection = 0n
    let disaster = 0n
    for (const item of [...this.#held.values(), ...this.#inFlight.values()]) {
      if (!item.opening || item.isBuy !== order.isBuy) continue
      sameDirection += item.losses.sameDirection
      if (item.symbolId !== order.symbolId) continue
      single += item.losses.single
      disaster += item.losses.disaster
    }
    const left: ScenarioLosses = {
      single: exact.single - single < contractRoom ? exact.single - single : contractRoom,
      sameDirection: exact.sameDirection - sameDirection,
      disaster: exact.disaster - disaster,
    }
    return {
      contractRoom,
      losses,
      left,
      scenarios: symbol?.kind === 'stock' ? symbol.scenarios : null,
      closingBps,
      fits:
        losses.single <= left.single &&
        losses.sameDirection <= left.sameDirection &&
        losses.disaster <= left.disaster,
    }
  }

  /** The budget has no room at this leverage. Says what leverage would fit, if any does. */
  #budgetFull(
    terms: Terms,
    side: PositionSide,
    size: bigint,
    price: Px,
    fxRate: Px,
    margin: bigint,
    notional: bigint,
    required: bigint,
    fit: BudgetFit,
    counted: ContractCount,
  ): Rejection {
    if (terms.kind !== STOCK_KIND || !fit.scenarios) {
      return reject(
        'BUDGET_FULL',
        'The budget of this symbol has no room for this size. More margin does not change that.',
      )
    }
    const least = leastMarginThatFits(
      side,
      size,
      price,
      fit.scenarios,
      fxRate,
      required > margin ? required : margin,
      fit.left,
      fit.closingBps,
    )
    if (least === null) return reject('BUDGET_FULL', 'The budget of this symbol is used up.')
    // The contract's own count has to fit as well. Margin lowers what a stock position uses one for one, so
    // what the fill adds beyond the room there is, is the margin that is missing: all of what it adds, where
    // the side has no room at all.
    const missing = (adds: bigint, room: bigint): bigint =>
      adds <= room ? 0n : room > 0n ? adds - room : adds
    const first = missing(counted.usage, counted.room)
    const second = missing(counted.second, counted.secondRoom)
    // One account's share against the worst scenario prices of the day: margin lowers that figure one for one
    // as well.
    const far = missing(counted.farShare, terms.accountBudget)
    const most = first > second ? first : second
    const byContract = margin + (most > far ? most : far)
    return this.#offer(notional, byContract > least ? byContract : least)
  }

  /** Says at what leverage the order would fit. */
  #offer(notional: bigint, least: bigint): Rejection {
    const leastBps = (least * 10_000n + notional - 1n) / notional
    const leverage = leverageX100(notional, least)
    return reject(
      'BUDGET_FULL',
      `The budget has no room at this leverage. Max leverage now ${leverage / 100n}.${String(leverage % 100n).padStart(2, '0')}x.`,
      { minMarginBps: leastBps, maxLeverageX100: leverage },
    )
  }

  /**
   * The hedge of a fill, checked against what the providers themselves recorded.
   *
   * @param hedgeIsBuy Whether the desk bought: it buys to cover a client's buy, and to close
   * what a client's short left behind.
   * @param clientChange What the fill does to the clients' net position, in units.
   * @param markupBps The most the fill's price may differ from the hedge's, in the desk's favour.
   */
  async #checkHedge(
    instrument: Instrument,
    fill: Fill,
    hedge: readonly HedgeRecord[],
    hedgeIsBuy: boolean,
    clientChange: bigint,
    markupBps: bigint,
    chain: DeskReader,
  ): Promise<Rejection | null> {
    if (fill.hedgeRef !== hedgeRefOf(hedge)) {
      throw new InvalidRequestError('the hedge records are not the ones the fill names')
    }
    const symbolId = BigInt(instrument.id)
    let covered = 0n
    let hedged = 0n
    let hedgedNotionalPx = 0n
    const now = this.#o.scheduler.now()
    // The providers' own records of these executions, asked for together, and what the desk holds with them now.
    const [theirs, positions] = await Promise.all([
      Promise.all(
        hedge.map((record) =>
          record.venue === INTERNAL_VENUE
            ? Promise.resolve(undefined)
            : this.#o.hedges.record(record.venue, record.reportId),
        ),
      ),
      this.#o.hedges.netPositions(),
    ])
    for (const [index, record] of hedge.entries()) {
      if (record.symbolId !== symbolId || record.isBuy !== hedgeIsBuy || record.size <= 0n) {
        throw new InvalidRequestError('a hedge record does not cover this fill')
      }
      covered += record.size
      if (record.venue === INTERNAL_VENUE) continue
      const own = theirs[index]
      const same =
        own?.symbolId === record.symbolId &&
        own.isBuy === record.isBuy &&
        own.size === record.size &&
        own.notionalPx === record.notionalPx &&
        own.timeMs === record.timeMs
      if (!same) {
        return reject(
          'HEDGE_UNAVAILABLE',
          "A hedge named by the fill is not in the provider's own records.",
        )
      }
      if (this.#usedReports.has(`${record.venue}:${record.reportId}`)) {
        throw new InvalidRequestError('a hedge execution covers one fill only')
      }
      const age = now - Number(record.timeMs)
      if (age > this.#config.hedgeFreshMs) {
        return reject('HEDGE_UNAVAILABLE', 'The hedge is too old for this fill.')
      }
      // An execution dated ahead of the kernel's clock would stay fresh after the kernel has forgotten it.
      if (-age > Number(this.#config.clockToleranceSeconds) * 1_000) {
        return reject('HEDGE_UNAVAILABLE', "The hedge is dated ahead of the risk kernel's clock.")
      }
      hedged += record.size
      hedgedNotionalPx += record.notionalPx
    }
    if (covered !== fill.size)
      throw new InvalidRequestError('the hedge records do not add up to the fill')

    if (hedged > 0n) {
      // The fill's price against the hedge: not better for the other side than the hedge was
      // for the desk, and not worse by more than the desk may charge.
      const diff = hedgeIsBuy
        ? fill.price * hedged - hedgedNotionalPx
        : hedgedNotionalPx - fill.price * hedged
      if (hedged === fill.size && diff < 0n) {
        return reject(
          'PRICE_MOVED',
          'The fill is better than its hedge: the desk would pay the difference.',
        )
      }
      if (diff * 10_000n > hedgedNotionalPx * markupBps) {
        return reject('PRICE_MOVED', 'The fill is further from its hedge than the desk may charge.')
      }
    }

    if (hedged < fill.size) {
      // What the desk took on its own book has no hedge to be measured against. It is measured
      // against what the kernel itself sees the providers show: no fill better than that.
      const { books } = this.#o.view.look(instrument.id)
      let best: Px | null = null
      for (const { source, book } of books) {
        const top = source.tradable ? (hedgeIsBuy ? book.asks : book.bids)[0] : undefined
        if (top && (best === null || (hedgeIsBuy ? top.px < best : top.px > best))) best = top.px
      }
      const slack =
        best === null ? 0n : (best * this.#config.instantToleranceBps[instrument.kind]) / 10_000n
      const tooGood =
        best === null || (hedgeIsBuy ? fill.price < best - slack : fill.price > best + slack)
      if (tooGood) {
        return reject(
          'PRICE_MOVED',
          'The fill is better than what the providers show: the desk would pay the difference.',
        )
      }
    }

    // What the desk holds for itself after this fill: inside its cap, or no larger than before.
    await this.#refresh(chain)
    const clientNet = (await chain.clientNet(symbolId)) + this.#clientNetOnTheWay(symbolId)
    const hedgeChange = hedgeIsBuy ? hedged : -hedged
    const ownAfter = (positions.get(instrument.id) ?? 0n) - (clientNet + clientChange)
    const ownBefore = ownAfter + clientChange - hedgeChange
    const mark = this.#o.view.mark(instrument.id).px ?? fill.price
    const cap = inventoryCapUnits(instrument, mark, fill.fxRate)
    if (abs(ownAfter) > cap && abs(ownAfter) > abs(ownBefore)) {
      return reject(
        'HEDGE_UNAVAILABLE',
        'The fill would leave the desk holding more than it may hold unhedged.',
      )
    }
    return null
  }

  // ------------------------------------------------------------------ what is on the way

  /**
   * The positions that stand at the desk or are on their way to it, by `account:symbol`: those the position index holds
   * or may hold, and every opening that is reserved, being signed, locked, or signed and not on the chain yet. Asks
   * nothing.
   */
  /**
   * The positions the kernel's index has read with a size, and those on their way through the kernel: no position that
   * is only known and not read yet, as every one the index ever knew is right after a start.
   */
  #positionsHeld(): Set<string> {
    const keys = this.#o.positions.held()
    for (const item of [...this.#held.values(), ...this.#inFlight.values()]) {
      if (item.opening) keys.add(`${item.account.toLowerCase()}:${item.symbolId}`)
    }
    const now = this.#o.scheduler.now()
    for (const [key, untilMs] of this.#takenUp) {
      if (untilMs >= now) keys.add(key)
    }
    return keys
  }

  #positionsStanding(): Set<string> {
    const keys = this.#o.positions.standing()
    for (const item of [...this.#held.values(), ...this.#inFlight.values()]) {
      if (item.opening) keys.add(`${item.account.toLowerCase()}:${item.symbolId}`)
    }
    const now = this.#o.scheduler.now()
    for (const [key, untilMs] of this.#takenUp) {
      if (untilMs < now) this.#takenUp.delete(key)
      else keys.add(key)
    }
    let forgot = false
    for (const key of this.#openedFrom.keys()) {
      if (keys.has(key)) continue
      this.#openedFrom.delete(key)
      forgot = true
    }
    if (forgot) this.#openedFromSlot.write(Object.fromEntries(this.#openedFrom))
    return keys
  }

  /**
   * Why an account may not open a position in a symbol where it holds none, and has none on its way: as many stand as
   * the kernel can answer requests to close for before any of them opens the hatch (`STARTING_VALUES.positionsAtOnce`).
   * A request to close needs a position, and only a fill that this kernel signs opens one, so this bounds every
   * request that can stand, sent through the desk or to the settlement contract. Null where the account holds one
   * there: adding to it, reducing it and closing it take no place. Asks nothing.
   */
  #positionsFull(account: Address, symbolId: bigint, source?: string): Rejection | null {
    const standing = this.#positionsStanding()
    if (standing.has(`${account.toLowerCase()}:${symbolId}`)) return null
    // The account's share first, then the network address's, then the desk's: the refusal names the share that is full.
    // The desk's own labelled bots, which the operator runs for the drills and the scenario tests, are held to the 120
    // and to no share: their positions count against no network address either.
    const { positionsAtOnce, positionsOfAnAccount, positionsOfAnAddress } = STARTING_VALUES
    if (!this.#isBot(account)) {
      const prefix = `${account.toLowerCase()}:`
      let ofTheAccount = 0
      let ofTheAddress = 0
      for (const key of standing) {
        if (key.startsWith(prefix)) ofTheAccount += 1
        if (source !== undefined && this.#openedFrom.get(key) === source) ofTheAddress += 1
      }
      if (ofTheAccount >= positionsOfAnAccount) {
        return reject('POSITIONS_FULL', accountPositionsFullDetail(positionsOfAnAccount))
      }
      if (ofTheAddress >= positionsOfAnAddress) {
        return reject('POSITIONS_FULL', addressPositionsFullDetail(positionsOfAnAddress))
      }
    }
    return standing.size < positionsAtOnce
      ? null
      : reject('POSITIONS_FULL', positionsFullDetail(positionsAtOnce))
  }

  /**
   * Writes down which network address opens a position, before the reservation that opens it is made: of a position that
   * did not stand, and of an order that came through the open API.
   */
  #noteOpenedFrom(account: Address, symbolId: bigint, source?: string): void {
    if (source === undefined || this.#isBot(account)) return
    const key = `${account.toLowerCase()}:${symbolId}`
    if (this.#openedFrom.has(key) || this.#positionsStanding().has(key)) return
    this.#openedFrom.set(key, source)
    this.#openedFromSlot.write(Object.fromEntries(this.#openedFrom))
  }

  /** Whether an account is one of the desk's own labelled bots. */
  #isBot(account: Address): boolean {
    return this.#o.bots?.has(account.toLowerCase()) === true
  }

  /** Keeps the place of an opening counted while the fill or the lock its reservation was taken up for is signed. */
  #tookUp(held: Held): void {
    if (!held.opening) return
    this.#takenUp.set(
      `${held.account.toLowerCase()}:${held.symbolId}`,
      this.#o.scheduler.now() + TAKEN_UP_MS,
    )
  }

  #hold(
    request: PreTradeRequest,
    orderHash: Hex,
    band: { low: bigint; high: bigint },
    opening: boolean,
    margin: bigint,
    notional: bigint,
    usage: bigint,
    losses: ScenarioLosses,
    second = 0n,
  ): PreTradeResult {
    const id = this.#id('r')
    const { order } = request
    this.#held.set(id, {
      id,
      orderHash,
      account: order.trader,
      symbolId: order.symbolId,
      isBuy: order.isBuy,
      opening,
      size: request.size,
      price: request.price,
      margin,
      notional,
      usage,
      second,
      losses,
      // Until the order can no longer be filled and a fill of it no longer settled.
      expiresAtMs: Number(order.expiry + this.#maxSettleDelay) * 1_000,
    })
    return { ok: true, reservationId: id, opening, band }
  }

  /**
   * Drops what has lapsed, and what the chain has taken in.
   *
   * A fill on its way and the position it changes must be read at the same block: counted
   * as on its way and also found in the position, a fill would count twice, and found in
   * neither it would not count at all. So each fill's position is marked to be read again
   * here, in the turn in which the chain is asked whether the fill has settled. Whoever
   * reads the positions next, with the same reader, shares that one request.
   */
  async #refresh(chain: DeskReader): Promise<void> {
    const now = this.#o.scheduler.now()
    for (const [id, held] of this.#held) {
      if (held.expiresAtMs < now) this.#held.delete(id)
    }
    for (const [report, signedAtMs] of this.#usedReports) {
      if (now - signedAtMs > this.#config.hedgeFreshMs + REPORT_KEPT_MS) {
        this.#usedReports.delete(report)
      }
    }
    const flying = [...this.#inFlight.values()]
    for (const fill of flying) {
      if (fill.size !== 0n && !fill.lock) this.#o.positions.note(fill.account, fill.symbolId)
    }
    const settled = await Promise.all(flying.map((fill) => chain.used(fill.digest)))
    flying.forEach((fill, index) => {
      if (fill.lock) {
        // A lock stays until its fill is signed, until it is released or until its time is over. That the
        // chain has it changes who counts what it holds, and nothing else.
        if (fill.expiresAtMs < now) this.#inFlight.delete(fill.digest)
        else if (settled[index] && fill.lock === 'sent') {
          this.#inFlight.set(fill.digest, { ...fill, lock: 'standing' })
        }
        return
      }
      if (!settled[index] && fill.expiresAtMs >= now) return
      this.#inFlight.delete(fill.digest)
      if (fill.touchesBooks) this.#o.positions.noteBooks(fill.symbolId)
      // A settled fill has moved its profit, its loss or its fee through the desk's capital.
      if (settled[index]) this.#budget.vaultChanged()
    })
  }

  #onTheWay(amount: (item: Held) => bigint, only: (item: Held) => boolean = () => true): bigint {
    let sum = 0n
    for (const item of [...this.#held.values(), ...this.#inFlight.values()]) {
      if (item.opening && only(item)) sum += amount(item)
    }
    return sum
  }

  /**
   * The same, of what the chain does not count yet. The margin, the room and the notional that
   * a standing lock holds are in the chain's own figures, and so are those of a fill under a
   * lock until it settles.
   */
  #comingToChain(
    amount: (item: Held) => bigint,
    only: (item: Held) => boolean = () => true,
  ): bigint {
    return this.#onTheWay(amount, (item) => !onChain(item) && only(item))
  }

  #marginOnTheWay(account: Address): bigint {
    return this.#comingToChain(
      (item) => item.margin,
      (item) => item.account === account,
    )
  }

  /**
   * Units of one order that are held for a fill or signed and not on the chain yet. A fill
   * that has settled is dropped from what is on its way in the request that reads how much of
   * the order the chain has filled, so no unit counts twice and none is missed.
   */
  #onTheWayOfOrder(orderHash: Hex): bigint {
    let units = 0n
    for (const item of [...this.#held.values(), ...this.#inFlight.values()]) {
      // A lock spends its size of the order when the chain takes it, and its fill spends nothing more.
      if (item.orderHash === orderHash && !onChain(item)) units += item.size
    }
    return units
  }

  /** Units of an order in fills that are signed and that the chain does not count yet. */
  #signedOfOrder(orderHash: Hex): bigint {
    let units = 0n
    for (const fill of this.#inFlight.values()) {
      if (fill.orderHash === orderHash && !onChain(fill)) units += fill.size
    }
    return units
  }

  /** Signed fills the chain does not count yet, as a change of the clients' net position. A lock is no fill. */
  #clientNetOnTheWay(symbolId: bigint): bigint {
    let net = 0n
    for (const fill of this.#inFlight.values()) {
      if (fill.symbolId === symbolId && !fill.lock) net += fill.isBuy ? fill.size : -fill.size
    }
    return net
  }

  /** A position as it will be once the fills on their way have settled. A lock changes no position. */
  async #bookOf(account: Address, symbolId: bigint, chain: DeskReader): Promise<PositionBook> {
    return (await this.#booksOf(account, symbolId, chain)).book
  }

  /**
   * A position as the chain has it, and as it will be if every fill on its way lands.
   *
   * Neither is the one that counts by itself. A fill that the kernel signed may land a block later,
   * or never: the relayer may not send it, the chain may turn it down. So what an order does to a
   * position is asked of both. An order that opens against either is an opening, and passes
   * everything an opening must against each book it opens against. Judged by the second alone, a
   * sale after a purchase that never landed was a reduction to the kernel and opened a short onchain,
   * past every check of an opening.
   * @returns `book` with everything on its way, and `opensAgainst`, which says for a side the
   *   books an order on it opens against: none for an order that reduces whatever lands.
   */
  async #booksOf(
    account: Address,
    symbolId: bigint,
    chain: DeskReader,
  ): Promise<{
    readonly book: PositionBook
    readonly opensAgainst: (isBuy: boolean) => readonly PositionBook[]
  }> {
    await this.#refresh(chain)
    const landed = bookOfChain(await chain.position(account, symbolId))
    let book = landed
    let coming = false
    for (const fill of this.#inFlight.values()) {
      if (fill.account !== account || fill.symbolId !== symbolId || fill.lock) continue
      book = applyFill(book, fill)
      coming = true
    }
    const opensAgainst = (isBuy: boolean): readonly PositionBook[] =>
      (coming ? [book, landed] : [book]).filter((one) => opens(one, isBuy))
    return { book, opensAgainst }
  }

  #fitsSecond(terms: Terms, notional: bigint): boolean {
    const second = Math.floor(this.#o.scheduler.now() / 1_000)
    // A fill signed now may land in this second's blocks or the next's. Count both.
    const recent = (this.#perSecond.get(second) ?? 0n) + (this.#perSecond.get(second - 1) ?? 0n)
    return recent + notional <= terms.perSecondNotionalCap
  }

  /** An id for a reservation or a forced action that no kernel on this store gave before. */
  #id(prefix: string): string {
    const number = (this.#sequence += 1)
    return this.#boot === 0 ? `${prefix}${number}` : `${prefix}${this.#boot}-${number}`
  }

  /**
   * Writes a signature down and counts the fill as on its way. Whoever calls this hands the
   * signature out only after it has returned.
   *
   * @param perSecond What the fill counts against the cap on notional per second.
   */
  #sign(fill: InFlight, hedge: readonly HedgeRecord[], perSecond: bigint): void {
    const record: SignedRecord = {
      atMs: this.#o.scheduler.now(),
      fill,
      reports: hedge
        .filter((one) => one.venue !== INTERNAL_VENUE)
        .map((one) => `${one.venue}:${one.reportId}`),
      perSecond,
    }
    this.#log.append(record)
    this.#remember(record)
  }

  /** Takes a signature into what the kernel counts: one it has just given, or one a kernel before it gave. */
  #remember(record: SignedRecord): void {
    const now = this.#o.scheduler.now()
    // A fill under a lock ends the lock.
    if (record.fill.underLock) this.#inFlight.delete(record.fill.underLock)
    if (record.fill.expiresAtMs >= now) this.#inFlight.set(record.fill.digest, record.fill)
    if (now - record.atMs <= this.#config.hedgeFreshMs + REPORT_KEPT_MS) {
      for (const report of record.reports) this.#usedReports.set(report, record.atMs)
    }
    const second = Math.floor(record.atMs / 1_000)
    const thisSecond = Math.floor(now / 1_000)
    if (record.perSecond > 0n && second >= thisSecond - SECONDS_KEPT) {
      this.#perSecond.set(second, (this.#perSecond.get(second) ?? 0n) + record.perSecond)
    }
    for (const key of this.#perSecond.keys()) {
      if (key < thisSecond - SECONDS_KEPT) this.#perSecond.delete(key)
    }
  }
}

/** What the last lock of a reduction on a position holds: the price and FX rate its fill is held to. */
interface ReductionHold {
  readonly price: bigint
  readonly fxRate: bigint
}

/**
 * Whether a fill is under the lock of a reduction that stands on its position, as the contract has it: a
 * lock made for this kind of reduction, standing until the fill's own time is over, for at least the
 * fill's size, with the fill at the lock's price or worse for the client and, but in the currency pair, at
 * its FX rate. The lock holds the profit that a fill at its price pays under the hour's ceiling, and no
 * more. A fill that is not under the lock is held to the rule without one.
 */
function lockCovers(
  position: {
    readonly size: bigint
    readonly reduceUnits: bigint
    readonly reduceUntil: number
    readonly lockedFor: number
  },
  hold: ReductionHold,
  fill: Fill,
  kind: ReductionLockKind,
  isCurrencyPair: boolean,
): boolean {
  if (position.lockedFor !== kind || position.reduceUnits === 0n || hold.price === 0n) return false
  if (BigInt(position.reduceUntil) < fill.deadline || fill.size > position.reduceUnits) return false
  const atItsPrice = position.size > 0n ? fill.price <= hold.price : fill.price >= hold.price
  return atItsPrice && (isCurrencyPair || fill.fxRate === hold.fxRate)
}

/**
 * Whether the owner of a position asked the desk to close it, as far as a fill issued at `issuedAt` goes:
 * a request stands, or one stood in the second in which the fill was issued. The desk closes its hedge
 * before its fill is sent, and the contract settles a fill that was issued before the request was taken
 * back. This is the contract's rule, mirrored.
 */
function asked(
  position: { readonly closeRequestedAt: number; readonly closeTakenBackAt: number },
  issuedAt: bigint,
): boolean {
  return position.closeRequestedAt !== 0 || issuedAt <= BigInt(position.closeTakenBackAt)
}

/**
 * Whether the chain already counts what an item holds: a lock that stands, and a fill under a
 * lock. Their margin has left the account's free collateral, their room is held on their side,
 * and their units are spent of the order: the kernel must not count those a second time. What
 * they would cost in a scenario stays the kernel's to count, since a lock is no position yet.
 */
function onChain(item: Held | InFlight): boolean {
  // Room that is only held is nothing the kernel signed: the chain has nothing of it.
  if (!('digest' in item)) return false
  return item.lock === 'standing' || item.underLock !== undefined
}

/** What an order is told that has too little time left for a lock of it to reach the chain in time. */
const TOO_LITTLE_TIME_TO_LOCK =
  'The order has too little time left to be locked before its hedge. Sign a new one.'

/** What the owner of a position is told when an order would add to it while its request to close stands. */
export const CLOSE_REQUESTED =
  'You have asked the desk to close this position. Take the request back before you add to it.'

/**
 * What a client is told of a stock that a kernel which started again outside a session has not yet seen against its
 * limit, with nothing written down of the day's last look: the stock may stand at its limit.
 */
export const NOT_SEEN_SINCE_A_RESTART =
  'The risk kernel started again and has not yet seen how this stock stands against its limit. Until the session looks, positions in it can only be reduced.'

/** What an account that is not one of the desk's bots is told when it would open a position in the drill stock. */
export const DRILL_STOCK =
  "This stock is set aside for the desk's drills: a limit lock is played in it once a day, and only the desk's own labelled bots open positions in it."

/** The larger of each figure of two checks of an opening: what covers whichever of them the fill meets. */
function mostOf(a: Opened | null, b: Opened): Opened {
  if (a === null) return b
  return {
    margin: a.margin > b.margin ? a.margin : b.margin,
    notional: a.notional > b.notional ? a.notional : b.notional,
    usage: a.usage > b.usage ? a.usage : b.usage,
    second: a.second > b.second ? a.second : b.second,
    losses: worseOf(a.losses, b.losses),
  }
}

/** The larger loss of two, scenario by scenario. */
function worseOf(a: ScenarioLosses, b: ScenarioLosses): ScenarioLosses {
  return {
    single: a.single > b.single ? a.single : b.single,
    sameDirection: a.sameDirection > b.sameDirection ? a.sameDirection : b.sameDirection,
    disaster: a.disaster > b.disaster ? a.disaster : b.disaster,
  }
}

function bookOfChain(position: OnchainPosition): PositionBook {
  return {
    size: position.size,
    entryPx: position.entryPrice,
    margin: position.margin,
    notional: position.notional,
    usage: position.usage,
    second: position.secondUsage,
  }
}

/** The margin rule's inputs, from the contract's terms. */
export function marginTermsOf(terms: Terms): MarginTerms {
  const base = {
    bandRule: terms.kind === STOCK_KIND,
    imBps: terms.imBps,
    band: { lowPx: terms.low, highPx: terms.high },
    fxFloorPx: terms.fxFloor,
    minMargin: terms.minMargin,
  }
  return terms.nextHigh === 0n
    ? base
    : { ...base, nextBand: { lowPx: terms.nextLow, highPx: terms.nextHigh } }
}

/**
 * A client's own order leaves no position with less than the least margin: it closes the position,
 * or what it leaves is large enough. An order that closes the whole position may be filled in parts,
 * as the desk hedges it. Margin is released in proportion, as the contract does it.
 *
 * @param leftOfTheOrder What is left of the order after this fill.
 */
function leavesTooLittle(
  terms: Terms,
  book: PositionBook,
  size: bigint,
  leftOfTheOrder: bigint,
): Rejection | null {
  const held = abs(book.size)
  if (size >= held || leftOfTheOrder >= held - size) return null
  const left = book.margin - (book.margin * size) / held
  if (left >= terms.minMargin) return null
  return reject(
    'MARGIN_INSUFFICIENT',
    `What is left of the position would carry less than the least margin of ${terms.minMargin / 1_000_000n}. Close more of it, or all of it.`,
  )
}
