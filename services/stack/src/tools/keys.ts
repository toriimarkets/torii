import { INSTRUMENTS } from '@desk/params'
import { atTheCapWei, testnetChain, type SendingRole } from '@desk/sdk'
import { createPublicClient, getAddress, http, type Address } from 'viem'
import { RemoteDesk } from '../api/remote.ts'
import { keysReport, type KeyLine } from '../keys.ts'
import { deployment, need } from './setup.ts'

/**
 * `pnpm keys`: the test ETH of every key that sends for the desk.
 *
 * A key without gas cannot act: no fill, no pause, no day's roll, no statement. This shows
 * what each key holds, what it spent in the last day, how long the balance lasts at that, and
 * the least it must hold: three days of its spending, and never less than its dearest
 * transaction needs when gas costs the most the desk pays. It ends with status 1 if a key is
 * low.
 *
 * The balances come from the node. What a key spent comes from the desk at `DESK_API_URL`,
 * which reads the balances every ten minutes and keeps every fall. Without a desk that
 * answers, the command shows the balances and what each key must hold at the least.
 *
 * It reads and sends nothing, and it needs no key: every address here is public.
 */
const record = deployment()
const rpcUrl = process.env.DESK_RPC_URL ?? need('BASE_SEPOLIA_RPC_URL')
const client = createPublicClient({
  chain: testnetChain(record.chainId, rpcUrl),
  transport: http(rpcUrl),
})
const symbols = INSTRUMENTS.length
const { operators } = record

/** The keys by the record of the deployment: what is shown of a desk that does not answer. */
const byRecord: { role: SendingRole; address: Address }[] = [
  { role: 'relayer', address: operators.faucetOperator },
  { role: 'riskSigner', address: operators.riskSigner },
  { role: 'attestor', address: operators.attestor },
  { role: 'guardian', address: operators.guardian },
  { role: 'admin', address: operators.admin },
]

let watched: Awaited<ReturnType<RemoteDesk['status']>>['gas'] | undefined
let noDesk: string | undefined
const apiUrl = process.env.DESK_API_URL
if (apiUrl === undefined || apiUrl === '') {
  noDesk = 'DESK_API_URL is not set: no desk was asked.'
} else {
  try {
    watched = (await new RemoteDesk(apiUrl).status()).gas
    if (watched.length === 0) {
      watched = undefined
      noDesk = 'The desk at DESK_API_URL has not read the keys yet.'
    }
  } catch {
    noDesk = 'The desk at DESK_API_URL did not answer.'
  }
}

const named: { role: string; address: Address }[] = watched
  ? watched.map((reading) => ({ role: reading.role, address: getAddress(reading.address) }))
  : byRecord
const [history, deployerWei, ...balances] = await Promise.all([
  client.getFeeHistory({ blockCount: 1, rewardPercentiles: [] }),
  client.getBalance({ address: operators.deployer }),
  ...named.map((key) => client.getBalance({ address: key.address })),
])
const keys: KeyLine[] = named.map((key, index) => {
  const reading = watched?.[index]
  const balanceWei = balances[index] ?? 0n
  if (reading) {
    return {
      ...key,
      balanceWei,
      floorWei: BigInt(reading.floorWei),
      spentLastDayWei: BigInt(reading.spentLastDayWei),
      sinceMs: reading.sinceMs,
    }
  }
  const role = byRecord[index]?.role
  return {
    ...key,
    balanceWei,
    ...(role === undefined ? {} : { floorWei: atTheCapWei(role, symbols) }),
  }
})
// The deployer's key sends nothing for the desk. The others are filled from it.
keys.push({ role: 'deployer', address: operators.deployer, balanceWei: deployerWei })

const report = keysReport({
  keys,
  baseFeeWei: history.baseFeePerGas[history.baseFeePerGas.length - 1] ?? 0n,
  nowMs: Date.now(),
  ...(noDesk === undefined ? {} : { noDesk }),
})
for (const line of report.lines) console.log(line)
process.exit(report.low.length > 0 ? 1 : 0)
