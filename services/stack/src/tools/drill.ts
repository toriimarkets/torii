import { spawnSync } from 'node:child_process'
import { DEMO } from '@desk/params'
import { systemScheduler } from '@desk/runtime'
import { DRILL_TEXT, DRILLS, type DrillName, type DrillParams, type SimEvent } from '@desk/sim'
import { rpcClient } from '@desk/wire'
import { isHex } from 'viem'
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { RemoteClient } from '../api/remote-client.ts'
import { RemoteDesk } from '../api/remote.ts'
import { budgetFullDrill, budgetFullSellBack } from '../drills/budget-full.ts'
import { kernelDownDrill } from '../drills/kernel-down.ts'
import { appName, checkPrefix } from '../process/host.ts'
import { flag, need } from './setup.ts'

/**
 * `pnpm drill <name>`: starts a drill on the desk whose addresses are in `.env`.
 *
 *   pnpm drill list
 *   pnpm drill lp-outlier [--lp LP-03]
 *   pnpm drill hedge-reject
 *   pnpm drill lp-disconnect [--both]
 *   pnpm drill fast-market
 *   pnpm drill limit-lock [--side down]
 *   pnpm drill budget-full [--symbol 11] [--sell-back]
 *   pnpm drill kernel-down
 *
 * The first five are events of the simulated world, and go to the simulator with the
 * operator's token. Filling a budget is orders of the labelled bot accounts through the
 * open API. Stopping the risk kernel is done to its machine with the host's own tool, which
 * the operator has signed in: this command runs that tool, and a bot account shows what an
 * order is answered meanwhile.
 */
const args = process.argv.slice(2)
const name = args[0]

function usage(): never {
  console.log(
    'usage: pnpm drill <name> [--symbol <id>] [--lp <id>] [--side up|down] [--both] [--sell-back]\n',
  )
  for (const drill of DRILLS) console.log(`  ${drill.padEnd(14)} ${DRILL_TEXT[drill]}`)
  console.log(
    `  ${'budget-full'.padEnd(14)} Labelled bot accounts fill one stock's budget through the open API. With --sell-back they only sell back what they still hold of it.`,
  )
  console.log(
    `  ${'kernel-down'.padEnd(14)} The risk kernel's machine is stopped on its host, and started again.`,
  )
  process.exit(name === 'list' ? 0 : 2)
}

if (name === undefined || name === 'list' || name === '--help') usage()

const symbol = flag(args, '--symbol')
if (name === 'budget-full') {
  const bots: PrivateKeyAccount[] = []
  for (let index = 1; index <= 8; index += 1) {
    const key = process.env[`BOT_${index}_PRIVATE_KEY`]
    if (key && isHex(key) && key.length === 66) bots.push(privateKeyToAccount(key))
  }
  if (bots.length < 6) {
    console.error(
      'This drill needs at least six of BOT_1_PRIVATE_KEY to BOT_8_PRIVATE_KEY in .env.',
    )
    process.exit(2)
  }
  const desk = new RemoteDesk(need('DESK_API_URL'))
  const say = (line: string): void => {
    console.log(line)
  }
  const which = symbol === undefined ? {} : { symbolId: Number(symbol) }
  try {
    if (args.includes('--sell-back')) {
      // What a drill could not sell at its end: the bots sell it now, a bot at a time, within the node's room.
      const sold = await budgetFullSellBack({ desk, bots, ...which, say })
      process.exit(sold.left.length === 0 ? 0 : 1)
    }
    const outcome = await budgetFullDrill({ desk, bots, ...which, say })
    process.exit(
      outcome.refusal && outcome.acceptedWithMoreMargin && outcome.left.length === 0 ? 0 : 1,
    )
  } catch (error) {
    console.error(
      `The drill stopped: ${error instanceof Error ? error.message : String(error)}\n` +
        'If a bot still holds shares of it, `pnpm drill budget-full --sell-back` sells them back.',
    )
    process.exit(1)
  }
}

if (name === 'kernel-down') {
  const prefix = process.env.HOST_APP_PREFIX
  if (!prefix) {
    console.error(
      'This drill stops the machine of the risk kernel on its host, so it needs HOST_APP_PREFIX in .env.\n' +
        "On a desk of one's own machine, services/stack/test/processes.test.ts plays it with SIGKILL.",
    )
    process.exit(2)
  }
  const bot = process.env.BOT_1_PRIVATE_KEY
  if (!bot || !isHex(bot) || bot.length !== 66) {
    console.error('This drill trades with BOT_1_PRIVATE_KEY of .env.')
    process.exit(2)
  }
  const app = appName(checkPrefix(prefix), 'kernel')
  const cli = process.env.DESK_HOST_CLI ?? 'fly'
  /** Runs the host's tool with its own sign-in and nothing of `.env`. */
  const host = (...parts: string[]): string => {
    const result = spawnSync(cli, [...parts, '--app', app], {
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
      encoding: 'utf8',
    })
    if (result.error || result.status !== 0) {
      throw new Error(
        `${cli} ${parts.join(' ')} failed: ${result.error?.message ?? result.stderr.trim()}`,
      )
    }
    return result.stdout
  }
  try {
    const machines = host('machine', 'list', '--quiet')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /^[0-9a-f]{8,}$/.test(line))
    const [machine] = machines
    if (machines.length !== 1 || !machine) {
      throw new Error(`${app} has ${machines.length} machines where the drill expects one`)
    }
    const desk = new RemoteDesk(need('DESK_API_URL'))
    const pair = (await desk.symbols()).symbols.find((symbol) => symbol.kind === 'fx')
    if (!pair) throw new Error('the desk lists no currency pair')
    const outcome = await kernelDownDrill({
      client: new RemoteClient(desk, await desk.config(), privateKeyToAccount(bot), {
        origin: 'drill: kernel down',
      }),
      symbolId: pair.id,
      size: 1_000n,
      stop: () => {
        host('machine', 'stop', machine)
        return Promise.resolve()
      },
      start: () => {
        host('machine', 'start', machine)
        return Promise.resolve()
      },
      say: (line) => {
        console.log(line)
      },
    })
    process.exit(outcome.refused && outcome.alarmed && outcome.filledAgain ? 0 : 1)
  } catch (error) {
    console.error(
      `The drill stopped: ${error instanceof Error ? error.message : String(error)}\n` +
        `If the kernel's machine is stopped, start it: ${cli} machine start <id> --app ${app}`,
    )
    process.exit(1)
  }
}

if (!DRILLS.includes(name as DrillName)) usage()
// A lock pays whoever holds both sides of the stock that locks. It is played in the stock that is set aside
// for it, in which only the desk's own bots open positions. In another stock it is the operator's to answer for.
if (name === 'limit-lock' && symbol !== undefined && Number(symbol) !== DEMO.drillStockId) {
  console.log(
    `A limit lock outside the stock set aside for it (symbol ${DEMO.drillStockId}): whoever holds both sides of symbol ${symbol} is paid the move by the desk.`,
  )
}
const side = flag(args, '--side')
const lp = flag(args, '--lp')
const params: DrillParams = {
  ...(symbol === undefined ? {} : { symbolId: Number(symbol) }),
  ...(lp === undefined ? {} : { lpId: lp }),
  ...(side === 'down' ? { side: 'down' as const } : {}),
  ...(args.includes('--both') ? { both: true } : {}),
}
const simulator = rpcClient({
  baseUrl: need('DESK_SIMULATOR_URL'),
  token: need('OPERATOR_TOKEN'),
  callee: 'simulator',
  scheduler: systemScheduler,
})
try {
  const started = await simulator.call<{ text: string; events: SimEvent[] }>('sim.drill', [
    name,
    params,
  ])
  console.log(`Drill started: ${started.text}`)
  for (const event of started.events) {
    const when =
      'fromMs' in event
        ? `from ${new Date(event.fromMs).toISOString()} to ${new Date(event.toMs).toISOString()}`
        : 'day' in event
          ? `simulated day ${event.day}`
          : ''
    console.log(`  ${event.kind} ${when}`)
  }
} catch (error) {
  console.error(
    `The drill was not started: ${error instanceof Error ? error.message : String(error)}`,
  )
  process.exit(1)
}
