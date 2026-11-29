import { Engine } from '@desk/engine'
import { DEFAULT_VIEW, MarketView } from '@desk/marketdata'
import { APP_NAME, DEMO, INSTRUMENTS, STARTING_VALUES } from '@desk/params'
import { atTheCapWei, GasWatch, type GasAccount, type GasKept } from '@desk/sdk'
import type { Candles, SimEvent } from '@desk/sim'
import { serveRpc } from '@desk/wire'
import { AlertWatch, type AlertsKept } from '../alerts.ts'
import { DeskApi } from '../api/desk-api.ts'
import { DEFAULT_RATE_LIMITS, serveApi } from '../api/server.ts'
import { describeError } from '../wire/errors.ts'
import { FeedReplica } from '../wire/feed.ts'
import {
  deskNodeRequests,
  engineRoutes,
  operatorRoutes,
  remoteRecon,
  remoteRelay,
  remoteRisk,
  remoteVenue,
} from '../wire/ports.ts'
import {
  alertsOf,
  callersOf,
  keySetting,
  numberSetting,
  processBase,
  run,
  type Env,
} from './config.ts'

const KIND = new Map(INSTRUMENTS.map((instrument) => [instrument.id, instrument.kind]))

/** The addresses in a setting such as `0x…,0x…`, in lower case. */
function addressesOf(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((one) => one.trim().toLowerCase())
    .filter((one) => /^0x[0-9a-f]{40}$/.test(one))
}

/**
 * The engine as a process of its own: the desk's key, the books, and the open API, which is
 * the one thing of the desk that the internet reaches. Inside the desk it listens on a
 * second port, for the risk kernel's forced actions and for reconciliation.
 */
export async function startEngine(env: Env): Promise<() => Promise<void>> {
  const base = processBase('engine', env)
  const { scheduler, logger, access, calls, domains, clock, store, deployment } = base
  const simulator = base.peer('SIMULATOR_URL')
  const feed = new FeedReplica({ client: simulator, scheduler, logger })
  const stopFeed = feed.start()
  const risk = remoteRisk(base.peer('KERNEL_URL'), scheduler, logger)
  const relay = remoteRelay(base.peer('RELAYER_URL'), scheduler)
  const engine = new Engine({
    reader: access.reader,
    domains,
    calls,
    deskKey: keySetting(env, 'DESK_SIGNER_PRIVATE_KEY'),
    risk,
    relay,
    venue: remoteVenue(simulator, feed),
    view: new MarketView(
      feed,
      scheduler,
      (symbolId) => DEFAULT_VIEW[KIND.get(symbolId) ?? 'stock'],
    ),
    positions: access.positions,
    watch: access.watch,
    clock,
    scheduler,
    logger,
    store,
  })
  engine.start()

  // Every key that sends transactions must hold test ETH. Their addresses are public: the engine watches them.
  const { operators } = deployment
  const symbols = INSTRUMENTS.length
  // What the desk asks its node: the engine's own count, and what each other service says of its own, by name.
  const counts = deskNodeRequests(
    { name: 'engine', asked: base.nodeRequests, apart: base.nodeRequestsApart },
    [
      { name: 'riskKernel', client: base.peer('KERNEL_URL') },
      { name: 'relayer', client: base.peer('RELAYER_URL') },
      { name: 'reconciliation', client: base.peer('RECON_URL') },
    ],
    scheduler,
  )
  const gas = new GasWatch({
    // The balances of the keys and the network's fee decide nothing the desk sends: read at the public endpoint.
    client: base.background,
    accounts: addressesOf(env.RELAYER_ADDRESS)
      .map((address): GasAccount => ({
        role: 'relayer',
        address: address as `0x${string}`,
        atTheCapWei: atTheCapWei('relayer', symbols),
      }))
      .concat(
        (['riskSigner', 'attestor', 'guardian', 'admin'] as const).map((role) => ({
          role,
          address: operators[role],
          atTheCapWei: atTheCapWei(role, symbols),
        })),
      ),
    scheduler,
    logger: logger.with({ watch: 'gas' }),
    kept: store.slot<GasKept>('gas'),
  })
  const stopGas = gas.start(600_000)

  const bots = Array.from({ length: 8 }, (_unused, index) => env[`BOT_${index + 1}_ADDRESS`])
  const api = new DeskApi(
    {
      deployment,
      engine,
      reader: access.reader,
      limits: access.limits,
      calls,
      domains,
      relay,
      kernel: risk.view,
      positions: risk.positions,
      recon: remoteRecon(base.peer('RECON_URL')),
      margins: feed.margins,
      gas: () => gas.latest,
      baseFee: () => gas.baseFeeWei,
      drills: () => simulator.call<{ atMs: number; event: SimEvent }[]>('sim.begun', []),
      candles: (symbolId, interval) => simulator.call<Candles>('sim.candles', [symbolId, interval]),
      labels: {
        bots: new Set(bots.flatMap((address) => addressesOf(address))),
        // The team's wallets: the keys of the deployment, and whatever else is named.
        team: new Set([
          ...Object.values(operators).map((address) => address.toLowerCase()),
          ...addressesOf(env.TEAM_ADDRESSES),
        ]),
      },
      // The engine's own count, and what the kernel, the relayer and reconciliation say of theirs.
      nodeRequests: counts.used,
      nodeDetail: counts.detail,
      clock,
      scheduler,
      logger,
    },
    {
      // What the node's plan carries, if it is not the plan the starting value was chosen for.
      nodeRequestsAMinute: numberSetting(
        env,
        'DESK_NODE_REQUESTS_A_MINUTE',
        STARTING_VALUES.nodeRequestsAMinute,
      ),
      // The faucet's hour. A desk on one's own machine is told more: everything there comes from one address.
      faucetGrantsAnHour: numberSetting(env, 'DESK_FAUCET_GRANTS_AN_HOUR', DEMO.faucetGrantsAnHour),
      faucetGrantsOfOneSourceAnHour: numberSetting(
        env,
        'DESK_FAUCET_GRANTS_OF_ONE_ADDRESS_AN_HOUR',
        DEMO.faucetGrantsOfOneSourceAnHour,
      ),
      // The session keys of one network address's hour, told more on one's own machine the same way.
      sessionKeysOfOneSourceAnHour: numberSetting(
        env,
        'DESK_SESSION_KEYS_OF_ONE_ADDRESS_AN_HOUR',
        DEMO.sessionKeysOfOneSourceAnHour,
      ),
    },
  )
  // Reconciliation is the one that tells a person what needs one. If it is reconciliation that has
  // stopped, the engine says so.
  const askRecon = remoteRecon(base.peer('RECON_URL'))
  const alerts = alertsOf(env)
  const stopAlerts = alerts
    ? new AlertWatch({
        read: async () => {
          await askRecon()
          return []
        },
        send: alerts.send,
        mostCharacters: alerts.mostCharacters,
        ...(alerts.goesOn === undefined ? {} : { goesOn: alerts.goesOn }),
        unreadable:
          'Reconciliation does not answer: no statement goes out, and no other alert reaches you.',
        scheduler,
        logger,
        title: APP_NAME,
        kept: store.slot<AlertsKept>('alert-watch'),
      }).start()
    : undefined
  const inside = await serveRpc({
    port: numberSetting(env, 'DESK_PORT', 8081),
    callers: callersOf(env),
    // The operator's two routes beside the engine's: the open API keeps who is turned away and who asks.
    routes: { ...engineRoutes(engine), ...operatorRoutes(api) },
    logger,
    describe: describeError,
  })
  const open = await serveApi({
    api,
    onHistory: (listener) => {
      engine.history.on(listener)
    },
    port: numberSetting(env, 'DESK_API_PORT', 8080),
    scheduler,
    logger,
    limits: {
      ...DEFAULT_RATE_LIMITS,
      faucet: [numberSetting(env, 'DESK_FAUCET_PER_MINUTE', DEFAULT_RATE_LIMITS.faucet[0]), 60_000],
    },
    ...(env.DESK_CLIENT_ADDRESS_HEADER
      ? { clientAddressHeader: env.DESK_CLIENT_ADDRESS_HEADER }
      : {}),
  })
  logger.info('the engine is listening', { inside: inside.port, api: open.port })
  // The take profits and stop losses: a request whose level the reference price reaches is sent, as its account would.
  const stopLevels = api.watchLevels()
  return async () => {
    stopLevels()
    engine.stop()
    stopAlerts?.()
    stopFeed()
    stopGas()
    await Promise.all([inside.close(), open.close()])
  }
}

if (import.meta.url === `file://${process.argv[1] ?? ''}`) run('engine', startEngine)
