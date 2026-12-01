import {
  callerKey,
  LEVELS_MOST_MS,
  WORKED_ALREADY,
  type Activity,
  type DayStats,
  type Engine,
  type FaucetLimits,
  type FaucetNo,
  type GroupTotal,
  type HeldCloseRequest,
  type HistoryEntry,
  type Labels,
  type LevelReached,
  type LevelsKept,
  type OrderResult,
  type Taken,
  type TurnedAwayEntry,
} from '@desk/engine'
import {
  APP_NAME,
  clockAt,
  dayStartMs,
  DEMO,
  INSTRUMENTS,
  leverageX100,
  marginShortUsd,
  minMarginBps,
  ONCHAIN,
  RISK,
  DEFAULT_SIM_DAY_SECONDS,
  INDEX_FX_PAUSE,
  SESSION_PHASES,
  RISK_TIERS,
  STARTING_VALUES,
  topUpUsd,
  toUsdDown,
  toUsdUp,
  USD_UNITS,
  type ClockConfig,
  type Instrument,
  type PhaseId,
} from '@desk/params'
import type { Break, DailyReport, ReconLatest, StatementLine } from '@desk/recon'
import type { RelayApi } from '@desk/relayer'
import {
  DRILL_STOCK,
  NOT_SEEN_SINCE_A_RESTART,
  EMPTY_BOOK,
  marginTermsOf,
  type AlertReason,
  type KernelView,
  type StressLevel,
} from '@desk/risk'
import type { Logger, Scheduler } from '@desk/runtime'
import {
  declarationDigest,
  DECLARE_FIRST,
  hashCloseRequest,
  hashMarginAdd,
  hashPermit,
  hashSession,
  hashSessionRevoke,
  hashWithdraw,
  InvalidRequestError,
  levelsTakenBackDigest,
  accountPositionsFullDetail,
  addressPositionsFullDetail,
  positionsFullDetail,
  LOCK,
  NOT_IN_THE_UNITED_STATES,
  signerOf,
  SYMBOL_STATE,
  TRY_AGAIN,
  WouldRevertError,
  type Deployment,
  type DeskCalls,
  type DeskReader,
  type Domains,
  type GasReading,
  type LimitsView,
  type Order,
  type Rejection,
  type RejectReason,
  type SendRequest,
  type SignedQuote,
  type Terms,
} from '@desk/sdk'
import { isCandleInterval, type CandleInterval, type Candles, type SimEvent } from '@desk/sim'
import { encodeAbiParameters, keccak256, zeroHash, type Address, type Hex } from 'viem'
import {
  statusChainOf,
  statusOf,
  type DeskStatus,
  type ProviderMargin,
  type ProviderStatus,
  type CreditFacts,
  type StatementFacts,
} from '../status.ts'
import {
  budgetRefusal,
  countHolds,
  firstPieceRefusal,
  TOO_LARGE_FOR_THE_PROVIDERS,
} from './budget-room.ts'
import { address, bool, fields, hex, int, keySignature, natural } from './json.ts'
import { Kept, KeptAccounts, TooBusyError, type KeptAccountsOptions } from './kept.ts'
import {
  Allowance,
  cooledDetail,
  NODE_COST,
  NodeBudget,
  OrderOutcomes,
  ReduceOnlyAllowance,
  Refusals,
  SentRequests,
  TurnedAwayError,
  type AllowanceTaken,
  type Cooled,
  type HeavyAddress,
  type NodeUse,
  type OrderOutcome,
  type OrdersOf,
  type WorkKind,
} from './visitors.ts'
import type { NodeDetail } from '../wire/ports.ts'
import { NotKnownCountries, type Country } from './where.ts'

/** What the open API is served from. */
export interface ApiSources {
  readonly deployment: Deployment
  readonly engine: Engine
  readonly reader: DeskReader
  /** What the engine keeps of the limits contract: a symbol's terms without asking the chain each time. */
  readonly limits: LimitsView
  readonly calls: DeskCalls
  readonly domains: Domains
  readonly relay: RelayApi
  /** What the risk kernel shows of itself. It is asked: the kernel is a process of its own. */
  readonly kernel: () => Promise<KernelView>
  /**
   * The risk kernel's count of the positions that stand at the desk and how many may stand at once, as it last said,
   * with nothing asked of anybody. Null: it has not said. Left out: the kernel's view says it.
   */
  readonly positions?: () => {
    readonly standing: number
    readonly atOnce: number
    /** Which stand or are on their way, by `account:symbol`. */
    readonly keys?: readonly string[]
    /** Of those, which were read with a size or are on their way: none that is only known, as right after a start. */
    readonly held?: readonly string[]
    /** The network addresses, by key, whose orders have opened as many positions that stand as one address may. */
    readonly fullSources?: readonly string[]
  } | null
  readonly recon: () => Promise<ReconLatest>
  /** Margin each liquidity provider holds for the desk. */
  readonly margins: () => readonly ProviderMargin[]
  /** The test ETH of the keys that send transactions, as it was last read. */
  readonly gas: () => readonly GasReading[]
  /** The network's base fee as it was last read with those balances. Null before the first reading. */
  readonly baseFee: () => bigint | null
  /** Every event added to the simulated market so far, with when: the log of the drills. */
  readonly drills: () => Promise<readonly { readonly atMs: number; readonly event: SimEvent }[]>
  /** The simulated price of a symbol in candles, up to now: the simulator works them out from its price's path. */
  readonly candles: (symbolId: number, interval: CandleInterval) => Promise<Candles>
  /** Which accounts are bots and which are the team's. Their activity is never in the public numbers. */
  readonly labels: Labels
  /**
   * The requests of the whole desk to its node in the minutes its budget is held over: every service
   * counts its own, and this adds them up.
   */
  readonly nodeRequests: () => Promise<number>
  /** What each service asked as the budget counts it, and what they asked the public endpoint apart from it. */
  readonly nodeDetail?: () => NodeDetail
  readonly clock: ClockConfig
  readonly scheduler: Scheduler
  readonly logger: Logger
}

export interface DeskApiOptions extends Omit<KeptAccountsOptions, 'room'> {
  /** What the whole desk may ask its node, as requests a minute. Default: the starting value. */
  readonly nodeRequestsAMinute?: number
  /** The most grants the faucet gives in any hour, to everybody together. Default: the demo's value. */
  readonly faucetGrantsAnHour?: number
  /** The most of them for the requests of one network address. Default: the demo's value. */
  readonly faucetGrantsOfOneSourceAnHour?: number
  /** The most session keys registered in any hour for the requests of one network address. Default: the demo's value. */
  readonly sessionKeysOfOneSourceAnHour?: number
}

/** The open API's word for a session key that one network address's hour has no room for. */
function sessionRefusal(no: FaucetNo, limits: FaucetLimits): string {
  return `The address this came from has had the ${limits.ofOneSource} session keys the desk registers for one network address in an hour. Its next can be registered from ${new Date(no.nextAtMs).toISOString()}.`
}

/** What an order that only reduces is told while its account waits for having sent too many past what is its own. */
function pastItsOwnDetail(cooled: Cooled, most: number): string {
  const seconds = Math.max(1, Math.ceil(cooled.forMs / 1_000))
  return `This account sent ${most} orders that only reduce within a minute past what is its own, and its orders that only reduce are taken again in ${seconds} s. Meanwhile the desk takes its request to close a position. The last refusal: ${cooled.reason}`
}

/** What an order that only reduces is told when its account has had all of its own allowance lately. */
function reduceOnlyFull(most: number, nextAtMs: number): string {
  const minutes = STARTING_VALUES.nodeRequestsOverMinutes
  return `This account has had the ${most} orders that only reduce taken in ${minutes} minutes that one account may have. The next can be taken from ${new Date(nextAtMs).toISOString()}.`
}

/**
 * What is told of an allowance that is used up: an account's relayed top-ups, what gets an account out, or what
 * gets anybody out from one network address.
 */
function allowanceFull(
  kind: 'topUp' | 'exit' | 'address' | 'awayAddress',
  most: number,
  nextAtMs: number,
): string {
  const minutes = STARTING_VALUES.nodeRequestsOverMinutes
  const next = new Date(nextAtMs).toISOString()
  if (kind === 'awayAddress') {
    return `The network address this came from is turned away, and has had what such an address may have of requests to close, withdrawals and payments of withdrawals in ${minutes} minutes, ${most === 1 ? 'one' : String(most)}, whatever accounts they name. The next can be taken from ${next}; an account behind it can send its request to close to the settlement contract itself, with gas of its own.`
  }
  if (kind === 'topUp') {
    return `This account has had the ${most} margin top-ups that the desk relays for one account in ${minutes} minutes. The next can be relayed from ${next}; until then send one to the settlement contract itself, with gas of its own.`
  }
  return kind === 'exit'
    ? `This account has had ${most} requests to close and withdrawals taken in ${minutes} minutes, all that one account may have apart from its share. The next can be taken from ${next}.`
    : `The network address this came from has had ${most} requests to close, withdrawals and payments of withdrawals taken in ${minutes} minutes, all that one network address may have, whatever accounts they name. The next can be taken from ${next}.`
}

/** An amount of the test collateral as a person reads it: whole units and cents, rounded down. */
function collateralText(units: bigint): string {
  const cents = units / (USD_UNITS / 100n)
  return `${Number(cents / 100n).toLocaleString('en-US')}.${(cents % 100n).toString().padStart(2, '0')}`
}

/** The open API's word for a request for the faucet that the hour has no grant for, by why. */
function faucetRefusal(no: FaucetNo, limits: FaucetLimits): string {
  const from = new Date(no.nextAtMs).toISOString()
  return no.by === 'hour'
    ? `The faucet has given the ${limits.anHour} grants it gives in an hour, to everybody together. The next one can be taken from ${from}.`
    : `The address this came from has had ${limits.ofOneSource === 1 ? 'the grant' : `the ${limits.ofOneSource} grants`} of the faucet that one network address may have in an hour. Its next can be taken from ${from}.`
}

/** What `GET /v1/faucet` answers: the grant, and where the hour stands. It asks the node nothing. */
export interface FaucetView {
  /** What the faucet gives an address, once. */
  readonly amount: bigint
  /** The most grants it gives in any hour, to everybody together. */
  readonly perHour: number
  /** The most of them in any hour for the requests of one network address. */
  readonly perNetworkAddress: number
  /** The grants of the last hour. */
  readonly lastHour: number
  /** The grants that can still be taken now. */
  readonly left: number
  /** When the next grant can be taken, if none is left. Null: one can be taken now. */
  readonly nextAtMs: number | null
}

/**
 * The refusals of an order that are held against its address: those for the order itself or for the
 * account behind it. Its worst price, its margin or the collateral for it, a budget that has no room
 * for it, and an order that was used already. An order that was used already is held against the
 * address it came from alone: an order and its signature are public once its fill is in a block, and
 * whoever sends it again need not be its trader.
 *
 * What a symbol or the desk is in at the moment is held against nobody: a symbol that is closed, a
 * side that is being counted, a risk kernel that is away or starting up, a hedge that no provider
 * filled, too much at once. A client is told to send such an order again, and most of these are
 * answered from what the desk keeps, at no cost to the node.
 */
const HELD_AGAINST: ReadonlySet<RejectReason> = new Set([
  'MARGIN_INSUFFICIENT',
  'PRICE_MOVED',
  'BUDGET_FULL',
  'ORDER_USED',
])

/**
 * How a refusal of an order counts against its address: for the minute-long turn-away, and for the
 * hour-long one. The minute counts a refusal for the order itself or for the account behind it, and an
 * order too large for any part of it to be filled. The hour counts the same but a budget without room,
 * which is the desk's state and not the visitor's doing, and but an order too large for the providers.
 */
export function countsOf(refusal: Pick<Rejection, 'reason' | 'detail'>): {
  readonly minute: boolean
  readonly hour: boolean
} {
  const tooLarge = refusal.detail === TOO_LARGE_FOR_THE_PROVIDERS
  const minute =
    tooLarge || (HELD_AGAINST.has(refusal.reason) && !refusal.detail.endsWith(TRY_AGAIN))
  return { minute, hour: minute && !tooLarge && refusal.reason !== 'BUDGET_FULL' }
}

const refuse = (reason: RejectReason, detail: string): Rejection => ({ ok: false, reason, detail })

/** What was wrong with a request, as a sentence. */
const sentence = (message: string): string =>
  `${message.charAt(0).toUpperCase()}${message.slice(1)}${message.endsWith('.') ? '' : '.'}`

/**
 * How long an order waits for a position the engine is working on, so that it can be judged by what is
 * kept of the position before it goes on: a few orders' work.
 */
const BUSY_WAIT_MS = 10_000

/** What a trader that has code does instead of a session key that the relayer sends. */
const SESSION_BY_CODE =
  'Register the key with registerSession on the settlement contract, with gas of its own'
/** What it does instead of a request to close, its taking back or a margin top-up that it signed itself. */
const SIGNED_BY_CODE =
  'Sign it with a session key of its own, registered on the settlement contract with gas of its own, or send it to the settlement contract itself'
/** What it does instead of take profit and stop loss, whose request the relayer would send for it. */
const LEVELS_BY_CODE =
  'Send a request to close to the settlement contract itself when the price is where it wants it'
/** What it does instead of a retirement of a session key that it signed itself. */
const REVOCATION_BY_CODE =
  'Sign it with the session key itself, or retire the key with revokeSession on the settlement contract, with gas of its own'
/** What it does instead of a retirement of a session key that the key signed, when the key is a contract. */
const REVOCATION_BY_A_KEY_WITH_CODE =
  "Retire the key with the wallet's own signature, or with revokeSession on the settlement contract, with gas of its own"
/** What it does instead of a withdrawal, which only the wallet signs. */
const WITHDRAWAL_BY_CODE =
  'Ask for it with requestWithdraw on the vault, with gas of its own: its payment can then be asked of the desk'

/** The contracts' words for a signed request that was taken already. */
const USED_ERRORS: ReadonlySet<string> = new Set(['RequestAlreadyUsed', 'AlreadyUsed'])

/** The source of a request that the desk's own code makes. It is nobody's address. */
const THIS_PROCESS = 'this process'

/** What an address that is turned away is told it can still have done. */
const TURNED_AWAY_STILL_TAKES =
  'What ends the business with the desk of an account that has deposited is still taken: a request to close for each position, a withdrawal of its whole free balance, and the payment of a withdrawal that is ready, one account and one network address at a time when the desk is busy. Behind an address that is turned away, what only reduces or protects a position of an account that is not turned away is taken as well, within a tenth of what the desk may ask its node.'

/** Who is turned away, by whom, until when, and why if the desk did it by itself. */
function awayText(who: string, entry: { readonly by: string; readonly untilMs: number }): string {
  const until = new Date(entry.untilMs).toISOString()
  if (entry.by === 'operator') return `${who} is turned away by the desk's operator until ${until}.`
  const minutes = STARTING_VALUES.nodeRequestsOverMinutes
  const share = Number(STARTING_VALUES.autoTurnAwayRefusedBps / 100n)
  return `${who} is turned away by the desk until ${until}: none of the orders from it in ${minutes} minutes filled, and at least ${share}% of them were refused for a reason of their own.`
}

/** The least margin top-up the desk relays, in units of the test collateral. */
const LEAST_TOP_UP = STARTING_VALUES.leastMarginTopUpUsd * USD_UNITS

/** The least withdrawal the desk relays, in units of the test collateral, unless it is of the whole free balance. */
const LEAST_WITHDRAWAL = STARTING_VALUES.leastWithdrawalUsd * USD_UNITS

/**
 * After a payment of a withdrawal that left part of it held, the desk relays the next payment of that account no
 * sooner than this: the vault's allowance for profit is an hour's.
 */
const PAYMENT_AFTER_HELD_MS = 3_600_000

/** An account that is turned away keeps one withdrawal of its whole free balance in this long: a day. */
const AWAY_WITHDRAWAL_MS = 86_400_000

/** The most withdrawals and payments the open API remembers having relayed. Past it, the oldest goes. */
const MOST_RELAYED_KEPT = 50_000

/** The most accounts the open API remembers as having deposited. Past it, the one seen longest ago goes. */
const MOST_DEPOSITORS = 50_000

/**
 * What an account must hold at the desk, with no position, for its work to come out of the part of the node's budget
 * that is kept for those who hold something there: the least margin of a position.
 */
const DEPOSITED_AT_LEAST = ONCHAIN.minPositionMarginUsd * USD_UNITS

/**
 * Whether what the chain holds for an account says that its work is a depositor's: it holds a position at the desk, or
 * collateral of at least the least margin, now. Not what it deposited less what it took out: the vault pays a
 * withdrawal from the account's own deposits first, so a client who took her stake out and trades on her profit, or
 * holds a position on what is left, would be counted with those who never deposited.
 */
function holdsAtTheDesk(facts: AccountFacts): boolean {
  return holdsAPosition(facts) || facts.free + facts.locked >= DEPOSITED_AT_LEAST
}

/** Whether an account holds anything at the desk: a position, or collateral however little. */
function holdsAnything(facts: AccountFacts): boolean {
  return holdsAPosition(facts) || facts.free + facts.locked > 0n
}

function holdsAPosition(facts: AccountFacts): boolean {
  return facts.positions.some((one) => one.size !== 0n)
}

/** How long what a wallet held, read for a deposit, stands for what the desk knows of it. */
const WALLET_READ_KEPT_MS = 10 * 60_000

/** How long after the desk asked the faucet for a wallet it takes no other ask for it: the relayer's own while. */
const FAUCET_ASKED_A_MOMENT_AGO_MS = 10_000

/**
 * How often an account is read at the most because a payment out of the vault ended its vouching: as often as a read the
 * chain's events alone made due is had for a look.
 */
const READ_AT_PAYMENT_EVERY_MS = 300_000

/** What the relayer says of a wallet that has had the faucet's grant, and what the desk says of one it knows had it. */
const HAD_ITS_GRANT = 'this address has had its test collateral: the faucet gives once'

/** What tells a deposit with a permit from another: all that is sent of it. A copy is the same. */
function depositDigest(owner: Address, amount: bigint, deadline: bigint, signature: Hex): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes' }],
      [owner, amount, deadline, signature],
    ),
  )
}

/** The most moments the open API keeps by account, of what it opened and of its requests to close. */
const MOST_MOMENTS_KEPT = 50_000

/** Sets a moment last in the line of those to be forgotten, and forgets the oldest past what is kept. */
function keepLastAt(map: Map<string, number>, key: string, atMs: number): void {
  map.delete(key)
  map.set(key, atMs)
  if (map.size > MOST_MOMENTS_KEPT) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

/** Puts a key last in the line of those to be forgotten, and forgets the oldest past `most`. */
function keepLast(set: Set<string>, key: string, most: number): void {
  set.delete(key)
  set.add(key)
  if (set.size > most) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
}

/** Who signed a digest, or null if the signature is not a key's that can be read. */
function signedBy(digest: Hex, signature: Hex): Address | null {
  try {
    return signerOf(digest, signature)
  } catch {
    return null
  }
}

/**
 * A position's levels as the account view shows them. None where the position stands on the other side than they were
 * set for: they are about to be taken away.
 */
function levelsViewOf(levels: LevelsKept | undefined, isLong: boolean): LevelsView | null {
  if (levels?.isLong !== isLong) return null
  return {
    takeProfit: levels.takeProfit,
    stopLoss: levels.stopLoss,
    expiresAtMs: Number(levels.request.deadline) * 1_000,
    setAtMs: levels.setAtMs,
    nonce: levels.request.nonce,
  }
}

/** How long a level whose request could not be sent waits before it is sent again: what held it may have passed. */
const LEVEL_SENT_AGAIN_MS = 10_000

/** What the pages show of the chain besides the limits. */
interface PageFacts {
  readonly statement: StatementFacts
  readonly deskCapital: bigint
  readonly insuranceFund: bigint
  /** What each symbol's long side and short side use of their budget, by the contracts' count. */
  readonly budgetUsed: ReadonlyMap<number, { readonly long: bigint; readonly short: bigint }>
  /** How many positions stand on each side of a stock. */
  readonly places: ReadonlyMap<number, { readonly long: number; readonly short: number }>
  /** What desk capital may become clients' profit in an hour, and what the last hour paid. */
  readonly credit: CreditFacts
  /** The most profit that may leave the vault in an hour, what left in the last, and the timelock's hold. */
  readonly outflow: { readonly cap: bigint; readonly lastHour: bigint; readonly heldUntil: bigint }
  /** What all positions of all symbols are open for, in collateral: the cap on open notional is held to it. */
  readonly openNotional: bigint
}

/** One request for everything the status and the risk page show of the chain besides the limits. */
async function readPages(reader: DeskReader): Promise<PageFacts> {
  const chain = reader.once()
  const stocks = INSTRUMENTS.filter((instrument) => instrument.kind === 'stock')
  const [statement, credit, outflow, deskCapital, insuranceFund, openNotional, used, sides] =
    await Promise.all([
      statusChainOf(reader, chain).statement(),
      statusChainOf(reader, chain).credit(),
      Promise.all([chain.outflowCap(), chain.outflowLastHour(), chain.profitHeldUntil()]),
      chain.deskCapital(),
      chain.insuranceFund(),
      chain.openNotional(),
      Promise.all(
        INSTRUMENTS.map((instrument) =>
          Promise.all([
            chain.budgetUsed(BigInt(instrument.id), 'long'),
            chain.budgetUsed(BigInt(instrument.id), 'short'),
          ]),
        ),
      ),
      Promise.all(
        stocks.map((stock) =>
          Promise.all([chain.side(BigInt(stock.id), true), chain.side(BigInt(stock.id), false)]),
        ),
      ),
    ])
  return {
    statement,
    credit,
    outflow: { cap: outflow[0], lastHour: outflow[1], heldUntil: outflow[2] },
    deskCapital,
    insuranceFund,
    openNotional,
    budgetUsed: new Map(
      INSTRUMENTS.map((instrument, index) => [
        instrument.id,
        { long: used[index]?.[0] ?? 0n, short: used[index]?.[1] ?? 0n },
      ]),
    ),
    places: new Map(
      stocks.map((stock, index) => [
        stock.id,
        { long: sides[index]?.[0].positions ?? 0, short: sides[index]?.[1].positions ?? 0 },
      ]),
    ),
  }
}

/**
 * What the desk will take off a position because its side stands over its budget. Null if the
 * side is inside, the position owes nothing any more, or what it owes is less than can be
 * hedged.
 */
function budgetCutOf(
  over: KernelView['over'],
  symbolId: number,
  isLong: boolean,
  account: Address,
): PositionView['budgetCut'] {
  const side = over.find(
    (one) => one.symbolId === symbolId && one.side === (isLong ? 'long' : 'short'),
  )
  // A side that was counted from a close the kernel did not name is reduced by nobody. One that is held to a
  // budget the kernel does not stand behind is reduced as far as the kernel's own figures ask: its cuts.
  if (!side || side.foreignClose) return null
  const cut = side.cuts.find((one) => one.account.toLowerCase() === account.toLowerCase())
  if (!cut || cut.units === 0n) return null
  return { units: cut.units, margin: cut.margin, atMs: side.reducesAtMs }
}

/** A day of the desk's time, in which the grants of one source are counted. */
const FAUCET_DAY_MS = 86_400_000
/** The most sources whose grants are kept. Past it, the one that asked longest ago is forgotten. */
const FAUCET_SOURCES_KEPT = 10_000

/**
 * Who had the faucet's grant sent, by where the request came from, over the last day.
 *
 * The faucet pays an address once, and an address costs nothing to make. One grant opens five
 * positions at most, so filling a side of a stock takes 140 of them: that is what somebody who
 * wants to fill one would be seen doing here. The count is kept in memory. It starts again
 * with the process, which is no loss: it limits nothing, it tells the operator.
 */
class FaucetSources {
  readonly #bySource = new Map<string, Map<string, number>>()

  /** Notes a grant, and says how many addresses the source has had granted in the last day. */
  note(source: string, to: Address, nowMs: number): number {
    const granted = this.#bySource.get(source) ?? new Map<string, number>()
    // Asked last, kept longest.
    this.#bySource.delete(source)
    this.#bySource.set(source, granted)
    granted.set(to.toLowerCase(), nowMs)
    this.#forget(nowMs)
    return granted.size
  }

  /** The sources that had more than `most` addresses granted in the last day, and the most any had. */
  busy(most: number, nowMs: number): { readonly sources: number; readonly addresses: number } {
    this.#forget(nowMs)
    let sources = 0
    let addresses = 0
    for (const granted of this.#bySource.values()) {
      if (granted.size <= most) continue
      sources += 1
      if (granted.size > addresses) addresses = granted.size
    }
    return { sources, addresses }
  }

  #forget(nowMs: number): void {
    for (const [source, granted] of this.#bySource) {
      for (const [address, atMs] of granted) {
        if (nowMs - atMs >= FAUCET_DAY_MS) granted.delete(address)
      }
      if (granted.size === 0) this.#bySource.delete(source)
    }
    while (this.#bySource.size > FAUCET_SOURCES_KEPT) {
      const oldest = this.#bySource.keys().next().value
      if (oldest === undefined) break
      this.#bySource.delete(oldest)
    }
  }
}

/** What the chain holds for one account. */
interface AccountFacts {
  readonly free: bigint
  readonly locked: bigint
  readonly pending: Awaited<ReturnType<DeskReader['pendingWithdrawal']>>
  readonly wallet: bigint
  readonly permitNonce: bigint
  readonly faucetClaimed: boolean
  /** The account's position in each symbol, in the order of the instruments. */
  readonly positions: readonly Awaited<ReturnType<DeskReader['position']>>[]
  /** The lock that stands on the account in each symbol, in the same order. Its hash is zero where none does. */
  readonly locks: readonly Awaited<ReturnType<DeskReader['lockOf']>>[]
  /** What the account deposited and has not taken out. */
  readonly netDeposits: bigint
  /** Profit that a withdrawal of the account's was refused, and when. */
  readonly held: Awaited<ReturnType<DeskReader['heldProfit']>>
  /** The block these facts are of. */
  readonly block: bigint
}

/**
 * What the desk keeps of an account it knows nothing of: nothing. No collateral, no position, no lock, no
 * grant of the faucet, as an address holds that nothing has touched. A position in a symbol that the
 * list leaves out is none.
 */
const NOTHING_KEPT: AccountFacts = {
  free: 0n,
  locked: 0n,
  pending: { amount: 0n, readyAt: 0n },
  wallet: 0n,
  permitNonce: 0n,
  faucetClaimed: false,
  positions: [],
  locks: [],
  netDeposits: 0n,
  held: { amount: 0n, since: 0n, parts: [] },
  block: 0n,
}

/** One request for the whole account. */
async function readAccount(reader: DeskReader, account: Address): Promise<AccountFacts> {
  const chain = reader.once()
  const [
    free,
    locked,
    pending,
    wallet,
    permitNonce,
    faucetClaimed,
    positions,
    locks,
    netDeposits,
    held,
    block,
  ] = await Promise.all([
    chain.free(account),
    chain.locked(account),
    chain.pendingWithdrawal(account),
    chain.balanceOf(account),
    chain.permitNonce(account),
    chain.faucetClaimed(account),
    Promise.all(INSTRUMENTS.map((instrument) => chain.position(account, BigInt(instrument.id)))),
    Promise.all(INSTRUMENTS.map((instrument) => chain.lockOf(account, BigInt(instrument.id)))),
    chain.netDeposits(account),
    chain.heldProfit(account),
    // In the same request: a read that the chain's events asked for counts only if it is of their block or later.
    chain.blockOfRead(),
  ])
  return {
    free,
    locked,
    pending,
    wallet,
    permitNonce,
    faucetClaimed,
    positions,
    locks,
    netDeposits,
    held,
    block,
  }
}

const STATE_NAMES = {
  [SYMBOL_STATE.open]: 'open',
  [SYMBOL_STATE.closeOnly]: 'closeOnly',
  [SYMBOL_STATE.frozen]: 'frozen',
} as const
const BY_ID = new Map(INSTRUMENTS.map((instrument) => [instrument.id, instrument]))
const FX_SYMBOL = 1
const BPS = 10_000n

/** One symbol as the open API shows it. Prices are JPY x 1e4. */
export interface SymbolView {
  readonly id: number
  readonly code: string
  readonly name: string
  readonly kind: Instrument['kind']
  /** Order sizes are multiples of this many units. */
  readonly sizeStep: bigint
  /** The sizes the desk quotes right now, smallest first. */
  readonly quoteSizes: readonly bigint[]
  /**
   * The largest size the desk quotes on each side right now, in steps of the smallest it quotes, and what holds it: the
   * hedge its providers' books can take (`hedge`), or the largest size it quotes at all (`sizes`), smaller on alert. A
   * size above it has no price. Null: no price on that side.
   */
  readonly largest: {
    readonly buy: { readonly size: bigint; readonly by: 'hedge' | 'sizes' } | null
    readonly sell: { readonly size: bigint; readonly by: 'hedge' | 'sizes' } | null
  }
  readonly state: 'open' | 'closeOnly' | 'frozen'
  readonly lock: 'up' | 'down' | null
  /** Whether a position can be opened in it right now, and if not, why. */
  readonly opening: { readonly open: boolean; readonly why: string | null }
  /**
   * Whether a position can be reduced in it right now, and if not, why. Together with
   * `opening` this is what a client can do at this moment: open and close, close only, or
   * nothing. `state` is what the limits contract holds, which the session does not change.
   */
  readonly closing: { readonly open: boolean; readonly why: string | null }
  readonly stress: StressLevel
  readonly alert: AlertReason | null
  /** The band of the day onchain, and tomorrow's once it is announced. Zero: not announced. */
  readonly band: {
    readonly day: number
    readonly low: bigint
    readonly high: bigint
    readonly nextLow: bigint
    readonly nextHigh: bigint
  }
  /** For a stock: the share of the day's limit the price has used, in basis points, and on which side. */
  readonly limitUsedBps: bigint
  readonly limitSide: 'up' | 'down' | null
  /** The reference price. Null: too few sources show one. */
  readonly mark: bigint | null
  /** What the desk would fill the smallest quoted size at, as an indication. Null: no price on that side. */
  readonly bid: bigint | null
  readonly ask: bigint | null
  /**
   * What widens the desk's spread now, each in per cent of the usual and at least 100: how much more the price moves
   * than it usually does (`volPct`), the session of the simulated day (`sessionPct`), and an alert of the risk
   * kernel's (`eventPct`). `pct` is the three multiplied, inside the desk's bound: 100 is the usual spread.
   */
  readonly spread: {
    readonly pct: bigint
    readonly volPct: bigint
    readonly sessionPct: bigint
    readonly eventPct: bigint
  }
  /**
   * The least margin the margin rule asks of a new position, in basis points of its notional, for a
   * long and for a short at the mark: the rate, and for a stock the band. A small position carries
   * more than this: see `leastMargin`.
   */
  readonly minMarginBps: { readonly long: bigint; readonly short: bigint } | null
  /** The same as leverage, times 100: 833 is 8.33x. */
  readonly maxLeverageX100: { readonly long: bigint; readonly short: bigint } | null
  /**
   * The least margin a position carries after a client's own fill, in collateral, whatever its
   * size. A fill that opens a position, or adds to one that carries less, posts its share by the
   * order's rate and what is then still missing of this, out of free collateral. An order that
   * closes a part and would leave less is refused. It is what makes a place on a side of a stock
   * cost something.
   */
  readonly leastMargin: bigint
}

export interface SymbolsView {
  readonly timeMs: number
  readonly day: number
  readonly phase: PhaseId
  /** Simulated Tokyo time, as `HH:MM:SS`. */
  readonly jst: string
  readonly symbols: readonly SymbolView[]
}

export interface PositionView {
  readonly symbolId: number
  /** Units. Positive is long. */
  readonly size: bigint
  readonly entryPrice: bigint
  /** In collateral, six decimals. */
  readonly margin: bigint
  readonly notional: bigint
  readonly mark: bigint | null
  /** Profit or loss at the mark, in collateral. Null without a mark. */
  readonly unrealised: bigint | null
  /**
   * The price at which the margin is used up, at the yen's rate of the moment. Null while the desk has
   * no such rate. The margin rule counts with the lowest rate of the yen's own band and, once it is
   * announced, against tomorrow's band as well: `shortOf` says what that rule finds, and it can find
   * a position short whose price here lies outside today's band.
   */
  readonly bankruptcyPrice: bigint | null
  /**
   * For a stock: what the margin lacks to cross today's band and, once it is announced,
   * tomorrow's. Zero: it reaches both. A position that lacks margin is reduced by the desk
   * without an order: at once against today's band, and before the close against tomorrow's.
   */
  readonly marginShort: bigint
  /** The band it does not reach, and the limit it would have to reach. Null: it reaches both. */
  readonly shortOf: { readonly band: 'today' | 'tomorrow'; readonly limit: bigint } | null
  /**
   * The margin to add so that the position stays whole: what it lacks, with room for
   * tomorrow's band to be announced once more before the close. Zero: nothing is lacking.
   */
  readonly topUp: bigint
  /**
   * Set while the position's side stands over its budget and the position still owes a part of
   * the side's share. `units`: what the desk will take off the position, hedge first and
   * without a fee. `atMs`: from when, in the desk's time. `margin`, for a stock: the margin
   * that leaves the position whole if it is added before then. Buying or selling the units back
   * oneself does the same. From `atMs` on the desk locks the reduction onchain, and margin that
   * lands after the lock no longer stops it. Null on any ordinary day.
   */
  readonly budgetCut: {
    readonly units: bigint
    readonly margin: bigint | null
    readonly atMs: number
  } | null
  /**
   * Set while the position's owner has asked the desk to close it (`POST /v1/close-requests`).
   * `atMs`: when. The desk answers with a fill of its own as soon as it can hedge, in every state
   * of the symbol but a pause. `withoutTheDeskFromMs`: two simulated days later. If the position
   * still stands then, its owner can close it without the desk, with `escapeClose` on the
   * settlement contract, once a statement has been posted after that moment. Null: nothing asked.
   */
  readonly closeRequest: { readonly atMs: number; readonly withoutTheDeskFromMs: number } | null
  /** The position's take profit and stop loss (`POST /v1/levels`). Null: none is set. */
  readonly levels: LevelsView | null
}

/**
 * A position's take profit and stop loss, as the desk holds them: the levels, and the close request they hold, which the
 * account's own key signed. When the desk's reference price reaches either, the open API sends that request to the
 * settlement contract, and the desk then closes the whole position at its own price at that moment, in the line of
 * requests to close: not at the level itself.
 */
export interface LevelsView {
  /** JPY x 1e4. Null: none. */
  readonly takeProfit: bigint | null
  readonly stopLoss: bigint | null
  /** When the close request runs out, and the levels with it: Unix milliseconds. */
  readonly expiresAtMs: number
  readonly setAtMs: number
  /** The close request's nonce: what takes the levels back names it. */
  readonly nonce: bigint
}

/** What `POST /v1/levels/cancel` answers. */
export interface LevelsTakenBackView {
  readonly account: Address
  readonly symbolId: number
  readonly takenBack: true
}

export interface AccountView {
  readonly address: Address
  /**
   * Whether the desk knows the account and could not read it for this look: it started again a moment ago and has not
   * read it since, and no read was to be had within what the caller may cause, or, for an account the desk knows by
   * nothing but its note that the faucet was asked to pay it, within the allowance of such looks. Then every figure the
   * chain holds,
   * from `free` to `faucetClaimed` and `positions`, is given as zero, false or empty, and means nothing: the account is
   * not new. Asked again shortly, it is read. False for every other look, an account the desk knows nothing of among
   * them.
   */
  readonly loading: boolean
  /** Collateral in the vault that is not margin, six decimals. */
  readonly free: bigint
  /** Margin of open positions, and what is set aside for an order that the desk is hedging. */
  readonly locked: bigint
  /**
   * What is set aside for an order of the account's while the desk hedges it: the most margin a fill
   * of the order can need, taken out of the free collateral before the hedge. The fill takes its
   * margin from it and the rest is free again. If no fill comes, the desk gives all of it back at
   * once, or, if that does not go through, with `releaseLock` once `releasedBy`, in Unix seconds, is
   * past, which anyone may send from then on. Empty except in the seconds of a hedge and while such
   * a lock waits for its time.
   */
  readonly lockedForOrders: readonly {
    readonly symbolId: number
    readonly amount: bigint
    readonly releasedBy: bigint
  }[]
  /** What an order can use: free collateral less a pending withdrawal. */
  readonly available: bigint
  readonly pendingWithdrawal: { readonly amount: bigint; readonly readyAt: bigint }
  /**
   * What the account deposited and has not taken out. A withdrawal pays this whenever it is asked
   * for, after the vault's delay: no pause, allowance or hold refuses it. What is free beyond it
   * is profit, which is paid as far as the hour's allowance for profit has room, and not while
   * the desk is paused or the timelock holds profit.
   */
  readonly ownDeposits: bigint
  /**
   * Profit that withdrawals of the account's were refused, in parts, each refused at a moment of
   * its own. `parts`, oldest first: each part's amount, `sinceMs` when it was refused, and from
   * `withoutTheDeskFromMs`, two simulated days later, the account takes it out itself, with
   * `escapeWithdraw` on the vault, whatever a single key has paused or lowered. `amount` is all of
   * it, and `sinceMs` and `withoutTheDeskFromMs` are those of the oldest part. Asking again pays
   * what may be paid then, from the oldest part; a new request that is refused more holds what is
   * more as a part of its own. Null: nothing is held.
   */
  readonly heldProfit: {
    readonly amount: bigint
    readonly sinceMs: number
    readonly withoutTheDeskFromMs: number
    readonly parts: readonly {
      readonly amount: bigint
      readonly sinceMs: number
      readonly withoutTheDeskFromMs: number
    }[]
  } | null
  /** Test collateral in the wallet itself, not deposited. */
  readonly wallet: bigint
  /** The number the wallet's next permit of the collateral token carries: a deposit signs one. */
  readonly permitNonce: bigint
  readonly faucetClaimed: boolean
  readonly positions: readonly PositionView[]
  /** What the chain has taken for this account, newest first. */
  readonly history: readonly HistoryEntry[]
  /**
   * When the account declared that its owner is not a U.S. person and not in the United States. Null: it has not,
   * and an order of it that opens a position is refused until it has.
   */
  readonly declaredAtMs: number | null
}

/** What `GET /v1/here` answers: what the open API takes from the network address the request came from. */
export interface HereView {
  /** Whether an order that opens a position is taken from there: from anywhere but the United States. */
  readonly opens: boolean
}

/** What `POST /v1/declarations` answers. */
export interface DeclarationView {
  readonly account: Address
  /** When the account declared: now, or when it first did. */
  readonly declaredAtMs: number
}

export interface RiskView {
  readonly timeMs: number
  /** If the worst of the scenarios happened now, the desk would lose this much. Null: the risk kernel could not count it just now. */
  readonly worstCase: bigint | null
  /** The capital the budgets are a share of, as the chain holds it. */
  readonly capital: bigint
  readonly deskCapitalInVault: bigint
  readonly insuranceFund: bigint
  /**
   * Profit is paid out of desk capital. `ceiling`: the most an hour may pay, which only the timelock
   * sets. `lastHour`: what counts against it now. A fill that would pass it does not settle.
   */
  readonly profit: { readonly ceiling: bigint; readonly lastHour: bigint }
  /**
   * Profit leaves the vault when its owner withdraws it. `cap`: the most that may leave in an hour, as
   * it is in force. `lastHour`: what counts against it now. `heldUntil`: until when the timelock holds
   * the payment of all profit, in Unix seconds; in the past, it holds none. What an account deposited
   * itself is paid whatever these say.
   */
  readonly profitLeaving: {
    readonly cap: bigint
    readonly lastHour: bigint
    readonly heldUntil: bigint
  }
  readonly budgets: {
    /** For each symbol and side. */
    readonly singleSymbol: bigint
    readonly sameDirection: {
      readonly budget: bigint
      readonly up: bigint | null
      readonly down: bigint | null
    }
    readonly disaster: { readonly budget: bigint; readonly used: bigint | null }
  }
  readonly symbols: readonly {
    readonly symbolId: number
    readonly budget: bigint
    /** What the long side and the short side use, by the risk kernel's count of the whole book today. */
    readonly usedLong: bigint | null
    readonly usedShort: bigint | null
    /** The same by the contracts' count, against the scenario each side will meet. */
    readonly countedLong: bigint
    readonly countedShort: bigint
    /**
     * For a stock: how many positions stand on each side, and the most a side holds. A side
     * that is full takes no new position: adding to one that is there takes no place. Null for
     * the index and the currency pair.
     */
    readonly places: { readonly long: number; readonly short: number; readonly most: number } | null
    /**
     * The sides of the symbol that stand over their budget, with the share each of their positions
     * gives up, when the desk starts to reduce, and how many positions still owe something. Where
     * the budget onchain is lower than the risk kernel's own figures give, the share is what those
     * ask, and a side of which they ask nothing is not here. Empty on any ordinary day.
     */
    readonly over: readonly {
      readonly side: 'long' | 'short'
      readonly giveUpBps: bigint
      readonly reducesAtMs: number
      readonly owing: number
    }[]
    /** The reference price and the sources behind it. */
    readonly mark: bigint | null
    readonly adopted: readonly string[]
    readonly outliers: readonly string[]
    readonly silent: readonly string[]
  }[]
  readonly providers: readonly ProviderStatus[]
  readonly hedges: DeskStatus['hedges']
}

export interface ReconView {
  /** The last statement posted. Null: none yet. */
  readonly report: DailyReport | null
  /** The transaction that posted it, where reconciliation knows it. */
  readonly txHash: Hex | null
  /** How much of the clients' net position the hedges cover, in basis points, from that statement. */
  readonly coverage: readonly { readonly symbolId: number; readonly coverageBps: bigint | null }[]
  /** The differences that stand now. */
  readonly breaks: readonly Break[]
  readonly statements: number
  /** The statements of the last simulated days, newest first, each with its transaction where it is known. */
  readonly recent: readonly StatementLine[]
}

/**
 * What `GET /v1/candles/:symbol/:interval` answers: the simulated price of a symbol in candles of 1, 5 or 15 simulated
 * minutes or of a simulated day, oldest first, the last of them the one that is running. It is the price the simulated
 * market moves along, worked out by the simulator from its path up to the time of the request and never past it. The
 * desk's reference price is the median of its providers' quotes, which sit around it.
 */
export type CandlesView = Candles

export interface DrillsView {
  /**
   * Every event of the simulated market that has begun, with when it was added, newest first.
   * `took` is what the chain took while the event was in force, as far as it has run: in the
   * event's symbol where it has one, in every symbol otherwise.
   *
   * Nothing that is still ahead is shown. An event of the calendar is laid out a simulated day
   * before it begins, and a scripted day says where a price will be.
   */
  readonly log: readonly {
    readonly atMs: number
    readonly event: SimEvent
    readonly took: Taken
  }[]
}

export interface StatsView {
  /** What the numbers leave out, in words. */
  readonly note: string
  /** The latest simulated days with a fill, oldest first: 96 of them at most, which is two real days. */
  readonly days: readonly DayStats[]
  /** Over all days. `wallets`: accounts with at least one fill of an order, each counted once. */
  readonly totals: {
    readonly clients: GroupTotal
    readonly bots: GroupTotal
    readonly team: GroupTotal
  }
  /** How many simulated days had a fill of an order, over all days. */
  readonly daysWithAFill: number
  /** The most client wallets that traded in one simulated day, over all days. */
  readonly mostClientWallets: number
}

/** How many simulated days the public numbers show one by one: two real days. */
const STATS_DAYS = 96

/** One second of the desk, as the stream sends it. */
export interface TickView {
  readonly type: 'tick'
  readonly timeMs: number
  readonly day: number
  readonly phase: PhaseId
  readonly jst: string
  readonly symbols: readonly {
    readonly id: number
    readonly mark: bigint | null
    readonly bid: bigint | null
    readonly ask: bigint | null
    readonly stress: StressLevel
  }[]
}

export interface RelayResult {
  readonly txHash: Hex
  readonly status: 'success' | 'reverted'
}

/**
 * The open API of the desk: what a front end asks and is told.
 *
 * Everything here is one client's view of the desk through its own interface. The web app
 * is one such client and has no other way in. Nothing in this class knows HTTP: the server
 * next to it turns requests into calls of these methods and their results into JSON.
 */
export class DeskApi {
  readonly #s: ApiSources
  readonly #kept = new Map<string, { readonly atMs: number; readonly value: Promise<unknown> }>()
  /** The public numbers, kept from the first look on. */
  #activity: Activity | undefined
  /** What the pages show of the chain besides the limits, as last read. */
  readonly #pages: Kept<PageFacts>
  /** What the chain holds for each account that was asked about, as last read. */
  readonly #accounts: KeptAccounts<AccountFacts>
  readonly #faucetSources = new FaucetSources()
  /** The refusals of each address: a trader's, and the one a caller calls from. */
  readonly #refusals: Refusals
  /** What became of the orders of each address that the desk worked in the last minutes. */
  readonly #orders: OrderOutcomes
  /** The orders that only reduce which each account has had taken lately: their own allowance. */
  readonly #reduceOnly: ReduceOnlyAllowance
  /** The orders that may open from network addresses whose country is not known: taken, and counted. */
  readonly #notKnown: NotKnownCountries
  /**
   * The orders that only reduce which each account sent past its own allowance, its own share, or its part of what
   * reduces while the desk is busy: five in a minute turn its orders that only reduce away for a minute.
   */
  readonly #pastItsOwn: Refusals
  /** The margin top-ups that the desk relays for each account. */
  readonly #topUps: Allowance
  /** What gets each account out: requests to close and withdrawals. */
  readonly #exits: Allowance
  /** What gets anybody out from each network address: requests to close, withdrawals and payments of withdrawals. */
  readonly #exitsOfAddress: Allowance
  /** The same, from a network address that is turned away: fewer. */
  readonly #exitsOfAwayAddress: Allowance
  /**
   * The withdrawals the desk relayed, by account: what was asked, and when the vault pays it at the latest, by
   * the desk's clock when the chain had taken it. They stand for what the desk knows until it reads the account.
   */
  readonly #withdrawalsSent = new Map<
    string,
    { readonly amount: bigint; readonly readyAtS: bigint; readonly atMs: number }
  >()
  /** When the desk last relayed the payment of each account's withdrawal. */
  readonly #paymentsSent = new Map<string, number>()
  /** When the desk last relayed a withdrawal of an account that was turned away: it keeps one a day. */
  readonly #awayWithdrawals = new Map<string, number>()
  /** The signed requests the chain took through the desk, until their deadline: sent again, they are replays. */
  readonly #sent: SentRequests
  /** How many grants the faucet gives in any hour: to everybody together, and to one network address. */
  readonly #faucetLimits: FaucetLimits
  readonly #sessionLimits: FaucetLimits
  /** What the whole desk may ask its node, held against the work that visitors ask for. */
  readonly #node: NodeBudget
  /** Accounts known to have deposited, by address in lower case: their work has the reserved part of the budget. */
  readonly #depositors = new Set<string>()
  /** The accounts that hold anything at the desk as they were last read, a position or collateral however little. */
  readonly #holders = new Set<string>()
  /**
   * The wallets the faucet paid a grant to through the desk. The desk can vouch for them: a newcomer's first read
   * and first deposit are its own work, and do not wait for the share that strangers' work has together.
   */
  readonly #funded = new Set<string>()
  /**
   * The wallets that the relayer found had the faucet's grant when the desk asked it for one, some other way than
   * through the desk: a second ask for one is refused at no cost, and takes no place of the faucet's hour.
   */
  readonly #hadTheirGrant = new Set<string>()
  /** When the desk last asked the relayer for the faucet's grant to each wallet, by wallet. */
  readonly #faucetAskedAt = new Map<string, number>()
  /** When each account was last read because a payment out of the vault ended its vouching. */
  readonly #readAtPayment = new Map<string, number>()
  /**
   * What a wallet the desk knows nothing else of held when a deposit named it: read once for the deposit, and kept, so
   * that deposits of a wallet that holds less than they name are refused at no cost from then on. Kept apart from what
   * is kept of accounts, so that a wallet made up for a deposit becomes no account the desk reads.
   */
  readonly #walletsRead = new Map<
    string,
    { readonly wallet: bigint; readonly permitNonce: bigint; readonly atMs: number }
  >()
  /** When an account last opened in a symbol through the desk, by `account:symbol`: an order that opens, filled. */
  readonly #openedAt = new Map<string, number>()
  /** The positions whose levels' request is on its way to the chain, by `account:symbol`: it is sent once. */
  readonly #levelsSending = new Set<string>()
  /** The positions whose levels' request could not be sent, with when it is tried again, by `account:symbol`. */
  readonly #levelsAgainAtMs = new Map<string, number>()
  /**
   * When an account last had a request to close taken of a position it had opened within the time that counts, by
   * `account:symbol`.
   */
  readonly #quickCloses = new Map<string, number>()
  /**
   * When the book of each symbol last changed, as the engine's record told: a fill, a reduction, a takeover,
   * an exit. A count of the risk kernel's from before it may not hold room that was given back since.
   */
  readonly #bookChangedAt = new Map<number, number>()
  #limitsVersion = -1
  #statements = -1
  /** The engine's record this API listens to. */
  #heard: Engine['history'] | undefined

  constructor(sources: ApiSources, options: DeskApiOptions = {}) {
    this.#s = sources
    const { reader, scheduler } = sources
    const {
      nodeRequestsAMinute,
      faucetGrantsAnHour,
      faucetGrantsOfOneSourceAnHour,
      sessionKeysOfOneSourceAnHour,
      ...accounts
    } = options
    this.#refusals = new Refusals(scheduler.now)
    this.#orders = new OrderOutcomes(scheduler.now)
    this.#reduceOnly = new ReduceOnlyAllowance(scheduler.now)
    this.#notKnown = new NotKnownCountries(scheduler, sources.logger)
    this.#pastItsOwn = new Refusals(scheduler.now)
    this.#topUps = new Allowance(scheduler.now, STARTING_VALUES.marginTopUpsAnAccount)
    this.#exits = new Allowance(scheduler.now, STARTING_VALUES.exitsAnAccount)
    this.#exitsOfAddress = new Allowance(scheduler.now, STARTING_VALUES.exitsAnAddress)
    this.#exitsOfAwayAddress = new Allowance(
      scheduler.now,
      STARTING_VALUES.exitsAnAddressTurnedAway,
    )
    this.#sent = new SentRequests(scheduler.now)
    this.#faucetLimits = {
      anHour: faucetGrantsAnHour ?? DEMO.faucetGrantsAnHour,
      ofOneSource: faucetGrantsOfOneSourceAnHour ?? DEMO.faucetGrantsOfOneSourceAnHour,
    }
    // Session keys are held to one network address's hour only: everybody together has no hour of them.
    this.#sessionLimits = {
      anHour: Number.MAX_SAFE_INTEGER,
      ofOneSource: sessionKeysOfOneSourceAnHour ?? DEMO.sessionKeysOfOneSourceAnHour,
    }
    this.#node = new NodeBudget({
      used: sources.nodeRequests,
      ...(sources.nodeDetail ? { detail: sources.nodeDetail } : {}),
      now: scheduler.now,
      ...(nodeRequestsAMinute === undefined ? {} : { aMinute: nodeRequestsAMinute }),
    })
    this.#pages = new Kept(() => readPages(reader), scheduler.now, 60_000)
    const read = async (account: Address): Promise<AccountFacts> => {
      const facts = await readAccount(reader, account)
      this.#noteDeposited(account, facts)
      return facts
    }
    this.#accounts = new KeptAccounts<AccountFacts>(
      read,
      scheduler.now,
      {
        ...accounts,
        // A read is one request, counted against the network address it came from whatever comes of it. One that
        // follows from work the desk took for the account, a fill or what it relayed, and one for the account's own
        // signed work are the account's, made up to the line of what reduces: not counted under the account, whose own
        // counted work is what makes them due. A read that only the chain's events made due, of what was sent to the
        // contracts without the desk, is whoever's look caused it, or the desk's own read of a new depositor: it comes
        // out of the strangers' share and stops where what opens stops, for an account's own transactions to the vault
        // make one as often as they like. Twenty-four accounts that sent a millionth every two seconds, looked at from
        // four addresses, held the desk at 555 for minutes (the review's ninth pass). A look at an account the desk
        // knows nothing of asks for no read at all (`account`).
        room: (account, why) => {
          const vouched = this.#hasDeposited(account) || this.#funded.has(account.toLowerCase())
          const own = (why.byDesk || why.forOwner) && vouched
          // A caller that is turned away has the chain read only for the own signed work of an account that has
          // deposited: a client behind it is judged on what the chain holds. For a look, what is kept is shown.
          const away = this.#callerAway(why.caller)
          if (away && !(why.forOwner && own)) {
            const barred = this.#barredBy(undefined, why.caller, 'open', false)
            if (barred) return barred
          }
          // A look from a network address in its minute after five refusals reads nothing either.
          if (!why.forOwner) {
            const cooled = this.#awayFor(undefined, why.caller)
            if (cooled) return cooled
          }
          // A caller's look at an account the desk vouches for is no stranger's work: it is counted for its caller, and
          // such accounts are as many as the deposits that vouch for them. The desk's own reads with no caller stay as
          // they are.
          const room = this.#node.room(NODE_COST.account, {
            caller: why.caller,
            kind: why.byDesk || why.forOwner ? 'reduce' : 'open',
            stranger: !own && !(why.caller !== undefined && vouched),
            turnedAway: away,
          })
          return room.ok
            ? () => {
                room.done(NODE_COST.account)
              }
            : room.detail
        },
      },
      (facts) => facts.block,
    )
    this.#listen()
  }

  /**
   * Whatever the chain takes for an account goes through the engine's record of it. That is
   * when the account is read again, and with it what a fill moves: budgets, capital, the
   * insurance fund. An engine that was started again has a record of its own: nothing kept
   * from before it is trusted then.
   */
  #listen(): void {
    const { history } = this.#s.engine
    if (history === this.#heard) return
    if (this.#heard !== undefined) {
      this.#accounts.changedAll()
      this.#pages.changed()
      for (const instrument of INSTRUMENTS) {
        this.#bookChangedAt.set(instrument.id, this.#s.scheduler.now())
      }
    }
    this.#heard = history
    history.on((entry) => {
      // Read again when next asked for: the read says whether its deposits still reach the least margin.
      this.#accounts.changed(entry.account)
      this.#pages.changed()
      this.#bookChangedAt.set(entry.symbolId, this.#s.scheduler.now())
    })
    // A lock on an order moves collateral without an entry, and so does what the vault's events tell of, a deposit
    // sent to the vault directly among it: the account is read again all the same, at the event's block or later.
    // An event makes no account one the desk reads that it kept nothing of, unless its deposits reach the least
    // margin: a deposit of a millionth makes nobody's wallet worth a read.
    // A payment heard before the open API listened, as while the engine caught up after a start, is read all the same.
    for (const account of this.#s.engine.depositors.takeAllToRead())
      this.#paidOut(account as Address)
    history.onTouched((account, atBlock) => {
      const { depositors } = this.#s.engine
      // A payment out of the vault ends the vouching for an account, the record's or that of this run's reads, and the
      // account is read at once: the read decides.
      if (
        depositors.takeToRead(account) ||
        (depositors.isOut(account) && this.#depositors.has(account.toLowerCase()))
      ) {
        this.#accounts.changed(account, atBlock, 'heard')
        this.#paidOut(account)
        return
      }
      if (!this.#accounts.knows(account) && !depositors.has(account)) return
      // The engine's own lock or release of a lock touches the account with no block: work the desk took. One that the
      // vault's events told of, with the block of the event, a deposit, a withdrawal or its payment, may have been sent
      // without the desk, as often as its sender likes: what the desk relayed itself it marked when it was sent.
      this.#accounts.changed(account, atBlock, atBlock === undefined ? 'byDesk' : 'heard')
      // An account that the chain shows to have deposited the least margin, and that the desk has never read, the desk
      // reads now, within the strangers' share: one read for each such deposit, which costs its depositor the deposit,
      // so that the first look at it reads nothing. Looks at accounts that are known and unread would else read each
      // one once, whoever looks, and a hundred of them did while the desk was busy.
      if (this.#accounts.peek(account) === undefined && this.#s.engine.depositors.has(account)) {
        this.#accounts.get(account).catch(() => undefined)
      }
    })
  }

  /**
   * A payment out of the vault ended the vouching for an account: its work is a stranger's from now, and it is read at
   * once, with no caller, within the strangers' share, so that the read decides whether it is vouched for again. What
   * gets it out stays its own meanwhile (`#holders`). One such read of an account in five minutes at the most: a payment
   * of a millionth a minute would else buy a read a minute. A second payment within them leaves the account out, and
   * stale until it is next asked for.
   */
  #paidOut(account: Address): void {
    const key = account.toLowerCase()
    this.#depositors.delete(key)
    const now = this.#s.scheduler.now()
    const last = this.#readAtPayment.get(key)
    if (last !== undefined && now - last < READ_AT_PAYMENT_EVERY_MS) return
    keepLastAt(this.#readAtPayment, key, now)
    this.#accounts.reread(account)?.catch(() => undefined)
  }

  /** How many accounts were read from the chain in the last minute. */
  get accountReadsLastMinute(): number {
    return this.#accounts.readsLastMinute
  }

  /** How many accounts known by the faucet's note alone were read in the last minute, apart from the others. */
  get rememberedReadsLastMinute(): number {
    return this.#accounts.rememberedReadsLastMinute
  }

  /** What the desk has asked its node against what it may, as the services were last asked. */
  get nodeUse(): NodeUse {
    return this.#node.use
  }

  /**
   * What the chain was last read to hold for an account says whether its work is a depositor's, and what gets it out,
   * and the engine's record of depositors, which outlives a restart, follows it both ways. A read of a block before the
   * last event of the vault heard for the account, a deposit or a payment among them, says nothing of what that event did,
   * and decides nothing.
   */
  #noteDeposited(account: string, facts: AccountFacts): void {
    const key = account.toLowerCase()
    const { depositors } = this.#s.engine
    const last = depositors.lastEventBlock(account)
    if (last !== undefined && facts.block < last) return
    if (holdsAtTheDesk(facts)) this.#addDepositor(account)
    else this.#depositors.delete(key)
    if (holdsAnything(facts)) keepLast(this.#holders, key, MOST_DEPOSITORS)
    else this.#holders.delete(key)
    // Of an account the record knows or that traded, as for a payment: a read that a stranger can cause of an address
    // made for the purpose writes nothing down. Of any other, only that it holds the least margin or a position, which
    // nobody can make for nothing: an account whose deposit the engine never heard, as in a block its watch went past,
    // is then known after a restart.
    const holds = holdsAtTheDesk(facts) ? 'enough' : holdsAnything(facts) ? 'little' : 'nothing'
    if (
      holds !== 'enough' &&
      !depositors.names(account) &&
      this.#s.engine.history.of(account as Address, 1).length === 0
    ) {
      return
    }
    depositors.read(account, holds, facts.block)
  }

  #addDepositor(account: string): void {
    const key = account.toLowerCase()
    keepLast(this.#depositors, key, MOST_DEPOSITORS)
    keepLast(this.#holders, key, MOST_DEPOSITORS)
  }

  /**
   * Whether an account's work is a depositor's, as far as the desk knows: it holds a position, or collateral of at
   * least the least margin, by the last read of it, or by a deposit the desk sent for it since. A position the risk
   * kernel counts vouches for its account whatever else is known. An account that was not read since the engine started
   * counts as one until it is read if the engine's record of depositors vouches for it, or if the engine's record of
   * fills shows it to have traded and the record of depositors knows of no money paid out of it since, nor of a read
   * that held less than the least margin: both outlive a restart.
   */
  #hasDeposited(account: string): boolean {
    if (this.#depositors.has(account.toLowerCase())) return true
    if (this.#holdsAPosition(account)) return true
    if (this.#accounts.peek(account) !== undefined) return false
    const { engine } = this.#s
    if (engine.depositors.has(account)) return true
    return (
      engine.history.of(account as Address, 1).length > 0 &&
      !engine.depositors.isOut(account) &&
      !engine.depositors.readAsEmpty(account)
    )
  }

  /**
   * Whether an account holds anything at the desk, a position or collateral however little, as far as the desk knows:
   * what gets such an account out is its own, and never comes out of the share that strangers' work has together.
   */
  #holdsSomething(account: string): boolean {
    return this.#holders.has(account.toLowerCase()) || this.#hasDeposited(account)
  }

  /**
   * Whether the desk knows anything of an account: a read of it, however old, something of its that the
   * desk sent to the chain, the engine's record of what the chain took for it, or the engine's record of
   * depositors: a deposit of it, money paid out of it, or a read of it. The last two outlive a restart. A
   * payment ends the record's vouching for an account, not its knowing. Collateral comes into the vault by
   * a deposit alone, so an account the desk knows nothing of holds nothing.
   *
   * The engine's note that the faucet was asked to pay an account outlives a restart as well, and is not
   * among these: anybody can have one made. It is for a look alone (`account`), which reads such an account
   * out of an allowance of its own. An order, a deposit, a withdrawal or levels of it are taken as of an
   * account the desk knows nothing of until a look has read it.
   */
  #knows(account: string): boolean {
    const { engine } = this.#s
    return (
      this.#accounts.knows(account) ||
      this.#hasDeposited(account) ||
      engine.depositors.names(account) ||
      engine.history.of(account as Address, 1).length > 0
    )
  }

  /**
   * Out of which reads a look at an account is read, if any. One that holds a position, as the risk kernel counts them:
   * the account's own. One the desk knows by a read since it started, or vouches for, or knows by money paid out of it
   * or by its record of fills: the share that callers have together. One known by a read that showed it holding nothing,
   * or by the faucet's note alone: the lane of those, apart from all other reads, since anybody can have either made.
   * Null for an account the desk knows nothing of: nothing is read for it.
   */
  #lookLane(account: Address): 'holder' | 'shared' | 'remembered' | null {
    const { engine } = this.#s
    if (this.#holdsAPosition(account)) return 'holder'
    if (this.#accounts.knows(account) || this.#hasDeposited(account)) return 'shared'
    if (engine.depositors.readAsEmpty(account)) return 'remembered'
    if (engine.depositors.names(account) || engine.history.of(account, 1).length > 0)
      return 'shared'
    return engine.remembered.has(account) ? 'remembered' : null
  }

  /**
   * Whether the risk kernel counts a position of the account as standing, or on its way: in the symbol given, or in any.
   * What it last said, with nothing asked of anybody. False where it has not said.
   */
  #holdsAPosition(account: string, symbolId?: bigint): boolean {
    // The tighter set where the kernel says it: right after it starts, the looser one counts every position it ever knew.
    const told = this.#s.positions?.()
    const keys = told?.held ?? told?.keys
    if (!keys) return false
    const prefix = `${account.toLowerCase()}:`
    return symbolId === undefined
      ? keys.some((key) => key.startsWith(prefix))
      : keys.includes(`${prefix}${String(symbolId)}`)
  }

  /**
   * Whether the last read of an account showed it holding nothing at the desk, no position and no collateral, with
   * nothing known to have changed it since, however old the read. A deposit since is heard of in the chain's events,
   * unless the engine's watch went past the block it is in: no read of a block before one gone past counts. Where
   * nothing was read since the engine started, the engine's record of the last read stands until a deposit is heard:
   * the blocks a watch went past before a restart are kept in no store. A position the risk kernel counts is never held
   * to be nothing. It reads nothing.
   */
  async #heldNothingWhenRead(account: Address): Promise<boolean> {
    if (this.#holdsAPosition(account)) return false
    const kept = this.#accounts.unchanged(account)
    // Nothing read since the engine started: the engine's record of the last read stands, until a deposit is heard.
    if (kept === undefined) {
      return !this.#accounts.knows(account) && this.#s.engine.depositors.heldNothing(account)
    }
    const facts = await kept.catch(() => undefined)
    if (facts === undefined) return false
    if (this.#s.engine.eventsPassed.some((one) => BigInt(one.block) > facts.block)) return false
    return !holdsAnything(facts)
  }

  /**
   * Whether an account's own signed work, a request to close or levels, has it read: the desk knows it, and no read
   * showed it holding nothing with nothing heard since. Otherwise it is judged as one that holds nothing, with nothing read.
   */
  async #readForItsOwnWork(account: Address): Promise<boolean> {
    return this.#knows(account) && !(await this.#heldNothingWhenRead(account))
  }

  /**
   * Writes down that the faucet was asked to pay an account, before it is sent: after a restart, a look at one that
   * has neither deposited nor traded reads it by this alone, out of an allowance of its own. One that has is known by
   * the chain's events and the engine's record already, and is not written down again.
   */
  #remember(account: Address): void {
    const { engine } = this.#s
    if (engine.depositors.has(account) || engine.history.of(account, 1).length > 0) return
    engine.remembered.note(account)
  }

  /**
   * Whether work that names an account is the work of a depositor: the account has deposited, and a
   * key that signs for it signed the work. Whatever cannot be told so, a smart account's own kind of
   * signature among it, is a stranger's, and the contracts judge it.
   */
  #depositorSigned(account: Address, digest: Hex, signature: Hex, keyOfItsOwn = false): boolean {
    if (!this.#hasDeposited(account)) return false
    return this.#signedFor(account, digest, signature, keyOfItsOwn)
  }

  /**
   * Whether what gets an account out is its own: the account holds anything at the desk, and a key that signs for it
   * signed it. It is held by the allowances of what gets a client out, and never by the strangers' share.
   */
  #holderSigned(account: Address, digest: Hex, signature: Hex, keyOfItsOwn = false): boolean {
    if (!this.#holdsSomething(account)) return false
    return this.#signedFor(account, digest, signature, keyOfItsOwn)
  }

  /** Whether the account's own key signed a digest, or a session key the desk knows for it, unless its own key must. */
  #signedFor(account: Address, digest: Hex, signature: Hex, keyOfItsOwn: boolean): boolean {
    const signer = signedBy(digest, signature)
    if (signer === null) return false
    return keyOfItsOwn
      ? signer.toLowerCase() === account.toLowerCase()
      : this.#s.engine.signsFor(account, signer)
  }

  /**
   * What work is told if its account, or the address it came from, is turned away: by whom, and until
   * when. An account that is turned away has nothing taken but what ends its business with the desk, if it has
   * deposited: a request to close for each position, a withdrawal of its whole free balance, which its route holds
   * to one a day, and the payment of a withdrawal that is ready. Behind an address that is turned away, an account
   * that is not itself turned away and has deposited has what gets it out taken, and what only reduces or protects
   * a position of it, which then has the share of a turned-away address.
   * @param depositor Whether the work is known to be that of an account that has deposited.
   */
  #barredBy(
    account: string | undefined,
    caller: string | undefined,
    kind: WorkKind,
    depositor: boolean,
  ): string | null {
    const { turnedAway } = this.#s.engine
    const byAccount = account === undefined ? null : turnedAway.of(account)
    const byCaller = caller === undefined ? null : turnedAway.of(caller)
    if (depositor && (kind === 'exit' || (kind === 'reduce' && byAccount === null))) return null
    const entry = byAccount ?? byCaller
    if (entry === null) return null
    const who = byAccount === null ? 'The address this came from' : 'This account'
    return `${awayText(who, entry)} ${TURNED_AWAY_STILL_TAKES}`
  }

  /**
   * Turns addresses away for an hour by the desk's own rule: their orders in the last minutes were
   * refused for reasons of their own, and none filled. It only tightens, and the operator is told: the
   * status counts them, and this process's log names them.
   */
  #turnAwayByItself(keys: readonly string[]): void {
    const { engine, logger } = this.#s
    const away: { readonly address: string; readonly orders: OrdersOf }[] = []
    for (const key of keys) {
      // `trader:0x…` or `caller:` and a network address, which may hold colons of its own.
      const address = key.slice(key.indexOf(':') + 1)
      try {
        const [entry] = engine.turnedAway.add([address], STARTING_VALUES.autoTurnAwayMs, 'desk')
        // Named as it is turned away: an IPv6 address by its /64.
        away.push({ address: entry?.address ?? address, orders: this.#orders.of(key) })
      } catch {
        // A caller that is named by no network address cannot be turned away by one.
      }
    }
    // The operator's log names them. The status counts them and names none: a network address is somebody's.
    if (away.length > 0)
      logger.warn('the desk turned addresses away for an hour by itself', { away })
  }

  /**
   * Turns addresses away for a day: an account, or the network address a caller calls from. The
   * operator's word. It only tightens: a second word for an address makes its day end later, and
   * nothing makes it end sooner.
   * @throws {InvalidRequestError} if one of them is not an address. Then none is turned away.
   */
  turnAway(input: unknown): TurnedAwayEntry[] {
    if (!Array.isArray(input) || input.length === 0 || input.length > 100) {
      throw new InvalidRequestError('a list of 1 to 100 addresses')
    }
    const addresses = input.map((one, index) => {
      if (typeof one !== 'string') throw new InvalidRequestError(`address ${index} is not text`)
      return one
    })
    let entries: TurnedAwayEntry[]
    try {
      entries = this.#s.engine.turnedAway.add(addresses)
    } catch (error) {
      throw new InvalidRequestError(error instanceof Error ? error.message : 'not an address')
    }
    this.#s.logger.warn('the operator turned addresses away for a day', {
      addresses: entries.map((entry) => entry.address),
    })
    return entries
  }

  /**
   * For the operator: who is turned away now, and whose work had the desk ask its node for the most
   * in the last minutes, with whether a trader has deposited. The status does not show it: a network
   * address is somebody's.
   */
  visitors(): {
    readonly turnedAway: TurnedAwayEntry[]
    readonly heaviest: (HeavyAddress & { readonly deposited?: boolean })[]
  } {
    return {
      turnedAway: this.#s.engine.turnedAway.now(),
      heaviest: this.#node
        .heaviest()
        .map((one) =>
          one.whose === 'trader' ? { ...one, deposited: this.#hasDeposited(one.address) } : one,
        ),
    }
  }

  /** Whether the address a caller calls from is turned away, by the operator or by the desk. */
  #callerAway(caller: string | undefined): boolean {
    return caller !== undefined && this.#s.engine.turnedAway.of(caller) !== null
  }

  /** What an order or a request is told if its trader's address, or the one it came from, is turned away for a while. */
  #awayFor(trader: string | undefined, caller: string | undefined): string | null {
    const byTrader = trader === undefined ? null : this.#refusals.cooled(`trader:${trader}`)
    if (byTrader) return cooledDetail('trader', byTrader, this.#refusals.most)
    const byCaller = caller === undefined ? null : this.#refusals.cooled(`caller:${caller}`)
    return byCaller ? cooledDetail('caller', byCaller, this.#refusals.most) : null
  }

  /** Computes a value at most once in `forMs`. A value that failed is computed again at once. */
  #once<T>(key: string, forMs: number, compute: () => Promise<T>): Promise<T> {
    const now = this.#s.scheduler.now()
    const kept = this.#kept.get(key)
    if (kept && now - kept.atMs < forMs) return kept.value as Promise<T>
    const value = compute()
    this.#kept.set(key, { atMs: now, value })
    value.catch(() => {
      if (this.#kept.get(key)?.value === value) this.#kept.delete(key)
    })
    return value
  }

  /**
   * What the risk kernel shows of itself, asked at most every second. Null: it cannot be
   * reached. The kernel is the one that changes the limits contract, and it hears when
   * somebody else does: when it says so, what is kept of the contract here is read again.
   */
  #kernel(): Promise<KernelView | null> {
    return this.#once('kernel', 1_000, async () => {
      const view = await this.#s.kernel().catch(() => null)
      if (view && view.limitsVersion !== this.#limitsVersion) {
        this.#limitsVersion = view.limitsVersion
        this.#s.limits.changed()
        this.#pages.changed()
      }
      return view
    })
  }

  /** What a client needs to sign: the chain, the contracts and the names in the typed data. */
  config() {
    const { deployment, domains, clock } = this.#s
    return {
      // What the service is called. The name a client signs under is in `domains`: a deployment keeps its own.
      appName: APP_NAME,
      note: 'Testnet simulation. Simulated prices. Test tokens have no value.',
      chainId: deployment.chainId,
      contracts: deployment.contracts,
      deskSigner: deployment.operators.deskSigner,
      riskSigner: deployment.operators.riskSigner,
      domains,
      epochMs: clock.epochMs,
      daySeconds: clock.daySeconds,
      // The phases of a simulated day, in order, with the real seconds each takes on this desk.
      phases: SESSION_PHASES.map((phase) => ({
        id: phase.id,
        label: phase.label,
        jstStartMinute: phase.jstStartMinute,
        jstEndMinute: phase.jstEndMinute,
        seconds: (phase.seconds * clock.daySeconds) / DEFAULT_SIM_DAY_SECONDS,
        stocks: phase.stocks,
        // The index and the currency pair trade through every phase, and pause once in one of them.
        indexFxPauseSeconds:
          phase.id === INDEX_FX_PAUSE.phase
            ? (INDEX_FX_PAUSE.seconds * clock.daySeconds) / DEFAULT_SIM_DAY_SECONDS
            : 0,
      })),
      orderValidityMs: STARTING_VALUES.orderValidityMs,
      faucetAmount: DEMO.faucetUsdPerAddress * 1_000_000n,
      // The least margin top-up the desk relays: a smaller one goes to the settlement contract, with gas of its own.
      leastMarginTopUp: LEAST_TOP_UP,
      // The least withdrawal the desk relays, unless it is of the whole free balance.
      leastWithdrawal: LEAST_WITHDRAWAL,
      withdrawDelaySeconds: DEMO.withdrawDelaySeconds,
      units: {
        price: 'JPY x 1e4',
        collateral: 'six decimals',
        ratio: 'basis points',
      },
    }
  }

  // ------------------------------------------------------------------ the market

  async symbols(): Promise<SymbolsView> {
    return this.#once('symbols', 1_000, async () => {
      const { engine, limits, scheduler, clock } = this.#s
      const now = scheduler.now()
      const state = clockAt(Math.max(now, clock.epochMs), clock)
      const [kernel, terms] = await Promise.all([
        this.#kernel(),
        Promise.all(INSTRUMENTS.map((instrument) => limits.terms(BigInt(instrument.id)))),
      ])
      const fxMark = engine.markOf(FX_SYMBOL).px
      const symbols = INSTRUMENTS.map((instrument, index): SymbolView => {
        const symbolTerms = terms[index]
        if (!symbolTerms) throw new Error('a symbol has no terms')
        const seen = kernel?.symbols.find((one) => one.symbolId === instrument.id)
        const sizes = engine.quoteSizes(instrument.id)
        const smallest = sizes[0] ?? instrument.sizeStep
        const mark = engine.markOf(instrument.id).px
        const fx = instrument.kind === 'fx' ? mark : fxMark
        const least =
          mark === null || fx === null
            ? null
            : {
                long: minMarginBps('long', smallest, mark, fx, marginTermsOf(symbolTerms)),
                short: minMarginBps('short', smallest, mark, fx, marginTermsOf(symbolTerms)),
              }
        return {
          id: instrument.id,
          code: instrument.code,
          name: instrument.name,
          kind: instrument.kind,
          sizeStep: instrument.sizeStep,
          quoteSizes: sizes,
          largest: {
            buy: engine.largestQuote(instrument.id, true),
            sell: engine.largestQuote(instrument.id, false),
          },
          state: STATE_NAMES[symbolTerms.state as keyof typeof STATE_NAMES],
          lock:
            symbolTerms.lock === LOCK.up ? 'up' : symbolTerms.lock === LOCK.down ? 'down' : null,
          opening: shown(whyNotOpen(instrument.id, symbolTerms, seen, kernel !== null)),
          closing: whyNotClose(
            symbolTerms,
            kernel !== null,
            (instrument.kind === 'stock' ? state.stocks : state.indexFx) === 'paused',
          ),
          stress: seen?.level ?? 1,
          alert: seen?.why ?? null,
          band: {
            day: Number(symbolTerms.bandDay),
            low: symbolTerms.low,
            high: symbolTerms.high,
            nextLow: symbolTerms.nextLow,
            nextHigh: symbolTerms.nextHigh,
          },
          limitUsedBps: seen?.limitUsedBps ?? 0n,
          limitSide: seen?.limitSide ?? null,
          mark,
          bid: engine.indicate(instrument.id, false, smallest),
          ask: engine.indicate(instrument.id, true, smallest),
          spread: engine.spreadOf(instrument.id),
          minMarginBps: least,
          maxLeverageX100: least && {
            long: least.long > 0n ? leverageX100(BPS, least.long) : 0n,
            short: least.short > 0n ? leverageX100(BPS, least.short) : 0n,
          },
          leastMargin: symbolTerms.minMargin,
        }
      })
      return { timeMs: now, day: state.day, phase: state.phase, jst: state.jstText, symbols }
    })
  }

  /** What the stream sends each second: the clock, and each symbol's reference price and indicated prices. */
  tick(): TickView {
    const { engine, scheduler, clock } = this.#s
    const now = scheduler.now()
    const state = clockAt(Math.max(now, clock.epochMs), clock)
    return {
      type: 'tick',
      timeMs: now,
      day: state.day,
      phase: state.phase,
      jst: state.jstText,
      symbols: INSTRUMENTS.map((instrument) => {
        const smallest = engine.quoteSizes(instrument.id)[0] ?? instrument.sizeStep
        return {
          id: instrument.id,
          mark: engine.markOf(instrument.id).px,
          bid: engine.indicate(instrument.id, false, smallest),
          ask: engine.indicate(instrument.id, true, smallest),
          stress: engine.stressOf(instrument.id),
        }
      }),
    }
  }

  /**
   * Two-way quotes for a symbol, each signed by the desk: for the sizes the desk quotes right
   * now, and for the size asked for if one was named.
   */
  async quotes(input: unknown): Promise<{
    readonly deskSigner: Address
    readonly quotes: readonly SignedQuote[]
  }> {
    const body = fields(input)
    const symbolId = int(body.symbolId, 'symbolId')
    const instrument = BY_ID.get(symbolId)
    if (!instrument) throw new InvalidRequestError(`no symbol has the id ${symbolId}`)
    const { engine, deployment } = this.#s
    const sizes = [...engine.quoteSizes(symbolId)]
    if (body.size !== undefined) {
      const size = natural(body.size, 'size')
      if (!sizes.includes(size)) sizes.push(size)
    }
    const quotes = await Promise.all(sizes.map((size) => engine.quote(symbolId, size)))
    return { deskSigner: deployment.operators.deskSigner, quotes }
  }

  // ------------------------------------------------------------------ orders

  /**
   * Takes a signed order and says at once what became of it.
   *
   * An order that can be refused without the chain is refused without the chain: for what the desk
   * keeps of the account and of the symbol, for an address that is turned away after its refusals, and
   * for a desk that has asked its node as much as it may. Only what passes all three is worked.
   * An order that comes through the open API's server opens nothing from a network address in the United States,
   * nor before its account has declared that its owner is not a U.S. person and not in the United States. What it
   * closes is taken all the same, from anywhere: the engine fills that part of it, and opens nothing.
   * @param caller Who sends it, as the open API names its callers. Left out by the desk's own code.
   * @param where The country of the network address it came from, which the open API's server finds for every
   * request it takes. Left out by the desk's own code.
   */
  async order(input: unknown, caller?: string, where?: Country): Promise<OrderResult> {
    const body = fields(input)
    const given = fields(body.order)
    const order: Order = {
      trader: address(given.trader, 'order.trader'),
      symbolId: natural(given.symbolId, 'order.symbolId'),
      isBuy: bool(given.isBuy, 'order.isBuy'),
      size: natural(given.size, 'order.size'),
      worstPrice: natural(given.worstPrice, 'order.worstPrice'),
      marginBps: natural(given.marginBps, 'order.marginBps'),
      reduceOnly: bool(given.reduceOnly, 'order.reduceOnly'),
      expiry: natural(given.expiry, 'order.expiry'),
      nonce: natural(given.nonce, 'order.nonce'),
      originId: hex(given.originId, 'order.originId', 32),
    }
    const signature = hex(body.signature, 'signature')
    const { engine, labels } = this.#s
    // Nothing is held against a trader before it is known that the trader is behind the order.
    engine.mustBeSigned(order, signature)
    // The desk's own labelled bots play its drills: no refusal is held against them, and they have no share.
    const own = labels.bots.has(order.trader.toLowerCase())
    // Why what comes through the server may open nothing. The desk's own labelled bots open where the drills need.
    const barred =
      own || where === undefined || order.reduceOnly
        ? undefined
        : this.#mayNotOpen(order.trader, where, caller)
    // A turn-away of the account stops whatever it sends but what gets it out, its orders that only reduce among
    // them. Behind an address that is turned away, an account that is not and has deposited still reduces by order,
    // within the address's tenth. And the minute after five refusals of the account holds every order of it. That of
    // the network address it comes from holds every order but one that only reduces a position the account holds: a
    // signed way out is not held by what others behind the same network address sent.
    if (!own) {
      const wayOut = order.reduceOnly && this.#holdsSomething(order.trader)
      const away =
        this.#barredBy(
          order.trader,
          caller,
          order.reduceOnly ? 'reduce' : 'open',
          this.#hasDeposited(order.trader),
        ) ?? this.#awayFor(order.trader, wayOut ? undefined : caller)
      if (away) return { ...refuse('RATE_LIMIT', away), status: 'rejected' }
    }
    // An order that was worked already is anybody's to send again once its fill is in a block: it is refused at no
    // cost, as a refusal of whoever sent it, before anything of its account's is taken.
    if (engine.workedAlready(order)) {
      const used = refuse('ORDER_USED', WORKED_ALREADY)
      if (!own && caller !== undefined) this.#refusals.note(`caller:${caller}`, used.detail)
      return { ...used, status: 'rejected' }
    }
    // An order that may open nothing and that what is kept of its account shows to reduce nothing is refused at once,
    // at no cost: it is nobody's doing that needs holding against anybody.
    if (barred && !(await this.#mayReduce(order))) return { ...barred, status: 'rejected' }
    // A place of the account's allowance of orders that only reduce, given back if nothing was asked of the node.
    let allowance: { readonly giveBack: () => void } | null = null
    if (!own) {
      // An account that sends orders that only reduce past what is its own, five in a minute, waits a minute: its
      // own allowance, its own share, and its part of what reduces while the desk is busy. Only its own signed
      // orders count, and nothing a refusal of the desk's state or the market's would be.
      const flooding = order.reduceOnly ? this.#pastItsOwn.cooled(`trader:${order.trader}`) : null
      if (flooding) {
        return {
          ...refuse('RATE_LIMIT', pastItsOwnDetail(flooding, this.#pastItsOwn.most)),
          status: 'rejected',
        }
      }
      // What only reduces has an allowance of its own for an account, apart from its trading share: an
      // account that has had all of it is refused the next before anything is asked of anybody. The place is
      // taken here, before anything is awaited, so that orders sent at once do not all find room in it.
      const taken = order.reduceOnly ? this.#reduceOnly.take(order.trader) : null
      if (taken?.ok === false) {
        const detail = reduceOnlyFull(this.#reduceOnly.most, taken.nextAtMs)
        this.#pastItsOwn.note(`trader:${order.trader}`, detail)
        return { ...refuse('RATE_LIMIT', detail), status: 'rejected' }
      }
      allowance = taken
    }
    const callerKeys = caller === undefined ? [] : [`caller:${caller}`]
    // Whom what became of the order is held against: its trader and its caller. An order that was used
    // already is anybody's to send again, and is held against the caller that sent it alone.
    const keysFor = (reason?: RejectReason): string[] =>
      reason === 'ORDER_USED' ? callerKeys : [`trader:${order.trader}`, ...callerKeys]
    // What became of an order that the engine worked, which costs the node. An address whose orders were
    // refused for reasons of their own and never filled is turned away for an hour. An order refused from
    // what the desk keeps cost nothing, and is not among them: it neither counts nor dilutes the count.
    const worked = (outcome: OrderOutcome, reason?: RejectReason): void => {
      if (own) return
      const away = keysFor(reason).filter((key) => this.#orders.note(key, outcome))
      if (away.length > 0) this.#turnAwayByItself(away)
    }
    /**
     * A refusal: for the minute-long turn-away if it counts for it, and, of an order that the engine
     * worked, in the hour's count.
     */
    const refused = (
      detail: string,
      counts: { readonly minute: boolean; readonly hour: boolean },
      byEngine: boolean,
      reason?: RejectReason,
    ): void => {
      if (own) return
      if (counts.minute) for (const key of keysFor(reason)) this.#refusals.note(key, detail)
      if (byEngine) worked(counts.hour ? 'own' : 'other', reason)
    }
    // An order that turned out to be malformed after the chain was asked is its own, for both.
    const malformed = { minute: true, hour: true } as const
    // What the desk has asked its node by now: the read of an account stands within it, and so does the order.
    await this.#node.look()
    let kept: Rejection | null
    // Whether the node was asked for anything for the order before what is kept refused it: then its place of the
    // allowance is not given back, for the refusal is the order's own.
    const asked = { node: false }
    try {
      kept = await this.#refusedByWhatIsKept(order, caller, own, asked, barred)
    } catch (error) {
      if (!asked.node) allowance?.giveBack()
      if (error instanceof InvalidRequestError) refused(sentence(error.message), malformed, false)
      throw error
    }
    if (kept) {
      if (!asked.node) allowance?.giveBack()
      refused(kept.detail, countsOf(kept), false, kept.reason)
      return { ...kept, status: 'rejected' }
    }
    // The trader signed it. Whether the trader has deposited decides which part of the budget it comes out of.
    // An order that only reduces is held by the trader's share as any order is, and stops at the part of the
    // budget kept for getting out: a client who has traded its share away still gets out by a request to close.
    const room = this.#node.room(NODE_COST.order, {
      trader: order.trader,
      caller,
      kind: order.reduceOnly ? 'reduce' : 'open',
      own,
      stranger: !own && !this.#hasDeposited(order.trader),
      turnedAway: this.#callerAway(caller),
    })
    if (!room.ok) {
      // Work that the budget has no room for is held against nobody, and the engine never works it: its place of the
      // allowance is given back. What was asked for it, at most a read of the account, counts against the network
      // address, and is kept: another such order asks the node nothing.
      allowance?.giveBack()
      if (order.reduceOnly && room.ofAccount === true) {
        this.#pastItsOwn.note(`trader:${order.trader}`, room.detail)
      }
      return { ...refuse('RATE_LIMIT', room.detail), status: 'rejected' }
    }
    let result: OrderResult
    try {
      // Where it came from goes with it: the kernel holds the positions that one network address's orders open to its share.
      result = await engine.submitOrder(
        order,
        signature,
        caller === undefined ? undefined : callerKey(caller),
        barred,
      )
    } catch (error) {
      room.done(NODE_COST.orderRefused)
      if (error instanceof InvalidRequestError) refused(sentence(error.message), malformed, true)
      else worked('other')
      throw error
    }
    if (result.status === 'filled') {
      room.done(NODE_COST.orderFilled)
      // The fill is the account's: it is read again when it is next asked for, and before its next order.
      this.#accounts.changed(order.trader)
      if (!order.reduceOnly) {
        keepLastAt(
          this.#openedAt,
          `${order.trader.toLowerCase()}:${String(order.symbolId)}`,
          this.#s.scheduler.now(),
        )
      }
      worked('filled')
    } else {
      // An order sent again is not its trader's doing: what it is reckoned to have cost is its caller's.
      room.done(NODE_COST.orderRefused, result.reason !== 'ORDER_USED')
      refused(result.detail, countsOf(result), true, result.reason)
    }
    return result
  }

  /**
   * Why an order that comes through the open API's server may open nothing: it came from a network address in the
   * United States, or its account has not declared that its owner is not a U.S. person and not in the United States.
   * One from an address whose country is not known may open, as one from anywhere else, and is counted.
   */
  #mayNotOpen(trader: Address, where: Country, caller: string | undefined): Rejection | undefined {
    if (where === 'US') return refuse('UNITED_STATES', NOT_IN_THE_UNITED_STATES)
    if (this.#s.engine.declarations.at(trader) === undefined) {
      return refuse('DECLARATION_NEEDED', DECLARE_FIRST)
    }
    if (where === 'unknown') this.#notKnown.note(caller ?? 'unknown')
    return undefined
  }

  /**
   * Whether an order may reduce a position of its account, as far as what is kept of the account and that nothing
   * has changed since says: it is against a position the account holds. Where nothing such is kept, it may: the
   * account is read before the order is judged, and the engine opens nothing of an order that may open nothing.
   */
  async #mayReduce(order: Order): Promise<boolean> {
    const kept = this.#accounts.current(order.trader)
    if (kept === undefined) return true
    const facts = await kept.catch(() => undefined)
    if (facts === undefined) return true
    const index = INSTRUMENTS.findIndex((one) => BigInt(one.id) === order.symbolId)
    const held = facts.positions[index]?.size ?? 0n
    return held !== 0n && held > 0n !== order.isBuy
  }

  /**
   * Why an order cannot be filled, as far as what the desk keeps of the chain says already. Nothing
   * is asked of the node for it but the one read of an account that was not read before, or that
   * something has changed since. Among it a budget without room for the order, a side whose places are
   * all taken and the cap on open notional, judged as the risk kernel would (`budget-room.ts`).
   *
   * Only an order that can do nothing but open is judged here, but for one whose worst price no fill can
   * reach, which is refused first, whatever it does to a position: an order that only reduces among them, so
   * that such orders cost the node nothing and take nothing of the account's allowance. One that reduces a
   * position, even in part, is the engine's to work otherwise, and so is one for a position the engine is
   * working on: what is kept of that position is about to change.
   *
   * An order that the engine worked already is a replay, whoever sends it, and is refused before anything
   * else, `ORDER_USED` in the engine's words: once its fill is in a block, the order and its signature are
   * anybody's to send again. Judged by what is kept of the account, the replay of a filled closing order would
   * be a reduce-only order with nothing to reduce, and held against its trader.
   * @param barred Why the order may open nothing, if it may not: refused for it once it is known to reduce nothing.
   * @returns Null if what is kept does not refuse it.
   * @throws {InvalidRequestError} for a reduce-only order of an account that holds nothing to reduce, by a read of it
   * that nothing has changed since.
   */
  async #refusedByWhatIsKept(
    order: Order,
    caller: string | undefined,
    own: boolean,
    asked: { node: boolean },
    barred?: Rejection,
  ): Promise<Rejection | null> {
    const { engine, limits, clock } = this.#s
    const index = INSTRUMENTS.findIndex((one) => BigInt(one.id) === order.symbolId)
    const instrument = INSTRUMENTS[index]
    if (!instrument) return null
    const replayed = (): Rejection | null =>
      engine.workedAlready(order) ? refuse('ORDER_USED', WORKED_ALREADY) : null
    const sentAgain = replayed()
    if (sentAgain) return sentAgain
    // A full share of the positions the desk holds at once, the account's, the network address's or the desk's, is told
    // before anything is read or waited for: what the kernel keeps says so, and it holds every order to that itself.
    const full = await this.#positionsFullFor(order, index, caller, own)
    if (full) return full
    // A worst price beyond the band is told from the band the desk keeps, before anything else is asked or
    // waited for: what the position is does not matter to it.
    const band = await limits.terms(order.symbolId)
    if (beyondTheBand(order, band, dayStartMs(Number(band.today) + 1, clock))) {
      return refuse('PRICE_MOVED', BEYOND_THE_BAND)
    }
    // What is kept of a position the engine is working on is about to change. The order waits until the
    // position is free, so that it is judged here all the same: a while at the most, and then it goes on.
    if (engine.busyWith(order.trader, order.symbolId)) {
      const free = await engine.whenFree(order.trader, order.symbolId, BUSY_WAIT_MS)
      if (!free) return null
      // The order may be one that the engine worked while this sending of it waited.
      const workedMeanwhile = replayed()
      if (workedMeanwhile) return workedMeanwhile
    }
    this.#listen()
    // An account the desk knows nothing of holds nothing: no deposit of it was sent through the desk or heard of
    // in the chain's events. Its order is refused with nothing read, so that keys made for the purpose cost the
    // node nothing, and their accounts stay unknown: a look at one reads nothing either.
    if (!own && !this.#knows(order.trader)) {
      if (order.reduceOnly) {
        throw new InvalidRequestError('a reduce-only order needs a position to reduce')
      }
      return barred ?? refuse('MARGIN_INSUFFICIENT', NO_DEPOSIT_SEEN)
    }
    // An account whose last read showed it holding nothing at the desk, and that nothing has changed since, holds
    // nothing still, however old the read: collateral comes in by a deposit alone, and the desk hears of every deposit.
    // Its order is refused as one of an account the desk knows nothing of, with nothing read.
    if (!own && (await this.#heldNothingWhenRead(order.trader))) {
      if (order.reduceOnly) {
        throw new InvalidRequestError('a reduce-only order needs a position to reduce')
      }
      return barred ?? refuse('MARGIN_INSUFFICIENT', NOTHING_HELD_WHEN_READ)
    }
    let facts: AccountFacts
    try {
      // From here the node may be asked: a read of the account, if what is kept of it is old or was changed.
      asked.node = true
      facts = await this.#accounts.get(order.trader, caller, true)
    } catch (error) {
      if (error instanceof TooBusyError) {
        // What lets a client reduce a position does not wait on a count of reads that anybody can take: an order that
        // only reduces, of a position the risk kernel counts as standing, goes on to the engine, which judges it against
        // the position as the chain has it, as it does where what is kept is old.
        if (order.reduceOnly && this.#holdsAPosition(order.trader, order.symbolId)) return null
        // No read is to be had for any other order: it is not worked blind.
        return refuse('RATE_LIMIT', error.message)
      }
      // A node that did not answer says nothing about the order: the engine will ask it again.
      return null
    }
    // Asked again here: the read may have taken a moment, and an order of the same position may have come.
    if (engine.busyWith(order.trader, order.symbolId)) return null
    const position = facts.positions[index]
    const held = position?.size ?? 0n
    if (held !== 0n && held > 0n !== order.isBuy) return null
    if (order.reduceOnly) {
      // Worked while the account was read, it is a replay of a fill that took the position, and nothing malformed.
      const workedWhileRead = replayed()
      if (workedWhileRead) return workedWhileRead
      // What is kept may be of before a fill that the desk made for the account a moment ago: a read that could not be
      // had, for want of room at the node or among the minute's reads, is shown as it was, and one of a block before
      // the change it was asked for is read again. A client who sells right after buying is not told from it that it
      // holds nothing: the order goes on, to the node's room and to the engine, which judges it against the position
      // as the chain has it once the fill is in a block.
      if (this.#accounts.current(order.trader) === undefined) return null
      throw new InvalidRequestError('a reduce-only order needs a position to reduce')
    }
    // From here the order can only open.
    if (barred) return barred
    // The kernel first: what it says may be that the limits have moved, and then they are read again.
    const kernel = await this.#kernel()
    // Without the kernel the engine refuses the order itself, at no cost, and says so in its own words.
    if (kernel === null) return null
    const terms = await limits.terms(order.symbolId)
    const seen = kernel.symbols.find((one) => one.symbolId === instrument.id)
    const opening = whyNotOpen(instrument.id, terms, seen, true, own)
    if (!opening.open) return refuse(opening.reason, opening.why)
    // A position in a symbol where the account holds none waits while every place stands, the desk's own labelled bots'
    // among them: the drills do not start then.
    if (held === 0n) {
      const ofTheAccount = facts.positions.filter((one) => one.size !== 0n).length
      if (!own && ofTheAccount >= STARTING_VALUES.positionsOfAnAccount) {
        return refuse(
          'POSITIONS_FULL',
          accountPositionsFullDetail(STARTING_VALUES.positionsOfAnAccount),
        )
      }
      if (kernel.positions.standing >= kernel.positions.atOnce) {
        return refuse('POSITIONS_FULL', positionsFullDetail(kernel.positions.atOnce))
      }
    }
    // The least a fill that opens posts: what the position lacks of the least margin a position carries.
    const margin = position?.margin ?? 0n
    const lacks = terms.minMargin > margin ? terms.minMargin - margin : 0n
    const least = lacks > 0n ? lacks : order.marginBps > 0n ? 1n : 0n
    const taken = facts.pending.amount > facts.free ? facts.free : facts.pending.amount
    if (facts.free - taken < least) {
      return refuse(
        'MARGIN_INSUFFICIENT',
        'There is not enough free collateral. A pending withdrawal counts as gone.',
      )
    }
    // A budget without room for the order, and a side or a cap that is full, are told from what the desk
    // holds, with nothing asked of the node. The desk's own labelled bots play the drills on the kernel's word.
    if (own) return null
    const first = engine.firstPiece(order)
    // Whether a smaller order would fill: then one of which nothing fills is too large, and not a desk
    // whose providers are away.
    const smallerFills =
      first?.takes === 0n &&
      (engine.firstPiece({ ...order, size: instrument.sizeStep })?.takes ?? 0n) > 0n
    const fxPx = engine.markOf(FX_SYMBOL).px
    // What the engine's view says needs neither the kernel's count nor the pages.
    const ahead = firstPieceRefusal({ terms, order, first, smallerFills, fxPx })
    if (ahead !== 'goes on') return ahead
    const counted = await this.#countSince(instrument.id)
    const pages = await (this.#pages.peek()?.catch(() => undefined) ?? undefined)
    const exposure = counted?.figures.bySymbol.find((one) => one.symbolId === instrument.id)
    return budgetRefusal({
      instrument,
      terms,
      order,
      first,
      smallerFills,
      fxPx,
      book: position
        ? {
            size: position.size,
            entryPx: position.entryPrice,
            margin: position.margin,
            notional: position.notional,
            usage: position.usage,
            second: position.secondUsage,
          }
        : EMPTY_BOOK,
      available: facts.free - taken,
      // A long loses when the price falls, a short when it rises.
      kernelUsed: counted
        ? ((order.isBuy ? exposure?.down.single : exposure?.up.single) ?? 0n)
        : null,
      places: pages?.places.get(instrument.id)?.[order.isBuy ? 'long' : 'short'] ?? null,
      openNotional: pages?.openNotional ?? null,
    })
  }

  /**
   * Why an order may not open a position, from what is kept alone: the kernel's count of a second ago has as many
   * positions standing as the desk holds at once, and the account holds nothing in the symbol as its read says while
   * nothing is known to have changed it. Null where what is kept does not say so: the read and the kernel judge then.
   */
  async #positionsFullFor(
    order: Order,
    index: number,
    caller: string | undefined,
    own: boolean,
  ): Promise<Rejection | null> {
    if (order.reduceOnly) return null
    const told = this.#s.positions?.() ?? null
    if (told?.keys !== undefined) {
      // What the kernel keeps says it all, with nothing read: whether the account holds the position, and whether its
      // share, that of the network address it came from or the desk's is full. The kernel holds every order to the
      // same itself.
      const trader = order.trader.toLowerCase()
      if (told.keys.includes(`${trader}:${order.symbolId}`)) return null
      // The desk's own labelled bots are held to the 120 and to no share.
      const { positionsOfAnAccount, positionsOfAnAddress } = STARTING_VALUES
      const ofTheAccount = told.keys.filter((key) => key.startsWith(`${trader}:`)).length
      if (!own && ofTheAccount >= positionsOfAnAccount) {
        return refuse('POSITIONS_FULL', accountPositionsFullDetail(positionsOfAnAccount))
      }
      if (!own && caller !== undefined && told.fullSources?.includes(callerKey(caller)) === true) {
        return refuse('POSITIONS_FULL', addressPositionsFullDetail(positionsOfAnAddress))
      }
      return told.standing >= told.atOnce
        ? refuse('POSITIONS_FULL', positionsFullDetail(told.atOnce))
        : null
    }
    const kept = await this.#accounts.current(order.trader)?.catch(() => undefined)
    if (kept === undefined || (kept.positions[index]?.size ?? 0n) !== 0n) return null
    const positions = this.#s.positions
      ? this.#s.positions()
      : ((await this.#kernel())?.positions ?? null)
    if (positions === null || positions.standing < positions.atOnce) return null
    return refuse('POSITIONS_FULL', positionsFullDetail(positions.atOnce))
  }

  /**
   * The risk kernel's count of the whole book, if it was asked for after the symbol's book last changed. A
   * count from before may not hold room that a reduction gave back since, so the kernel is asked once more
   * then: whoever asks while that look is under way shares it. Null: the kernel has no count to give.
   */
  async #countSince(symbolId: number): Promise<KernelView['budgets']> {
    const since = this.#bookChangedAt.get(symbolId)
    if (!countHolds(this.#kept.get('kernel')?.atMs ?? Number.NEGATIVE_INFINITY, since)) {
      this.#kept.delete('kernel')
    }
    const asking = this.#kernel()
    const askedAtMs = this.#kept.get('kernel')?.atMs ?? Number.NEGATIVE_INFINITY
    const view = await asking
    return view?.budgets && countHolds(askedAtMs, since) ? view.budgets : null
  }

  // ------------------------------------------------------------------ an account

  /**
   * What an account holds: collateral, positions with their marks, and what the chain has taken for it.
   *
   * Anybody may ask about any address, and an address costs nothing to make. So the chain is read for a
   * look only at an account the desk knows something of: one it has read before, has sent something to
   * the chain for, keeps a history of, or that the faucet paid. Of any other the desk keeps nothing, and
   * shows that: an account that holds nothing. What its owner did on the contracts without the desk shows
   * once the desk reads the account, for an order it signs or after something the desk sends for it.
   *
   * An account the desk knows and has not read since it started is read for the look, within what the
   * caller may cause. One that the desk knows by nothing but its note that the faucet was asked to pay it
   * is read out of an allowance of its own, apart from every other read: anybody can have such a note
   * made, and looks at them take nothing that clients' accounts need. One that holds a position, as the risk
   * kernel counts the positions that stand, is read as the account's own, out of nothing that anybody can use
   * up. Where no read is to be had, the look says that the account is loading, and gives none of what the
   * chain holds: never that it holds nothing.
   * @param caller Who asks, as the open API names its callers: the reads of the chain are counted by caller.
   */
  async account(of: unknown, caller?: string): Promise<AccountView> {
    const account = address(of, 'the address')
    const { engine, limits } = this.#s
    this.#listen()
    // A read of the chain stands within what the desk may ask its node.
    await this.#node.look()
    // What the chain holds for the account, as it was last read. The marks are of this moment.
    // What shows a client the position she holds does not wait on a count of reads that anybody can take.
    const lane = this.#lookLane(account)
    let facts = NOTHING_KEPT
    let loading = false
    if (lane !== null) {
      try {
        facts = await this.#accounts.get(account, caller, false, lane)
      } catch (error) {
        if (!(error instanceof TooBusyError)) throw error
        loading = true
      }
    }
    const {
      free,
      locked,
      pending,
      wallet,
      permitNonce,
      faucetClaimed,
      positions,
      locks,
      netDeposits,
      held,
    } = facts
    // The sides that stand over their budget, as the risk kernel shows them. None on an ordinary day, and none
    // to ask for of an account that holds no position: the kernel's count may need a read of the chain.
    const holds = positions.some((position) => position.size !== 0n)
    const over = holds ? ((await this.#kernel())?.over ?? []) : []
    const fxMark = engine.markOf(FX_SYMBOL).px
    const open: PositionView[] = []
    for (const [index, instrument] of INSTRUMENTS.entries()) {
      const position = positions[index]
      if (!position || position.size === 0n) continue
      const mark = engine.markOf(instrument.id).px
      const fx = instrument.kind === 'fx' ? mark : fxMark
      const size = position.size < 0n ? -position.size : position.size
      const isLong = position.size > 0n
      let unrealised: bigint | null = null
      if (mark !== null && fx !== null) {
        const gainPx = (isLong ? mark - position.entryPrice : position.entryPrice - mark) * size
        unrealised = gainPx >= 0n ? toUsdDown(gainPx, fx) : -toUsdUp(-gainPx, fx)
      }
      // The margin, in yen per unit at today's rate, is how far the price may go against the position.
      // Without a rate there is no such price: nothing here would read as a position with no margin at all.
      const reachPx = fx === null ? null : (position.margin * fx) / (size * 1_000_000n)
      // What the kernel's rule before the close would find lacking, by the terms the contract holds.
      const terms = await limits.terms(BigInt(instrument.id))
      const lacking = marginShortUsd(
        isLong ? 'long' : 'short',
        size,
        position.entryPrice,
        position.margin,
        marginTermsOf(terms),
      )
      open.push({
        symbolId: instrument.id,
        size: position.size,
        entryPrice: position.entryPrice,
        margin: position.margin,
        notional: position.notional,
        mark,
        unrealised,
        bankruptcyPrice:
          reachPx === null
            ? null
            : isLong
              ? position.entryPrice > reachPx
                ? position.entryPrice - reachPx
                : 0n
              : position.entryPrice + reachPx,
        marginShort: lacking.short,
        shortOf: lacking.of === null ? null : { band: lacking.of, limit: lacking.limitPx },
        topUp: topUpUsd(lacking, size, terms.fxFloor),
        budgetCut: budgetCutOf(over, instrument.id, isLong, account),
        closeRequest:
          position.closeRequestedAt === 0
            ? null
            : {
                atMs: position.closeRequestedAt * 1_000,
                withoutTheDeskFromMs:
                  (position.closeRequestedAt + 2 * this.#s.clock.daySeconds) * 1_000,
              },
        levels: levelsViewOf(this.#s.engine.levels.of(account, instrument.id), isLong),
      })
    }
    const taken = pending.amount > free ? free : pending.amount
    return {
      address: account,
      loading,
      free,
      locked,
      lockedForOrders: INSTRUMENTS.flatMap((instrument, index) => {
        const lock = locks[index]
        return lock && lock.lockHash !== zeroHash && lock.margin > 0n
          ? [{ symbolId: instrument.id, amount: lock.margin, releasedBy: BigInt(lock.deadline) }]
          : []
      }),
      available: free - taken,
      pendingWithdrawal: pending,
      ownDeposits: netDeposits,
      heldProfit:
        held.amount === 0n
          ? null
          : {
              amount: held.amount,
              sinceMs: Number(held.since) * 1_000,
              withoutTheDeskFromMs: (Number(held.since) + 2 * this.#s.clock.daySeconds) * 1_000,
              parts: held.parts.map((part) => ({
                amount: part.amount,
                sinceMs: Number(part.since) * 1_000,
                withoutTheDeskFromMs: (Number(part.since) + 2 * this.#s.clock.daySeconds) * 1_000,
              })),
            },
      wallet,
      permitNonce,
      faucetClaimed,
      positions: open,
      history: engine.history.of(account, 100),
      declaredAtMs: engine.declarations.at(account) ?? null,
    }
  }

  /**
   * How many orders that may open came from network addresses whose country is not known, since the open API
   * started: they are taken as from anywhere else, and counted. For the operator, and for tests.
   */
  fromNoKnownCountry(): number {
    return this.#notKnown.inAll
  }

  /**
   * What the open API takes from the network address a request came from: an order that opens a position is taken
   * from anywhere but the United States. It asks nobody.
   * @param where The country of that address, as the open API's server finds it.
   */
  here(where?: Country): HereView {
    return { opens: where !== 'US' }
  }

  /**
   * Takes the declaration of an account that its owner is not a U.S. person and not in the United States: the
   * account opens its first position after it. A key that signs for the account signs it as a personal message
   * (`declarationText`), the account's own or a session key of it that the desk knows, and the account has
   * deposited, so that what is written down grows with the depositors and no faster. It is written down before it
   * is answered, and it asks nothing of the node. One given again stands at the time of the first.
   * @param caller Who sends it, as the open API names its callers.
   * @param where The country of the network address it came from, as the open API's server finds it.
   * @throws {InvalidRequestError} for one from a network address in the United States, for an account that has not
   * deposited, and for one that no key of the account signed.
   */
  declare(input: unknown, caller?: string, where?: Country): DeclarationView {
    const body = fields(input)
    const account = address(body.account, 'account')
    const signature = hex(body.signature, 'signature')
    if (where === 'US') {
      throw new InvalidRequestError(
        'opening positions is not available in the United States, and no declaration is taken from there',
      )
    }
    const digest = declarationDigest(account, this.#s.deployment.chainId)
    const signer = signedBy(digest, signature)
    if (signer === null || !this.#depositorSigned(account, digest, signature)) {
      throw this.#keptRefusal(
        'a declaration is taken for an account that has deposited, signed by its own key or by a session key of it that the desk knows',
        caller,
      )
    }
    const declaredAtMs = this.#s.engine.declarations.note(
      account,
      signer,
      signature,
      this.#s.scheduler.now(),
    )
    return { account, declaredAtMs }
  }

  // ------------------------------------------------------------------ the desk

  /**
   * What reconciliation shows of itself. Null: it cannot be reached. A statement that it has
   * posted since the last look moves what the chain holds, so the pages read that again.
   */
  async #recon(): Promise<ReconLatest | null> {
    const latest = await this.#s.recon().catch(() => null)
    if (latest && latest.days !== this.#statements) {
      this.#statements = latest.days
      this.#pages.changed()
    }
    return latest
  }

  async status(): Promise<DeskStatus> {
    return this.#once('status', 5_000, async () => {
      const { limits, scheduler, clock, engine, relay } = this.#s
      this.#listen()
      // The kernel and reconciliation first: what they say may be that the chain has moved.
      const [kernel, recon] = await Promise.all([this.#kernel(), this.#recon(), this.#node.look()])
      return statusOf({
        // What is kept of the chain. A look at the status asks the node nothing while nothing has changed.
        chain: {
          terms: (symbolId) => limits.terms(symbolId),
          statement: async () => (await this.#pages.get()).statement,
          places: async () => (await this.#pages.get()).places,
          credit: async () => (await this.#pages.get()).credit,
        },
        scheduler,
        clock,
        kernel,
        engine,
        relayerAlive: relay.alive(),
        recon,
        gas: this.#s.gas(),
        baseFeeWei: this.#s.baseFee(),
        margins: this.#s.margins(),
        faucet: this.#faucetSources.busy(DEMO.faucetAddressesOfOneSourceADay, scheduler.now()),
        faucetHour: {
          ...this.faucetView(),
          ranOutAtMs: engine.faucetHour.view(this.#faucetLimits.anHour).ranOutAtMs,
        },
        node: this.#node.use,
        turnedAwayByDesk: engine.turnedAway.now().filter((one) => one.by === 'desk').length,
      })
    })
  }

  /** The risk page: the worst case now, the three budgets, each symbol's use of its budget, and the sources of each price. */
  async risk(): Promise<RiskView> {
    return this.#once('risk', 5_000, async () => {
      const { engine, limits, scheduler } = this.#s
      // The status first: what the kernel and reconciliation say there may be that the chain has moved.
      const [kernel, status] = await Promise.all([this.#kernel(), this.status()])
      const [pages, terms] = await Promise.all([
        this.#pages.get(),
        Promise.all(INSTRUMENTS.map((instrument) => limits.terms(BigInt(instrument.id)))),
      ])
      const { deskCapital: deskCapitalInVault, insuranceFund } = pages
      const counted = INSTRUMENTS.map((instrument): [bigint, bigint] => {
        const used = pages.budgetUsed.get(instrument.id)
        return [used?.long ?? 0n, used?.short ?? 0n]
      })
      const capital = kernel?.budgets?.capital ?? (await limits.capital())
      const figures = kernel?.budgets?.figures ?? null
      const shares = RISK_TIERS[RISK.tier]
      return {
        timeMs: scheduler.now(),
        worstCase: figures?.worstCase ?? null,
        capital,
        deskCapitalInVault,
        insuranceFund,
        profit: pages.credit,
        profitLeaving: pages.outflow,
        budgets: {
          singleSymbol: terms[0]?.budget ?? 0n,
          sameDirection: {
            budget: (capital * shares.disasterShareBps) / BPS,
            up: figures?.sameDirection.up ?? null,
            down: figures?.sameDirection.down ?? null,
          },
          disaster: {
            budget: (capital * shares.disasterShareBps) / BPS,
            used: figures?.disaster ?? null,
          },
        },
        symbols: INSTRUMENTS.map((instrument, index) => {
          const exposure = figures?.bySymbol.find((one) => one.symbolId === instrument.id)
          const mark = engine.markOf(instrument.id)
          return {
            symbolId: instrument.id,
            budget: terms[index]?.budget ?? 0n,
            // A long loses when the price falls, a short when it rises.
            usedLong: figures ? (exposure?.down.single ?? 0n) : null,
            usedShort: figures ? (exposure?.up.single ?? 0n) : null,
            countedLong: counted[index]?.[0] ?? 0n,
            countedShort: counted[index]?.[1] ?? 0n,
            places:
              instrument.kind === 'stock'
                ? {
                    long: pages.places.get(instrument.id)?.long ?? 0,
                    short: pages.places.get(instrument.id)?.short ?? 0,
                    most: Number(terms[index]?.sidePositions ?? 0n),
                  }
                : null,
            // A side that stands over only a budget that one key lowered, by what the kernel's own figures ask
            // of nobody, has nothing given up on it.
            over: (kernel?.over ?? [])
              .filter((one) => one.symbolId === instrument.id && one.giveUpBps > 0n)
              .map((one) => ({
                side: one.side,
                giveUpBps: one.giveUpBps,
                reducesAtMs: one.reducesAtMs,
                owing: one.cuts.filter((cut) => cut.units > 0n).length,
              })),
            mark: mark.px,
            adopted: mark.adopted,
            outliers: mark.outliers,
            silent: mark.silent,
          }
        }),
        providers: status.providers,
        hedges: status.hedges,
      }
    })
  }

  /** The page of the books: the last statement, how far the hedges cover the clients, and the breaks. */
  async recon(): Promise<ReconView> {
    return this.#once('recon', 5_000, async () => {
      const latest = await this.#recon()
      if (!latest) throw new Error('reconciliation cannot be reached')
      return {
        report: latest.report,
        txHash: latest.txHash,
        coverage: (latest.report?.symbols ?? []).map((line) => ({
          symbolId: Number(line.symbolId),
          coverageBps: line.clientNet === 0n ? null : (line.hedgeNet * BPS) / line.clientNet,
        })),
        breaks: latest.breaks,
        statements: latest.days,
        recent: latest.recent,
      }
    })
  }

  /**
   * Activity by simulated day. Bots and team wallets are shown apart and are in no client
   * number. The numbers are kept as fills come in, so a look costs the days it shows and
   * nothing more, however long the desk has run.
   */
  stats(): StatsView {
    const { engine, clock, labels } = this.#s
    this.#activity ??= engine.history.activity(
      (timeMs) => clockAt(Math.max(timeMs, clock.epochMs), clock).day,
      labels,
    )
    return {
      note: `Fills of orders that the chain has taken, by simulated day. Volume is notional in test collateral. Labelled bot accounts and team wallets are counted apart and are in no client number. A wallet is counted on each day it trades, and once in the total. The days are the latest ${STATS_DAYS} with a fill. The totals are over all days.`,
      ...this.#activity.view(STATS_DAYS),
    }
  }

  /**
   * The drills: every event of the simulated market that has begun, newest first. What is laid
   * out for a day to come is not shown, whoever asks.
   */
  async drills(): Promise<DrillsView> {
    return this.#once('drills', 5_000, async () => {
      const { clock, scheduler } = this.#s
      const now = Math.max(scheduler.now(), clock.epochMs)
      const { history } = this.#s.engine
      const begun = (await this.#s.drills()).flatMap(({ atMs, event }) => {
        // A timed event is in force for its stretch, an event of a day for that simulated day.
        const [fromMs, toMs] =
          'fromMs' in event
            ? [event.fromMs, event.toMs]
            : [dayStartMs(event.day, clock), dayStartMs(event.day + 1, clock)]
        // The source hands over what has begun. The open API holds the line a second time.
        if (fromMs > now) return []
        const symbolId = 'symbolId' in event ? event.symbolId : undefined
        return [{ atMs, event, took: history.between(fromMs, toMs, symbolId) }]
      })
      return { log: begun.reverse() }
    })
  }

  /**
   * The simulated price of a symbol in candles (`CandlesView`), from the part of the address after `/v1/candles/`:
   * the symbol's number and the interval, `3/5m`. It asks nothing of the node: the simulator works the candles out from
   * its price's path, and what it answered is kept for a second, so that however many ask, the simulator is asked at
   * most once a second for each symbol and interval.
   * @throws {InvalidRequestError} for a symbol the desk does not list, and for an interval other than 1m, 5m, 15m, 1h,
   * 4h, 8h and 1d.
   */
  candles(part: unknown): Promise<CandlesView> {
    const [symbolText, interval, ...rest] = (typeof part === 'string' ? part : '').split('/')
    const symbolId = /^\d{1,3}$/.test(symbolText ?? '') ? Number(symbolText) : Number.NaN
    if (
      rest.length > 0 ||
      !isCandleInterval(interval) ||
      !INSTRUMENTS.some((instrument) => instrument.id === symbolId)
    ) {
      return Promise.reject(
        new InvalidRequestError(
          'candles are asked as /v1/candles/<symbol>/<interval>, of a symbol the desk lists, in 1m, 5m, 15m, 1h, 4h, 8h or 1d',
        ),
      )
    }
    return this.#once(`candles:${String(symbolId)}:${interval}`, 1_000, () =>
      this.#s.candles(symbolId, interval),
    )
  }

  // ------------------------------------------------------------------ what the relayer sends for a client

  /**
   * Submits something a client signed, through the relayer, and waits for its block. What it
   * changes is the account's: the account is read again the next time it is asked for.
   *
   * Nobody is known to be behind such a request before the contracts have seen its signature, so what
   * it costs stands against the address it came from and against no account: a caller that is turned
   * away after its refusals is not tried, and neither is anything while the desk has asked its node as
   * much as it may. A trial that the contracts refuse is one of the caller's refusals, and so is a
   * transaction that they refuse in its block: the relayer has paid for that one.
   *
   * Once the node is asked, a request counts against the account that signed it and the network address it came
   * from, whatever comes of it: nothing of an allowance is given back when its trial is refused or nothing is sent,
   * and a refusal of its trial is a refusal of both. The minute after five refusals holds every kind of request,
   * what gets a client out included. A request the contracts take once is refused at no cost when its deadline has
   * passed or when the chain took it through the desk already, and its route refuses from what the desk keeps what
   * the contracts would refuse for the account's state.
   * @throws {TurnedAwayError} if it is not tried.
   * @throws {InvalidRequestError} for a request that has expired or that the chain took already.
   */
  async #relay(
    account: Address,
    request: SendRequest,
    by: {
      readonly caller: string | undefined
      /**
       * What the work is: what only reduces or protects a position, or what ends a client's business with the
       * desk: a request to close, a withdrawal of the whole free balance, or the payment of a withdrawal. Default:
       * `open`.
       */
      readonly kind?: WorkKind
      /**
       * The allowance of the account's that holds it, for work the account signed: its relayed top-ups, or what
       * gets it out, its requests to close and withdrawals.
       */
      readonly allowance?: 'topUp' | 'exit'
      /** What gets anybody out from one network address holds it: its requests to close, withdrawals and payments. */
      readonly ofAddress?: boolean
      /**
       * The account's own share and its turn hold it. Default: true. Not for the payment of a withdrawal, which
       * anybody may ask for, nor for a withdrawal of part of the free balance, which only the allowances hold.
       */
      readonly ownWork?: boolean
      /**
       * It is the signed way out of an account that holds something, or its margin top-up, which protects a position as
       * a way out does: the minute of the network address it came from does not hold it, that of its account does.
       */
      readonly wayOut?: boolean
      /**
       * Of what it may ask, the part that is the desk's answer to it, made later: once the request is sent, that part is
       * counted against the share of the account that signed it, as the account's work, and the rest as the request's.
       */
      readonly answer?: number
      /** Told once the transaction was handed to the node. */
      readonly onSent?: () => void
      /**
       * Refuses, by throwing, what the contracts would refuse for the account's state as the desk knows it: asked once
       * the no-cost limits have passed, and before any place of an allowance is taken. It may read the account.
       */
      readonly judge?: () => Promise<void>
      /** A request the contracts take once: its digest, and its deadline in seconds. */
      readonly once?: { readonly digest: Hex; readonly deadline: bigint }
      /**
       * Whether the chain shows the request used already, asked when its trial is refused for anything but that: a
       * copy of a request the account sent to the contracts itself is its sender's alone. One request more.
       */
      readonly copyOf?: () => Promise<boolean>
      /** The most it asks the node, if that is more than a transaction. */
      readonly most?: number
      /** It is not known to be the work of an account that has deposited: it comes out of the strangers' share. */
      readonly stranger: boolean
      /**
       * What is asked before anything is sent, once there is room for it: it throws to refuse, and says how
       * many requests it asked the node for otherwise.
       */
      readonly first?: () => Promise<number>
    },
  ): Promise<RelayResult> {
    if (by.once) this.#mustBeNew(by.once, by.caller)
    const most = by.most ?? NODE_COST.relay
    const kind = by.kind ?? 'open'
    const room = await this.#roomFor(by.caller, most, {
      kind,
      stranger: by.stranger,
      account,
      ownWork: by.ownWork !== false,
      ofAddress: by.ofAddress === true,
      wayOut: by.wayOut === true,
      ...(by.allowance === undefined ? {} : { allowance: by.allowance }),
      ...(by.judge === undefined ? {} : { judge: by.judge }),
    })
    // A refusal is the account's only for what it signed: not for what a stranger signed in its name, nor for the
    // payment of its withdrawal, which nobody signs and anybody may ask for.
    const signedByIt = !by.stranger && by.ownWork !== false
    let sent = false
    let copy = false
    let asked = 0
    try {
      asked = (await by.first?.()) ?? 0
      const transaction = await this.#s.relay.submit(request)
      sent = true
      by.onSent?.()
      const outcome = await transaction.wait()
      this.#accounts.changed(account)
      if (outcome.status === 'success' && by.once) {
        this.#sent.note(by.once.digest, by.once.deadline)
      }
      if (outcome.status !== 'success') {
        const why =
          'The contracts refused this in its block, after its trial: the relayer paid for it.'
        if (by.caller !== undefined) this.#refusals.note(`caller:${by.caller}`, why)
        if (signedByIt) this.#refusals.note(`trader:${account}`, why)
      }
      return { txHash: outcome.hash, status: outcome.status }
    } catch (error) {
      // A request that the contracts take once, refused in its trial as used, is a copy: anybody may send one from the
      // calldata of the transaction that carried it. Refused for anything else, the chain is asked whether it holds the
      // request used, as a deposit whose permit was used, or one sent at the second of its deadline, which the contract
      // calls expired before it calls it used. Whoever sends it again is told so at no cost. A copy is never its
      // signer's: where the chain cannot be asked, the refusal is its sender's alone.
      if (error instanceof WouldRevertError) {
        if (USED_ERRORS.has(error.refusal?.name ?? '')) copy = true
        else if (by.copyOf !== undefined && signedByIt) {
          asked += 1
          copy = await by.copyOf().catch(() => true)
        }
      }
      if (copy && by.once) this.#sent.note(by.once.digest, by.once.deadline)
      // A refusal of its trial is its sender's, and the account's that signed it as well. A copy is its sender's alone.
      this.#heldAgainst(by.caller, error, signedByIt && !copy ? account : undefined)
      throw error
    } finally {
      // Once the node was asked, the request counts against the account that signed it and the network address it
      // came from, whatever came of it: a trial that is refused is one request, after what was asked first, and
      // nothing of an allowance is given back. A copy counts against the network address it came from, and keeps its
      // place there, but nothing of the account's: counted against the account that signed it, copies would let
      // anybody use up a client's share and allowances, and have the client turned away.
      if (copy) room.giveBackOfAccount()
      const answer = sent && signedByIt ? (by.answer ?? 0) : 0
      room.done(sent ? most - answer : NODE_COST.relayRefused + asked, !copy)
      if (answer > 0) this.#node.countFor(account, answer)
    }
  }

  /**
   * Refuses, at no cost, a signed request whose deadline has passed or that the chain took through the desk
   * already: the contracts would refuse both. It is one of the caller's refusals.
   * @throws {InvalidRequestError} if it is either.
   */
  #mustBeNew(
    once: { readonly digest: Hex; readonly deadline: bigint },
    caller: string | undefined,
  ): void {
    const nowSeconds = BigInt(Math.floor(this.#s.scheduler.now() / 1_000))
    const why =
      nowSeconds > once.deadline
        ? 'the request has expired: sign a new one'
        : this.#sent.sent(once.digest)
          ? 'this request was taken already: a request is taken once, sign a new one'
          : null
    if (why !== null) throw this.#keptRefusal(why, caller)
  }

  /**
   * A request refused from what the desk keeps, at no cost, for a reason that its trial would have given. It is
   * one of the caller's refusals, as a trial that the contracts refuse is.
   */
  #keptRefusal(why: string, caller: string | undefined): InvalidRequestError {
    if (caller !== undefined) this.#refusals.note(`caller:${caller}`, sentence(why))
    return new InvalidRequestError(why)
  }

  /**
   * Refuses from what the desk keeps of the account, at no cost, a request to close in a symbol where the account
   * holds no position, and the taking back of one where none stands: the contracts would refuse both. And a request
   * to close where one stands already: the contract takes it and changes nothing, and the relayer would pay for
   * that. The account is read if what is kept of it is old or was changed by something the desk sent, and an
   * account the desk knows nothing of holds no position. A request sent to the contract directly is seen once the
   * account is read again. A read that cannot be had says nothing, and the trial judges the request.
   * @throws {InvalidRequestError} if what is kept refuses it.
   */
  async #mustFindThePosition(
    trader: Address,
    symbolId: bigint,
    close: boolean,
    caller: string | undefined,
  ): Promise<void> {
    const index = INSTRUMENTS.findIndex((one) => BigInt(one.id) === symbolId)
    if (index < 0) return
    let facts: AccountFacts
    try {
      facts = (await this.#readForItsOwnWork(trader))
        ? await this.#accounts.get(trader, caller, true)
        : NOTHING_KEPT
    } catch {
      return
    }
    const position = facts.positions[index]
    if (position === undefined || position.size === 0n) {
      throw this.#keptRefusal(
        'there is no position in this symbol, as the desk last read the account',
        caller,
      )
    }
    if (!close && position.closeRequestedAt === 0) {
      throw this.#keptRefusal(
        'no request to close stands for this position, as the desk last read the account',
        caller,
      )
    }
    if (close && position.closeRequestedAt !== 0) {
      throw this.#keptRefusal(
        'a request to close stands for this position already, as the desk last read the account: the desk answers it, and another would change nothing',
        caller,
      )
    }
  }

  /**
   * Refuses a registration of a session key for a wallet that has had no grant of the faucet and holds no
   * deposit. A key costs the relayer a transaction, and a wallet costs nothing to make: a wallet that
   * neither the faucet nor a deposit has touched holds nothing to trade with either. The question is a
   * read of the account, unless the desk keeps one.
   * @throws {InvalidRequestError} if the wallet has had no grant and holds no deposit.
   */
  async #mustHaveGrantOrDeposit(trader: Address, caller: string | undefined): Promise<void> {
    const facts = await this.#accounts.get(trader, caller, true)
    if (facts.faucetClaimed || facts.netDeposits > 0n || facts.free + facts.locked > 0n) return
    // A refusal of the caller's, as every refusal is: five in a minute begin its minute.
    throw this.#keptRefusal(
      "a session key is registered through the desk only for a wallet that has had the faucet's grant or holds a deposit: take the grant, or deposit, first",
      caller,
    )
  }

  /**
   * Refuses what the trader's own signature authorises, for a trader that has code at the latest block.
   *
   * The contracts ask such a trader itself whether it signed, by ERC-1271, and a contract can answer by
   * the block: yes at the latest block, where the relayer tries the transaction, and no in the next,
   * where it lands. The relayer would pay for a transaction that reverts, as often as anybody sends
   * one. No number of trials at earlier blocks says what such a contract answers in a later one, so the
   * relayer sends none: a trader that is a contract, or an account that has given its address code,
   * registers its session key on the settlement contract itself, with gas of its own, signs with the key
   * what a key may sign, and sends the rest to the contracts itself. A session key's signature is an
   * ordinary key's, which the contracts take whatever the trader answers, and is sent as for anybody. The
   * question is one request to the node, and a refusal is one of the caller's.
   * @param instead What such a trader does instead, as the sentence the refusal ends with.
   * @returns The requests it asked the node for.
   * @throws {InvalidRequestError} if the trader has code.
   */
  async #mustHaveNoCode(
    trader: Address,
    caller: string | undefined,
    instead: string,
    who: 'trader' | 'key' = 'trader',
  ): Promise<number> {
    const { reader, scheduler } = this.#s
    const code = await scheduler.track(reader.client.getCode({ address: trader }))
    if (code === undefined || code === '0x') return NODE_COST.code
    const why = `the ${who} is a contract, or an account with code, which answers for itself whether it signed: the relayer sends nothing that its own signature authorises. ${instead}`
    if (caller !== undefined) this.#refusals.note(`caller:${caller}`, sentence(why))
    throw new InvalidRequestError(why)
  }

  /**
   * Whether the trader's own signature is what the contracts check for a request: it is not the signature of
   * a session key that the desk knows for the trader. A signature that no key's can be read of is a smart
   * account's own, and so the trader's.
   */
  #byTheTrader(trader: Address, digest: Hex, signature: Hex): boolean {
    const signer = signedBy(digest, signature)
    if (signer === null) return true
    return signer.toLowerCase() === trader.toLowerCase() || !this.#s.engine.signsFor(trader, signer)
  }

  /**
   * Room in what the desk may ask its node for something a caller asks the relayer to send. The account it
   * names has its share hold it, or its turn if it gets the account out.
   * @throws {TurnedAwayError} if the account or the caller is turned away, an allowance is used up, or there is
   * no room.
   */
  async #roomFor(
    caller: string | undefined,
    most: number,
    by: {
      readonly kind: WorkKind
      readonly stranger: boolean
      /** The account it names. */
      readonly account?: string
      /** The account's allowance that holds it, if one does. */
      readonly allowance?: 'topUp' | 'exit'
      /** The allowance of what gets anybody out from the caller's network address holds it. */
      readonly ofAddress?: boolean
      /** The account's own share and its turn hold it. Default: true. */
      readonly ownWork?: boolean
      /** What the contracts would refuse for the account's state, asked after the no-cost limits. */
      readonly judge?: () => Promise<void>
      /**
       * The signed way out of an account that holds something, or its margin top-up: its address's minute does not
       * hold it.
       */
      readonly wayOut?: boolean
    },
  ): Promise<{
    readonly done: (cost: number, ofTrader?: boolean) => void
    readonly giveBack: () => void
    /** Gives back the place of the account's own allowance alone: for a copy, which is its sender's. */
    readonly giveBackOfAccount: () => void
  }> {
    const { kind, stranger } = by
    // The minute after five refusals holds every kind of work, what gets out included: of the network address it
    // came from, and of the account when the work is the account's own.
    const ownAccount = !stranger && by.ownWork !== false ? by.account : undefined
    const away =
      this.#barredBy(by.account, caller, kind, !stranger) ??
      this.#awayFor(ownAccount, by.wayOut === true ? undefined : caller)
    if (away) throw new TurnedAwayError(away)
    // An allowance that has no place left refuses before anything is read: what is left of the limits costs nothing.
    const full = this.#allowanceFullFor(caller, { ...by, stranger })
    if (full) throw new TurnedAwayError(full)
    // A network address that is turned away has fewer of what gets anybody out than one that is not.
    const awayAddress = by.ofAddress === true && this.#callerAway(caller)
    const ofAddress =
      by.ofAddress === true && caller !== undefined
        ? awayAddress
          ? this.#exitsOfAwayAddress
          : this.#exitsOfAddress
        : undefined
    const addressFull = (most: number, nextAtMs: number): string =>
      allowanceFull(awayAddress ? 'awayAddress' : 'address', most, nextAtMs)
    // Then what the account's state, as the desk knows it, says the contracts would refuse.
    await by.judge?.()
    // The place of an allowance is taken before anything is awaited, so that requests sent at once do not all find
    // room in it. Only the account's own signed work is held by its allowances and its share: what a stranger sends
    // in its name takes nothing of either, and comes out of the strangers' share. What gets anybody out is held by
    // the allowance of the network address it came from as well, whatever account it names.
    const taken: AllowanceTaken[] = []
    const ofAccount: AllowanceTaken[] = []
    const giveBack = (): void => {
      for (const one of taken) if (one.ok) one.giveBack()
    }
    if (by.allowance !== undefined && by.account !== undefined && !stranger) {
      const allowance = by.allowance === 'topUp' ? this.#topUps : this.#exits
      const place = allowance.take(by.account)
      if (!place.ok) {
        throw new TurnedAwayError(allowanceFull(by.allowance, allowance.most, place.nextAtMs))
      }
      taken.push(place)
      ofAccount.push(place)
    }
    if (ofAddress !== undefined && caller !== undefined) {
      const place = ofAddress.take(callerKey(caller))
      if (!place.ok) {
        giveBack()
        throw new TurnedAwayError(addressFull(ofAddress.most, place.nextAtMs))
      }
      taken.push(place)
    }
    await this.#node.look()
    const room = this.#node.room(most, {
      trader: stranger || by.ownWork === false ? undefined : by.account,
      caller,
      kind,
      stranger,
      turnedAway: this.#callerAway(caller),
    })
    if (!room.ok) {
      giveBack()
      throw new TurnedAwayError(room.detail)
    }
    return {
      done: room.done,
      giveBack,
      giveBackOfAccount: () => {
        for (const one of ofAccount) if (one.ok) one.giveBack()
      },
    }
  }

  /**
   * Why an allowance that holds a request has no place left for it, or null. It takes nothing, and is looked at before
   * anything is read, so that what the limits refuse costs nothing: the account's top-ups or its ten of what gets it
   * out, and what gets anybody out from the network address, four, or one from an address that is turned away.
   */
  #allowanceFullFor(
    caller: string | undefined,
    by: {
      readonly allowance?: 'topUp' | 'exit'
      readonly account?: string
      readonly ofAddress?: boolean
      readonly stranger: boolean
    },
  ): string | null {
    if (by.allowance !== undefined && by.account !== undefined && !by.stranger) {
      const allowance = by.allowance === 'topUp' ? this.#topUps : this.#exits
      const nextAtMs = allowance.nextAt(by.account)
      if (nextAtMs !== null) return allowanceFull(by.allowance, allowance.most, nextAtMs)
    }
    if (by.ofAddress === true && caller !== undefined) {
      const away = this.#callerAway(caller)
      const ofAddress = away ? this.#exitsOfAwayAddress : this.#exitsOfAddress
      const nextAtMs = ofAddress.nextAt(callerKey(caller))
      if (nextAtMs !== null) {
        return allowanceFull(away ? 'awayAddress' : 'address', ofAddress.most, nextAtMs)
      }
    }
    return null
  }

  /**
   * A request that its trial refused is one of its caller's refusals, and one of the account's that signed it, when
   * an account's own key signed it.
   */
  #heldAgainst(caller: string | undefined, error: unknown, account?: string): void {
    if (!(error instanceof WouldRevertError)) return
    const why = `The contracts would refuse this: ${error.refusal?.name ?? 'unknown'}.`
    if (caller !== undefined) this.#refusals.note(`caller:${caller}`, why)
    if (account !== undefined) this.#refusals.note(`trader:${account}`, why)
  }

  /**
   * The faucet: what it gives an address, the most grants it gives in any hour to everybody together,
   * how many the last hour gave, and when the next can be taken if none is left. It asks nobody.
   */
  faucetView(): FaucetView {
    const { anHour, ofOneSource } = this.#faucetLimits
    const { lastHour, nextAtMs } = this.#s.engine.faucetHour.view(anHour)
    return {
      amount: DEMO.faucetUsdPerAddress * USD_UNITS,
      perHour: anHour,
      perNetworkAddress: ofOneSource,
      lastHour,
      left: Math.max(0, anHour - lastHour),
      nextAtMs,
    }
  }

  /**
   * Has the relayer send the faucet's grant of test collateral to an address, once for an address,
   * and so many in any hour to everybody together.
   * @param source Where the request came from, as the open API names its callers.
   * @throws {TurnedAwayError} if the hour has given all it may, or the caller is turned away.
   */
  async faucet(input: unknown, source = THIS_PROCESS): Promise<RelayResult> {
    const body = fields(input)
    const to = address(body.address, 'address')
    // By the key of its network address: the addresses of one IPv6 /64 are one source.
    const caller = source === THIS_PROCESS ? undefined : callerKey(source)
    // The desk's own labelled bots take their grant outside the hour's count: their addresses are fixed.
    const counted = !this.#s.labels.bots.has(to.toLowerCase())
    const { faucetHour } = this.#s.engine
    const limits = this.#faucetLimits
    // A wallet that the desk knows had its grant, and one that the faucet was asked for a moment ago, are refused at no
    // cost and take no place of the hour: the relayer would refuse both, and a few network addresses that asked for
    // them again and again took every grant of an hour.
    const wallet = to.toLowerCase()
    if (this.#funded.has(wallet) || this.#hadTheirGrant.has(wallet)) {
      throw this.#keptRefusal(HAD_ITS_GRANT, caller)
    }
    const askedAt = this.#faucetAskedAt.get(wallet)
    if (askedAt !== undefined && this.#s.scheduler.now() - askedAt < FAUCET_ASKED_A_MOMENT_AGO_MS) {
      throw this.#keptRefusal('the faucet was asked for this address a moment ago', caller)
    }
    // An ask on its way holds its wallet from before anything is awaited, so that asks for one wallet sent at once do
    // not all take a place of the hour. One refused before it is sent holds nothing.
    const markedAt = this.#s.scheduler.now()
    keepLastAt(this.#faucetAskedAt, wallet, markedAt)
    const unmark = (): void => {
      if (this.#faucetAskedAt.get(wallet) === markedAt) this.#faucetAskedAt.delete(wallet)
    }
    // An hour that has given its grants, to everybody or to this network address, refuses before anything
    // is asked of anybody.
    const full = counted ? faucetHour.refusal(limits, caller) : null
    if (full) {
      unmark()
      throw new TurnedAwayError(faucetRefusal(full, limits))
    }
    // The faucet is for an address that has not deposited, and its own hour bounds it: so many grants an hour to
    // everybody, and one to one network address. Its grant is counted against the network address it came from, and
    // not in the share that strangers' work has together, which anybody's failing requests can fill: a newcomer is not
    // kept from the faucet by them.
    const room = await this.#roomFor(caller, NODE_COST.faucet, {
      kind: 'open',
      stranger: false,
      ownWork: false,
      account: to,
    }).catch((error: unknown) => {
      unmark()
      throw error
    })
    // Taken, and written down, before the grant is sent. Another request may have had the last one meanwhile.
    const taken = counted ? faucetHour.take(limits, caller) : null
    if (taken && !taken.ok) {
      room.done(0)
      unmark()
      throw new TurnedAwayError(faucetRefusal(taken, limits))
    }
    let outcome: Awaited<ReturnType<Awaited<ReturnType<RelayApi['faucet']>>['wait']>>
    let sent = false
    // Whatever the relayer makes of it, the grant this sends or the one it finds the account to have had: the account
    // is one the faucet paid, and is known through a restart from here on.
    this.#remember(to)
    try {
      const transaction = await this.#s.relay.faucet(to)
      sent = true
      outcome = await transaction.wait()
    } catch (error) {
      // A grant that was refused, or never sent, keeps its place of the hour, as every request that had the desk ask
      // its node counts whatever came of it. An address that has had its grant is found out with a read of the chain.
      if (caller !== undefined && error instanceof InvalidRequestError) {
        this.#refusals.note(`caller:${caller}`, sentence(error.message))
      }
      if (error instanceof InvalidRequestError && error.message.startsWith(HAD_ITS_GRANT)) {
        keepLast(this.#hadTheirGrant, wallet, MOST_DEPOSITORS)
      }
      this.#heldAgainst(caller, error)
      throw error
    } finally {
      room.done(sent ? NODE_COST.faucet : NODE_COST.relayRefused)
      // Whatever became of it, the account may hold a grant: one that this request paid, or one of before
      // that the desk knows nothing of, as after a restart. It is read when it is next looked at.
      this.#accounts.changed(to)
    }
    // A grant that the chain did not take keeps its place of the hour as well.
    if (outcome.status === 'success') {
      keepLast(this.#funded, to.toLowerCase(), MOST_DEPOSITORS)
      const { scheduler, logger } = this.#s
      const addresses = this.#faucetSources.note(caller ?? source, to, scheduler.now())
      // Said once when the source passes the mark, and then at every further fifty: the status carries no
      // source, and this line is where the operator finds it.
      const most = DEMO.faucetAddressesOfOneSourceADay
      if (addresses > most && (addresses - most - 1) % most === 0) {
        logger.warn('one source takes the faucet for many addresses', {
          source: caller ?? source,
          addresses,
        })
      }
    }
    return { txHash: outcome.hash, status: outcome.status }
  }

  /**
   * A deposit with a permit the wallet signed: the client pays no gas.
   * @param caller Who sends it, as the open API names its callers. Left out by the desk's own code.
   */
  async deposit(input: unknown, caller?: string): Promise<RelayResult> {
    const body = fields(input)
    const owner = address(body.owner, 'owner')
    const amount = natural(body.amount, 'amount')
    const deadline = natural(body.deadline, 'deadline')
    const signature = keySignature(body.signature, 'signature')
    // What costs nothing is asked first: a deposit of nothing, a copy of one the desk relayed, which is in the
    // calldata of its transaction for anybody to send again, a turn-away, and the minute after five refusals of the
    // address.
    if (amount === 0n) throw this.#keptRefusal('a deposit of nothing: the vault refuses it', caller)
    const once = { digest: depositDigest(owner, amount, deadline, signature), deadline }
    this.#mustBeNew(once, caller)
    const cooled = this.#barredBy(owner, caller, 'open', false) ?? this.#awayFor(undefined, caller)
    if (cooled) throw new TurnedAwayError(cooled)
    // Then what the wallet holds, as the desk knows it now: refused at no cost if it holds less than the deposit names,
    // which the token would refuse.
    const wallet = await this.#walletFor(owner, caller)
    if (amount > wallet.wallet) {
      throw this.#keptRefusal(
        `the wallet holds less than that, ${collateralText(wallet.wallet)} as the desk last read it, so the token would refuse the deposit`,
        caller,
      )
    }
    // The deposit is its owner's own work if the wallet signed the permit for the number the chain holds now, and the
    // owner's work is a depositor's, or the faucet paid it through the desk, or the deposit takes what it holds there to
    // the least margin. Whatever else is a stranger's, a permit used already among it.
    const permit = {
      owner,
      spender: this.#s.deployment.contracts.vault,
      value: amount,
      nonce: wallet.permitNonce,
      deadline,
    }
    const signed =
      signedBy(hashPermit(this.#s.domains.collateral, permit), signature)?.toLowerCase() ===
      owner.toLowerCase()
    const own =
      signed &&
      (this.#hasDeposited(owner) ||
        this.#funded.has(owner.toLowerCase()) ||
        wallet.atTheDesk + amount >= DEPOSITED_AT_LEAST)
    const result = await this.#relay(
      owner,
      this.#s.calls.depositWithPermit(owner, amount, deadline, signature),
      {
        caller,
        stranger: !own,
        once,
        // Refused in its trial, a deposit is a copy if the chain's number for the wallet's permits has moved past the
        // one it was signed for: the permit was used, by this deposit sent before or by another.
        copyOf: async () => (await this.#s.reader.once().permitNonce(owner)) > wallet.permitNonce,
      },
    )
    if (result.status === 'success') {
      this.#walletsRead.delete(owner.toLowerCase())
      // A deposit that takes what the account holds at the desk to the least margin makes it a depositor's before its
      // next read, and any deposit makes it one that holds something.
      if (wallet.atTheDesk + amount >= DEPOSITED_AT_LEAST) this.#addDepositor(owner)
      else keepLast(this.#holders, owner.toLowerCase(), MOST_DEPOSITORS)
    }
    return result
  }

  /**
   * What a wallet holds as the desk knows it now, what its permits are numbered at, and what its account holds at the
   * desk. A wallet the desk knows an account of is read as its account is, when something changed it; one it knows
   * nothing else of is read once, its balance and its permits' number in one request against the share of strangers'
   * work and the network address it came from, and kept for ten minutes.
   * @throws {TurnedAwayError} if no read is to be had.
   */
  async #walletFor(
    owner: Address,
    caller: string | undefined,
  ): Promise<{
    readonly wallet: bigint
    readonly permitNonce: bigint
    readonly atTheDesk: bigint
  }> {
    if (this.#knows(owner)) {
      const facts = await this.#accounts
        .get(owner, caller, true)
        .catch(async (error: unknown) => {
          const kept = await this.#accounts.peek(owner)?.catch(() => undefined)
          if (kept === undefined) throw error
          return kept
        })
        .catch((error: unknown) => {
          throw error instanceof TooBusyError ? new TurnedAwayError(error.message) : error
        })
      return {
        wallet: facts.wallet,
        permitNonce: facts.permitNonce,
        atTheDesk: facts.free + facts.locked,
      }
    }
    const key = owner.toLowerCase()
    const nowMs = this.#s.scheduler.now()
    const kept = this.#walletsRead.get(key)
    if (kept !== undefined && nowMs - kept.atMs < WALLET_READ_KEPT_MS) {
      return { wallet: kept.wallet, permitNonce: kept.permitNonce, atTheDesk: 0n }
    }
    await this.#node.look()
    const room = this.#node.room(NODE_COST.account, {
      caller,
      kind: 'open',
      stranger: true,
      turnedAway: this.#callerAway(caller),
    })
    if (!room.ok) throw new TurnedAwayError(room.detail)
    try {
      const chain = this.#s.reader.once()
      const [wallet, permitNonce] = await Promise.all([
        chain.balanceOf(owner),
        chain.permitNonce(owner),
      ])
      this.#walletsRead.delete(key)
      this.#walletsRead.set(key, { wallet, permitNonce, atMs: nowMs })
      if (this.#walletsRead.size > MOST_RELAYED_KEPT) {
        const oldest = this.#walletsRead.keys().next().value
        if (oldest !== undefined) this.#walletsRead.delete(oldest)
      }
      return { wallet, permitNonce, atTheDesk: 0n }
    } finally {
      room.done(NODE_COST.account)
    }
  }

  /**
   * Registers a session key, with the wallet's signature over it.
   * @param caller Who sends it, as the open API names its callers. Left out by the desk's own code.
   */
  async session(input: unknown, caller?: string): Promise<RelayResult> {
    const body = fields(input)
    const given = fields(body.session)
    const trader = address(given.trader, 'session.trader')
    const session = {
      trader,
      key: address(given.key, 'session.key'),
      validUntil: natural(given.validUntil, 'session.validUntil'),
      maxNotionalPerOrder: natural(given.maxNotionalPerOrder, 'session.maxNotionalPerOrder'),
    }
    const signature = hex(body.signature, 'signature')
    const { engine, labels } = this.#s
    // What the contract refuses whatever the account holds is refused at no cost: the zero address as a key, and a key
    // whose time is over before it is registered.
    if (BigInt(session.key) === 0n) {
      throw this.#keptRefusal('the zero address is no session key: the contract refuses it', caller)
    }
    if (session.validUntil <= BigInt(Math.floor(this.#s.scheduler.now() / 1_000))) {
      throw this.#keptRefusal(
        "the session key's time is over before it would be registered: the contract refuses it",
        caller,
      )
    }
    // The contract registers a key once. One the desk knows already, live or retired, is refused at no cost and
    // against whoever sent it, before it takes anything of the hour: anybody may send a signed registration again.
    if (engine.sessionOf(trader, session.key) !== 'unknown') {
      throw this.#keptRefusal(
        'this session key was registered already: the contract registers a key once, so sign one for a new key',
        caller,
      )
    }
    // The desk's own labelled bots register their keys outside the hour's count.
    const counted = !labels.bots.has(trader.toLowerCase())
    // By the key of its network address: the addresses of one IPv6 /64 are one source.
    const from = caller === undefined ? undefined : callerKey(caller)
    const limits = this.#sessionLimits
    // A network address that has had its keys of the hour is refused before anything is asked of anybody.
    const full = counted ? engine.sessionHour.refusal(limits, from) : null
    if (full) throw new TurnedAwayError(sessionRefusal(full, limits))
    const result = await this.#relay(trader, this.#s.calls.registerSession(session, signature), {
      caller,
      stranger: !this.#depositorSigned(
        trader,
        hashSession(this.#s.domains.settlement, session),
        signature,
        true,
      ),
      // The trader's code is asked first: one request more than another relayed request.
      most: NODE_COST.session,
      // Refused in its trial, the chain is asked whether the key was registered before: a copy of a registration the
      // account sent to the contract itself is its sender's alone.
      copyOf: () => this.#s.reader.once().sessionKeyUsed(trader, session.key),
      first: async () => {
        if (counted) {
          // Counted from here, where it can cost a read: a key for a wallet the desk refuses counts too.
          const taken = engine.sessionHour.take(limits, from)
          if (!taken.ok) throw new TurnedAwayError(sessionRefusal(taken, limits))
          await this.#mustHaveGrantOrDeposit(trader, caller)
        }
        return this.#mustHaveNoCode(trader, caller, SESSION_BY_CODE)
      },
    })
    // The contract took it, so the trader's wallet signed it: the engine takes this key's orders from now on.
    if (result.status === 'success') {
      this.#s.engine.noteSession(trader, session.key, session.validUntil)
    }
    return result
  }

  /**
   * Retires a session key, with a signature of the wallet or of the key itself. It protects the
   * account, and is taken as what reduces is: held by the account's share, and stopped by a turn-away of
   * the account. The code of whoever signed it is asked first. A retirement has no number and no deadline,
   * and the contract takes one of a key that is retired already, so what the desk knows decides: a key it
   * does not know as a live key of the account, retired already or never registered, is refused at no cost,
   * as a refusal of whoever sent it.
   * @param caller Who sends it, as the open API names its callers. Left out by the desk's own code.
   */
  async revokeSession(input: unknown, caller?: string): Promise<RelayResult> {
    const body = fields(input)
    const given = fields(body.revocation)
    const trader = address(given.trader, 'revocation.trader')
    const key = address(given.key, 'revocation.key')
    const signature = hex(body.signature, 'signature')
    // Anybody may send a retirement again: it is in the calldata of the transaction that carried it.
    const state = this.#s.engine.sessionOf(trader, key)
    if (state !== 'live') {
      throw this.#keptRefusal(
        state === 'retired'
          ? 'this session key was retired already: a retirement is taken once'
          : 'the desk knows no session key of this account by that address: one registered on the settlement contract directly shows once the engine reads the chain, within ten minutes, and the wallet can retire it there as it registered it',
        caller,
      )
    }
    // Signed by the wallet or by the key itself.
    const signer = signedBy(
      hashSessionRevoke(this.#s.domains.settlement, { trader, key }),
      signature,
    )
    const known =
      signer !== null &&
      [trader, key].some((one) => one.toLowerCase() === signer.toLowerCase()) &&
      this.#hasDeposited(trader)
    // The contracts take the trader's signature or the key's, and ask either of them by ERC-1271 if it has code: a
    // contract can answer by the block. So the code of whoever signed is asked first: the key's for the key's own
    // signature, the trader's for anything else, and both for a signature that no key's can be read of, which may be
    // either's.
    const ofKey = signer !== null && signer.toLowerCase() === key.toLowerCase()
    const asked: readonly (readonly [Address, 'trader' | 'key'])[] =
      signer === null
        ? [
            [trader, 'trader'],
            [key, 'key'],
          ]
        : ofKey
          ? [[key, 'key']]
          : [[trader, 'trader']]
    const result = await this.#relay(
      trader,
      this.#s.calls.revokeSessionFor({ trader, key }, signature),
      {
        caller,
        kind: 'reduce',
        stranger: !known,
        most: NODE_COST.relay + NODE_COST.code * asked.length,
        first: async () => {
          let requests = 0
          for (const [one, who] of asked) {
            const instead = who === 'key' ? REVOCATION_BY_A_KEY_WITH_CODE : REVOCATION_BY_CODE
            requests += await this.#mustHaveNoCode(one, caller, instead, who)
          }
          return requests
        },
      },
    )
    if (result.status === 'success') this.#s.engine.forgetSession(trader, key)
    return result
  }

  /**
   * Moves free collateral into the margin of a position. It protects the position, and is taken as what
   * reduces is: held by the account's share, stopped by a turn-away of the account. The desk relays a top-up
   * of at least the least size, and so many of an account in the minutes its node's budget is held over;
   * past them, and below that size, the account sends it to the settlement contract itself. The contract takes
   * a top-up once: one that the chain took through the desk, or one past its deadline, is refused at no cost.
   * @param caller Who sends it, as the open API names its callers. Left out by the desk's own code.
   */
  async addMargin(input: unknown, caller?: string): Promise<RelayResult> {
    const body = fields(input)
    const given = fields(body.request)
    const trader = address(given.trader, 'request.trader')
    const request = {
      trader,
      symbolId: natural(given.symbolId, 'request.symbolId'),
      amount: natural(given.amount, 'request.amount'),
      nonce: natural(given.nonce, 'request.nonce'),
      deadline: natural(given.deadline, 'request.deadline'),
    }
    const signature = hex(body.signature, 'signature')
    const digest = hashMarginAdd(this.#s.domains.settlement, request)
    // A top-up too small to protect anything costs the relayer as much as one that does: refused at no cost.
    if (request.amount < LEAST_TOP_UP) {
      throw this.#keptRefusal(
        `a margin top-up through the desk is at least ${String(STARTING_VALUES.leastMarginTopUpUsd)}.00 of the test collateral: add more, or send it to the settlement contract yourself`,
        caller,
      )
    }
    // What the contract would refuse for the account's state, as the desk knows it now, is refused at no cost: more
    // than the account holds free, and a top-up of a position it does not hold. A read that something changed since
    // may be out of date, and is not gone by: the contract judges then.
    const judge = async (): Promise<void> => {
      const facts = await this.#currentFactsFor(trader)
      if (facts === undefined) return
      if (request.amount > facts.free) {
        throw this.#keptRefusal(
          `the account holds less than that free, ${collateralText(facts.free)} as the desk last read the account, so the contract would refuse the top-up`,
          caller,
        )
      }
      const index = INSTRUMENTS.findIndex((one) => BigInt(one.id) === request.symbolId)
      if (index >= 0 && (facts.positions[index]?.size ?? 0n) === 0n) {
        throw this.#keptRefusal(
          'there is no position in this symbol, as the desk last read the account, so the contract would refuse the top-up',
          caller,
        )
      }
    }
    // Signed by a session key the desk knows, it is an ordinary key's signature. Else the trader's code is asked.
    const byTheTrader = this.#byTheTrader(trader, digest, signature)
    const stranger = !this.#depositorSigned(trader, digest, signature)
    return this.#relay(trader, this.#s.calls.addMarginFor(request, signature), {
      caller,
      kind: 'reduce',
      allowance: 'topUp',
      judge,
      copyOf: () => this.#s.reader.once().settlementRequestUsed(digest),
      // The contract takes a top-up once: sent again, or after its deadline, it is refused at no cost.
      once: { digest, deadline: request.deadline },
      stranger,
      // A top-up that the account signed protects its position as a way out does: the minute of the network address it
      // came from does not hold it, that of its account does. Somebody with no account behind a shared address held
      // every top-up behind it with refusals at no cost (the review's ninth pass).
      wayOut: !stranger,
      ...(byTheTrader
        ? {
            most: NODE_COST.relay + NODE_COST.code,
            first: () => this.#mustHaveNoCode(trader, caller, SIGNED_BY_CODE),
          }
        : {}),
    })
  }

  /**
   * Asks the desk to close a position, or takes the request back. The desk answers a request with a fill
   * of its own, in every state of the symbol but a pause. A request ends the account's business in that
   * symbol: it is taken from an account or an address that is turned away, and with the budget full, in turns
   * across accounts and network addresses, held by the allowances of what gets the account out and what gets
   * anybody out from the address, and by the minute after five refusals as everything is. Taking one back
   * keeps the position: it is held as what protects a position is, by the account's share, and a turn-away
   * of the account stops it. A request sent again, one that has expired, one in a symbol where the account
   * holds no position, one where a request stands already, which would change nothing, and the taking back
   * of one where none stands are refused at no cost.
   * @param held For a request the desk holds for a position's take profit or stop loss: whether the desk still holds
   * it, asked in the position's turn, after any order of the position before it is done. A fill that opened or added to
   * the position meanwhile took it away, and then nothing is sent.
   */
  async requestClose(input: unknown, caller?: string, held?: () => boolean): Promise<RelayResult> {
    const body = fields(input)
    const given = fields(body.request)
    const trader = address(given.trader, 'request.trader')
    const symbolId = natural(given.symbolId, 'request.symbolId')
    const close = bool(given.close, 'request.close')
    const request = {
      trader,
      symbolId,
      close,
      nonce: natural(given.nonce, 'request.nonce'),
      deadline: natural(given.deadline, 'request.deadline'),
    }
    const signature = hex(body.signature, 'signature')
    const call = this.#s.calls.requestCloseFor(request, signature)
    const digest = hashCloseRequest(this.#s.domains.settlement, request)
    // What gets a client out who holds anything at the desk is its own; taking a request back protects a position.
    const stranger = close
      ? !this.#holderSigned(trader, digest, signature)
      : !this.#depositorSigned(trader, digest, signature)
    const once = { digest, deadline: request.deadline }
    // Signed by a session key the desk knows, it is an ordinary key's signature. Else the trader's code is asked.
    const code = this.#byTheTrader(trader, digest, signature)
      ? {
          first: () => this.#mustHaveNoCode(trader, caller, SIGNED_BY_CODE),
          withCode: NODE_COST.code,
        }
      : { withCode: 0 }
    // In the position's own turn: a request that is taken back while the desk is answering it waits until
    // the answer is in a block, and then finds nothing to take back.
    // A request to close costs its own transaction and the desk's answer to it, and ends the account's business in
    // the symbol: of an account that holds anything at the desk it is taken up to the whole budget, in turns across
    // accounts and network addresses in the part kept for getting out, and from an address that is turned away, within
    // the account's allowance of what gets it out and the half of the network address it came from, and held by the
    // account's minute after five refusals. What gets anybody out from the address holds it only where the address is
    // turned away: four withdrawals of another account behind a shared address held everybody's requests to close
    // there for ten minutes. A stranger's request to close is held by that as well, and by the address's minute.
    // Taking one back is the client's own word about a position it keeps: what protects a position, held by the
    // account's share.
    const asked = code.first ? { first: code.first } : {}
    // Refused in its trial for anything but its use, the chain is asked whether it holds the request used: a copy.
    const copyOf = (): Promise<boolean> => this.#s.reader.once().settlementRequestUsed(digest)
    const by = close
      ? {
          caller,
          kind: 'exit' as const,
          allowance: 'exit' as const,
          ofAddress: stranger || this.#callerAway(caller),
          most: NODE_COST.closeRequest + code.withCode,
          // The desk's answer comes later, at the risk kernel's pace: it is counted against the account's share.
          answer: NODE_COST.closeAnswer,
          stranger,
          wayOut: !stranger,
          once,
          copyOf,
          ...asked,
        }
      : {
          caller,
          kind: 'reduce' as const,
          most: NODE_COST.relay + code.withCode,
          stranger,
          once,
          copyOf,
          ...asked,
        }
    return this.#s.engine.inTurnOf(trader, symbolId, async () => {
      // A level's request first waits for every fill of the position on its way to be written down: the turn of an
      // order ends when its fill is handed in, and a fill that opened or added to the position takes the levels away
      // only once its receipt is read. Until then the old request would close the new position.
      if (held !== undefined) await this.#s.engine.settledOf(trader, symbolId)
      if (held !== undefined && !held()) {
        throw new InvalidRequestError(
          'the position’s levels were taken away meanwhile: a fill opened or added to it, or its owner took them back',
        )
      }
      // What costs nothing is asked first: a replay, a turn-away and the minute after five refusals, then the position
      // as the desk keeps it.
      this.#mustBeNew(once, caller)
      // A request to close of an account that holds something is its way out: the minute of its own account holds it,
      // and that of the network address it came from does not.
      const away =
        this.#barredBy(trader, caller, by.kind, !stranger) ??
        this.#awayFor(stranger ? undefined : trader, close && !stranger ? undefined : caller) ??
        this.#allowanceFullFor(caller, { ...by, account: trader })
      if (away) throw new TurnedAwayError(away)
      // A second request to close in one symbol, within the time that counts, of a position the account opened within
      // it waits: the desk's answer is a hedge and a fill, and opening and asking to close again and again would be
      // the account's share twice over. Only the repeat waits: the first request to close in each symbol is taken,
      // whatever the account opened just before in the others.
      const quick = close && !stranger ? this.#quickClose(trader, symbolId) : null
      if (quick?.heldUntilMs !== undefined) {
        throw new TurnedAwayError(
          `This account had a request to close taken at ${new Date(quick.lastMs ?? 0).toISOString()} of a position in this symbol that it had opened just before, and opened this one at ${new Date(quick.openedMs ?? 0).toISOString()}: of a position opened within ${String(STARTING_VALUES.askToCloseAfterOpeningMs / 60_000)} minutes the desk takes one request to close in a symbol in that time. The next in this symbol can be taken from ${new Date(quick.heldUntilMs).toISOString()}. Meanwhile sell it with an order that only reduces, or send the request to the settlement contract itself.`,
        )
      }
      await this.#mustFindThePosition(trader, symbolId, close, caller)
      const result = await this.#relay(trader, call, by)
      if (result.status === 'success' && quick?.recent === true) {
        keepLastAt(
          this.#quickCloses,
          `${trader.toLowerCase()}:${String(symbolId)}`,
          this.#s.scheduler.now(),
        )
      }
      return result
    })
  }

  /**
   * Sets a position's take profit and stop loss (`POST /v1/levels`), in place of any it had. They hold a request to
   * close the position that the account's own key signed, for a day at the most: the wallet signs it, and never a
   * session key, so that the levels outlast the session. When the desk's reference price reaches either level, the
   * open API sends that request to the settlement contract, and the desk then closes the whole position at its own
   * price at that moment, in the line of requests to close.
   *
   * A level of a long position is above the reference price for a take profit and below it for a stop loss, the other
   * way round for a short, and inside the day's band. The position stands, no request to close stands for it, and the
   * request has not been taken. Levels set again hold a request of a nonce no smaller than the one they replace.
   * They are set for the position as it stands: they are judged once every fill of it on its way is written down, and
   * they are not set if a fill opened or added to it before they are written down. A fill that does so later takes
   * them away. What the desk keeps is judged first, with a read of the account where what is kept of it is old or was
   * changed by something the desk sent, as for a request to close. Last the node is asked whether settlement has taken
   * the request already and whether the account has code, whose requests the relayer never sends: two requests,
   * counted against the caller. The levels are written down before they are answered.
   * @param caller Who sends it, as the open API names its callers: what is sent for the levels counts against it.
   * @throws {InvalidRequestError} if anything of the above does not hold.
   */
  async setLevels(input: unknown, caller?: string): Promise<LevelsView> {
    const body = fields(input)
    const given = fields(body.request)
    const request: HeldCloseRequest = {
      trader: address(given.trader, 'request.trader'),
      symbolId: natural(given.symbolId, 'request.symbolId'),
      close: bool(given.close, 'request.close'),
      nonce: natural(given.nonce, 'request.nonce'),
      deadline: natural(given.deadline, 'request.deadline'),
    }
    const signature = hex(body.signature, 'signature')
    const levelOf = (value: unknown, name: string): bigint | null =>
      value === null || value === undefined ? null : natural(value, name)
    const takeProfit = levelOf(body.takeProfit, 'takeProfit')
    const stopLoss = levelOf(body.stopLoss, 'stopLoss')
    const { trader, symbolId } = request
    const index = INSTRUMENTS.findIndex((one) => BigInt(one.id) === symbolId)
    const instrument = INSTRUMENTS[index]
    if (!instrument) throw new InvalidRequestError('request.symbolId is a symbol the desk lists')
    if (takeProfit === null && stopLoss === null) {
      throw new InvalidRequestError(
        'a take profit, a stop loss or both are set: to take them back, POST /v1/levels/cancel',
      )
    }
    if (!request.close) throw new InvalidRequestError('the request asks to close: close is true')
    const nowMs = this.#s.scheduler.now()
    const nowSeconds = BigInt(Math.floor(nowMs / 1_000))
    const mostSeconds = BigInt(LEVELS_MOST_MS / 1_000)
    if (
      request.deadline <= nowSeconds + 60n ||
      request.deadline > nowSeconds + mostSeconds + 600n
    ) {
      throw this.#keptRefusal(
        'the close request that the levels hold runs out a day from now at the most, and a minute from now at the least',
        caller,
      )
    }
    const digest = hashCloseRequest(this.#s.domains.settlement, request)
    if (signedBy(digest, signature)?.toLowerCase() !== trader.toLowerCase()) {
      throw this.#keptRefusal(
        'take profit and stop loss hold a close request that the account’s own key signed, and no session key',
        caller,
      )
    }
    this.#mustBeNew({ digest, deadline: request.deadline }, caller)
    const { engine } = this.#s
    // Levels set again hold a request signed later than the one they replace, by its nonce, which grows with time in
    // the web app: an older request, even one that the chain never took, does not put somebody else's levels in place
    // of the owner's, whatever the two requests' lengths. Asked first, at no cost, and again as they are written down.
    const older = (): boolean => {
      const held = engine.levels.of(trader, instrument.id)
      return held !== undefined && request.nonce < held.request.nonce
    }
    const olderRefusal =
      'levels set again hold a close request of a nonce no smaller than the one of the levels they replace'
    if (older()) throw this.#keptRefusal(olderRefusal, caller)
    // Set for the position as it stands: every fill of it on its way is written down first, and a fill that opens or
    // adds to it from the read of the account on keeps them from being written down.
    await engine.settledOf(trader, symbolId)
    const watch = engine.levels.watch(trader, instrument.id)
    try {
      const levels = await this.#levelsOfThePosition(
        { request, signature, takeProfit, stopLoss, index },
        caller,
      )
      await this.#levelsMayHold(trader, { digest, deadline: request.deadline }, caller)
      if (watch.opened()) {
        throw new InvalidRequestError(
          'a fill opened or added to the position while its levels were set: levels are set for a position as it stands. Set them again',
        )
      }
      if (older()) throw this.#keptRefusal(olderRefusal, caller)
      engine.levels.set({ ...levels, setAtMs: this.#s.scheduler.now() })
      this.#levelsAgainAtMs.delete(`${levels.account}:${String(levels.symbolId)}`)
      const view = levelsViewOf(levels, levels.isLong)
      if (view === null) throw new Error('levels set for a side are shown for it')
      return view
    } finally {
      watch.stop()
    }
  }

  /**
   * The levels as the position takes them, judged from what the desk keeps: the position stands and no request to
   * close stands for it, and each level is on its side of the desk's price and inside the day's band.
   * @throws {InvalidRequestError} if any of it does not hold.
   */
  async #levelsOfThePosition(
    given: {
      readonly request: HeldCloseRequest
      readonly signature: Hex
      readonly takeProfit: bigint | null
      readonly stopLoss: bigint | null
      readonly index: number
    },
    caller: string | undefined,
  ): Promise<LevelsKept> {
    const { request, signature, takeProfit, stopLoss, index } = given
    const { trader, symbolId } = request
    const instrument = INSTRUMENTS[index]
    if (!instrument) throw new InvalidRequestError('request.symbolId is a symbol the desk lists')
    // The position as a request to close finds it: the account is read again if what is kept of it is old or was
    // changed by something the desk sent, as a fill is.
    let facts: AccountFacts | undefined
    try {
      facts = (await this.#readForItsOwnWork(trader))
        ? await this.#accounts.get(trader, caller, true)
        : NOTHING_KEPT
    } catch {
      facts = undefined
    }
    const position = facts?.positions[index]
    if (position === undefined || position.size === 0n) {
      throw this.#keptRefusal(
        'there is no position in this symbol, as the desk last read the account',
        caller,
      )
    }
    if (position.closeRequestedAt !== 0) {
      throw this.#keptRefusal(
        'a request to close stands for this position already: the desk answers it',
        caller,
      )
    }
    const isLong = position.size > 0n
    const mark = this.#s.engine.markOf(instrument.id).px
    if (mark === null) {
      throw this.#keptRefusal(
        'the desk shows no price for this symbol now, and levels are set against its price',
        caller,
      )
    }
    const terms = await this.#s.limits.terms(symbolId)
    const inBand = (level: bigint): boolean => level > terms.low && level < terms.high
    const side = isLong ? 'long' : 'short'
    if (
      takeProfit !== null &&
      (!inBand(takeProfit) || (isLong ? takeProfit <= mark : takeProfit >= mark))
    ) {
      throw this.#keptRefusal(
        `the take profit of a ${side} position is ${isLong ? 'above' : 'below'} the reference price, and inside the day’s band`,
        caller,
      )
    }
    if (
      stopLoss !== null &&
      (!inBand(stopLoss) || (isLong ? stopLoss >= mark : stopLoss <= mark))
    ) {
      throw this.#keptRefusal(
        `the stop loss of a ${side} position is ${isLong ? 'below' : 'above'} the reference price, and inside the day’s band`,
        caller,
      )
    }
    const levels: LevelsKept = {
      account: trader.toLowerCase(),
      symbolId: instrument.id,
      isLong,
      takeProfit,
      stopLoss,
      request,
      signature,
      ...(caller === undefined ? {} : { from: caller }),
      setAtMs: this.#s.scheduler.now(),
    }
    return levels
  }

  /**
   * Asks the node what levels must know before they hold a request, in the same moment: that settlement has not taken
   * it, since a request taken already is in a transaction anybody reads and would set a stranger's levels, and that the
   * account has no code, since the relayer never sends what such an account's own signature authorises. Two requests.
   * They count against the caller, and against the share of the account that signed only when the levels are taken: a
   * request that settlement has taken is a copy that anybody may post, and the account must not pay for it. A copy is
   * noted, and the next is refused at no cost. In the caller's minute after five refusals nothing is asked.
   * @throws {TurnedAwayError} if the caller is in its minute, or the node's budget has no room for them now.
   * @throws {InvalidRequestError} if settlement has taken the request, or the account has code.
   */
  async #levelsMayHold(
    trader: Address,
    once: { readonly digest: Hex; readonly deadline: bigint },
    caller: string | undefined,
  ): Promise<void> {
    const cooled = this.#awayFor(undefined, caller)
    if (cooled) throw new TurnedAwayError(cooled)
    const room = this.#node.room(NODE_COST.levels, {
      trader,
      caller,
      kind: 'reduce',
      stranger: false,
      turnedAway: this.#callerAway(caller),
    })
    if (!room.ok) throw new TurnedAwayError(room.detail)
    let used = false
    let refused: Error | undefined
    try {
      ;[used] = await Promise.all([
        this.#s.reader.once().settlementRequestUsed(once.digest),
        this.#mustHaveNoCode(trader, caller, LEVELS_BY_CODE),
      ])
    } catch (error) {
      refused =
        error instanceof Error
          ? error
          : new Error('the node did not say whether the request was taken')
    }
    // Refused, it is its sender's alone.
    room.done(NODE_COST.levels, refused === undefined && !used)
    if (refused !== undefined) throw refused
    if (used) {
      this.#sent.note(once.digest, once.deadline)
      throw this.#keptRefusal(
        'the settlement contract has taken this close request already, and takes a request once',
        caller,
      )
    }
  }

  /**
   * Takes back a position's take profit and stop loss (`POST /v1/levels/cancel`). A key that signs for the account signs
   * it as a personal message (`levelsTakenBackText`): its own, or a session key of it that the desk knows. It names the
   * close request the levels hold by its nonce, so that it takes back those and none set later. It asks nothing of the
   * node.
   * @throws {InvalidRequestError} if no such key signed it, or the position's levels hold another request, or none.
   */
  takeBackLevels(input: unknown, caller?: string): LevelsTakenBackView {
    const body = fields(input)
    const account = address(body.account, 'account')
    const symbolId = natural(body.symbolId, 'symbolId')
    const nonce = natural(body.nonce, 'nonce')
    const signature = hex(body.signature, 'signature')
    const digest = levelsTakenBackDigest(account, symbolId, nonce, this.#s.deployment.chainId)
    const signer = signedBy(digest, signature)
    const { engine } = this.#s
    if (signer === null || !engine.signsFor(account, signer)) {
      throw this.#keptRefusal(
        'levels are taken back by the account’s own key, or by a session key of it that the desk knows',
        caller,
      )
    }
    const held = engine.levels.of(account, Number(symbolId))
    if (held?.request.nonce !== nonce) {
      throw this.#keptRefusal(
        'no take profit or stop loss of this position holds that close request',
        caller,
      )
    }
    engine.levels.drop(account, Number(symbolId), 'its owner took them back')
    return { account, symbolId: Number(symbolId), takenBack: true }
  }

  /**
   * Looks at every position's take profit and stop loss once every `everyMs`, and sends the request of each that the
   * reference price has reached, until what this returns is called. The engine's process calls it once.
   *
   * A request is sent as its account would send it, through `requestClose`, with the network address that set the
   * levels as its caller: it is held by everything a request to close is held by, its turn, the account's allowance
   * and the budget of the desk's node among them, and it joins the risk kernel's line of requests by the second the
   * chain takes it. One that cannot be sent for now is tried again ten seconds later. Levels go once their request is
   * sent, once it can never be, once it runs out, and once the position stands no more, as the risk kernel last said.
   */
  watchLevels(everyMs = 1_000): () => void {
    const { scheduler } = this.#s
    let stopped = false
    let timer: unknown
    const look = (): void => {
      if (stopped) return
      scheduler.spawn(async () => {
        try {
          await this.#lookAtLevels()
        } catch (error) {
          this.#s.logger.error('the take profits and stop losses could not be looked at', {
            error: error instanceof Error ? error.message : String(error),
          })
        } finally {
          if (!stopped) timer = scheduler.setTimeout(look, everyMs)
        }
      })
    }
    timer = scheduler.setTimeout(look, everyMs)
    return () => {
      stopped = true
      scheduler.clearTimeout(timer)
    }
  }

  async #lookAtLevels(): Promise<void> {
    const { engine, scheduler } = this.#s
    const { levels } = engine
    if (levels.size === 0) return
    const nowMs = scheduler.now()
    const { expired, reached } = levels.look(
      (symbolId) => engine.markOf(symbolId).px,
      BigInt(Math.floor(nowMs / 1_000)),
    )
    for (const one of expired) {
      levels.drop(one.account, one.symbolId, 'the close request they hold ran out')
    }
    // A position that the risk kernel no longer counts as standing, or on its way, was closed. What the kernel said
    // may be a heartbeat old: levels set in the last seconds wait for the next.
    const standing = this.#s.positions?.()?.keys
    if (standing) {
      const keys = new Set(standing)
      for (const one of levels.all()) {
        const key = `${one.account}:${String(one.symbolId)}`
        const settled = nowMs - one.setAtMs > LEVEL_SENT_AGAIN_MS
        if (settled && !keys.has(key) && !this.#levelsSending.has(key)) {
          levels.drop(one.account, one.symbolId, 'the position was closed')
        }
      }
    }
    await Promise.all(
      reached
        .filter((one) => levels.of(one.levels.account, one.levels.symbolId) === one.levels)
        .map((one) => this.#sendAtLevel(one, nowMs)),
    )
  }

  /** Sends the request of a level that the reference price reached, once. */
  async #sendAtLevel(reached: LevelReached, nowMs: number): Promise<void> {
    const { levels, which, mark } = reached
    const key = `${levels.account}:${String(levels.symbolId)}`
    if (this.#levelsSending.has(key) || (this.#levelsAgainAtMs.get(key) ?? 0) > nowMs) return
    this.#levelsSending.add(key)
    const named = which === 'takeProfit' ? 'take profit' : 'stop loss'
    const log = {
      symbolId: levels.symbolId,
      which,
      level: String(levels[which]),
      mark: String(mark),
    }
    try {
      // As a client sends it: every whole number a decimal string.
      const { request } = levels
      const result = await this.requestClose(
        {
          request: {
            trader: request.trader,
            symbolId: String(request.symbolId),
            close: request.close,
            nonce: String(request.nonce),
            deadline: String(request.deadline),
          },
          signature: levels.signature,
        },
        levels.from,
        () => this.#s.engine.levels.of(levels.account, levels.symbolId) === levels,
      )
      this.#levelsAgainAtMs.delete(key)
      // What goes is the levels whose request was sent: levels set again meanwhile hold another request, and stay.
      if (result.status === 'success') {
        this.#s.logger.info(`a position's ${named} was reached: its request to close was sent`, {
          ...log,
          txHash: result.txHash,
        })
        this.#s.engine.levels.dropIf(levels, `its ${named} was reached`)
      } else {
        this.#s.engine.levels.dropIf(
          levels,
          `its ${named} was reached, and the chain did not take its request to close`,
        )
      }
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      if (error instanceof InvalidRequestError) {
        // What the desk keeps, or the contract's trial, says the request can never be taken: a request stands already,
        // the position is gone, or the request was taken or ran out.
        this.#s.engine.levels.dropIf(
          levels,
          `its ${named} was reached, and its request to close can never be taken: ${why}`,
        )
      } else {
        // Held for now: its turn, an allowance, the node's budget, or the node itself. It is tried again.
        this.#levelsAgainAtMs.set(key, nowMs + LEVEL_SENT_AGAIN_MS)
        this.#s.logger.warn(`a position's ${named} was reached, and its request to close waits`, {
          ...log,
          why,
        })
      }
    } finally {
      this.#levelsSending.delete(key)
    }
  }

  /**
   * Whether a request to close of an account's position is one of a position the account opened within the time that
   * counts, and if the account had one such taken in the same symbol within that time too, until when it waits.
   */
  #quickClose(
    trader: Address,
    symbolId: bigint,
  ): {
    readonly recent: boolean
    readonly openedMs?: number
    readonly lastMs?: number
    readonly heldUntilMs?: number
  } {
    const nowMs = this.#s.scheduler.now()
    const within = STARTING_VALUES.askToCloseAfterOpeningMs
    const key = `${trader.toLowerCase()}:${String(symbolId)}`
    const openedMs = this.#openedAt.get(key)
    if (openedMs === undefined || nowMs - openedMs >= within) return { recent: false }
    const lastMs = this.#quickCloses.get(key)
    if (lastMs === undefined || nowMs - lastMs >= within) return { recent: true, openedMs }
    return { recent: true, openedMs, lastMs, heldUntilMs: Math.min(openedMs, lastMs) + within }
  }

  /**
   * Asks for a withdrawal. The vault pays it after its delay, of the amount asked or of what is free if that is
   * less: an amount of at least the free balance is a withdrawal of the whole of it, as the desk last read the
   * account. It gets the client's money out, and is taken as a request to close is: from an address that is turned
   * away, and with the budget full, in turns across accounts and network addresses, held by the allowances of what
   * gets the account out and of what gets anybody out from the network address, and by the minute after five
   * refusals. A withdrawal is of at least the least size, or of the whole free balance. An account that is
   * turned away keeps one withdrawal a day, of its whole free balance, and so does every account behind a network
   * address that is turned away, within the one request that gets anybody out of such an address in ten minutes. A
   * request sent again, one that has expired, one of nothing, one that its account's own key did not sign, one of an
   * account the desk has seen no deposit of, one of an account that holds nothing free as the desk knows it now, and
   * one below the least size are refused at no cost.
   * @param caller Who sends it, as the open API names its callers. Left out by the desk's own code.
   */
  async requestWithdraw(input: unknown, caller?: string): Promise<RelayResult> {
    const body = fields(input)
    const given = fields(body.request)
    const trader = address(given.trader, 'request.trader')
    const request = {
      trader,
      amount: natural(given.amount, 'request.amount'),
      nonce: natural(given.nonce, 'request.nonce'),
      deadline: natural(given.deadline, 'request.deadline'),
    }
    const signature = hex(body.signature, 'signature')
    const digest = hashWithdraw(this.#s.domains.vault, request)
    const once = { digest, deadline: request.deadline }
    // What costs nothing is asked first, everything the vault would refuse that the desk can tell from what it keeps: a
    // replay, a withdrawal of nothing, a signature that is not the account's own key's, and an account that holds
    // nothing. A wallet that answers for itself whether it signed sends its withdrawal to the vault itself.
    this.#mustBeNew(once, caller)
    if (request.amount === 0n) {
      throw this.#keptRefusal('a withdrawal of nothing: the vault refuses it', caller)
    }
    if (signedBy(digest, signature)?.toLowerCase() !== trader.toLowerCase()) {
      throw this.#keptRefusal(
        `the signature is not of this account's own key, so the vault would refuse it. ${WITHDRAWAL_BY_CODE}`,
        caller,
      )
    }
    if (!this.#knows(trader)) {
      throw this.#keptRefusal(
        'the desk has seen no deposit of this account, so it holds nothing to withdraw: a deposit sent to the vault directly is seen once the engine reads the chain',
        caller,
      )
    }
    if (await this.#heldNothingWhenRead(trader)) {
      throw this.#keptRefusal(
        'this account held nothing at the desk when it was last read, and the desk has seen no deposit of it since, so it holds nothing to withdraw',
        caller,
      )
    }
    // The minute after five refusals holds it as it holds everything, before anything is read, and so do the
    // allowances that hold it.
    const depositorSigned = this.#holderSigned(trader, digest, signature, true)
    // A withdrawal that the account's own key signed, of an account that holds something, is its way out: the minute
    // of its own account holds it, and that of the network address it came from does not.
    const cooled =
      this.#awayFor(depositorSigned ? trader : undefined, depositorSigned ? undefined : caller) ??
      this.#allowanceFullFor(caller, {
        allowance: 'exit',
        account: trader,
        ofAddress: true,
        stranger: !depositorSigned,
      })
    if (cooled) throw new TurnedAwayError(cooled)
    const facts = await this.#factsFor(trader, caller)
    const free = facts?.free
    // The vault pays what is free if that is less than what was asked: at least the free balance is all of it. Where
    // nothing is free, as the desk knows the account now, all of it is nothing, and the vault would pay nothing. A read
    // that something changed since may be out of date: a close may have freed margin, and the vault judges then.
    if (free === 0n && (await this.#currentFactsFor(trader)) !== undefined) {
      throw this.#keptRefusal(
        'nothing of this account is free, as the desk last read the account, so the vault would pay nothing: what a position holds as margin is free once the position is closed',
        caller,
      )
    }
    const whole = free !== undefined && request.amount >= free
    const asRead =
      free === undefined ? '' : `, ${collateralText(free)} as the desk last read the account`
    if (!whole && request.amount < LEAST_WITHDRAWAL) {
      throw this.#keptRefusal(
        `a withdrawal through the desk is at least ${collateralText(LEAST_WITHDRAWAL)} of the test collateral, or of the whole free balance${asRead}: ask for more, or for all of it`,
        caller,
      )
    }
    // An account that is turned away keeps one way out of what it holds free, which ends its business with the
    // desk: a withdrawal of the whole of it, one a day. Smaller ones, and one after another as it deposits again,
    // are not taken from it. Behind a network address that is turned away, every account keeps that much and no
    // more, so that a turn-away of the address stops withdrawals from it as well.
    const byAccount = this.#s.engine.turnedAway.of(trader)
    const byAddress = caller === undefined ? null : this.#s.engine.turnedAway.of(caller)
    const away = byAccount ?? byAddress
    const who = byAccount !== null ? 'This account' : 'The address this came from'
    const whose = byAccount !== null ? 'its' : "the account's"
    const key = trader.toLowerCase()
    if (away !== null) {
      if (!whole) {
        throw new TurnedAwayError(
          `${awayText(who, away)} Of the withdrawals of an account the desk takes one a day, of ${whose} whole free balance${asRead}, and none of part of it. ${TURNED_AWAY_STILL_TAKES}`,
        )
      }
      const last = this.#awayWithdrawals.get(key)
      if (last !== undefined && this.#s.scheduler.now() - last < AWAY_WITHDRAWAL_MS) {
        throw new TurnedAwayError(
          `${awayText(who, away)} The desk tried the withdrawal of this account's whole free balance at ${new Date(last).toISOString()}, and tries one a day while it is turned away: the account takes out anything more on the vault itself, with gas of its own.`,
        )
      }
    }
    // Only the wallet signs a withdrawal: a session key cannot. So the trader's code is asked first. The withdrawal of
    // the day of an account that is turned away is spent once the node is asked for it, whatever comes of it.
    const result = await this.#relay(trader, this.#s.calls.requestWithdrawFor(request, signature), {
      caller,
      kind: 'exit',
      allowance: 'exit',
      ofAddress: true,
      once,
      copyOf: () => this.#s.reader.once().vaultRequestUsed(digest),
      stranger: !depositorSigned,
      wayOut: depositorSigned,
      most: NODE_COST.relay + NODE_COST.code,
      first: () => {
        if (away !== null) {
          this.#awayWithdrawals.delete(key)
          this.#awayWithdrawals.set(key, this.#s.scheduler.now())
          if (this.#awayWithdrawals.size > MOST_RELAYED_KEPT) {
            const oldest = this.#awayWithdrawals.keys().next().value
            if (oldest !== undefined) this.#awayWithdrawals.delete(oldest)
          }
        }
        return this.#mustHaveNoCode(trader, caller, WITHDRAWAL_BY_CODE)
      },
    })
    if (result.status === 'success') this.#noteWithdrawalSent(trader, request.amount)
    return result
  }

  /**
   * What the desk keeps of an account while nothing is known to have changed it since it was read: what a request is
   * refused by at no cost, for what the contracts would refuse. Undefined if no such read is kept; then the contracts
   * judge. It reads nothing.
   */
  async #currentFactsFor(trader: Address): Promise<AccountFacts | undefined> {
    return this.#accounts.current(trader)?.catch(() => undefined)
  }

  /**
   * What the desk keeps of an account for something the account signed: the last read of it, however old, so that
   * what is refused from it costs nothing, or a read for the account's own work if none is kept. Undefined if no
   * read is to be had.
   */
  async #factsFor(trader: Address, caller: string | undefined): Promise<AccountFacts | undefined> {
    const kept = this.#accounts.peek(trader)
    if (kept) return kept.catch(() => undefined)
    try {
      return await this.#accounts.get(trader, caller, true)
    } catch {
      return undefined
    }
  }

  /** A withdrawal the chain took through the desk: until the account is read again, it is what the desk knows of it. */
  #noteWithdrawalSent(trader: Address, amount: bigint): void {
    const key = trader.toLowerCase()
    const atMs = this.#s.scheduler.now()
    // By the desk's clock once the chain had taken it, which is no earlier than its block: never too early.
    const readyAtS = BigInt(Math.floor(atMs / 1_000)) + BigInt(DEMO.withdrawDelaySeconds)
    this.#withdrawalsSent.delete(key)
    this.#withdrawalsSent.set(key, { amount, readyAtS, atMs })
    this.#paymentsSent.delete(key)
    if (this.#withdrawalsSent.size > MOST_RELAYED_KEPT) {
      const oldest = this.#withdrawalsSent.keys().next().value
      if (oldest !== undefined) this.#withdrawalsSent.delete(oldest)
    }
  }

  /**
   * Pays out a withdrawal whose delay has passed. It carries no signature: anyone may ask for it, for any account,
   * and it pays the account and nobody else. So the desk relays it only when its own record shows a withdrawal of
   * the account ready to pay, and refuses it otherwise at no cost, as a refusal of the caller's. What is relayed is
   * counted against the network address it came from, its allowance of what gets anybody out, its share and its turn
   * in the part kept for getting out, and never against the account's, which did not ask. It is taken from an
   * address that is turned away as well, within its tenth, and not from one in its minute after five refusals.
   * @param caller Who sends it, as the open API names its callers. Left out by the desk's own code.
   */
  async executeWithdraw(input: unknown, caller?: string): Promise<RelayResult> {
    const body = fields(input)
    const trader = address(body.trader, 'trader')
    const why = await this.#notPayable(trader)
    if (why !== null) throw this.#keptRefusal(why, caller)
    const key = trader.toLowerCase()
    // One payment tried, sent or refused in its trial: the desk reads the account before it tries another.
    const tried = (): void => {
      this.#paymentsSent.delete(key)
      this.#paymentsSent.set(key, this.#s.scheduler.now())
      this.#withdrawalsSent.delete(key)
      if (this.#paymentsSent.size > MOST_RELAYED_KEPT) {
        const oldest = this.#paymentsSent.keys().next().value
        if (oldest !== undefined) this.#paymentsSent.delete(oldest)
      }
    }
    try {
      return await this.#relay(trader, this.#s.calls.executeWithdraw(trader), {
        caller,
        kind: 'exit',
        ownWork: false,
        ofAddress: true,
        stranger: false,
        onSent: tried,
      })
    } catch (error) {
      if (error instanceof WouldRevertError) tried()
      throw error
    }
  }

  /**
   * Why the desk's own record shows no withdrawal of an account to pay now, or null if it shows one. The record is a
   * withdrawal the desk relayed, once its delay is over, until the account is read again; or else the last read of
   * the account, which shows a withdrawal ready and something free to pay it from. After a payment the desk tried,
   * it tries none for the account until it has read the account again; and where that read shows part of the
   * withdrawal held, none within the vault's hour for profit.
   */
  async #notPayable(trader: Address): Promise<string | null> {
    const key = trader.toLowerCase()
    const nowMs = this.#s.scheduler.now()
    const nowS = BigInt(Math.floor(nowMs / 1_000))
    const from = (readyAtS: bigint): string =>
      `the withdrawal of this account can be paid from ${new Date(Number(readyAtS) * 1_000).toISOString()}`
    const readAt = this.#accounts.readAt(trader)
    const paidAt = this.#paymentsSent.get(key)
    if (paidAt !== undefined && (readAt === undefined || readAt <= paidAt)) {
      return `the desk tried the payment of this account's withdrawal at ${new Date(paidAt).toISOString()}, and tries another once it has read the account again: look at the account, then ask again`
    }
    const sent = this.#withdrawalsSent.get(key)
    if (sent !== undefined && (readAt === undefined || readAt <= sent.atMs)) {
      return sent.readyAtS > nowS ? from(sent.readyAtS) : null
    }
    const facts = await this.#accounts.peek(trader)?.catch(() => undefined)
    if (facts === undefined || facts.pending.amount === 0n) {
      return 'no withdrawal of this account is waiting, as the desk last read the account: one asked for on the vault directly shows once the account is looked at again'
    }
    if (facts.pending.readyAt > nowS) return from(facts.pending.readyAt)
    if (facts.free === 0n) {
      return 'nothing of this account is free to pay its withdrawal from, as the desk last read the account'
    }
    if (facts.held.amount > 0n && paidAt !== undefined && nowMs - paidAt < PAYMENT_AFTER_HELD_MS) {
      return `the last payment of this account's withdrawal left part of it held: the desk tries the next from ${new Date(paidAt + PAYMENT_AFTER_HELD_MS).toISOString()}, when the vault's hour for profit has turned. The account may ask the vault itself sooner, with gas of its own`
    }
    return null
  }
}

/** What an order is told of an account that the desk knows nothing of. */
export const NO_DEPOSIT_SEEN =
  'There is not enough free collateral: the desk has seen no deposit of this account. One sent to the vault directly is seen within a minute.'

/** What an order is told of an account whose last read showed it holding nothing, with no deposit of it heard since. */
export const NOTHING_HELD_WHEN_READ =
  'There is not enough free collateral: this account held nothing at the desk when it was last read, and the desk has seen no deposit of it since. One sent to the vault directly is seen within a minute.'

/** What an order is told whose worst price no fill can reach. It is the order's own doing, and counts against it. */
export const BEYOND_THE_BAND =
  'No fill can reach the worst price of this order: it lies beyond the band of the day, and no fill is taken outside the band.'

/**
 * Whether no fill of an order can be at its worst price or better, by the band the desk keeps of the limits
 * contract.
 *
 * Every fill is inside the band of the day: the settlement contract takes none outside it, for a fill and for
 * the lock of one, and the risk kernel signs none. So a sale whose worst price is above the band's upper limit,
 * or a purchase whose worst price is below its lower limit, cannot fill, wherever the market goes. That is a
 * bound the contracts hold. The risk kernel's distance from its own mark is narrower, but it is measured from a
 * mark that moves while the order is worked, and that the open API does not have: refusing by it would be a
 * guess at where the market goes.
 *
 * Nothing is told while the band can still change for the order: before the day is rolled, if a fill of the
 * order could still settle once the day has ended, and on the side of a stock whose limit the exchange's rule
 * widens today, after two closes at it.
 * @param dayEndsAtMs When the simulated day of the band ends.
 */
export function beyondTheBand(
  order: Pick<Order, 'isBuy' | 'worstPrice' | 'expiry'>,
  terms: Terms,
  dayEndsAtMs: number,
): boolean {
  if (terms.bandDay !== terms.today) return false
  // The last moment a fill of it settles: the contract takes none later than this after the order's expiry.
  if ((Number(order.expiry) + ONCHAIN.maxSettleDelaySeconds) * 1_000 >= dayEndsAtMs) return false
  return order.isBuy
    ? !terms.wideDown && order.worstPrice < terms.low
    : !terms.wideUp && order.worstPrice > terms.high
}

/** What a page shows of whether a symbol can be opened in: that, and why not. */
const shown = (opening: ReturnType<typeof whyNotOpen>): { open: boolean; why: string | null } => ({
  open: opening.open,
  why: opening.why,
})

/**
 * Whether a position can be reduced in a symbol right now, and why not. Reducing is refused
 * for less than opening is: a frozen symbol, a desk that is paused, a kernel that is gone,
 * and the pauses of the session, in which nobody quotes.
 */
function whyNotClose(
  terms: Terms,
  kernelThere: boolean,
  sessionPaused: boolean,
): { open: boolean; why: string | null } {
  const no = (why: string) => ({ open: false, why })
  if (terms.paused) return no('The desk is paused.')
  if (terms.state === SYMBOL_STATE.frozen) return no('The symbol is frozen.')
  if (!kernelThere) return no('The risk kernel cannot be reached. Nothing settles without it.')
  if (sessionPaused) {
    return no(
      terms.kind === 1
        ? 'Stocks pause for a minute after the close.'
        : 'The index and the currency pair pause once a night, for half a minute.',
    )
  }
  return { open: true, why: null }
}

/** Whether a position can be opened in a symbol right now by what is known without asking the chain, and why not. */
export function whyNotOpen(
  symbolId: number,
  terms: Terms,
  seen: KernelView['symbols'][number] | undefined,
  kernelThere: boolean,
  /** Asked for one of the desk's own labelled bots, which alone open in the stock of the drill. */
  ownBot = false,
): { open: true; why: null } | { open: false; why: string; reason: RejectReason } {
  const no = (why: string, reason: RejectReason = 'CLOSE_ONLY') =>
    ({ open: false, why, reason }) as const
  // Said first: it is so in every state, and to every visitor. The desk's own bots are told by the kernel.
  if (symbolId === DEMO.drillStockId && !ownBot) return no(DRILL_STOCK)
  if (terms.paused) return no('The desk is paused.', 'FROZEN')
  if (terms.state === SYMBOL_STATE.frozen) return no('The symbol is frozen.', 'FROZEN')
  if (terms.state !== SYMBOL_STATE.open) return no('Positions in this symbol can only be reduced.')
  if (!kernelThere) {
    return no(
      'The risk kernel cannot be reached. Nothing settles without it.',
      'RISK_KERNEL_UNAVAILABLE',
    )
  }
  if (terms.kind === 1 && !terms.daySession) return no('Stocks open in the day session only.')
  if (terms.bandDay !== terms.today) return no('The band of the day is not set yet.')
  if (seen?.broken) return no('Reconciliation found a difference in this symbol.')
  // A kernel of before says nothing of it: that one held every stock as it found it at its first look.
  if (seen?.limitKnown === false) return no(NOT_SEEN_SINCE_A_RESTART)
  if ((seen?.level ?? 0) >= 2) return no('The stock is near its daily limit.', 'NEAR_LIMIT')
  return { open: true, why: null }
}
