import { ONCHAIN } from '@desk/params'
import { jsonLogger, systemScheduler } from '@desk/runtime'
import { deskCalls, limitsAbi, testnetChain, TxSender, vaultAbi } from '@desk/sdk'
import { createPublicClient, http, isHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { raiseCapital } from '../capital.ts'
import { deployment, explorerLink, flag, need } from './setup.ts'

/**
 * `pnpm capital`: the capital behind the budgets.
 *
 * Every loss budget is a share of one figure that the limits contract keeps. The risk kernel
 * lowers that figure by itself after a loss, and a statement by a step of the figure at the most.
 * A statement brings it back up as far as the vault holds desk capital. Beyond that nothing
 * raises it but this command: a higher capital loosens every budget, and loosening is a
 * person's act, with the admin key and the timelock's delay.
 *
 *   pnpm capital               shows the figure and what the vault holds for the desk
 *   pnpm capital --to 2000000  sets the figure, in whole units of collateral
 *
 * It refuses a figure above what the vault holds for the desk: a budget is a share of capital
 * that is there. It runs on the operator's own machine: the admin key is on no host.
 */
const args = process.argv.slice(2)
const to = flag(args, '--to')
const record = deployment()
const rpcUrl = process.env.DESK_RPC_URL ?? need('BASE_SEPOLIA_RPC_URL')
const chain = testnetChain(record.chainId, rpcUrl)
const client = createPublicClient({ chain, transport: http(rpcUrl) })
const UNIT = 1_000_000n
const whole = (amount: bigint): string => (amount / UNIT).toLocaleString('en-US')

const [figure, held] = await Promise.all([
  client.readContract({
    address: record.contracts.limits,
    abi: limitsAbi,
    functionName: 'capital',
  }),
  client.readContract({
    address: record.contracts.vault,
    abi: vaultAbi,
    functionName: 'deskCapital',
  }),
])
console.log(`The capital behind the budgets:      ${whole(figure)}`)
console.log(`What the vault holds for the desk:   ${whole(held)}`)
console.log(
  `One statement lowers the figure by ${ONCHAIN.capitalStepBps / 100n}% of what it finds at the most. Lower than that comes from the risk kernel after a loss, or from the risk signer's key.`,
)
if (to === undefined) {
  console.log(
    figure < held
      ? '\nThe budgets are a share of less than the desk holds. `pnpm capital --to <amount>` raises the figure.'
      : '\nNothing to raise.',
  )
  process.exit(0)
}
if (!/^\d{1,15}$/.test(to)) {
  console.error('--to takes a whole number of units of collateral.')
  process.exit(2)
}
const wanted = BigInt(to) * UNIT
if (wanted > held) {
  console.error(
    `\n${whole(wanted)} is more than the vault holds for the desk. A budget is a share of capital that is there. Nothing was done.`,
  )
  process.exit(1)
}
if (wanted === figure) {
  console.log('\nThat is the figure already. Nothing was done.')
  process.exit(0)
}

const key = need('ADMIN_PRIVATE_KEY')
if (!isHex(key) || key.length !== 66) {
  console.error('ADMIN_PRIVATE_KEY is not a key.')
  process.exit(2)
}
const quiet = jsonLogger(Date.now)
const admin = new TxSender({
  public: client,
  account: privateKeyToAccount(key),
  chain,
  scheduler: systemScheduler,
  logger: { ...quiet, info: () => undefined, with: () => quiet },
})
const { executed, delaySeconds } = await raiseCapital({
  client,
  admin,
  calls: deskCalls(record),
  deployment: record,
  scheduler: systemScheduler,
  capital: wanted,
  onScheduled: (delay, scheduled) => {
    console.log(`\nScheduled on the timelock. It makes everybody wait ${delay} seconds:`)
    console.log(`  ${explorerLink(record.chainId, scheduled.hash)}`)
    console.log('Waiting.')
  },
})
console.log(`\nExecuted after ${delaySeconds} seconds:`)
console.log(
  `  ${executed.status === 'success' ? `the capital behind the budgets is ${whole(wanted)}` : 'NOT set, the transaction reverted'}  ${explorerLink(record.chainId, executed.hash)}`,
)
process.exit(executed.status === 'success' ? 0 : 1)
