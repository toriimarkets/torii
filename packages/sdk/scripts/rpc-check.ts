/**
 * Asks the two nodes of Base Sepolia for what the services need of each: `pnpm rpc:check`.
 *
 * It only reads. It sends no transaction and needs no key, and it never prints an address it
 * took from `.env`: an address of a provider carries the key of the account.
 *
 * The node of the provider's plan, in `BASE_SEPOLIA_RPC_URL`, takes the reads of the chain's
 * state and everything a sender asks: a key's count of transactions, the fees, a receipt. It
 * is asked for each, and for the number of the block that a request of reads is answered in,
 * which the services read with every request of reads that follows an event.
 *
 * The node of the events is the chain's public endpoint, or the node in `DESK_EVENTS_RPC_URL`.
 * It is asked how many blocks of logs one request may span, which is the number the services
 * are told (`DESK_LOG_RANGE`), and then for the two long looks of the services as they make
 * them: the engine's every ten minutes, 3,000 blocks back, and reconciliation's once a simulated
 * day, 9,000 back. A plan that keeps no archive refuses blocks that far back. The reads that
 * the node of the plan does not answer go to this node too, so it is asked for those as well.
 */
import { createPublicClient, http, type PublicClient } from 'viem'
import {
  BASE_SEPOLIA_CHAIN_ID,
  DeskReader,
  MULTICALL3_ADDRESS,
  PUBLIC_RPC_URLS,
  readDeployment,
  testnetChain,
} from '../src/index.ts'

const planUrl = process.env.BASE_SEPOLIA_RPC_URL
if (!planUrl) {
  console.error('rpc-check: BASE_SEPOLIA_RPC_URL is not set. Run this through "pnpm rpc:check".')
  process.exit(2)
}
const named = process.env.DESK_EVENTS_RPC_URL
const publicUrl = PUBLIC_RPC_URLS[BASE_SEPOLIA_CHAIN_ID] ?? planUrl
const eventsUrl = named !== undefined && named !== '' ? named : publicUrl
const eventsName =
  named !== undefined && named !== ''
    ? 'The node in DESK_EVENTS_RPC_URL'
    : `The public endpoint of Base Sepolia, ${new URL(publicUrl).host}`
const toldRange = process.env.DESK_LOG_RANGE

/** What went wrong, in the node's own words, with anything that looks like an address of a node taken out. */
function why(error: unknown): string {
  const text =
    (error as { details?: string }).details ??
    (error as { shortMessage?: string }).shortMessage ??
    (error instanceof Error ? error.message : String(error))
  return (
    text
      .replaceAll(/https?:\/\/\S+/g, '<address>')
      .split('\n')[0]
      ?.slice(0, 140) ?? 'unknown'
  )
}

const deployment = readDeployment(BASE_SEPOLIA_CHAIN_ID)
// No retries: a refusal is the answer that is asked for here.
const clientOf = (url: string): PublicClient =>
  createPublicClient({
    chain: testnetChain(BASE_SEPOLIA_CHAIN_ID, url),
    transport: http(url, { retryCount: 0, timeout: 20_000 }),
  })
const plan = clientOf(planUrl)
const events = eventsUrl === planUrl ? plan : clientOf(eventsUrl)

const line = (what: string, result: string): void => {
  console.log(`  ${what.padEnd(62)} ${result}`)
}
const attempt = async (what: string, work: () => Promise<string>): Promise<boolean> => {
  try {
    line(what, await work())
    return true
  } catch (error) {
    line(what, `REFUSED: ${why(error)}`)
    return false
  }
}
let failed = 0
const need = async (what: string, work: () => Promise<string>): Promise<void> => {
  if (!(await attempt(what, work))) failed += 1
}
const chainId = async (client: PublicClient): Promise<string> => {
  const id = await client.getChainId()
  if (id !== BASE_SEPOLIA_CHAIN_ID)
    throw new Error(`this is chain ${id}, not ${BASE_SEPOLIA_CHAIN_ID}`)
  return String(id)
}
/** Three reads of the limits contract and the number of their block, as one request, as the services read. */
const reads = async (client: PublicClient): Promise<string> => {
  // Reads that every version of the contract has: the deployment of record may be older than this code.
  const reader = new DeskReader(client, deployment)
  const [capital, day, paused, block] = await Promise.all([
    reader.capital(),
    reader.currentDay(),
    reader.paused(),
    reader.blockOfRead(),
  ])
  return `capital ${(capital / 1_000_000n).toLocaleString('en-US')}, day ${day}, ${paused ? 'paused' : 'not paused'}, of block ${block.toLocaleString('en-US')}`
}

console.log(
  'The two nodes of Base Sepolia, asked for what the services need of each. Nothing is sent.',
)

console.log(
  '\nThe node of the plan, in BASE_SEPOLIA_RPC_URL: the reads, and all a sender asks and sends',
)
await need('chain id', () => chainId(plan))
const [planLatest, eventsLatest] = await Promise.all([
  plan.getBlockNumber(),
  events.getBlockNumber().catch(() => undefined),
])
line('latest block', planLatest.toLocaleString('en-US'))
await need('the contract that aggregates reads', async () => {
  const code = await plan.getCode({ address: MULTICALL3_ADDRESS })
  if (!code || code === '0x') throw new Error('no contract at its usual address')
  return `present, ${((code.length - 2) / 2).toLocaleString('en-US')} bytes`
})
await need('three reads and their block, as one request (eth_call)', () => reads(plan))
await need('fees in one request (eth_feeHistory)', async () => {
  const history = await plan.getFeeHistory({ blockCount: 1, rewardPercentiles: [50] })
  const base = history.baseFeePerGas[history.baseFeePerGas.length - 1] ?? 0n
  return `base fee ${base.toLocaleString('en-US')} wei`
})
await need('a balance (eth_getBalance)', async () => {
  const wei = await plan.getBalance({ address: deployment.operators.riskSigner })
  return wei > 0n ? 'ok' : 'ok, and the risk signer holds nothing'
})
await need("a key's count of transactions (eth_getTransactionCount)", async () => {
  const count = await plan.getTransactionCount({
    address: deployment.operators.riskSigner,
    blockTag: 'pending',
  })
  return `ok, ${count} so far`
})
await need('a receipt (eth_getTransactionReceipt)', async () => {
  const block = await plan.getBlock({ blockTag: 'latest' })
  const [hash] = block.transactions
  if (hash === undefined) return 'ok, though the latest block holds no transaction to ask about'
  const receipt = await plan.getTransactionReceipt({ hash })
  return `ok, ${receipt.status} in block ${receipt.blockNumber.toLocaleString('en-US')}`
})

console.log(`\n${eventsName}: the events, and the reads the node of the plan does not answer`)
await need('chain id', () => chainId(events))
line(
  'latest block',
  eventsLatest === undefined
    ? 'not answered'
    : `${eventsLatest.toLocaleString('en-US')}, ${eventsLatest === planLatest ? 'the same as the node of the plan' : `${eventsLatest > planLatest ? eventsLatest - planLatest : planLatest - eventsLatest} ${eventsLatest > planLatest ? 'ahead of' : 'behind'} the node of the plan`}`,
)
const latest = eventsLatest ?? planLatest
await need('three reads and their block, as one request (eth_call)', () => reads(events))

console.log('\n  A request for the logs of the four contracts, by the stretch of blocks it spans:')
const addresses = [
  deployment.contracts.settlement,
  deployment.contracts.limits,
  deployment.contracts.vault,
  deployment.contracts.recon,
]
let widest = 0n
for (const span of [10n, 100n, 200n, 500n, 1_000n, 2_000n, 5_000n, 10_000n]) {
  const ok = await attempt(
    `    ${span.toLocaleString('en-US')} blocks up to the latest`,
    async () => {
      const logs = await events.getLogs({
        address: addresses,
        fromBlock: latest - span + 1n,
        toBlock: latest,
      })
      return `ok, ${logs.length} logs`
    },
  )
  if (!ok) break
  widest = span
}
const start = BigInt(deployment.deployedAtBlock)
await need(
  `    100 blocks from the deployment, ${(latest - start).toLocaleString('en-US')} blocks back`,
  async () => {
    const logs = await events.getLogs({
      address: addresses,
      fromBlock: start,
      toBlock: start + 99n,
    })
    return `ok, ${logs.length} logs`
  },
)
await need('    from the last event to the latest block, open-ended', async () => {
  const logs = await events.getLogs({
    address: addresses,
    fromBlock: latest - 5n,
    toBlock: 'latest',
  })
  return `ok, ${logs.length} logs`
})

// The width the services will use: what .env tells them, or else the widest this node served.
const told = toldRange !== undefined && /^[1-9]\d{0,6}$/.test(toldRange) ? BigInt(toldRange) : 0n
const step = told > 0n ? told : widest > 0n ? widest : 10n
/** One long look, as a service makes it: from so far back to the latest block, `step` blocks at a time. */
const look = async (who: string, back: bigint): Promise<void> => {
  const startedAt = Date.now()
  let requests = 0
  let logs = 0
  const what = `    ${who}: ${back.toLocaleString('en-US')} blocks back`
  try {
    for (let from = latest - back + 1n; from <= latest; from += step) {
      const to = from + step - 1n < latest ? from + step - 1n : latest
      requests += 1
      logs += (await events.getLogs({ address: addresses, fromBlock: from, toBlock: to })).length
    }
  } catch (error) {
    failed += 1
    line(what, `REFUSED at request ${requests}: ${why(error)}`)
    return
  }
  const seconds = ((Date.now() - startedAt) / 1_000).toFixed(1)
  line(what, `ok, ${requests} requests of ${step} blocks, ${logs} logs, ${seconds} s`)
}
console.log(`\n  The two long looks of the services, as they make them, ${step} blocks a request:`)
await look("the engine's, every ten minutes", 3_000n)
await look("reconciliation's, once a simulated day", 9_000n)

console.log('')
if (widest < 100n) {
  failed += 1
  console.log(
    `  The node of the events serves ${widest} blocks of logs a request. The services need 100 at least: see docs/OPERATIONS.md.`,
  )
} else if (told > widest) {
  failed += 1
  console.log(
    `  DESK_LOG_RANGE in .env is ${told}, and the node of the events serves ${widest.toLocaleString('en-US')} blocks a request: set it to ${widest} at most.`,
  )
} else {
  console.log(
    `  The node of the events serves ${widest.toLocaleString('en-US')} blocks of logs a request. ${told > 0n ? `DESK_LOG_RANGE in .env is ${told}.` : 'DESK_LOG_RANGE is not set in .env: the services take 100.'}`,
  )
}
console.log(
  failed === 0 ? '  Everything the services need is there.' : `  ${failed} thing(s) missing.`,
)
process.exit(failed === 0 ? 0 : 1)
