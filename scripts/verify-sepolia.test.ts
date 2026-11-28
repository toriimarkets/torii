import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { wouldBeSentAgain } from './verify-sepolia.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const script = path.join(here, 'verify-sepolia.mjs')
const DEPLOYER = `0x${'11'.repeat(20)}`
const A = `0x${'aa'.repeat(32)}`
const B = `0x${'bb'.repeat(32)}`

/** A broadcast record of two transactions, as forge writes one. */
const recordOf = (receipts: readonly string[], pending: readonly string[] = []) => ({
  transactions: [A, B].map((hash, nonce) => ({
    hash,
    contractName: hash === A ? 'DeskSettlement' : 'DeskLimits',
    function: null,
    transaction: { from: DEPLOYER, nonce: `0x${nonce.toString(16)}` },
  })),
  receipts: receipts.map((transactionHash) => ({ transactionHash })),
  pending: [...pending],
})

describe('the transactions that forge would send again', () => {
  const nowhere = (): Promise<boolean> => Promise.resolve(false)

  it('are none when the record holds a receipt of each', async () => {
    expect(await wouldBeSentAgain(recordOf([A, B]), nowhere)).toEqual([])
  })

  it('are those without a receipt in the record that the chain has in no block', async () => {
    const again = await wouldBeSentAgain(recordOf([A]), (hash) => Promise.resolve(hash === A))
    expect(again.map((one) => one.hash)).toEqual([B])
  })

  it('leave out one that forge listed as pending and that a block took since', async () => {
    expect(await wouldBeSentAgain(recordOf([A], [B]), () => Promise.resolve(true))).toEqual([])
  })
})

describe('pnpm verify:sepolia', () => {
  // The chain's endpoint, played here: which transactions are in a block, and the deployer's count of transactions at
  // each read. And a forge that writes down how it was run, and whether it was given the explorer's key.
  const chain = { inBlocks: new Set<string>(), counts: [] as number[] }
  let server: Server
  let endpoint = ''
  const sandbox = mkdtempSync(path.join(tmpdir(), 'verify-sepolia-'))
  const forge = path.join(sandbox, 'forge')
  const calls = path.join(sandbox, 'calls.jsonl')
  const record = path.join(sandbox, 'run-latest.json')
  const envFile = path.join(sandbox, '.env')
  writeFileSync(
    forge,
    [
      '#!/usr/bin/env node',
      "const fs = require('node:fs')",
      `fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args: process.argv.slice(2), key: Boolean(process.env.ETHERSCAN_API_KEY) }) + '\\n')`,
    ].join('\n'),
  )
  chmodSync(forge, 0o755)
  writeFileSync(envFile, 'EXPLORER_API_KEY=key-of-the-explorer\n')

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk: Buffer) => (body += chunk.toString()))
      request.on('end', () => {
        const { method, params } = JSON.parse(body) as { method: string; params: string[] }
        const result =
          method === 'eth_getTransactionReceipt'
            ? chain.inBlocks.has(params[0] ?? '')
              ? { status: '0x1' }
              : null
            : `0x${(chain.counts.shift() ?? 0).toString(16)}`
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve()
      })
    })
    rmSync(sandbox, { recursive: true, force: true })
  })

  beforeEach(() => {
    rmSync(calls, { force: true })
  })

  /** Runs the command with `typed` as what the operator types, and says what came of it. */
  const run = (typed: string) =>
    new Promise<{ status: number | null; said: string; forge: { args: string[]; key: boolean }[] }>(
      (resolve) => {
        const child = spawn(process.execPath, [script], {
          env: {
            PATH: process.env.PATH ?? '',
            HOME: process.env.HOME ?? '',
            DESK_ENV_FILE: envFile,
            DESK_BROADCAST_FILE: record,
            DESK_VERIFY_RPC_URL: endpoint,
            DESK_FORGE_CLI: forge,
          },
        })
        let said = ''
        child.stdout.on('data', (chunk: Buffer) => (said += chunk.toString()))
        child.stderr.on('data', (chunk: Buffer) => (said += chunk.toString()))
        child.stdin.end(typed)
        child.on('close', (status) => {
          const ran = existsSync(calls)
            ? readFileSync(calls, 'utf8')
                .trim()
                .split('\n')
                .map((line) => JSON.parse(line) as { args: string[]; key: boolean })
            : []
          resolve({ status, said, forge: ran })
        })
      },
    )

  it('only verifies when every transaction of the deployment is in a block, and asks nothing', async () => {
    writeFileSync(record, JSON.stringify(recordOf([A, B])))
    chain.inBlocks = new Set([A, B])
    chain.counts = [27, 27]
    const { status, said, forge: ran } = await run('')
    expect(status, said).toBe(0)
    expect(said).toContain(
      'Every transaction of the deployment is in a block: forge sends nothing again, and verifies.',
    )
    expect(said).toContain("The deployer's count of transactions: 27 before, 27 after.")
    expect(ran).toEqual([
      {
        args: [
          'script',
          'script/Deploy.s.sol',
          '--rpc-url',
          'base_sepolia',
          '--resume',
          '--broadcast',
          '--verify',
        ],
        key: true,
      },
    ])
    expect(said).not.toContain('key-of-the-explorer')
  })

  it('says which transactions forge would send again, and sends nothing unless the operator types yes', async () => {
    writeFileSync(record, JSON.stringify(recordOf([A])))
    chain.inBlocks = new Set([A])
    chain.counts = [27, 27]
    const refused = await run('no\n')
    expect(refused.status).toBe(1)
    expect(refused.said).toContain(
      '1 transaction of the deployment is in no block. Forge would send it again',
    )
    expect(refused.said).toContain(`${B.slice(0, 12)}…  DeskLimits`)
    expect(refused.said).toContain('stopped. Nothing was sent.')
    expect(refused.forge).toEqual([])
    // Nothing typed at all is no answer either.
    expect((await run('')).forge).toEqual([])

    chain.counts = [27, 28]
    const allowed = await run('yes\n')
    expect(allowed.status, allowed.said).toBe(0)
    expect(allowed.forge).toHaveLength(1)
  })

  it('says so when the deployer sent a transaction although nothing was to be sent again', async () => {
    writeFileSync(record, JSON.stringify(recordOf([A, B])))
    chain.inBlocks = new Set([A, B])
    chain.counts = [27, 28]
    const { status, said } = await run('')
    expect(status).toBe(1)
    expect(said).toContain('the deployer sent a transaction although nothing was to be sent again')
  })
})
