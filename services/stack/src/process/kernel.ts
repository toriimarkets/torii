import { DEFAULT_VIEW, MarketView } from '@desk/marketdata'
import { INSTRUMENTS, STARTING_VALUES } from '@desk/params'
import { RiskKernel } from '@desk/risk'
import { serveRpc } from '@desk/wire'
import { describeError } from '../wire/errors.ts'
import { FeedReplica } from '../wire/feed.ts'
import { kernelRoutes, nodeRoutes, remoteExecutor, remoteHedgeView } from '../wire/ports.ts'
import { callersOf, keySetting, numberSetting, processBase, run, type Env } from './config.ts'

const KIND = new Map(INSTRUMENTS.map((instrument) => [instrument.id, instrument.kind]))

/**
 * The risk kernel as a process of its own: its own key, its own connection to a node, its
 * own copy of the market and its own disk. It asks the liquidity providers itself and takes
 * nobody's word for what the desk holds.
 */
export async function startKernel(env: Env): Promise<() => Promise<void>> {
  const base = processBase('kernel', env)
  const { scheduler, logger, access, calls, domains, clock, store } = base
  const riskKey = keySetting(env, 'RISK_SIGNER_PRIVATE_KEY')
  const simulator = base.peer('SIMULATOR_URL')
  const feed = new FeedReplica({ client: simulator, scheduler, logger })
  const stopFeed = feed.start()
  const kernel = new RiskKernel({
    // What the node's plan carries, as the engine is told it: the answers to requests to close have a share of it.
    nodeRequestsAMinute: numberSetting(
      env,
      'DESK_NODE_REQUESTS_A_MINUTE',
      STARTING_VALUES.nodeRequestsAMinute,
    ),
    reader: access.reader,
    domains,
    calls,
    riskKey,
    sender: base.sender(riskKey),
    view: new MarketView(
      feed,
      scheduler,
      (symbolId) => DEFAULT_VIEW[KIND.get(symbolId) ?? 'stock'],
    ),
    hedges: remoteHedgeView(simulator),
    positions: access.positions,
    watch: access.watch,
    limits: access.limits,
    clock,
    scheduler,
    logger,
    store,
    // The desk's own bots: only they open positions in the stock that the limit lock is played in.
    bots: new Set(
      Array.from({ length: 8 }, (_unused, index) => env[`BOT_${index + 1}_ADDRESS`])
        .filter((address): address is string => address !== undefined && address !== '')
        .map((address) => address.toLowerCase()),
    ),
  })
  kernel.setExecutor(remoteExecutor(base.peer('ENGINE_URL')))
  await kernel.start()
  const server = await serveRpc({
    port: numberSetting(env, 'DESK_PORT', 8081),
    callers: callersOf(env),
    routes: { ...kernelRoutes(kernel), ...nodeRoutes(base.nodeRequests, base.nodeRequestsApart) },
    logger,
    describe: describeError,
  })
  logger.info('the risk kernel is listening', { port: server.port })
  return async () => {
    kernel.stop()
    stopFeed()
    await server.close()
  }
}

if (import.meta.url === `file://${process.argv[1] ?? ''}`) run('kernel', startKernel)
