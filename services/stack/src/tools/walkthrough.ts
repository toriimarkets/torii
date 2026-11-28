import { silentLogger, systemScheduler } from '@desk/runtime'
import { deskCalls, testnetChain, TxSender } from '@desk/sdk'
import { rpcClient } from '@desk/wire'
import { createPublicClient, http, isHex } from 'viem'
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { RemoteDesk } from '../api/remote.ts'
import { runWalkthrough, WALK_STEPS, type AloneOptions, type WalkStep } from '../walkthrough.ts'
import { deployment, explorerLink, flag, need } from './setup.ts'

/**
 * `pnpm walkthrough`: the demo path against the desk whose addresses are in `.env`, through
 * its open API, with a place to look at every transaction.
 *
 *   pnpm walkthrough
 *   pnpm walkthrough --night                 also waits for the simulated evening
 *   pnpm walkthrough --leave-out budget-full,hedge-reject
 *
 * It trades with the labelled bot accounts and with nobody else's key. The two drills that
 * are events of the market need the operator's way to the simulator. The one transaction
 * that is sent to be refused needs the desk signer's key and a key with gas, the
 * deployer's. Without either, that step is left out and the walk-through says so.
 */
const args = process.argv.slice(2)
if (args.includes('--help')) {
  console.log('usage: pnpm walkthrough [--night] [--leave-out <steps>]\n')
  console.log(`steps: ${WALK_STEPS.join(', ')}`)
  process.exit(0)
}

/** A key of `.env` by the name of its setting, if it is there and is one. */
function keyOf(name: string): PrivateKeyAccount | undefined {
  const value = process.env[name]
  return value && isHex(value) && value.length === 66 ? privateKeyToAccount(value) : undefined
}

const bots: PrivateKeyAccount[] = []
for (let index = 1; index <= 8; index += 1) {
  const bot = keyOf(`BOT_${index}_PRIVATE_KEY`)
  if (bot) bots.push(bot)
}
const [first, second, ...others] = bots
if (!first || !second) {
  console.error('The walk-through trades with BOT_1_PRIVATE_KEY and BOT_2_PRIVATE_KEY of .env.')
  process.exit(2)
}

const leaveOut = (flag(args, '--leave-out') ?? '')
  .split(',')
  .map((one) => one.trim())
  .filter((one) => one !== '')
const unknown = leaveOut.filter((one) => !(WALK_STEPS as readonly string[]).includes(one))
if (unknown.length > 0) {
  console.error(`There is no step "${unknown[0] ?? ''}". The steps: ${WALK_STEPS.join(', ')}`)
  process.exit(2)
}

const desk = new RemoteDesk(need('DESK_API_URL'))
const record = deployment()

const simulatorUrl = process.env.DESK_SIMULATOR_URL
const operatorToken = process.env.OPERATOR_TOKEN
const simulator =
  simulatorUrl && operatorToken
    ? rpcClient({
        baseUrl: simulatorUrl,
        token: operatorToken,
        callee: 'simulator',
        scheduler: systemScheduler,
      })
    : undefined

let alone: AloneOptions | undefined
const deskSigner = keyOf('DESK_SIGNER_PRIVATE_KEY')
const withGas = keyOf('DEPLOYER_PRIVATE_KEY')
const rpcUrl = process.env.DESK_RPC_URL ?? process.env.BASE_SEPOLIA_RPC_URL
if (deskSigner && withGas && rpcUrl) {
  const chain = testnetChain(record.chainId, rpcUrl)
  alone = {
    calls: deskCalls(record),
    deskSigner,
    sender: new TxSender({
      public: createPublicClient({ chain, transport: http(rpcUrl) }),
      account: withGas,
      chain,
      scheduler: systemScheduler,
      logger: silentLogger,
    }),
  }
}

const rule = '-'.repeat(100)
console.log(rule)
console.log(`${record.name}: decide the worst-case loss first.`)
console.log('Testnet simulation. Simulated prices. Test tokens have no value.')
console.log(
  'No real stocks, derivatives or money are involved. Not an offer of any financial product or service.',
)
console.log(rule)
console.log(`The walk-through of the desk at ${desk.http.baseUrl}, chain ${record.chainId}.`)

try {
  const result = await runWalkthrough({
    desk,
    first,
    second,
    bots: others,
    ...(simulator ? { simulator } : {}),
    ...(alone ? { alone } : {}),
    link: (hash) => explorerLink(record.chainId, hash),
    print: {
      step: (number, title) => {
        console.log(`\n${String(number).padStart(2)}. ${title}`)
      },
      line: (text) => {
        console.log(`    ${text}`)
      },
    },
    leaveOut: leaveOut as WalkStep[],
    night: args.includes('--night'),
  })
  const sent = result.transactions.filter((one) => !one.reverted).length
  const refused = result.transactions.length - sent
  const left = result.steps.filter((one) => !one.ran)
  console.log(`\n${rule}`)
  console.log(
    `${sent} transactions of the two accounts settled, and ${refused === 1 ? '1 was' : `${refused} were`} sent to be refused. The fills of the budget drill are not in that count. Steps left out: ${left.length === 0 ? 'none' : left.map((one) => one.name).join(', ')}.`,
  )
  console.log(
    "The day's turn, the daily statement and the limit lock take simulated days: the desk shows them by itself, on its calendar of drills.",
  )
  console.log(rule)
} catch (error) {
  console.error(
    `\nThe walk-through stopped: ${error instanceof Error ? error.message : String(error)}`,
  )
  process.exit(1)
}
