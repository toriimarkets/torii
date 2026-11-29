import {
  ASSET_CLASSES,
  clockAt,
  DEMO,
  INSTRUMENTS,
  RISK,
  shareOfBps,
  shareRoom,
  STARTING_VALUES,
  USD_UNITS,
  type AssetClass,
  type ClockConfig,
  type PhaseId,
} from '@desk/params'
import { FAUCET_HOUR_MS, type Engine } from '@desk/engine'
import type { ReconLatest } from '@desk/recon'
import type { AlertReason, ClosedFor, KernelView, StressLevel } from '@desk/risk'
import type { Scheduler } from '@desk/runtime'
import { LOCK, SYMBOL_STATE, type DeskReader, type GasReading, type Terms } from '@desk/sdk'
import { LPS } from '@desk/sim'
import type { NodeUse } from './api/visitors.ts'
import { roleName } from './keys.ts'
import type { Stack } from './stack.ts'

/** Margin a liquidity provider holds against the desk's positions, and the most it lets the desk use. */
export interface ProviderMargin {
  readonly lpId: string
  readonly usedPx: bigint
  readonly limitPx: bigint
}

/**
 * What the status of the desk is read from. In one process these are the services
 * themselves. As processes of their own, the engine holds what it was last told of the
 * others.
 */
/** Where the statements of the book stand onchain. */
export interface StatementFacts {
  /** The day of the last statement. Null: there is none yet. */
  readonly lastDay: bigint | null
  /** The last simulated day on which positions may be opened. */
  readonly openThrough: bigint
  /** Unix time of the last statement, or of the deployment. */
  readonly lastAttestedAt: bigint
  /** How long after the last statement the escape hatch opens, in seconds. */
  readonly heartbeatTimeout: bigint
}

/**
 * What the status rests on of the chain: each symbol's terms, and where the statements stand.
 * Whoever shows the status to the public hands in what it keeps. Whoever needs the truth of
 * this block hands in a read.
 */
export interface StatusChain {
  readonly terms: (symbolId: bigint) => Promise<Terms>
  readonly statement: () => Promise<StatementFacts>
  /** How many positions stand on each side of each stock. */
  readonly places: () => Promise<
    ReadonlyMap<number, { readonly long: number; readonly short: number }>
  >
  /** What desk capital may become clients' profit in an hour, and what the last hour paid. */
  readonly credit: () => Promise<CreditFacts>
}

/** The ceiling on what desk capital may become clients' profit in an hour, and what counts against it now. */
export interface CreditFacts {
  readonly ceiling: bigint
  readonly lastHour: bigint
}

/**
 * One read of the chain for the status: one request, and all of it of one block.
 * @param batch A read that is being put together already, to which this one is added.
 */
export function statusChainOf(
  reader: DeskReader,
  batch: ReturnType<DeskReader['once']> = reader.once(),
): StatusChain {
  const chain = batch
  return {
    terms: (symbolId) => chain.terms(symbolId),
    statement: async () => {
      const [lastDay, openThrough, lastAttestedAt, heartbeatTimeout] = await Promise.all([
        chain.lastAttestedDay(),
        chain.openThrough(),
        chain.lastAttestedAt(),
        chain.heartbeatTimeout(),
      ])
      return { lastDay, openThrough, lastAttestedAt, heartbeatTimeout }
    },
    places: async () => {
      const stocks = INSTRUMENTS.filter((instrument) => instrument.kind === 'stock')
      const sides = await Promise.all(
        stocks.map((stock) =>
          Promise.all([chain.side(BigInt(stock.id), true), chain.side(BigInt(stock.id), false)]),
        ),
      )
      return new Map(
        stocks.map((stock, index) => [
          stock.id,
          { long: sides[index]?.[0].positions ?? 0, short: sides[index]?.[1].positions ?? 0 },
        ]),
      )
    },
    credit: async () => {
      const [ceiling, lastHour] = await Promise.all([
        chain.creditCeiling(),
        chain.creditedLastHour(),
      ])
      return { ceiling, lastHour }
    },
  }
}

export interface StatusSources {
  readonly chain: StatusChain
  readonly scheduler: Scheduler
  readonly clock: ClockConfig
  /** What the risk kernel shows of itself. Null: it cannot be reached. */
  readonly kernel: KernelView | null
  readonly engine: Engine
  readonly relayerAlive: boolean
  /** What reconciliation shows of itself. Null: it cannot be reached. */
  readonly recon: ReconLatest | null
  readonly gas: readonly GasReading[]
  /** The base fee of the next block as the watch on the keys last read it. Null: not read yet. */
  readonly baseFeeWei: bigint | null
  readonly margins: readonly ProviderMargin[]
  /**
   * How many sources had the faucet's grant sent to more addresses in a day than the operator is
   * told of, and the most addresses any of them had. Left out by whoever does not serve the faucet.
   */
  readonly faucet?: { readonly sources: number; readonly addresses: number }
  /** Where the faucet's hour stands. Left out by whoever does not serve the faucet. */
  readonly faucetHour?: FaucetHourStatus
  /** What the desk has asked its node against what it may. Left out by whoever does not serve the open API. */
  readonly node?: NodeUse
  /** How many addresses the desk has turned away by itself. Left out by whoever does not serve the open API. */
  readonly turnedAwayByDesk?: number
}

/** What one symbol is open for, and how strained it is. */
export interface SymbolStatus {
  readonly symbolId: number
  readonly name: string
  readonly state: 'open' | 'closeOnly' | 'frozen'
  /** The limit a frozen stock is locked at. */
  readonly lock: 'up' | 'down' | null
  readonly stress: StressLevel
  readonly alert: AlertReason | null
  /** Why the risk kernel closed it to new positions, if it did. */
  readonly closedFor: ClosedFor | null
}

/** How much of a liquidity provider's margin account the desk uses, and its part of the hedges of each asset class. */
export interface ProviderStatus {
  readonly lpId: string
  /** Margin the provider holds, as a share of the most it lets the desk use, in basis points. */
  readonly marginUseBps: bigint
  /** Its part of the gross open hedge notional of each asset class it holds hedges of, at the mark. */
  readonly shares: readonly {
    readonly assetClass: AssetClass
    /** In collateral. */
    readonly notional: bigint
    readonly shareBps: bigint
    /** At the limit on one provider's share: no hedge that adds to what it holds goes there. */
    readonly atLimit: boolean
  }[]
}

/** The hedges of one asset class, and whether the limit on one provider's share is in force for it. */
export interface HedgeClassStatus {
  readonly assetClass: AssetClass
  /** Gross open hedge notional over all providers, in collateral at the mark. */
  readonly notional: bigint
  /** How many providers a hedge of this class can be sent to. */
  readonly providers: number
  readonly limitInForce: boolean
  /** Why it is in force or why not, in a sentence that the risk page shows next to the shares. */
  readonly note: string
}

/**
 * What a person at the desk must be able to see at a glance: whether the day's bands and
 * the daily statement are in, how long until a missed statement opens the escape hatch,
 * which keys are short of gas, and which symbols wait for a person.
 *
 * Automation only tightens, so everything on this page that is not as it should be stays
 * that way until somebody acts. The page must show it long before it hurts.
 */
export interface DeskStatus {
  readonly timeMs: number
  readonly day: number
  readonly phase: PhaseId
  readonly services: {
    readonly engine: boolean
    readonly riskKernel: boolean
    readonly relayer: boolean
    readonly reconciliation: boolean
  }
  /** The bands onchain: the day they are set for. Opening needs today's. */
  readonly bands: { readonly day: number; readonly current: boolean }
  readonly statement: {
    /** The last day whose statement is onchain. Null: none yet. */
    readonly lastDay: number | null
    /** Positions may be opened through this day. */
    readonly openThrough: number
    readonly upToDate: boolean
    /** When the escape hatch opens if no statement is posted before, in Unix milliseconds. */
    readonly escapeOpensAtMs: number
  }
  readonly gas: readonly GasReading[]
  /**
   * What the network asks for a unit of gas, as last read with the balances, and the most a transaction
   * of the desk's offers: an ordinary one, and one that cuts risk, keeps the day or is a fill the desk
   * has hedged already. In wei.
   */
  readonly fee: {
    readonly baseFeeWei: bigint | null
    readonly capWei: { readonly ordinary: bigint; readonly urgent: bigint }
  }
  readonly symbols: readonly SymbolStatus[]
  /** The liquidity providers the desk has a position with. */
  readonly providers: readonly ProviderStatus[]
  /** The hedges of the currency pair, of the index and of stocks, with the state of the share limit for each. */
  readonly hedges: readonly HedgeClassStatus[]
  /**
   * What the whole desk has asked its node in the minutes its budget is held over, against what it may
   * ask, and how often it took no work from a visitor for it. Null: not told by whoever made this status.
   */
  readonly node: NodeUse | null
  /**
   * The faucet's hour: the most grants it gives in any hour to everybody together and to one network
   * address, the grants of the last hour, when the next can be taken if none is left, and when the hour
   * last ran out. Null: not told by whoever made this status.
   */
  readonly faucet: FaucetHourStatus | null
  /** How many addresses the desk has turned away by itself, each for an hour. The status names none. */
  readonly turnedAwayByDesk: number
  /**
   * The positions that stand at the desk, one for each account and symbol, with those on their way, by the risk
   * kernel's count, and how many may stand at once. Null: the kernel did not say.
   */
  readonly positions: { readonly standing: number; readonly atOnce: number } | null
  /** What needs a person, most urgent first. Empty: nothing does. */
  readonly alarms: readonly string[]
}

/**
 * What the operator is told from four fifths of the positions the desk holds at once: at all of them, an order that
 * would open a position where its account holds none is refused, and a drill that opens positions does not start.
 * Null below four fifths.
 */
export function positionsAlarm(positions: {
  readonly standing: number
  readonly atOnce: number
}): string | null {
  const { standing, atOnce } = positions
  if (standing * 5 < atOnce * 4) return null
  return `The desk holds ${String(standing)} of the ${String(atOnce)} positions it holds at once, as many as the risk kernel can answer requests to close for before any of them opens the escape hatch. At ${String(atOnce)}, an order that would open a position in a symbol where its account holds none is refused, and a drill that opens positions does not start. Accounts that hold a position add to it, reduce it and close it as before.`
}

/** Where the faucet's hour stands. */
export interface FaucetHourStatus {
  readonly perHour: number
  readonly perNetworkAddress: number
  readonly lastHour: number
  /** When the next grant can be taken, if none is left. Null: one can be taken now. */
  readonly nextAtMs: number | null
  /** When the hour last gave the last grant it gives. Null: it never did. */
  readonly ranOutAtMs: number | null
}

/**
 * What the operator is told when the faucet's hour has run out: the last of its grants went, and
 * every visitor after it was refused until the hour had room again. The alarm stands until an hour
 * has passed without the faucet running out again, so that it is said once and not every time the
 * hour runs out: an hour at the least between one and the next. Null: it did not run out in the
 * last hour.
 */
export function faucetAlarm(faucet: FaucetHourStatus, nowMs: number): string | null {
  const { ranOutAtMs } = faucet
  if (ranOutAtMs === null || nowMs - ranOutAtMs >= FAUCET_HOUR_MS) return null
  const at = `${new Date(ranOutAtMs).toISOString().slice(11, 16)} UTC`
  return `The faucet gave the last of the ${faucet.perHour} grants it gives in an hour at ${at}, and refused every visitor after it until the hour had room again. One network address may have ${faucet.perNetworkAddress} of them. This stands until an hour has passed without the faucet running out again.`
}

/**
 * What the operator is told when the desk has asked its node for most of what it may, or has taken no
 * work from a visitor because it had no room left.
 */
export function nodeAlarm(node: NodeUse): string {
  const count = (value: number): string => value.toLocaleString('en-US')
  return `The desk asked its node for ${count(node.used)} requests in the last ${node.overMinutes} minutes, of the ${count(node.budget)} it may ask. From ${count(node.alarmAt)} it takes from visitors only what reduces a position, protects one or gets a client out, and from ${count(node.exitsAt)} only what gets a client out, one account and one network address at a time. Work of visitors refused for it in those minutes: ${count(node.turnedAway)}.`
}

/**
 * What the operator is told when addresses that have never deposited used up what they may have the
 * desk ask its node together: work that the desk cannot vouch for waits, and those who hold something at the desk are
 * not affected.
 */
export function strangersAlarm(node: NodeUse): string {
  const count = (value: number): string => value.toLocaleString('en-US')
  const { used, share, turnedAway } = node.strangers
  return `Accounts that hold nothing at the desk, such as addresses that never deposited, and requests whose signer the desk cannot tell had the desk ask its node for ${count(used)} of the ${count(share)} requests they may have together in the last ${node.overMinutes} minutes, and ${count(turnedAway)} of their requests waited for room. Until there is room, a first deposit of a wallet the desk cannot vouch for and the first look at a new account wait. The faucet has its own hour, and an account that holds a position or collateral at the desk is not held back by it, nor is what gets an account out that holds anything there.`
}

/**
 * What the operator is told while addresses stand that the desk turned away by itself. The figures are
 * the only thing in it that changes, so it is one alarm from the first such address to the last: new when
 * the first is turned away, over when the last comes back. It names none of them.
 */
export function turnedAwayAlarm(count: number): string {
  const share = STARTING_VALUES.autoTurnAwayRefusedBps / 100n
  return `Addresses the desk has turned away by itself, each for an hour: ${count}. Of the orders of each in ${STARTING_VALUES.nodeRequestsOverMinutes} minutes, the desk worked at least ${STARTING_VALUES.autoTurnAwayOrders}, filled none, and refused at least ${share}% for a reason of their own. \`pnpm turn-away\` names them, and turns one away for a day.`
}

/** The currency pair: every other symbol converts at its price. */
const FX_SYMBOL = 1
/** How the alarm for a forced action that stays undone ends. */
const UNDONE = 'the engine has not carried out what the risk kernel decided'

/**
 * How long an alarm may stand before the operator is told of it again.
 *
 * Three hours for what waits for a person and gets no worse by waiting. Five minutes for a
 * reduction or a takeover that stays undone: a position is past its margin all that time,
 * and three hours are six simulated days.
 */
export function remindAfterMs(alarm: string): number {
  return alarm.includes(UNDONE) ? 5 * 60_000 : 3 * 3_600_000
}
const STATE_NAMES = {
  [SYMBOL_STATE.open]: 'open',
  [SYMBOL_STATE.closeOnly]: 'closeOnly',
  [SYMBOL_STATE.frozen]: 'frozen',
} as const
/** A day whose bands are not set this long after it began is an alarm, and so is one whose statement of the day before is not in. */
const ROLL_GRACE_MS = 30_000

const minutes = (ms: number): string => `${Math.max(0, Math.round(ms / 60_000))} min`
/** Wei as test ETH for a person to read: four places are a tenth of a day's gas. */
const eth = (wei: bigint): string => (Number(wei) / 1e18).toFixed(4)
/** Wei for a unit of gas as gwei, for a person to read. */
const gwei = (wei: bigint): string =>
  (Number(wei) / 1e9).toLocaleString('en-US', { maximumSignificantDigits: 3 })

/** Why a sending key is low on test ETH: by what it spends, or by what its dearest transaction needs. */
export function lowOnGas(reading: GasReading): string {
  const held = `The ${roleName(reading.role)} key holds ${eth(reading.balanceWei)} test ETH`
  return reading.floorWei > reading.atTheCapWei
    ? `${held} and spent ${eth(reading.spentLastDayWei)} in the last day: less than three days of gas are left.`
    : `${held}, less than the ${eth(reading.atTheCapWei)} its dearest transaction needs when gas costs the most the desk pays.`
}

const CLASS_NAMES: Record<AssetClass, string> = {
  fx: 'the currency pair',
  index: 'the index',
  stock: 'stocks',
}

/**
 * Why the limit on one provider's share is in force for an asset class, or why it is not.
 * @param floor What a provider may hold of the class whatever its share, in collateral.
 */
function shareNote(assetClass: AssetClass, providers: number, floor: bigint): string {
  const limit = `${RISK.lpMaxShareOfHedgesBps / 100n}%`
  if (shareRoom(0n, 0n, providers, floor) === null) {
    return `The ${limit} limit is not enforced: ${providers === 2 ? 'two providers' : `${providers} provider${providers === 1 ? '' : 's'}`} hedge ${CLASS_NAMES[assetClass]}, of different kinds, and half each would send orders to the wider price. What binds here is the margin each provider lets the desk use and the stock it has to lend.`
  }
  const most = Number(floor / USD_UNITS).toLocaleString('en-US')
  return `The ${limit} limit is in force: a provider takes of a hedge only what leaves it, once its own leg is done, with no more than ${limit} of ${CLASS_NAMES[assetClass]}'s hedges, or ${most} if that is more. One at its limit takes no hedge that adds to what it holds.`
}

/** Reads the state of the desk once: the chain, the services and the gas of every sending key. */
export async function deskStatus(stack: Stack): Promise<DeskStatus> {
  const { reader, scheduler, clock, kernel, engine, relayer, gas, simulator } = stack
  return statusOf({
    chain: statusChainOf(reader),
    scheduler,
    clock,
    kernel: kernel.glance(),
    engine,
    relayerAlive: relayer.alive(),
    recon: stack.up('recon') ? stack.recon.latest() : null,
    gas: await gas.check(),
    baseFeeWei: gas.baseFeeWei,
    margins: LPS.map((lp) => ({ lpId: lp.id, ...simulator.venue.marginOf(lp.id) })),
  })
}

const seconds = (ms: number): string => `${Math.max(0, Math.round(ms / 1_000))} s`

/**
 * What the operator is told of a symbol that has shown no price, or no provider to hedge it at, for a
 * while: the first sign, with the time that is left before the risk kernel closes it onchain.
 * @param goneMs For how long it has been without.
 * @param leftMs How long is left until the kernel closes it. Nothing left: the kernel is closing it.
 */
export function withoutAlarm(
  symbolId: number,
  missing: 'no price' | 'no hedge channel',
  goneMs: number,
  leftMs: number,
): string {
  const name = INSTRUMENTS.find((instrument) => instrument.id === symbolId)?.name ?? ''
  const gone = seconds(goneMs)
  const then = (what: string): string =>
    leftMs > 0
      ? `if that lasts, the risk kernel closes ${what} to new positions onchain in ${seconds(leftMs)}`
      : `the risk kernel is closing ${what} to new positions onchain`
  if (missing === 'no hedge channel') {
    return `No liquidity provider has shown a price to hedge ${name} at for ${gone}. Nothing is filled in it, and ${then('it')}.`
  }
  if (symbolId === FX_SYMBOL) {
    return `${name} has shown no price for ${gone}. Everything converts at it, so nothing new is opened in any symbol, and ${then('every symbol')}.`
  }
  return `${name} has shown no price for ${gone}. Nothing new is opened in it, and ${then('it')}.`
}

/** The state of the desk from what each service shows of itself and what the chain holds. */
/**
 * What the operator is told of days that reconciliation left without a statement, for the hour it shows them: such a
 * day has none for good, and something kept reconciliation from posting it while the providers still kept theirs.
 */
export function leftOutAlarm(days: readonly number[]): string {
  const sorted = [...days].sort((a, b) => a - b)
  const many = sorted.length > 1
  return `Day${many ? 's' : ''} ${sorted.join(', ')} ${many ? 'were' : 'was'} left without a statement onchain, for good: when reconciliation came to post ${many ? 'them' : 'it'}, the simulated providers kept no statement of ${many ? 'those days' : 'that day'}. The next statement goes out as usual. Look into why: a reconciliation that was away for days, or a simulator that began after the day had ended.`
}

/** How long a block that a service went past without its events is said: an hour, as the operator may not be at the chat. */
const PASSED_SAID_MS = 3_600_000

/**
 * What the operator is told of blocks whose events the node would not serve, not even alone, and that services went past:
 * each block with who went past it. What such a block changed each of them read again from the chain.
 */
export function eventsPassedAlarm(
  passed: readonly {
    readonly block: number
    readonly who: readonly string[]
    /** What of the block could not be read, by contract or by contract and event. */
    readonly unread?: readonly string[]
  }[],
): string {
  const sorted = [...passed].sort((a, b) => a.block - b.block)
  const whole = new Set(['settlement', 'limits', 'vault', 'recon'])
  const left = sorted.map(({ block, unread = [] }) =>
    unread.length === 0 || (unread.length === whole.size && unread.every((one) => whole.has(one)))
      ? `block ${String(block)} whole`
      : `of block ${String(block)} the ${unread.join(', ')} events`,
  )
  const many = sorted.length > 1
  const who = [...new Set(sorted.flatMap((one) => one.who))]
  const named =
    who.length > 1
      ? `${who.slice(0, -1).join(', ')} and ${who.at(-1) ?? ''}`
      : (who[0] ?? 'a service')
  return `The node of the events would not serve the events of block${many ? 's' : ''} ${sorted.map((one) => one.block).join(', ')}, not even of ${many ? 'each' : 'that'} block alone, and ${named} went past ${many ? 'them' : 'it'}: whatever ${many ? 'those blocks' : 'that block'} changed is read again from the chain, so a request to close in ${many ? 'them' : 'it'} is still answered. What the node would serve a contract or a kind of event at a time was read; left unread: ${left.join('; ')}. Look at the node of the events.`
}

/** What the operator is told of reconciliation's work that keeps failing: it is tried again every minute. */
/**
 * How long every look of a service's watch at the chain's events may fail before the status says so: five minutes.
 * That is more than the risk kernel's three looks half a minute apart, after which a stretch that keeps failing is read
 * by pieces, and the look that reads it, with a minute of waiting on a node that limits requests and the client's ten
 * seconds for each request that gets no answer.
 */
export const EVENTS_FAILING_ALARM_MS = 5 * 60_000
/**
 * And in how many looks in a row at the least: the engine's watch looks when the engine needs the events, and at the
 * least every ten minutes, so that one look of it that failed is not an alarm by itself.
 */
export const EVENTS_FAILING_ALARM_LOOKS = 3

/**
 * What the status says of a service whose watch at the chain's events has failed in every look for five minutes, three
 * looks or more: it stands at one block, and hears of nothing that others do on the chain. Null before both.
 */
export function eventsFailingAlarm(
  who: string,
  failing: { readonly sinceMs: number; readonly looks: number; readonly block: number },
  nowMs: number,
): string | null {
  if (nowMs - failing.sinceMs < EVENTS_FAILING_ALARM_MS) return null
  if (failing.looks < EVENTS_FAILING_ALARM_LOOKS) return null
  return `Every look of ${who} at the chain's events has failed for ${minutes(nowMs - failing.sinceMs)}, ${String(failing.looks)} in a row: it stands at block ${String(failing.block)} and hears of nothing done on the chain since. Look at the node of the events.`
}

export function reconFailingAlarm(
  failing: { readonly what: 'statement' | 'check'; readonly sinceMs: number },
  nowMs: number,
): string {
  const what =
    failing.what === 'statement'
      ? "Reconciliation could not build or post the day's statement"
      : 'Reconciliation could not check the books'
  return `${what} for ${minutes(Math.max(0, nowMs - failing.sinceMs))}: it tries again every minute, and its log says why.`
}

export async function statusOf(sources: StatusSources): Promise<DeskStatus> {
  const { chain, scheduler, clock, kernel, engine, margins } = sources
  const timeMs = scheduler.now()
  const state = clockAt(timeMs, clock)

  const symbols: SymbolStatus[] = []
  let bandsDay = Number.MAX_SAFE_INTEGER
  // Everything the chain is asked for is asked at once.
  const [allTerms, statement, places, credit] = await Promise.all([
    Promise.all(INSTRUMENTS.map((instrument) => chain.terms(BigInt(instrument.id)))),
    chain.statement(),
    chain.places(),
    chain.credit(),
  ])
  const { lastDay, openThrough, lastAttestedAt, heartbeatTimeout: timeout } = statement
  // What the attestor's contract answers for "up to date": today is a day that may be opened on.
  const upToDate = BigInt(state.day) <= openThrough
  for (const [index, instrument] of INSTRUMENTS.entries()) {
    const terms = allTerms[index]
    if (!terms) continue
    bandsDay = Math.min(bandsDay, Number(terms.bandDay))
    // A kernel that cannot be reached says nothing calm about a market it does not watch.
    const seen = kernel?.symbols.find((one) => one.symbolId === instrument.id)
    symbols.push({
      symbolId: instrument.id,
      name: instrument.name,
      state: STATE_NAMES[terms.state as keyof typeof STATE_NAMES],
      lock: terms.lock === LOCK.up ? 'up' : terms.lock === LOCK.down ? 'down' : null,
      stress: seen?.level ?? 1,
      alert: seen?.why ?? null,
      closedFor:
        kernel?.health.symbols.find((one) => one.symbolId === instrument.id)?.closedFor ?? null,
    })
  }
  const escapeOpensAtMs = Number(lastAttestedAt + timeout) * 1_000
  const readings = sources.gas

  const alarms: string[] = []
  const services = {
    engine: engine.running,
    riskKernel: kernel?.running ?? false,
    relayer: sources.relayerAlive,
    reconciliation: sources.recon !== null,
  }
  if (!services.riskKernel) alarms.push('The risk kernel is not running: nothing settles.')
  if (!services.relayer) alarms.push('The relayer is not running: nothing reaches the chain.')
  if (!services.engine)
    alarms.push('The engine is not running: no order is taken and nothing is reduced.')
  if (!services.reconciliation) {
    alarms.push(
      'Reconciliation cannot be reached: the statement of the day will not go out, and nothing is held against the providers.',
    )
  }
  // What the risk kernel has been without for ten or fifteen seconds. It has closed nothing for it
  // yet: this is the first sign, and it says when the kernel will close onchain if nothing changes.
  const health = kernel?.health
  if (health) {
    if (health.engine.silent) {
      const left = (health.engine.closesAtMs ?? health.timeMs) - health.timeMs
      alarms.push(
        `The risk kernel has not heard the engine for ${seconds(health.timeMs - health.engine.lastHeardMs)}. ${
          left > 0
            ? `If that lasts, it closes every symbol to new positions onchain in ${seconds(left)}`
            : 'It is closing every symbol to new positions onchain'
        }.`,
      )
    }
    for (const symbol of health.symbols) {
      if (symbol.missing === null) continue
      const since = symbol.noPriceSinceMs ?? symbol.noHedgeSinceMs ?? health.timeMs
      alarms.push(
        withoutAlarm(
          symbol.symbolId,
          symbol.missing,
          health.timeMs - since,
          (symbol.closesAtMs ?? health.timeMs) - health.timeMs,
        ),
      )
    }
  }
  // What the kernel decided about a position and the engine has not done: one line for a symbol and a kind.
  const undone = new Set<string>()
  for (const action of kernel?.overdue ?? []) {
    const name = INSTRUMENTS.find((instrument) => instrument.id === action.symbolId)?.name ?? ''
    undone.add(
      action.kind === 'close a takeover'
        ? `What the desk took over in ${name} has not been closed for more than a minute, though the stock trades again`
        : action.kind === 'reduce for the budget'
          ? `A side of ${name} still stands over its budget, five minutes after the desk could begin to reduce it`
          : action.kind === 'close on request'
            ? `A position in ${name} whose owner asked the desk to close it has stood for more than a minute, though the desk can hedge it`
            : `A ${action.kind === 'reduce' ? 'forced reduction' : 'takeover'} in ${name} has been due for more than a minute and is not done`,
    )
  }
  for (const line of undone) alarms.push(`${line}: ${UNDONE}.`)
  // Somebody who takes the faucet for many addresses is collecting grants. The status names no source: the
  // log of the process that serves the open API does.
  if (sources.faucet && sources.faucet.sources > 0) {
    const { sources: busy, addresses } = sources.faucet
    alarms.push(
      `${busy === 1 ? 'One source has' : `${busy} sources have`} taken the faucet's grant for more than ${DEMO.faucetAddressesOfOneSourceADay} addresses in a day: ${addresses} at the most.`,
    )
  }
  /** Whole dollars, for an alarm. */
  const whole = (amount: bigint): string => (amount / 1_000_000n).toLocaleString('en-US')
  // Profit is paid out of desk capital, and an hour may pay so much. An hour that has paid half of it is
  // either a market that moved far or two keys paying accounts of their own.
  if (
    credit.ceiling > 0n &&
    credit.lastHour * 10_000n >= credit.ceiling * STARTING_VALUES.creditAlarmBps
  ) {
    alarms.push(
      `Clients were paid ${whole(credit.lastHour)} of profit out of desk capital in the last hour, of the ${whole(credit.ceiling)} an hour may pay. Past that no fill that pays a profit settles until the hour has room again. If no move of the market explains it, pause the desk.`,
    )
  }
  // A side of a stock that is nearly full: past its last place nothing new opens on it.
  for (const [index, instrument] of INSTRUMENTS.entries()) {
    const most = Number(allTerms[index]?.sidePositions ?? 0n)
    const held = places.get(instrument.id)
    if (!held || most === 0) continue
    for (const side of ['long', 'short'] as const) {
      if (BigInt(held[side]) * 10_000n < BigInt(most) * STARTING_VALUES.sidePlacesAlarmBps) continue
      alarms.push(
        held[side] >= most
          ? `The ${side} side of ${instrument.name} holds all ${most} positions a side takes: nothing new opens on it until one is closed.`
          : `The ${side} side of ${instrument.name} holds ${held[side]} of the ${most} positions a side takes: past the last nothing new opens on it.`,
      )
    }
  }
  // A count that was made from a close the kernel did not name: somebody else used the risk signer's key, or
  // the timelock set a band. The kernel reduces nobody for such a count.
  const foreign = new Set(
    (kernel?.over ?? []).filter((one) => one.foreignClose).map((one) => one.symbolId),
  )
  for (const symbolId of foreign) {
    const name = INSTRUMENTS.find((instrument) => instrument.id === symbolId)?.name ?? ''
    alarms.push(
      `A side of ${name} stands over its budget by a count that was made from a close the risk kernel did not name: it reduces nobody for it until it has named one.`,
    )
  }
  // The events are the kernel's one source for a request to close, an exit through the hatch and much else.
  const unread = kernel?.eventsUnreadForMs
  if (unread !== null && unread !== undefined) {
    alarms.push(
      `The risk kernel has heard none of the chain's events for ${Math.floor(unread / 1_000)} seconds: it learns of no request to close and no exit through the hatch, and nothing new opens until it reads them again. Look at the node of the events.`,
    )
  }
  // A node of the events may answer, and with nothing. The kernel reads its open positions again with its read
  // of the limits: a change that no event told it of says so.
  const missedAt = kernel?.eventsMissedAtMs
  if (kernel && missedAt !== null && missedAt !== undefined) {
    alarms.push(
      `The risk kernel found a position changed on the chain that none of the chain's events told it of, ${Math.floor((kernel.timeMs - missedAt) / 1_000)} seconds ago: the node of the events answers without them. It reads its open positions again about once a minute, so a request to close is still answered, and nothing new opens until ten minutes after the last such change. Look at the node of the events.`,
    )
  }
  // The capital behind the budgets, or a symbol's share of it, lowered under what the kernel's own sources
  // give at this moment: a statement is the attestor's word alone, and the risk signer's key alone tightens
  // either. A figure the kernel lowered the capital to itself stands no longer once its own has risen past it.
  // The kernel then reduces as far as its own figures ask, and no further.
  const lowered = kernel?.capitalLowered
  if (lowered) {
    alarms.push(
      `The capital behind the budgets onchain, ${whole(lowered.onchain)}, is clearly under the ${whole(lowered.own)} that the risk kernel stands behind now: its own figure of the capital, and no more than the desk capital in the vault or the timelock's figure. Until the two agree again it reduces positions for the budget only as far as its own figure asks, and new positions are held to the lower figure. A statement or one key lowered it, or the kernel did itself and its own figure has risen since, as it does when the insurance fund pays part of a loss: hold it against pnpm capital.`,
    )
  }
  const loweredShare = new Set(
    (kernel?.over ?? [])
      .filter((one) => one.foreignBudget && !foreign.has(one.symbolId))
      .map((one) => one.symbolId),
  )
  if (!lowered) {
    for (const symbolId of loweredShare) {
      const name = INSTRUMENTS.find((instrument) => instrument.id === symbolId)?.name ?? ''
      alarms.push(
        `A side of ${name} stands over a budget that the chain holds lower than the risk kernel's own figures give: one key lowered the capital or the symbol's share of it. Until the two agree again the kernel reduces its positions only as far as its own figures ask.`,
      )
    }
  }
  const unchecked = sources.recon?.unchecked ?? []
  if (unchecked.length > 0) {
    const many = unchecked.length > 1
    alarms.push(
      `The statement${many ? 's' : ''} of day${many ? 's' : ''} ${unchecked.join(', ')} went out without the providers' statements held against the desk's records: the engine could not be read. Reconciliation holds ${many ? 'them' : 'it'} against them as soon as it can read the engine.`,
    )
  }
  const leftOut = sources.recon?.leftOut ?? []
  if (leftOut.length > 0) alarms.push(leftOutAlarm(leftOut.map((one) => one.day)))
  const failing = sources.recon?.failing
  if (failing) alarms.push(reconFailingAlarm(failing, timeMs))
  // Blocks a service went past because the node would not serve their events, by block, with who went past each.
  const passedBy = new Map<number, string[]>()
  const unreadOf = new Map<number, Set<string>>()
  const passedOf = (
    who: string,
    blocks:
      | readonly {
          readonly block: number
          readonly atMs: number
          readonly unread: readonly string[]
        }[]
      | undefined,
  ): void => {
    for (const one of blocks ?? []) {
      if (timeMs - one.atMs >= PASSED_SAID_MS) continue
      passedBy.set(one.block, [...(passedBy.get(one.block) ?? []), who])
      // What one service could not read of a block is what is left unread of it: they ask the same node.
      const unread = unreadOf.get(one.block) ?? new Set<string>()
      for (const piece of one.unread) unread.add(piece)
      unreadOf.set(one.block, unread)
    }
  }
  passedOf('the risk kernel', sources.kernel?.eventsPassed)
  passedOf('the engine', sources.engine.eventsPassed)
  passedOf('reconciliation', sources.recon?.eventsPassed)
  if (passedBy.size > 0) {
    alarms.push(
      eventsPassedAlarm(
        [...passedBy].map(([block, who]) => ({
          block,
          who,
          unread: [...(unreadOf.get(block) ?? [])],
        })),
      ),
    )
  }
  // A watch whose every look has failed for five minutes: its place stands, and nothing it should hear of is heard.
  for (const [who, failing] of [
    ['the risk kernel', sources.kernel?.eventsFailing],
    ['the engine', sources.engine.eventsFailing],
    ['reconciliation', sources.recon?.eventsFailing],
  ] as const) {
    const said = failing ? eventsFailingAlarm(who, failing, timeMs) : null
    if (said !== null) alarms.push(said)
  }
  for (const one of sources.recon?.breaks ?? []) {
    const name = INSTRUMENTS.find((instrument) => instrument.id === one.symbolId)?.name
    alarms.push(
      `Reconciliation found a difference${name ? ` in ${name}` : ''} (${one.kind}${one.venue ? `, ${one.venue}` : ''}): ${name ? 'nothing new is opened in it' : 'it closes no symbol'} until it is cleared.`,
    )
  }
  const escapeInMs = escapeOpensAtMs - timeMs
  if (escapeInMs <= 0) {
    alarms.push('The escape hatch is open: no statement was posted for two simulated days.')
  } else if (!upToDate && state.msIntoDay > ROLL_GRACE_MS) {
    // Reconciliation posts the statement of a day in the first seconds of the next one. Until then a
    // working desk has none, and that is no news.
    alarms.push(
      `The statement of day ${state.day - 1} is not onchain: nothing new can be opened. The escape hatch opens in ${minutes(escapeInMs)}.`,
    )
  }
  if (bandsDay < state.day && state.msIntoDay > ROLL_GRACE_MS) {
    alarms.push(
      `The bands of day ${state.day} are not set: the chain has those of day ${bandsDay}. Nothing new can be opened.`,
    )
  }
  for (const reading of readings) {
    if (reading.low) alarms.push(lowOnGas(reading))
  }
  const { ordinary, urgent } = STARTING_VALUES.feeCapWei
  const baseFeeWei = sources.baseFeeWei
  if (baseFeeWei !== null && baseFeeWei > urgent) {
    alarms.push(
      `The network asks ${gwei(baseFeeWei)} gwei for gas, more than the ${gwei(urgent)} gwei the desk pays at the most. Its keys send nothing until the fee falls: no fill, no forced action and no tightening.`,
    )
  } else if (baseFeeWei !== null && baseFeeWei > ordinary) {
    alarms.push(
      `The network asks ${gwei(baseFeeWei)} gwei for gas, more than the ${gwei(ordinary)} gwei an ordinary transaction of the desk may pay. No new order is filled and no request of a client's is relayed until the fee falls. Forced actions, tightening, the day's roll and a fill that the desk has hedged already are sent up to ${gwei(urgent)} gwei.`,
    )
  }
  const node = sources.node ?? null
  if (node && (node.used >= node.alarmAt || node.turnedAway > 0)) alarms.push(nodeAlarm(node))
  if (node && node.strangers.turnedAway > 0) alarms.push(strangersAlarm(node))
  const turnedAwayByDesk = sources.turnedAwayByDesk ?? 0
  if (turnedAwayByDesk > 0) alarms.push(turnedAwayAlarm(turnedAwayByDesk))
  const ranOut = sources.faucetHour ? faucetAlarm(sources.faucetHour, timeMs) : null
  if (ranOut) alarms.push(ranOut)
  const positions = kernel?.positions ?? null
  const crowded = positions ? positionsAlarm(positions) : null
  if (crowded) alarms.push(crowded)
  const byClass = engine.hedgeShares()
  const floor = engine.shareFloor
  const hedges: HedgeClassStatus[] = ASSET_CLASSES.map((assetClass) => {
    const count = engine.providersOf(assetClass)
    const notional = byClass[assetClass].total
    return {
      assetClass,
      notional,
      providers: count,
      limitInForce: shareRoom(0n, notional, count, floor) !== null,
      note: shareNote(assetClass, count, floor),
    }
  })
  const providers: ProviderStatus[] = margins
    .filter((margin) => margin.usedPx > 0n)
    .map((margin) => ({
      lpId: margin.lpId,
      marginUseBps: (margin.usedPx * 10_000n) / margin.limitPx,
      shares: ASSET_CLASSES.flatMap((assetClass) => {
        const { total, byVenue } = byClass[assetClass]
        const notional = byVenue.get(margin.lpId) ?? 0n
        if (notional === 0n) return []
        // At its limit: it has no room for a hedge that adds to what it holds.
        const atLimit = shareRoom(notional, total, engine.providersOf(assetClass), floor) === 0n
        return [{ assetClass, notional, shareBps: shareOfBps(notional, total), atLimit }]
      }),
    }))
  for (const provider of providers) {
    if (provider.marginUseBps >= RISK.lpMaxMarginUseBps) {
      alarms.push(
        `${provider.lpId} holds margin for ${provider.marginUseBps / 100n}% of what it lets the desk use: no hedge that adds to it goes there.`,
      )
    }
  }
  for (const symbol of symbols) {
    if (symbol.state === 'open') continue
    const limit = symbol.lock === 'up' ? 'upper' : 'lower'
    const why = symbol.lock ? `locked at its ${limit} limit` : (symbol.closedFor ?? 'closed')
    alarms.push(
      `${symbol.name} is ${symbol.state === 'frozen' ? 'frozen' : 'close-only'} (${why}) and stays so until a person reopens it.`,
    )
    // A freeze with a lock outlasts the lock: only the timelock lifts it. While it stands, the escape hatch
    // sends a position out at the far end of the band wherever the last statement says the stock closed
    // locked there, and a statement is the attestor's word alone.
    const seen = kernel?.symbols.find((one) => one.symbolId === symbol.symbolId)
    if (symbol.state === 'frozen' && symbol.lock && seen?.lockEnded) {
      alarms.push(
        `${symbol.name} trades again away from the ${limit} limit it is frozen locked at: its lock has ended and the freeze still stands. While it stands, a statement of the attestor's key alone that says it closed locked there sends a position's exit through the escape hatch to the far end of the band. Lift the freeze through the timelock today: pnpm reopen.`,
      )
    }
  }

  return {
    timeMs,
    day: state.day,
    phase: state.phase,
    services,
    bands: { day: bandsDay, current: bandsDay === state.day },
    statement: {
      lastDay: lastDay === null ? null : Number(lastDay),
      openThrough: Number(openThrough),
      upToDate,
      escapeOpensAtMs,
    },
    gas: readings,
    fee: { baseFeeWei, capWei: { ordinary, urgent } },
    symbols,
    providers,
    hedges,
    node,
    faucet: sources.faucetHour
      ? {
          perHour: sources.faucetHour.perHour,
          perNetworkAddress: sources.faucetHour.perNetworkAddress,
          lastHour: sources.faucetHour.lastHour,
          nextAtMs: sources.faucetHour.nextAtMs,
          ranOutAtMs: sources.faucetHour.ranOutAtMs,
        }
      : null,
    turnedAwayByDesk,
    positions,
    alarms,
  }
}
