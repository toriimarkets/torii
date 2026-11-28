#!/usr/bin/env node
// @ts-check
/**
 * Verifies the contracts of the deployment on Base Sepolia, and sends nothing again without asking:
 *
 *   pnpm verify:sepolia
 *
 * Forge verifies by resuming the deployment from its broadcast record, and it takes `--resume` only with
 * `--broadcast`. Resumed, it sends again every transaction of the deployment that no block took. So before forge
 * runs, this asks the chain whether each transaction of the record is in a block. If every one is, forge only
 * verifies. If one is not, it says which, and forge runs only if the operator types `yes`. The deployer's count of
 * transactions is read before and after: if it moved when nothing was to be sent, it says so and ends with status 1.
 *
 * It reads the chain at Base Sepolia's public endpoint and needs no key. The explorer's key reaches forge alone, through
 * `scripts/with-env.mjs --explorer-key`. A test names its own record, endpoint and forge with `DESK_BROADCAST_FILE`,
 * `DESK_VERIFY_RPC_URL` and `DESK_FORGE_CLI`.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const contracts = path.join(root, 'contracts')
const recordFile =
  process.env.DESK_BROADCAST_FILE ??
  path.join(contracts, 'broadcast', 'Deploy.s.sol', '84532', 'run-latest.json')
const rpcUrl = process.env.DESK_VERIFY_RPC_URL ?? 'https://sepolia.base.org'
const forge = process.env.DESK_FORGE_CLI ?? 'forge'

/** @param {string} message @returns {never} */
function stop(message) {
  console.error(`verify:sepolia: ${message}`)
  process.exit(1)
}

/**
 * One request to the chain's endpoint.
 * @param {string} method
 * @param {unknown[]} params
 * @returns {Promise<unknown>}
 */
async function ask(method, params) {
  let response
  try {
    response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    stop(`the chain's endpoint did not answer ${method}: nothing was sent.`)
  }
  const answer = /** @type {{ result?: unknown, error?: { message?: string } }} */ (
    await response.json()
  )
  if (answer.error) stop(`the chain's endpoint refused ${method}: nothing was sent.`)
  return answer.result
}

/**
 * @typedef {{ hash: string, contractName?: string | null, function?: string | null,
 *   transaction: { from: string, nonce?: string } }} RecordedTransaction
 * @typedef {{ transactions: RecordedTransaction[], receipts: { transactionHash: string }[],
 *   pending?: string[] }} BroadcastRecord
 */

/**
 * The transactions of the record that forge would send again: those it lists as pending, and those without a receipt
 * in the record, that the chain has no receipt for either.
 * @param {BroadcastRecord} record
 * @param {(hash: string) => Promise<boolean>} inABlock
 * @returns {Promise<RecordedTransaction[]>}
 */
export async function wouldBeSentAgain(record, inABlock) {
  const received = new Set(record.receipts.map((one) => one.transactionHash.toLowerCase()))
  const pending = new Set((record.pending ?? []).map((hash) => hash.toLowerCase()))
  const open = record.transactions.filter(
    (one) => pending.has(one.hash.toLowerCase()) || !received.has(one.hash.toLowerCase()),
  )
  /** @type {RecordedTransaction[]} */
  const again = []
  for (const one of open) if (!(await inABlock(one.hash))) again.push(one)
  return again
}

/** @param {string} prompt @returns {Promise<string>} */
function answerTo(prompt) {
  return new Promise((resolve) => {
    const lines = readline.createInterface({ input: process.stdin, output: process.stdout })
    let said = false
    lines.question(prompt, (answer) => {
      said = true
      lines.close()
      resolve(answer.trim())
    })
    lines.on('close', () => {
      if (!said) resolve('')
    })
  })
}

async function main() {
  if (!existsSync(recordFile)) {
    stop('there is no broadcast record of a deployment to Base Sepolia: nothing to verify.')
  }
  /** @type {unknown} */
  const parsed = JSON.parse(readFileSync(recordFile, 'utf8'))
  const record = /** @type {BroadcastRecord} */ (parsed)
  const deployer = record.transactions[0]?.transaction.from
  if (!deployer) stop('the broadcast record names no transaction.')
  const nonce = async () =>
    BigInt(String(await ask('eth_getTransactionCount', [deployer, 'latest'])))

  const again = await wouldBeSentAgain(
    record,
    async (hash) => (await ask('eth_getTransactionReceipt', [hash])) !== null,
  )
  if (again.length > 0) {
    console.log(
      `${again.length} transaction${again.length === 1 ? '' : 's'} of the deployment ${again.length === 1 ? 'is' : 'are'} in no block. Forge would send ${again.length === 1 ? 'it' : 'them'} again from the deployer's key:`,
    )
    for (const one of again) {
      const what = [one.contractName, one.function].filter(Boolean).join(' ')
      console.log(`  ${one.hash.slice(0, 12)}…  ${what || 'a transaction'}`)
    }
    const answer = await answerTo('Type yes to let forge send them again, anything else to stop: ')
    if (answer !== 'yes') stop('stopped. Nothing was sent.')
  } else {
    console.log(
      'Every transaction of the deployment is in a block: forge sends nothing again, and verifies.',
    )
  }

  const before = await nonce()
  const run = spawnSync(
    process.execPath,
    [
      path.join(root, 'scripts', 'with-env.mjs'),
      '--explorer-key',
      forge,
      'script',
      'script/Deploy.s.sol',
      '--rpc-url',
      'base_sepolia',
      '--resume',
      '--broadcast',
      '--verify',
    ],
    { cwd: contracts, stdio: 'inherit' },
  )
  const after = await nonce()
  console.log(`The deployer's count of transactions: ${before} before, ${after} after.`)
  if (again.length === 0 && after !== before) {
    stop(
      'the deployer sent a transaction although nothing was to be sent again. Look at the explorer.',
    )
  }
  process.exit(run.status ?? 1)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
