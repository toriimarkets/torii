import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { LOCAL_CHAIN_ID } from '@desk/sdk'

/** A local chain node started for one test file or one demo run. */
export interface Anvil {
  readonly rpcUrl: string
  readonly port: number
  /** Stops the node. Its state is gone with it. */
  readonly stop: () => Promise<void>
}

export interface AnvilOptions {
  /** Unix time, in seconds, of the first block. */
  readonly genesisTimestamp?: number
  /** Where the node's own output goes. Default: nowhere. */
  readonly onOutput?: (text: string) => void
}

/** A port that was free a moment ago. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => {
        resolve(port)
      })
    })
  })
}

async function answers(rpcUrl: string): Promise<boolean> {
  try {
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
    })
    return response.ok
  } catch {
    return false
  }
}

function stopProcess(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    child.once('exit', () => {
      resolve()
    })
    child.kill('SIGTERM')
  })
}

/**
 * Starts `anvil`, Foundry's local node, on a free port of this machine and waits until it
 * answers. It produces a block for each transaction as it arrives, until it is told
 * otherwise. Transactions are taken in the order they arrive.
 * @throws If anvil is not installed or does not come up.
 */
export async function startAnvil(options: AnvilOptions = {}): Promise<Anvil> {
  const port = await freePort()
  const args = [
    '--port',
    String(port),
    '--host',
    '127.0.0.1',
    '--chain-id',
    String(LOCAL_CHAIN_ID),
    '--order',
    'fifo',
    // The base fee of Base Sepolia on a quiet day, where the node's own default is a hundred times that:
    // the desk's keys offer no more than their caps, and send nothing while the base fee is above them.
    '--block-base-fee-per-gas',
    '7000000',
    '--quiet',
  ]
  if (options.genesisTimestamp !== undefined) {
    args.push('--timestamp', String(options.genesisTimestamp))
  }

  // Its own environment: the node needs nothing from ours.
  const child = spawn('anvil', args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
  })
  let failure: Error | undefined
  child.on('error', (error) => {
    failure = new Error('could not start anvil. Is Foundry installed?', { cause: error })
  })
  const forward = (chunk: Buffer): void => options.onOutput?.(chunk.toString())
  child.stdout.on('data', forward)
  child.stderr.on('data', forward)

  const rpcUrl = `http://127.0.0.1:${port}`
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (failure) throw failure
    if (child.exitCode !== null) throw new Error(`anvil stopped with code ${child.exitCode}`)
    if (await answers(rpcUrl)) {
      return { rpcUrl, port, stop: () => stopProcess(child) }
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  await stopProcess(child)
  throw new Error('anvil did not answer within five seconds')
}
