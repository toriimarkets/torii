import { BASE_SEPOLIA_CHAIN_ID } from '@desk/sdk'
import { CandleBook, layOutCalendar, Simulator } from '@desk/sim'
import { serveRpc } from '@desk/wire'
import { describeError } from '../wire/errors.ts'
import { simulatorRoutes, warmCandles } from '../wire/ports.ts'
import { callersOf, numberSetting, processBase, run, setting, type Env } from './config.ts'
import { seedProblem } from './settings.ts'

/**
 * The simulator as a process of its own: the simulated market, the exchange and the
 * liquidity providers. It reads no chain and holds no key. What it shows follows from the
 * seed, the clock of the deployment, the events added to it and the orders the desk sent,
 * and it writes the last two down.
 *
 * @throws If the deployment is on the public testnet and the seed is the example's or one
 * that could be guessed: whoever knows the seed knows the prices and the drills to come.
 */
export async function startSimulator(env: Env): Promise<() => Promise<void>> {
  const { clock, scheduler, logger, store, deployment } = processBase('simulator', {
    // It talks to no node. The setting is asked for by what every process starts from.
    ...env,
    DESK_RPC_URL: env.DESK_RPC_URL ?? 'http://127.0.0.1:1',
  })
  const seed = setting(env, 'SIM_SEED')
  if (deployment.chainId === BASE_SEPOLIA_CHAIN_ID) {
    const unfit = seedProblem(seed)
    if (unfit) throw new Error(`The simulator does not start on the public testnet. ${unfit}.`)
  }
  const simulator = new Simulator({ seed, clock }, scheduler, store)
  const candles = new CandleBook(simulator.market, clock)
  const server = await serveRpc({
    port: numberSetting(env, 'DESK_PORT', 8081),
    callers: callersOf(env),
    routes: simulatorRoutes(simulator, scheduler, clock, candles),
    logger,
    describe: describeError,
  })
  logger.info('the simulator is listening', { port: server.port, events: simulator.log.length })
  let closing = false
  // The candles whose first answer walks the most of the path are worked out before a chart asks, and the feed answers
  // meanwhile.
  scheduler.spawn(() => warmCandles(candles, scheduler, logger, () => closing))
  // The calendar of drills is laid out a simulated day ahead, unless this desk is told to have none.
  let stopped = env.DESK_CALENDAR === 'off'
  const layOut = (): void => {
    if (stopped) return
    scheduler.setTimeout(layOut, 5_000)
    const before = simulator.plannedThrough
    layOutCalendar(simulator, clock, scheduler.now())
    if (simulator.plannedThrough !== before) {
      logger.info('the drills of a day are laid out', { day: simulator.plannedThrough })
    }
  }
  layOut()
  return async () => {
    stopped = true
    closing = true
    await server.close()
  }
}

if (import.meta.url === `file://${process.argv[1] ?? ''}`) run('simulator', startSimulator)
