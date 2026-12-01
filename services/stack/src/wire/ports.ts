import type { BooksNow, Engine } from '@desk/engine'
import { DEMO, INSTRUMENTS, type ClockConfig } from '@desk/params'
import type { BreakSink, DeskRecords, ProviderBooks, Recon, ReconLatest } from '@desk/recon'
import type { RelayApi, Relayer } from '@desk/relayer'
import type {
  ForcedExecutor,
  HedgeView,
  KernelView,
  RiskApi,
  RiskKernel,
  StressLevel,
} from '@desk/risk'
import type { Logger, Scheduler } from '@desk/runtime'
import {
  InvalidRequestError,
  NotSentError,
  type HedgeVenue,
  type SendRequest,
  type SentTransaction,
  type TxOutcome,
} from '@desk/sdk'
import {
  CandleBook,
  DRILL_TEXT,
  drillEvents,
  DRILLS,
  isCandleInterval,
  WARMED_INTERVALS,
  type DrillName,
  type DrillParams,
  type SimEvent,
  type Simulator,
} from '@desk/sim'
import { expose, remote, UnreachableError, type Route, type RpcClient } from '@desk/wire'
import type { Address, Hex } from 'viem'
import {
  hedgeVenueOf,
  hedgeViewOf,
  PROVIDER_IDS,
  providerBooksOf,
  providerTerms,
} from '../adapters.ts'
import type { DeskApi } from '../api/desk-api.ts'
import { snapshotOf, type FeedReplica } from './feed.ts'

/**
 * What each service offers to the others when each is a process of its own, and how each of
 * the others holds it.
 *
 * The names of the callers are the names of the services, and `operator` for the person who
 * runs the drills. Every route names who it is offered to: the engine may trade with the
 * simulated providers and may not read their statements, reconciliation may read them and
 * may not trade, and nobody but the operator adds an event to the simulated market.
 */
export const CALLERS = ['engine', 'kernel', 'recon', 'relayer', 'simulator', 'operator'] as const
export type Caller = (typeof CALLERS)[number]

type Routes = Record<string, Route>

/** What a drill was told, read strictly: anything that is not one of its settings is a malformed request. */
function drillParams(given: unknown): DrillParams {
  if (given === undefined || given === null) return {}
  if (typeof given !== 'object' || Array.isArray(given)) {
    throw new InvalidRequestError('what a drill is told is an object')
  }
  const { symbolId, lpId, side, both, ...rest } = given as Record<string, unknown>
  const unknown = Object.keys(rest)
  if (unknown.length > 0)
    throw new InvalidRequestError(`a drill has no setting "${unknown[0] ?? ''}"`)
  if (symbolId !== undefined && !Number.isSafeInteger(symbolId)) {
    throw new InvalidRequestError('symbolId is a whole number')
  }
  if (lpId !== undefined && typeof lpId !== 'string') {
    throw new InvalidRequestError('lpId names a liquidity provider')
  }
  if (side !== undefined && side !== 'up' && side !== 'down') {
    throw new InvalidRequestError('side is up or down')
  }
  if (both !== undefined && typeof both !== 'boolean') {
    throw new InvalidRequestError('both is true or false')
  }
  return {
    ...(symbolId === undefined ? {} : { symbolId: symbolId as number }),
    ...(lpId === undefined ? {} : { lpId }),
    ...(side === undefined ? {} : { side }),
    ...(both === undefined ? {} : { both }),
  }
}
const only = (...callers: Caller[]): readonly string[] => callers

// ---------------------------------------------------------------------- the node

/**
 * What a service has asked its node in the minutes the desk's budget is held over, as the budget counts it, and what it
 * asked the public endpoint apart from it. Every service that has a node offers both to the engine, which adds them up
 * for the open API.
 */
export function nodeRoutes(asked: () => number, apart: () => number = () => 0): Routes {
  return {
    'node.asked': { allow: only('engine'), handle: () => asked() },
    'node.apart': { allow: only('engine'), handle: () => apart() },
  }
}

/** What each service asked, by its name, and what all of them asked of the public endpoint apart from the budget. */
export interface NodeDetail {
  /** What each service asked in the window, as the budget counts it. */
  readonly byService: Readonly<Record<string, number>>
  /** What all of them asked the public endpoint in the window that the budget does not count. */
  readonly apart: number
}

/** A service whose count the engine adds up: its name, and how to ask it. */
export interface CountedService {
  readonly name: string
  readonly client: RpcClient
}

/**
 * What the whole desk has asked its node: the engine's own count, and what each other service says of its own. The
 * others are asked at most once in `everyMs`. One that does not answer counts as it last said: it has not asked less
 * for being away. One that does not offer what it asked apart, a service of an older image, has asked nothing apart.
 */
export function deskNodeRequests(
  own: { readonly name: string; readonly asked: () => number; readonly apart: () => number },
  others: readonly CountedService[],
  scheduler: Scheduler,
  everyMs = 1_000,
): { readonly used: () => Promise<number>; readonly detail: () => NodeDetail } {
  const last = others.map(() => 0)
  const lastApart = others.map(() => 0)
  let askedAtMs = Number.NEGATIVE_INFINITY
  let asking: Promise<void> | undefined
  const counted = (said: unknown): said is number =>
    typeof said === 'number' && Number.isFinite(said) && said >= 0
  const ask = async (): Promise<void> => {
    await Promise.all(
      others.map(async (other, index) => {
        try {
          const said = await other.client.call<unknown>('node.asked', [])
          if (counted(said)) last[index] = said
        } catch {
          // As it last said.
        }
        try {
          const said = await other.client.call<unknown>('node.apart', [])
          if (counted(said)) lastApart[index] = said
        } catch {
          // As it last said.
        }
      }),
    )
    askedAtMs = scheduler.now()
  }
  return {
    used: async () => {
      if (scheduler.now() - askedAtMs >= everyMs) {
        asking ??= ask().finally(() => {
          asking = undefined
        })
      }
      if (asking) await asking
      return own.asked() + last.reduce((sum, count) => sum + count, 0)
    },
    detail: () => ({
      byService: Object.fromEntries([
        [own.name, own.asked()],
        ...others.map((other, index) => [other.name, last[index] ?? 0] as const),
      ]),
      apart: own.apart() + lastApart.reduce((sum, count) => sum + count, 0),
    }),
  }
}

// ---------------------------------------------------------------------- the simulator

/** How long the warm-up of the candles waits after each day of the path it works out: the feed answers meanwhile. */
const WARM_PAUSE_MS = 10

/** The instant the candles of a chart end at: a second before now, so that a chart shows no move before the desk can quote it. */
const candlesAsOf = (scheduler: Scheduler) => (): number => scheduler.now() - DEMO.candlesBehindMs

/**
 * Works out the candles of the long intervals for every symbol ahead of any request (`CandleBook.warm`), a day of the
 * path at a time with a pause after each, and says in the log how long it took. For the simulator as a process, once it
 * listens: a chart's first answer after a restart does not wait for sixty days of the path.
 * @param stopped Asked before each symbol and interval: once the process stops, nothing more is begun.
 */
export function warmCandles(
  candles: CandleBook,
  scheduler: Scheduler,
  logger: Logger,
  stopped: () => boolean,
): Promise<void> {
  const startedMs = scheduler.now()
  return candles
    .warm(
      INSTRUMENTS.map((instrument) => instrument.id),
      WARMED_INTERVALS,
      candlesAsOf(scheduler),
      () => scheduler.sleep(WARM_PAUSE_MS),
      stopped,
    )
    .then(
      (done) => {
        logger.info('the candles of the long intervals are worked out', {
          intervals: WARMED_INTERVALS,
          worked: done,
          ms: scheduler.now() - startedMs,
        })
      },
      (error: unknown) => {
        // A chart's own request works out what it lacks all the same.
        logger.warn('the candles of the long intervals were not all worked out', {
          error: error instanceof Error ? error.message : String(error),
        })
      },
    )
}

/**
 * What the simulator offers: the feed to all, trading and the candles of a chart to the engine, its records to the kernel
 * and to reconciliation.
 * @param candles The candles it answers with: the process warms them once it listens.
 */
export function simulatorRoutes(
  simulator: Simulator,
  scheduler: Scheduler,
  clock: ClockConfig,
  candles: CandleBook = new CandleBook(simulator.market, clock),
): Routes {
  const venue = hedgeVenueOf(simulator)
  const view = hedgeViewOf(simulator)
  const books = providerBooksOf(simulator)
  return {
    'feed.snapshot': {
      allow: only('engine', 'kernel', 'recon'),
      handle: () => snapshotOf(simulator, scheduler, clock),
    },
    // The simulated price in candles, up to a second before now, so that a chart shows no move before the desk can quote
    // it: the engine serves it to the open API's charts. What a first answer lacks, as many days of the path for a day's
    // candles, is worked out a day of the path at a time, and the simulator answers its feed in between.
    'sim.candles': {
      allow: only('engine'),
      handle: async ([symbolId, interval]) => {
        if (!INSTRUMENTS.some((one) => one.id === symbolId) || !isCandleInterval(interval)) {
          throw new InvalidRequestError(
            'candles are of a symbol the desk lists, in 1m, 5m, 15m, 1h, 4h, 8h or 1d',
          )
        }
        const asOf = candlesAsOf(scheduler)
        await candles.fill(symbolId as number, interval, asOf, () => scheduler.sleep(0))
        return candles.candles(symbolId as number, interval, asOf())
      },
    },
    ...expose('venue', venue, ['execute', 'orderOf', 'positions'], only('engine')),
    ...expose('view', view, ['record', 'accounts', 'maxBorrowFeeBps'], only('kernel')),
    // A map does not cross the wire. Its entries do.
    'view.netPositions': {
      allow: only('kernel'),
      handle: async () => [...(await view.netPositions())],
    },
    ...expose('books', books, ['accounts', 'statement'], only('recon')),
    'sim.addEvent': {
      allow: only('operator'),
      handle: ([event]) => {
        simulator.addEvent(event as SimEvent)
        return simulator.log.length
      },
    },
    'sim.drill': {
      allow: only('operator'),
      handle: ([name, params]) => {
        if (!DRILLS.includes(name as DrillName)) {
          throw new InvalidRequestError(`there is no drill called ${String(name)}`)
        }
        // A second from now: a timed event must not begin in the past.
        const events = drillEvents(
          simulator,
          clock,
          name as DrillName,
          scheduler.now() + 1_000,
          drillParams(params),
        )
        for (const event of events) simulator.addEvent(event)
        return { text: DRILL_TEXT[name as DrillName], events }
      },
    },
    // The whole log is the operator's. The engine, which serves the open API, is told what has begun.
    'sim.log': { allow: only('operator'), handle: () => simulator.log },
    'sim.begun': { allow: only('operator', 'engine'), handle: () => simulator.begun },
  }
}

/** The simulated providers, as the engine sends them its orders from a process of its own. */
export function remoteVenue(client: RpcClient, feed: FeedReplica): HedgeVenue {
  const there = remote<Pick<HedgeVenue, 'execute' | 'orderOf' | 'positions'>>(client, 'venue', [
    'execute',
    'orderOf',
    'positions',
  ])
  return {
    execute: (order) => there.execute(order),
    // An order nobody knows of comes back as null over the wire.
    orderOf: async (venue, orderId, sentAtMs) =>
      (await there.orderOf(venue, orderId, sentAtMs)) ?? undefined,
    positions: () => there.positions(),
    borrowFeeBps: feed.borrowFeeBps,
    margin: feed.margin,
  }
}

/** The providers' own records, as the risk kernel asks for them from a process of its own. */
export function remoteHedgeView(client: RpcClient): HedgeView {
  const there = remote<Pick<HedgeView, 'record' | 'accounts' | 'maxBorrowFeeBps'>>(client, 'view', [
    'record',
    'accounts',
    'maxBorrowFeeBps',
  ])
  return {
    netPositions: async () =>
      new Map(await client.call<[number, bigint][]>('view.netPositions', [])),
    record: async (venue, reportId) => (await there.record(venue, reportId)) ?? undefined,
    accounts: () => there.accounts(),
    maxBorrowFeeBps: () => there.maxBorrowFeeBps(),
  }
}

/** The providers' accounts and statements, as reconciliation reads them from a process of its own. */
export function remoteProviderBooks(client: RpcClient): ProviderBooks {
  const there = remote<Pick<ProviderBooks, 'accounts' | 'statement'>>(client, 'books', [
    'accounts',
    'statement',
  ])
  return {
    ids: PROVIDER_IDS,
    accounts: () => there.accounts(),
    statement: (lpId, day) => there.statement(lpId, day),
    terms: providerTerms,
  }
}

// ---------------------------------------------------------------------- the risk kernel

/** What the engine hears back when it says it is there: how strained the kernel takes each symbol to be. */
export interface Heartbeat {
  readonly stress: readonly (readonly [symbolId: number, level: StressLevel])[]
  /** The positions that stand at the desk and how many may stand at once, by the kernel's count. */
  readonly positions: { readonly standing: number; readonly atOnce: number }
  /**
   * Which stand, by `account:symbol`, which of them were read with a size or are on their way (`held`), and the network
   * addresses at their share: for the open API alone.
   */
  readonly shares: {
    readonly keys: readonly string[]
    readonly held: readonly string[]
    readonly fullSources: readonly string[]
  }
}

/** What the risk kernel says of the positions that stand, for the open API to refuse at no cost what it would refuse. */
export type PositionsTold = Heartbeat['positions'] & Heartbeat['shares']

/** What the risk kernel offers: its signature and its view to the engine, and a place for reconciliation to report breaks. */
export function kernelRoutes(kernel: RiskKernel): Routes {
  return {
    'risk.heartbeat': {
      allow: only('engine'),
      handle: (): Heartbeat => {
        kernel.heartbeat()
        return {
          stress: INSTRUMENTS.map(
            (instrument) => [instrument.id, kernel.stressOf(instrument.id)] as const,
          ),
          positions: kernel.positions(),
          shares: kernel.positionShares(),
        }
      },
    },
    ...expose(
      'risk',
      kernel,
      ['preTrade', 'cosign', 'cosignLock', 'cosignForced', 'cosignInterest', 'view'],
      only('engine'),
    ),
    'risk.release': {
      allow: only('engine'),
      handle: ([reservationId]) => {
        kernel.release(String(reservationId))
      },
    },
    'risk.lockEnded': {
      allow: only('engine'),
      handle: ([lockHash, why]) => {
        kernel.lockEnded(
          lockHash as Hex,
          why === 'the price left the order' ? 'the price left the order' : 'no hedge',
        )
      },
    },
    'risk.breaks': {
      allow: only('recon'),
      handle: ([symbolIds]) => {
        kernel.noteBreaks((symbolIds as unknown[]).map(Number))
      },
    },
    'risk.standing': {
      allow: only('recon', 'engine'),
      handle: (): string[] => kernel.standingPositions(),
    },
  }
}

/** How long the engine takes the kernel's last word to stand. After that the kernel counts as gone. */
const HEARD_FOR_MS = 3_000

/**
 * The risk kernel, as the engine holds it from a process of its own.
 *
 * The engine says it is there once a second, and each answer carries the kernel's stress
 * levels. What the engine asks without waiting, whether the kernel is there and how
 * strained a symbol is, it answers from the last of those: a kernel that has not answered
 * for three seconds is not there, and a kernel that is not there says nothing calm.
 */
export function remoteRisk(
  client: RpcClient,
  scheduler: Scheduler,
  logger: Logger,
): RiskApi & {
  readonly view: () => Promise<KernelView>
  /** The kernel's count of the positions that stand, and their shares, as its last heartbeat said. Null: not heard. */
  readonly positions: () => PositionsTold | null
} {
  const there = remote<
    Pick<RiskApi, 'preTrade' | 'cosign' | 'cosignLock' | 'cosignForced' | 'cosignInterest'> & {
      view: () => Promise<KernelView>
    }
  >(client, 'risk', ['preTrade', 'cosign', 'cosignLock', 'cosignForced', 'cosignInterest', 'view'])
  let heardAtMs = Number.NEGATIVE_INFINITY
  let stress = new Map<number, StressLevel>()
  let positions: PositionsTold | null = null
  let asking = false
  const heard = (): boolean => scheduler.now() - heardAtMs <= HEARD_FOR_MS
  return {
    alive: heard,
    heartbeat: () => {
      if (asking) return
      asking = true
      scheduler.spawn(async () => {
        try {
          const answer = await client.call<Heartbeat>('risk.heartbeat', [], 2_000)
          if (!heard()) logger.info('the risk kernel answers')
          stress = new Map(answer.stress)
          positions = { ...answer.positions, ...answer.shares }
          heardAtMs = scheduler.now()
        } catch {
          // Not heard: `alive` says so once the last answer is three seconds old.
        } finally {
          asking = false
        }
      })
    },
    preTrade: (request) => there.preTrade(request),
    cosign: (request) => there.cosign(request),
    cosignLock: (request) => there.cosignLock(request),
    lockEnded: (lockHash, why) => {
      // If the kernel does not hear of it, what the lock held lapses with the lock's own time.
      client.call('risk.lockEnded', [lockHash, why], 2_000).catch(() => undefined)
    },
    release: (reservationId) => {
      // Given back when it is not needed. If the kernel does not hear of it, the room lapses by itself.
      client.call('risk.release', [reservationId], 2_000).catch(() => undefined)
    },
    cosignForced: (request) => there.cosignForced(request),
    cosignInterest: (request) => there.cosignInterest(request),
    standing: async () => {
      const keys = await client.call<unknown>('risk.standing', [], 5_000)
      // An answer of another shape says nothing: the charge of the night waits for one that does.
      if (!Array.isArray(keys) || !keys.every((key): key is string => typeof key === 'string')) {
        throw new Error('the risk kernel did not say which positions stand')
      }
      return keys
    },
    stressOf: (symbolId) => (heard() ? (stress.get(symbolId) ?? 0) : 1),
    view: () => there.view(),
    positions: () => (heard() ? positions : null),
  }
}

/** The risk kernel, as reconciliation tells it where a difference stands. */
export function remoteBreaks(client: RpcClient): BreakSink {
  return {
    breaks: async (symbolIds) => {
      await client.call('risk.breaks', [symbolIds])
    },
    standing: async () => {
      const keys = await client.call<unknown>('risk.standing', [])
      return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === 'string') : []
    },
  }
}

// ---------------------------------------------------------------------- the engine

/** What the engine offers inside the desk: forced actions to the kernel, its records to reconciliation. */
export function engineRoutes(engine: Engine): Routes {
  return {
    ...expose(
      'executor',
      engine,
      [
        'forceReduce',
        'reduceForBudget',
        'closeOnRequest',
        'takeOver',
        'settleTakeover',
        'lookForExits',
      ],
      only('kernel'),
    ),
    'desk.executions': {
      allow: only('recon'),
      handle: ([fromMs, toMs]) => engine.executions(Number(fromMs), Number(toMs)),
    },
    'desk.books': {
      allow: only('recon'),
      handle: () => engine.booksNow().map((book) => ({ ...book, hedge: [...book.hedge] })),
    },
  }
}

/**
 * What the operator asks of the open API in the engine's process: who is turned away and who asked
 * the node for the most, and to turn addresses away for a day. Nobody but the operator may: the
 * open API itself offers neither, and the list names network addresses, which are somebody's.
 */
export function operatorRoutes(api: Pick<DeskApi, 'turnAway' | 'visitors'>): Routes {
  return {
    'operator.visitors': { allow: only('operator'), handle: () => api.visitors() },
    'operator.turnAway': {
      allow: only('operator'),
      handle: ([addresses]) => api.turnAway(addresses),
    },
  }
}

/** The engine, as the risk kernel has it carry out what the kernel decides. A forced action may take as long as a fill has to settle. */
export function remoteExecutor(client: RpcClient): ForcedExecutor {
  const long = 60_000
  return {
    forceReduce: (account, symbolId, size) =>
      client.call('executor.forceReduce', [account, symbolId, size], long),
    reduceForBudget: (account, symbolId, size) =>
      client.call('executor.reduceForBudget', [account, symbolId, size], long),
    closeOnRequest: (account, symbolId, size) =>
      client.call('executor.closeOnRequest', [account, symbolId, size], long),
    takeOver: (account, symbolId) => client.call('executor.takeOver', [account, symbolId], long),
    settleTakeover: (symbolId, isLong, size) =>
      client.call('executor.settleTakeover', [symbolId, isLong, size], long),
    lookForExits: () => client.call('executor.lookForExits', [], long),
  }
}

/** The desk's own records, as reconciliation reads them from the engine. */
export function remoteDesk(client: RpcClient): DeskRecords {
  return {
    executions: (fromMs, toMs) => client.call('desk.executions', [fromMs, toMs]),
    books: async () =>
      (
        await client.call<(Omit<BooksNow, 'hedge'> & { hedge: [string, bigint][] })[]>(
          'desk.books',
          [],
        )
      ).map((book) => ({ ...book, hedge: new Map(book.hedge) })),
  }
}

// ---------------------------------------------------------------------- the relayer

/** A transaction the relayer sent is asked about for this long. After that the relayer forgets its hash. */
const SENT_KEPT_MS = 600_000

/** What the relayer offers the engine: to send, to wait for a block, and the faucet. */
export function relayerRoutes(relayer: Relayer, scheduler: Scheduler): Routes {
  const sent = new Map<Hex, { readonly transaction: SentTransaction; readonly atMs: number }>()
  const keep = (transaction: SentTransaction): { hash: Hex; label: string } => {
    const now = scheduler.now()
    sent.set(transaction.hash, { transaction, atMs: now })
    for (const [hash, one] of sent) {
      if (now - one.atMs > SENT_KEPT_MS) sent.delete(hash)
    }
    return { hash: transaction.hash, label: transaction.label }
  }
  return {
    'relay.ping': { allow: only('engine'), handle: () => relayer.alive() },
    'relay.submit': {
      allow: only('engine'),
      // The engine's word is taken for the call and for nothing else: see `Relayer.relay`.
      handle: async ([request]) => keep(await relayer.relay(request as SendRequest)),
    },
    'relay.faucet': {
      allow: only('engine'),
      handle: async ([to]) => keep(await relayer.faucet(to as Address)),
    },
    'relay.wait': {
      allow: only('engine'),
      handle: ([hash]): Promise<TxOutcome> => {
        const one = sent.get(hash as Hex)
        // A relayer that started again does not know what the one before it sent. The chain does.
        if (!one) throw new Error('the relayer does not know this transaction')
        return one.transaction.wait()
      },
    },
  }
}

/**
 * The relayer, as the engine holds it from a process of its own.
 *
 * What the engine must know of a transaction it handed over is whether it was sent. A
 * relayer that nothing reached did not send it, and the engine is told so in the one way it
 * understands. A call that may have arrived says nothing, and the engine asks the chain.
 */
export function remoteRelay(client: RpcClient, scheduler: Scheduler): RelayApi {
  let heardAtMs = Number.NEGATIVE_INFINITY
  let asking = false
  const ping = (): void => {
    scheduler.setTimeout(ping, 1_000)
    if (asking) return
    asking = true
    scheduler.spawn(async () => {
      try {
        if (await client.call<boolean>('relay.ping', [], 2_000)) heardAtMs = scheduler.now()
      } catch {
        // Not heard.
      } finally {
        asking = false
      }
    })
  }
  ping()
  const hand = async (
    name: 'relay.submit' | 'relay.faucet',
    argument: unknown,
    label: string,
  ): Promise<SentTransaction> => {
    let answer: { hash: Hex; label: string }
    try {
      answer = await client.call(name, [argument], 20_000)
    } catch (error) {
      if (error instanceof UnreachableError && error.delivered === false) {
        throw new NotSentError(label, 'the relayer cannot be reached')
      }
      throw error
    }
    return {
      ...answer,
      wait: () => client.call<TxOutcome>('relay.wait', [answer.hash], 90_000),
    }
  }
  return {
    alive: () => scheduler.now() - heardAtMs <= HEARD_FOR_MS,
    submit: (request) => hand('relay.submit', request, request.label),
    faucet: (to) => hand('relay.faucet', to, 'faucet'),
  }
}

// ---------------------------------------------------------------------- reconciliation

/** What reconciliation offers the engine: its last statement and the breaks that stand, for the page of the books. */
export function reconRoutes(recon: Recon): Routes {
  return { 'recon.latest': { allow: only('engine'), handle: () => recon.latest() } }
}

export function remoteRecon(client: RpcClient): () => Promise<ReconLatest> {
  return () => client.call<ReconLatest>('recon.latest', [])
}
