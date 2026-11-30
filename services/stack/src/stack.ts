import { Engine } from '@desk/engine'
import type { LocalChain } from '@desk/localchain'
import { DEFAULT_VIEW, MarketView, type MarketFeed } from '@desk/marketdata'
import { INSTRUMENTS, STARTING_VALUES, type ClockConfig } from '@desk/params'
import { Recon, type BreakSink, type DeskRecords, type ProviderBooks } from '@desk/recon'
import { Relayer, type RelayApi } from '@desk/relayer'
import { RiskKernel, type ForcedExecutor, type HedgeView, type RiskApi } from '@desk/risk'
import {
  memoryStore,
  RecentCount,
  silentLogger,
  type Journal,
  type Logger,
  type Scheduler,
  type Segments,
  type Slot,
  type Store,
} from '@desk/runtime'
import {
  atTheCapWei,
  chainAccess,
  deskCalls,
  DeskReader,
  domainsOf,
  GasWatch,
  NotSentError,
  SENDING_ROLES,
  TxSender,
  type DeskCalls,
  type Domains,
  type GasKept,
  type HedgeVenue,
} from '@desk/sdk'
import { instrumentOf, simFeed, Simulator, type Volatility } from '@desk/sim'
import type { PrivateKeyAccount } from 'viem/accounts'
import {
  hedgeVenueOf,
  hedgeViewOf,
  PROVIDER_IDS,
  providerBooksOf,
  providerTerms,
} from './adapters.ts'

/** The services of the desk. Each is a process of its own on a host, and a thing that can be killed here. */
export type ServiceName = 'simulator' | 'relayer' | 'kernel' | 'engine' | 'recon'

/** Who asks the local chain without being the desk: a test, and the clients it plays. */
const NOT_THE_DESK: ReadonlySet<string> = new Set(['test', 'clients'])

/** Every service of the desk, running in one process against one chain. */
export interface Stack {
  readonly chain: LocalChain
  readonly scheduler: Scheduler
  readonly logger: Logger
  readonly clock: ClockConfig
  readonly reader: DeskReader
  readonly calls: DeskCalls
  readonly domains: Domains
  /**
   * The services as they are now. After a service was killed and started again, the name
   * gives the new one: whoever keeps the old one in a variable holds something dead.
   */
  readonly simulator: Simulator
  readonly relayer: Relayer
  readonly kernel: RiskKernel
  readonly engine: Engine
  readonly recon: Recon
  /** The test ETH of every key that sends transactions. It is read every ten minutes and warns below the floor. */
  readonly gas: GasWatch
  /**
   * The requests of the desk to its node in the minutes its budget is held over. As processes each
   * service counts its own and the engine adds them up. Here they are counted where they are made.
   * What a test and its clients ask is not the desk's.
   */
  readonly nodeRequests: () => number
  /** Whether a service is running: it was not killed, or it was started again. */
  readonly up: (service: ServiceName) => boolean
  /**
   * Takes a service away as a crash does. It stops in the middle of whatever it was doing:
   * nothing it had asked for comes back to it, it asks for nothing more, it writes nothing
   * more down, none of its timers fires again, and what it held in memory is gone. What it
   * had already sent stays sent.
   */
  readonly kill: (service: ServiceName) => void
  /**
   * Starts a service again, as a new process would: with nothing in memory, on what the one
   * before it wrote down, and on the chain.
   */
  readonly start: (service: ServiceName) => Promise<void>
  /** Stops every service. The chain is the caller's to stop. */
  readonly stop: () => void
}

export interface StackOptions {
  /** Everything random in the simulator derives from this text. */
  readonly seed?: string
  /** How much the simulated prices move. A scenario test holds a price still with it. */
  readonly volatility?: Volatility
  /**
   * Where a symbol's simulated price starts, by symbol id, instead of at its seed. The
   * chain must have been deployed with the same base prices.
   */
  readonly startPx?: Readonly<Record<number, bigint>>
  readonly logger?: Logger
  /**
   * Wraps what the risk kernel sees at the liquidity providers. A test uses it to show the
   * kernel a loss at a provider that the simulator would not produce by itself.
   */
  readonly kernelHedges?: (inner: HedgeView) => HedgeView
  /**
   * Wraps the prices as the risk kernel sees them. A test uses it to leave the kernel without a
   * price of its own while the engine still has one.
   */
  readonly kernelView?: (inner: MarketView) => MarketView
  /**
   * Wraps the relayer as the engine reaches it. A test uses it to lose a transaction on the
   * way to the chain, or to have one revert after it was sent.
   */
  readonly engineRelay?: (inner: RelayApi) => RelayApi
  /**
   * Wraps the liquidity providers as the engine reaches them. A test uses it to show the
   * engine a margin account that is nearly used up.
   */
  readonly engineVenue?: (inner: HedgeVenue) => HedgeVenue
  /**
   * Wraps the liquidity providers as reconciliation reads them. A test uses it to show
   * reconciliation a statement that differs from the desk's records.
   */
  readonly reconProviders?: (inner: ProviderBooks) => ProviderBooks
  /**
   * Wraps the engine's records as reconciliation reads them. A test uses it to show reconciliation
   * books that an engine in other hands would show, with what it names as on its way.
   */
  readonly reconDesk?: (inner: DeskRecords) => DeskRecords
  /**
   * Where each service writes down what must outlive it. Default: memory that lasts as long
   * as this stack, so that a service started again finds what the one before it wrote.
   */
  readonly stores?: Partial<Record<ServiceName, Store>>
  /**
   * The desk's own labelled bots, by address in lower case: the risk kernel lets only them open
   * positions in the stock that the calendar's limit lock is played in. Default: none.
   */
  readonly bots?: { readonly has: (account: string) => boolean }
}

/** Whether one start of a service is still there, and who waits for an answer from it. */
interface Life {
  gone: boolean
  /** Calls to this service that are on their way: each is told when the service goes. */
  readonly waiting: Set<() => void>
  /** Settles when the service goes. */
  readonly ended: Promise<void>
  readonly end: () => void
}

const never = <T>(): Promise<T> => new Promise<T>(() => undefined)
const nothing = (): void => undefined

/**
 * Time, as one start of a service has it. A process that was killed does nothing more: its
 * timers do not fire, its sleepers do not wake, and nobody waits for what it had asked for.
 * Without this a service that is "killed" here would go on living in its timers, and virtual
 * time would wait for answers that no longer have anybody to go to.
 */
function schedulerFor(scheduler: Scheduler, life: Life): Scheduler {
  const whileAlive = (callback: () => void) => (): void => {
    if (!life.gone) callback()
  }
  return {
    now: scheduler.now,
    setTimeout: (callback, delayMs) => scheduler.setTimeout(whileAlive(callback), delayMs),
    clearTimeout: scheduler.clearTimeout,
    sleep: (delayMs) =>
      new Promise((resolve) => {
        scheduler.setTimeout(whileAlive(resolve), delayMs)
      }),
    track: (work) => {
      // Waited for until it is done, or until whoever asked is gone.
      void scheduler.track(Promise.race([work.then(nothing, nothing), life.ended]))
      return work
    },
    spawn: (work) => {
      scheduler.spawn(async () => {
        try {
          await work()
        } catch (error) {
          // What fails in a process that is gone fails nowhere.
          if (!life.gone) throw error
        }
      })
    },
  }
}
const LOST = 'the connection was lost before an answer came'

/**
 * A call from one service to another, as it goes over a network.
 *
 * A caller that is gone gets nothing back. A service that cannot be reached refuses the
 * call. And if the service goes while the call is on its way, the caller gets an error
 * that says nothing about what the service did with it.
 */
function call<T>(
  caller: Life,
  callee: Life | undefined,
  refused: () => Error,
  work: () => Promise<T>,
): Promise<T> {
  if (caller.gone) return never()
  if (!callee || callee.gone) return Promise.reject(refused())
  return new Promise<T>((resolve, reject) => {
    const lost = (): void => {
      if (!caller.gone) reject(new Error(LOST))
    }
    callee.waiting.add(lost)
    work().then(
      (value) => {
        callee.waiting.delete(lost)
        if (!caller.gone && !callee.gone) resolve(value)
      },
      (error: unknown) => {
        callee.waiting.delete(lost)
        if (!caller.gone && !callee.gone)
          reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

/** A store that a service which is gone can no longer write to. */
function storeOf(store: Store, life: Life): Store {
  return {
    journal: <T>(name: string): Journal<T> => {
      const journal = store.journal<T>(name)
      return {
        append: (record) => {
          if (!life.gone) journal.append(record)
        },
        read: () => journal.read(),
      }
    },
    slot: <T>(name: string): Slot<T> => {
      const slot = store.slot<T>(name)
      return {
        write: (value) => {
          if (!life.gone) slot.write(value)
        },
        read: () => slot.read(),
      }
    },
    segments: <T>(name: string): Segments<T> => {
      const segments = store.segments<T>(name)
      return {
        current: () => segments.current(),
        append: (record) => {
          if (!life.gone) segments.append(record)
        },
        roll: (to) => (life.gone ? segments.current() : segments.roll(to)),
        each: (part, visit) => {
          segments.each(part, visit)
        },
        list: () => segments.list(),
        dropBelow: (part) => {
          if (!life.gone) segments.dropBelow(part)
        },
      }
    },
  }
}

/**
 * Starts the simulator, the relayer, the risk kernel, the engine and reconciliation in
 * this process, on a local chain that has the contracts.
 *
 * This is how the tests and the terminal demo run the desk. Each service still gets what
 * it would have as a process of its own: its key, its connection to a node, its view of the
 * market, its own index of positions and its own store. Nothing is shared but the chain and
 * the simulated world outside. A service reaches another only through what the other offers
 * over a network, so each can be killed and started again by itself.
 */
export async function startStack(
  chain: LocalChain,
  scheduler: Scheduler,
  options: StackOptions = {},
): Promise<Stack> {
  const logger = options.logger ?? silentLogger
  const { deployment, operators } = chain
  const clock: ClockConfig = {
    epochMs: deployment.epoch * 1_000,
    daySeconds: deployment.daySeconds,
  }
  const stores: Record<ServiceName, Store> = {
    simulator: options.stores?.simulator ?? memoryStore(),
    relayer: options.stores?.relayer ?? memoryStore(),
    kernel: options.stores?.kernel ?? memoryStore(),
    engine: options.stores?.engine ?? memoryStore(),
    recon: options.stores?.recon ?? memoryStore(),
  }
  // What the desk's clients and the tests read the chain with. Each service has a connection of its own.
  const reader = new DeskReader(chain.clientsFor('clients').public, deployment, scheduler.track)
  const asked = new RecentCount(scheduler.now, STARTING_VALUES.nodeRequestsOverMinutes * 60_000)
  chain.onRequest((who) => {
    if (!NOT_THE_DESK.has(who)) asked.note()
  })
  const calls = deskCalls(deployment)
  const domains = domainsOf(deployment)

  const lives: Partial<Record<ServiceName, Life>> = {}
  const running: {
    simulator?: Simulator
    relayer?: Relayer
    kernel?: RiskKernel
    engine?: Engine
    recon?: Recon
  } = {}
  const lifeOf = (service: ServiceName): Life | undefined => lives[service]
  const isUp = (service: ServiceName): boolean => lives[service]?.gone === false

  /**
   * One start of a service's way to the chain, over a connection of its own, with a key its
   * sender, and with the store that the starts before it wrote to.
   */
  const connect = (name: ServiceName, life: Life) => {
    const client = chain.clientsFor(name === 'kernel' ? 'risk' : name, () => life.gone).public
    const store = storeOf(stores[name], life)
    const own = schedulerFor(scheduler, life)
    const access = chainAccess({
      client,
      deployment,
      clock,
      scheduler: own,
      logger: logger.with({ service: name }),
      // A local node serves any stretch of blocks in one request.
      maxRangeBlocks: 1_000_000n,
      store,
    })
    return {
      ...access,
      store,
      scheduler: own,
      // With the service's store: a start of the service carries on what the start before it left waiting.
      sender: (account: PrivateKeyAccount): TxSender =>
        new TxSender({
          public: client,
          account,
          chain: chain.chain,
          scheduler: own,
          logger: logger.with({ service: name }),
          store,
        }),
    }
  }

  // ---------------------------------------------------------------- what each service is to the others

  /** The simulated market as a service sees it: nothing at all while the simulator is away. */
  const feedFor = (life: Life): MarketFeed => {
    const feed = (): MarketFeed | undefined =>
      !life.gone && isUp('simulator') && running.simulator
        ? simFeed(running.simulator, scheduler)
        : undefined
    return {
      // Who quotes what is known to the desk, whether or not anybody is quoting.
      sourcesFor: (symbolId) =>
        running.simulator ? simFeed(running.simulator, scheduler).sourcesFor(symbolId) : [],
      bookOf: (sourceId, symbolId) => feed()?.bookOf(sourceId, symbolId) ?? null,
      officialClose: (symbolId, day) => feed()?.officialClose(symbolId, day) ?? null,
      closedLocked: (symbolId, day) => feed()?.closedLocked(symbolId, day) ?? null,
      exDividend: (symbolId, day) => feed()?.exDividend(symbolId, day) ?? 0n,
    }
  }
  const viewFor = (life: Life): MarketView =>
    new MarketView(
      feedFor(life),
      scheduler,
      (symbolId) => DEFAULT_VIEW[instrumentOf(symbolId).kind],
    )
  const unreachable = (what: string) => (): Error => new Error(`${what} cannot be reached`)

  /** The liquidity providers, as the engine reaches them. */
  const venueFor = (life: Life): HedgeVenue => {
    const to = <T>(work: (venue: HedgeVenue) => Promise<T>): Promise<T> =>
      call(life, lifeOf('simulator'), unreachable('the liquidity providers'), () => {
        if (!running.simulator) throw new Error('the liquidity providers cannot be reached')
        return work(hedgeVenueOf(running.simulator))
      })
    const now = (): HedgeVenue | undefined =>
      isUp('simulator') && running.simulator ? hedgeVenueOf(running.simulator) : undefined
    const venue: HedgeVenue = {
      execute: (order) => to((inner) => inner.execute(order)),
      orderOf: (name, orderId, sentAtMs) => to((inner) => inner.orderOf(name, orderId, sentAtMs)),
      positions: () => to((inner) => inner.positions()),
      borrowFeeBps: (name) => now()?.borrowFeeBps(name) ?? 0n,
      margin: (name, change) => now()?.margin(name, change) ?? { usedPx: 0n, limitPx: 0n },
    }
    return options.engineVenue ? options.engineVenue(venue) : venue
  }
  /** The liquidity providers, as the risk kernel asks them itself. */
  const hedgesFor = (life: Life): HedgeView => {
    const to = <T>(work: (view: HedgeView) => Promise<T>): Promise<T> =>
      call(life, lifeOf('simulator'), unreachable('the liquidity providers'), () => {
        if (!running.simulator) throw new Error('the liquidity providers cannot be reached')
        return work(hedgeViewOf(running.simulator))
      })
    const view: HedgeView = {
      netPositions: () => to((inner) => inner.netPositions()),
      record: (venue, reportId) => to((inner) => inner.record(venue, reportId)),
      accounts: () => to((inner) => inner.accounts()),
      maxBorrowFeeBps: () => to((inner) => inner.maxBorrowFeeBps()),
    }
    return options.kernelHedges ? options.kernelHedges(view) : view
  }
  /** The liquidity providers, as reconciliation reads their accounts and their statements. */
  const providersFor = (life: Life): ProviderBooks => {
    const to = <T>(work: (books: ProviderBooks) => Promise<T>): Promise<T> =>
      call(life, lifeOf('simulator'), unreachable('the liquidity providers'), () => {
        if (!running.simulator) throw new Error('the liquidity providers cannot be reached')
        return work(providerBooksOf(running.simulator))
      })
    const books: ProviderBooks = {
      ids: PROVIDER_IDS,
      accounts: () => to((inner) => inner.accounts()),
      statement: (lpId, day) => to((inner) => inner.statement(lpId, day)),
      // What was agreed is the desk's to know. It does not ask the provider for it.
      terms: providerTerms,
    }
    return options.reconProviders ? options.reconProviders(books) : books
  }
  /** The desk's own records, as reconciliation reads them from the engine. */
  const deskFor = (life: Life): DeskRecords => {
    const to = <T>(work: (engine: Engine) => T): Promise<T> =>
      call(life, lifeOf('engine'), unreachable('the engine'), () => {
        if (!running.engine) throw new Error('the engine cannot be reached')
        return Promise.resolve(work(running.engine))
      })
    const records: DeskRecords = {
      executions: (fromMs, toMs) => to((engine) => engine.executions(fromMs, toMs)),
      books: () => to((engine) => engine.booksNow()),
    }
    return options.reconDesk ? options.reconDesk(records) : records
  }
  /** The risk kernel, as reconciliation tells it where a difference stands. */
  const breaksFor = (life: Life): BreakSink => ({
    breaks: (symbolIds) =>
      call(life, lifeOf('kernel'), unreachable('the risk kernel'), () => {
        if (!running.kernel) throw new Error('the risk kernel cannot be reached')
        running.kernel.noteBreaks(symbolIds)
        return Promise.resolve()
      }),
    standing: () =>
      call(life, lifeOf('kernel'), unreachable('the risk kernel'), () => {
        if (!running.kernel) throw new Error('the risk kernel cannot be reached')
        return Promise.resolve(running.kernel.standingPositions())
      }),
  })
  /** The risk kernel, as the engine reaches it. A kernel that is away answers nothing, and says so by silence. */
  const riskFor = (life: Life): RiskApi => {
    const kernel = (): RiskKernel | undefined =>
      !life.gone && isUp('kernel') ? running.kernel : undefined
    const to = <T>(work: (kernel: RiskKernel) => Promise<T>): Promise<T> =>
      call(life, lifeOf('kernel'), unreachable('the risk kernel'), () => {
        if (!running.kernel) throw new Error('the risk kernel cannot be reached')
        return work(running.kernel)
      })
    return {
      alive: () => kernel()?.alive() ?? false,
      heartbeat: () => {
        kernel()?.heartbeat()
      },
      preTrade: (request) => to((inner) => inner.preTrade(request)),
      cosign: (request) => to((inner) => inner.cosign(request)),
      cosignLock: (request) => to((inner) => inner.cosignLock(request)),
      lockEnded: (lockHash, why) => {
        kernel()?.lockEnded(lockHash, why)
      },
      release: (reservationId) => {
        kernel()?.release(reservationId)
      },
      cosignForced: (request) => to((inner) => inner.cosignForced(request)),
      cosignInterest: (request) => to((inner) => inner.cosignInterest(request)),
      standing: () => to((inner) => inner.standing()),
      // A kernel that is away says nothing calm about a market it does not watch.
      stressOf: (symbolId) => kernel()?.stressOf(symbolId) ?? 1,
    }
  }
  /** The relayer, as the engine reaches it. */
  const relayFor = (life: Life): RelayApi => {
    const to = <T>(label: string, work: (relayer: Relayer) => Promise<T>): Promise<T> =>
      call(
        life,
        lifeOf('relayer'),
        // A relayer that cannot be reached has sent nothing.
        () => new NotSentError(label, 'the relayer cannot be reached'),
        () => {
          if (!running.relayer) throw new NotSentError(label, 'the relayer cannot be reached')
          return work(running.relayer)
        },
      )
    const relay: RelayApi = {
      alive: () => (!life.gone && isUp('relayer') ? (running.relayer?.alive() ?? false) : false),
      submit: async (request) => {
        const sent = await to(request.label, (inner) => inner.relay(request))
        const asked = lifeOf('relayer')
        return {
          ...sent,
          // The relayer watches for the block. If it goes, nobody says what became of the transaction.
          wait: () => call(life, asked, unreachable('the relayer'), () => sent.wait()),
        }
      },
      faucet: (to_) => to('faucet', (inner) => inner.faucet(to_)),
    }
    return options.engineRelay ? options.engineRelay(relay) : relay
  }
  /** The engine, as the risk kernel has it carry out what the kernel decides. */
  const executorFor = (life: Life): ForcedExecutor => {
    const to = (work: (engine: Engine) => Promise<void>): Promise<void> =>
      call(life, lifeOf('engine'), unreachable('the engine'), () => {
        if (!running.engine) throw new Error('the engine cannot be reached')
        return work(running.engine)
      })
    return {
      forceReduce: (account, symbolId, size) =>
        to((engine) => engine.forceReduce(account, symbolId, size)),
      reduceForBudget: (account, symbolId, size) =>
        to((engine) => engine.reduceForBudget(account, symbolId, size)),
      closeOnRequest: (account, symbolId, size) =>
        to((engine) => engine.closeOnRequest(account, symbolId, size)),
      takeOver: (account, symbolId) => to((engine) => engine.takeOver(account, symbolId)),
      settleTakeover: (symbolId, isLong, size) =>
        to((engine) => engine.settleTakeover(symbolId, isLong, size)),
      lookForExits: () => to((engine) => engine.lookForExits()),
    }
  }

  // ---------------------------------------------------------------- starting a service

  const begin = (service: ServiceName): Life => {
    let end = nothing
    const ended = new Promise<void>((resolve) => {
      end = resolve
    })
    const life: Life = { gone: false, waiting: new Set(), ended, end }
    lives[service] = life
    return life
  }
  const starters: Record<ServiceName, () => Promise<void>> = {
    simulator: () => {
      const life = begin('simulator')
      running.simulator = new Simulator(
        {
          seed: options.seed ?? 'desk',
          clock,
          ...(options.volatility ? { volatility: options.volatility } : {}),
          ...(options.startPx ? { startPx: options.startPx } : {}),
        },
        schedulerFor(scheduler, life),
        storeOf(stores.simulator, life),
      )
      return Promise.resolve()
    },
    relayer: () => {
      const life = begin('relayer')
      const own = connect('relayer', life)
      running.relayer = new Relayer({
        sender: own.sender(operators.relayer),
        reader: own.reader,
        calls,
        relaysTo: [deployment.contracts.settlement, deployment.contracts.vault],
        scheduler: own.scheduler,
        logger: logger.with({ service: 'relayer' }),
      })
      return Promise.resolve()
    },
    kernel: async () => {
      const life = begin('kernel')
      const own = connect('kernel', life)
      const kernel = new RiskKernel({
        reader: own.reader,
        domains,
        calls,
        riskKey: operators.riskSigner,
        sender: own.sender(operators.riskSigner),
        view: options.kernelView ? options.kernelView(viewFor(life)) : viewFor(life),
        hedges: hedgesFor(life),
        positions: own.positions,
        watch: own.watch,
        limits: own.limits,
        clock,
        scheduler: own.scheduler,
        logger: logger.with({ service: 'risk' }),
        store: own.store,
        ...(options.bots ? { bots: options.bots } : {}),
      })
      running.kernel = kernel
      // The kernel decides which positions must be reduced or taken over. The engine does it.
      kernel.setExecutor(executorFor(life))
      await kernel.start()
    },
    engine: () => {
      const life = begin('engine')
      const own = connect('engine', life)
      running.engine = new Engine({
        reader: own.reader,
        domains,
        calls,
        deskKey: operators.deskSigner,
        risk: riskFor(life),
        relay: relayFor(life),
        venue: venueFor(life),
        view: viewFor(life),
        positions: own.positions,
        watch: own.watch,
        clock,
        scheduler: own.scheduler,
        logger: logger.with({ service: 'engine' }),
        store: own.store,
      })
      running.engine.start()
      return Promise.resolve()
    },
    recon: () => {
      const life = begin('recon')
      const own = connect('recon', life)
      running.recon = new Recon({
        reader: own.reader,
        calls,
        sender: own.sender(operators.attestor),
        positions: own.positions,
        providers: providersFor(life),
        relayer: operators.relayer.address,
        desk: deskFor(life),
        risk: breaksFor(life),
        view: viewFor(life),
        clock,
        scheduler: own.scheduler,
        logger: logger.with({ service: 'recon' }),
        store: own.store,
      })
      running.recon.start()
      return Promise.resolve()
    },
  }
  const stoppers: Record<ServiceName, () => void> = {
    simulator: () => undefined,
    relayer: () => running.relayer?.stop(),
    kernel: () => running.kernel?.stop(),
    engine: () => running.engine?.stop(),
    recon: () => running.recon?.stop(),
  }

  for (const service of ['simulator', 'relayer', 'kernel', 'engine', 'recon'] as const) {
    await starters[service]()
  }

  // Every key that sends transactions must hold test ETH: a guardian without gas cannot pause, a risk
  // signer without gas cannot roll the day, an attestor without gas lets the escape hatch open.
  const gas = new GasWatch({
    client: chain.clientsFor('gas').public,
    accounts: SENDING_ROLES.map((role) => ({
      role,
      address: operators[role].address,
      atTheCapWei: atTheCapWei(role, INSTRUMENTS.length),
    })),
    scheduler,
    logger: logger.with({ service: 'gas' }),
    // With the engine's records, as the engine's process keeps it.
    kept: stores.engine.slot<GasKept>('gas'),
  })
  // Ten minutes: a balance falls by a few transactions' gas in that time, and the floor is far above that.
  const stopGas = gas.start(600_000)

  const the = <T>(service: ServiceName, value: T | undefined): T => {
    if (!value) throw new Error(`the ${service} was never started`)
    return value
  }
  return {
    chain,
    scheduler,
    logger,
    clock,
    reader,
    calls,
    domains,
    gas,
    get simulator() {
      return the('simulator', running.simulator)
    },
    get relayer() {
      return the('relayer', running.relayer)
    },
    get kernel() {
      return the('kernel', running.kernel)
    },
    get engine() {
      return the('engine', running.engine)
    },
    get recon() {
      return the('recon', running.recon)
    },
    nodeRequests: () => asked.count,
    up: isUp,
    kill: (service) => {
      const life = lives[service]
      if (!life || life.gone) return
      life.gone = true
      life.end()
      stoppers[service]()
      // Whoever waits for an answer from it gets none.
      for (const lost of [...life.waiting]) lost()
      life.waiting.clear()
      logger.warn('a service was killed', { service })
    },
    start: async (service) => {
      if (isUp(service)) return
      await starters[service]()
      logger.warn('a service was started again', { service })
    },
    stop: () => {
      for (const service of ['engine', 'kernel', 'recon', 'relayer'] as const) stoppers[service]()
      stopGas()
    },
  }
}
