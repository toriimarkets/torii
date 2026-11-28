import { jsonLogger, systemScheduler } from '@desk/runtime'
import { deskCalls, testnetChain, TxSender, type Wire } from '@desk/sdk'
import { createPublicClient, http, isHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { SymbolsView } from '../api/desk-api.ts'
import { RemoteDesk } from '../api/remote.ts'
import { closedSymbols, reopenSymbols } from '../reopen.ts'
import type { DeskStatus } from '../status.ts'
import { deployment, explorerLink, flag, need } from './setup.ts'

/**
 * `pnpm reopen`: reopens what automation closed.
 *
 * It lists every symbol that is not open and why, leaves out those whose cause still lasts,
 * schedules the rest on the timelock with the admin key, waits out the delay and executes.
 * `--dry-run` only lists. `--only 3,7` takes just those symbols.
 *
 * It runs on the operator's own machine: the admin key is on no host.
 */
const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const only = flag(args, '--only')
  ?.split(',')
  .map((one) => Number(one.trim()))

const desk = new RemoteDesk(need('DESK_API_URL'))
let status: Wire<DeskStatus>
let symbols: Wire<SymbolsView>
try {
  ;[status, symbols] = await Promise.all([desk.status(), desk.symbols()])
} catch (error) {
  console.error(
    `The open API does not answer: ${error instanceof Error ? error.message : String(error)}`,
  )
  console.error('Without it this command cannot tell why a symbol is closed. Nothing was done.')
  process.exit(1)
}

const closed = closedSymbols(status, symbols).filter(
  (one) => only === undefined || only.includes(one.symbolId),
)
if (closed.length === 0) {
  console.log('Every symbol is open. There is nothing to reopen.')
  process.exit(0)
}
console.log('Not open:')
for (const one of closed) {
  const verdict = one.stillBecause
    ? `stays closed: ${one.stillBecause}`
    : 'its cause is over: it can be reopened'
  console.log(
    `  ${String(one.symbolId).padStart(2)}  ${one.name.padEnd(34)} ${one.state.padEnd(10)} ${one.why}. ${verdict}.`,
  )
}
const ready = closed.filter((one) => one.stillBecause === null)
if (ready.length === 0) {
  console.log('\nNothing can be reopened while its cause lasts. Nothing was done.')
  process.exit(1)
}
if (dryRun) {
  console.log(`\n--dry-run: ${ready.length} would be reopened. Nothing was done.`)
  process.exit(0)
}

const record = deployment()
const rpcUrl = process.env.DESK_RPC_URL ?? need('BASE_SEPOLIA_RPC_URL')
const key = need('ADMIN_PRIVATE_KEY')
if (!isHex(key) || key.length !== 66) {
  console.error('ADMIN_PRIVATE_KEY is not a key.')
  process.exit(2)
}
const chain = testnetChain(record.chainId, rpcUrl)
const client = createPublicClient({ chain, transport: http(rpcUrl) })
const quiet = jsonLogger(Date.now)
const admin = new TxSender({
  public: client,
  account: privateKeyToAccount(key),
  chain,
  scheduler: systemScheduler,
  logger: { ...quiet, info: () => undefined, with: () => quiet },
})
const { operations, delaySeconds } = await reopenSymbols({
  client,
  admin,
  calls: deskCalls(record),
  deployment: record,
  scheduler: systemScheduler,
  symbolIds: ready.map((one) => one.symbolId),
  onScheduled: (delay, scheduled) => {
    console.log(`\nScheduled on the timelock. It makes everybody wait ${delay} seconds:`)
    for (const outcome of scheduled) console.log(`  ${explorerLink(record.chainId, outcome.hash)}`)
    console.log('Waiting.')
  },
})
console.log(`\nExecuted after ${delaySeconds} seconds:`)
for (const { symbolId, executed } of operations) {
  const name = ready.find((one) => one.symbolId === symbolId)?.name ?? String(symbolId)
  console.log(
    `  ${name}: ${executed.status === 'success' ? 'open' : 'NOT reopened, the transaction reverted'}  ${explorerLink(record.chainId, executed.hash)}`,
  )
}
process.exit(operations.every((one) => one.executed.status === 'success') ? 0 : 1)
