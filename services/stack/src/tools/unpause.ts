import { jsonLogger, systemScheduler } from '@desk/runtime'
import { deskCalls, limitsAbi, testnetChain, TxSender } from '@desk/sdk'
import {
  createPublicClient,
  getAddress,
  http,
  isAddress,
  isHex,
  parseEventLogs,
  type Log,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { eventsUrlOf, numberSetting } from '../process/config.ts'
import { NotUnpausedError, rolesNow, unpauseAndReplace, type PausingRole } from '../unpause.ts'
import { deployment, explorerLink, flag, need } from './setup.ts'

/**
 * `pnpm unpause`: lifts a pause, and replaces the key that paused in the same step.
 *
 * A pause is one key's act: the guardian's or the risk signer's. Lifting it is the timelock's.
 * A pause that nobody at the desk sent means that the key is in other hands, and a pause that
 * is lifted alone would be back a block later. So this command has the timelock do two things
 * in one operation: give the role a new key, and end the pause.
 *
 *   pnpm unpause                        says whether the desk is paused, and which key did it
 *   pnpm unpause --replace guardian     gives the guardian the key that .env now holds for it
 *   pnpm unpause --replace risk-signer  the same for the risk signer
 *   ... --dry-run                       says what would be done
 *
 * The new key first: delete the role's two lines from `.env` and run `pnpm keys:generate`,
 * which makes a key for every role that has none and prints addresses only. This command reads
 * the role's address from `.env` and never its key. After a new risk signer the risk kernel is
 * started again with its key: `pnpm host secrets`, then a restart of that application.
 *
 * It runs on the operator's own machine: the admin key is on no host.
 */
const ROLES: Readonly<Record<string, { role: PausingRole; setting: string; name: string }>> = {
  guardian: { role: 'guardian', setting: 'GUARDIAN_ADDRESS', name: 'the guardian' },
  'risk-signer': { role: 'riskSigner', setting: 'RISK_SIGNER_ADDRESS', name: 'the risk signer' },
}
/**
 * How far back the pause is looked for: about 17 minutes of 200 ms blocks. It is read from the
 * node the services read the events from, as many blocks a request as that node serves.
 */
const LOOK_BACK_BLOCKS = 5_000n

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const wanted = flag(args, '--replace')
const record = deployment()
const rpcUrl = process.env.DESK_RPC_URL ?? need('BASE_SEPOLIA_RPC_URL')
const chain = testnetChain(record.chainId, rpcUrl)
const client = createPublicClient({ chain, transport: http(rpcUrl) })
// The events from where the services read them: a free plan's node serves logs of the last blocks only.
const eventsUrl = eventsUrlOf(process.env, record.chainId, rpcUrl)
const events =
  eventsUrl === rpcUrl ? client : createPublicClient({ chain, transport: http(eventsUrl) })
const step = BigInt(numberSetting(process.env, 'DESK_LOG_RANGE', 100))

const now = await rolesNow(client, record)
console.log(`The desk is ${now.paused ? 'PAUSED' : 'not paused'}.`)
console.log(`  The guardian:     ${now.guardian}`)
console.log(`  The risk signer:  ${now.riskSigner}`)
if (!now.paused) {
  console.log('\nNothing to lift.')
  process.exit(0)
}

// Who paused, if the pause is recent enough: the latest stretch first, and back from there.
const latest = await events.getBlockNumber()
const oldest = latest > LOOK_BACK_BLOCKS ? latest - LOOK_BACK_BLOCKS : 0n
let pausedBy: string | undefined
let unread = false
for (let to = latest; to >= oldest && pausedBy === undefined; to -= step) {
  const from = to - step + 1n > oldest ? to - step + 1n : oldest
  let logs: Log[]
  try {
    logs = await events.getLogs({ address: record.contracts.limits, fromBlock: from, toBlock: to })
  } catch {
    unread = true
    break
  }
  pausedBy = parseEventLogs({ abi: limitsAbi, logs, eventName: 'Paused' }).at(-1)?.args.by
  if (from === oldest) break
}
const who =
  pausedBy === undefined
    ? null
    : getAddress(pausedBy) === getAddress(now.guardian)
      ? 'guardian'
      : getAddress(pausedBy) === getAddress(now.riskSigner)
        ? 'risk-signer'
        : null
console.log(
  pausedBy !== undefined
    ? `\nPaused by ${pausedBy}${who ? `, ${ROLES[who]?.name}'s key` : ', which holds neither role any more'}.`
    : unread
      ? `\nThe node of the events did not answer, so who paused is not known here: look for the Paused event of the limits contract on the explorer.`
      : `\nWho paused is not in the last ${LOOK_BACK_BLOCKS} blocks: look for the Paused event of the limits contract on the explorer.`,
)

const chosen = wanted === undefined ? undefined : ROLES[wanted]
if (wanted === undefined || chosen === undefined) {
  console.log(
    '\n`pnpm unpause --replace guardian` or `--replace risk-signer` lifts the pause and gives that role the key .env holds for it. Make the new key first: delete the two lines of the role from .env, then `pnpm keys:generate`.',
  )
  process.exit(wanted === undefined ? 0 : 2)
}
if (who !== null && who !== wanted) {
  console.error(
    `\nThe pause was sent by ${ROLES[who]?.name}'s key, and --replace names ${chosen.name}. The key that paused is the one to replace. Nothing was done.`,
  )
  process.exit(1)
}
const next = need(chosen.setting)
if (!isAddress(next)) {
  console.error(`${chosen.setting} is not an address.`)
  process.exit(2)
}
if (getAddress(next) === getAddress(now[chosen.role])) {
  console.error(
    `\n${chosen.setting} in .env is the key that holds the role now. Delete the role's two lines from .env and run \`pnpm keys:generate\` for a new key, then run this again. Nothing was done.`,
  )
  process.exit(1)
}
console.log(`\n${chosen.name} gets ${getAddress(next)} in place of ${now[chosen.role]}.`)
if (dryRun) {
  console.log(
    '--dry-run: the timelock would give the role that key and lift the pause, in one operation. Nothing was done.',
  )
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
try {
  const { executed, delaySeconds } = await unpauseAndReplace({
    client,
    admin,
    calls: deskCalls(record),
    deployment: record,
    scheduler: systemScheduler,
    replace: chosen.role,
    with: getAddress(next),
    onScheduled: (delay, scheduled) => {
      console.log(`\nScheduled on the timelock. It makes everybody wait ${delay} seconds:`)
      console.log(`  ${explorerLink(record.chainId, scheduled.hash)}`)
      console.log('Waiting.')
    },
  })
  console.log(`\nExecuted after ${delaySeconds} seconds:`)
  console.log(
    `  ${executed.status === 'success' ? `the pause is lifted, and ${chosen.name} has the new key` : 'NOT done, the transaction reverted'}  ${explorerLink(record.chainId, executed.hash)}`,
  )
  if (executed.status === 'success' && chosen.role === 'riskSigner') {
    console.log(
      '\nThe risk kernel still signs with the old key, and the contracts take none of it. Tell its host the new key (`pnpm host secrets`) and start it again.',
    )
  }
  process.exit(executed.status === 'success' ? 0 : 1)
} catch (error) {
  if (!(error instanceof NotUnpausedError)) throw error
  console.error(`\n${error.message}`)
  process.exit(1)
}
