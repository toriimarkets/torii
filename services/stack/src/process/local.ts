import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  localAccount,
  localKey,
  localOperators,
  startLocalChain,
  type LocalChain,
} from '@desk/localchain'
import { encodeRecord, systemScheduler } from '@desk/runtime'
import type { Deployment } from '@desk/sdk'
import { CALLERS, type Caller } from '../wire/ports.ts'
import { PROCESSES, toldTo, type ProcessName } from './settings.ts'

export { PROCESSES, type ProcessName } from './settings.ts'

/** A desk on this machine with each service as a process of its own. */
export interface LocalDesk {
  /** Where the open API listens. */
  readonly apiUrl: string
  /** Where the simulator listens, for the operator's drills. */
  readonly simulatorUrl: string
  /** Where the engine listens inside the desk, for the operator's list of addresses turned away. */
  readonly engineUrl: string
  readonly operatorToken: string
  readonly chain: LocalChain
  readonly deployment: Deployment
  /** The directory the services write to. */
  readonly dataDir: string
  /**
   * The operator's settings for this desk, as a file `scripts/with-env.mjs` reads in place of
   * `.env`: where the desk is, the operator's token, and the keys of the labelled bot accounts.
   */
  readonly operatorEnvFile: string
  /** Whether a service's process is running. */
  readonly running: (service: ProcessName) => boolean
  /** Ends a service's process at once, as a crash does: with `SIGKILL`, in the middle of whatever it was doing. */
  readonly kill: (service: ProcessName) => Promise<void>
  /** Starts a service's process again, on what the one before it wrote to its directory. */
  readonly start: (service: ProcessName) => Promise<void>
  readonly stop: () => Promise<void>
}

export interface LocalDeskOptions {
  /** Everything random in the simulator derives from this text. */
  readonly seed?: string
  /** Where each process's output goes, line by line. Default: nowhere. */
  readonly onOutput?: (service: ProcessName, line: string) => void
  /** The directory for the services' data. Default: a new temporary one, removed when the desk stops. */
  readonly dataDir?: string
  /** Whether the simulator lays out its calendar of drills. Default: it does. */
  readonly calendar?: boolean
  /** The port of the open API. Default: any free one. */
  readonly apiPort?: number
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => {
        resolve(port)
      })
    })
  })
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

/** Waits until something answers HTTP at a port. Any answer will do: a refusal for want of a token is one. */
async function answers(port: number, child: ChildProcess, what: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`${what} stopped with code ${child.exitCode}`)
    try {
      await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) })
      return
    } catch {
      await sleep(25)
    }
  }
  throw new Error(`${what} did not answer within ten seconds`)
}

/** The labelled bot accounts of a desk on this machine. */
const BOTS = Array.from({ length: 8 }, (_unused, index) => `bot ${index + 1}`)

const ENTRY: Record<ProcessName, string> = {
  simulator: 'simulator.ts',
  relayer: 'relayer.ts',
  kernel: 'kernel.ts',
  engine: 'engine.ts',
  recon: 'recon.ts',
}

/**
 * How far before this moment the local chain's first block lies. While the contracts are deployed
 * each block is a second after the last, and the deployment takes fewer blocks than this.
 */
const DEPLOYMENT_LEAD_SECONDS = 120

/**
 * Starts a local chain with the contracts on it, and the five services of the desk as five
 * processes that find each other on this machine.
 *
 * Each process is given what it would have on a host: its own key, its own token, the
 * hashes of the others' tokens, a directory of its own, and where the others listen. Simulated
 * day 0 opened two minutes before the chain starts, and the chain's clock is this machine's: the
 * two minutes are what the deployment's blocks take of the chain's time.
 */
export async function startLocalDesk(options: LocalDeskOptions = {}): Promise<LocalDesk> {
  const chain = await startLocalChain(systemScheduler, {
    epoch: Math.floor(Date.now() / 1_000) - DEPLOYMENT_LEAD_SECONDS,
    blockTimeSeconds: 1,
  })
  const ownDir = options.dataDir === undefined
  const dataDir = options.dataDir ?? mkdtempSync(path.join(tmpdir(), 'desk-local-'))
  mkdirSync(dataDir, { recursive: true })
  const deploymentFile = path.join(dataDir, 'deployment.json')
  writeFileSync(deploymentFile, JSON.stringify(JSON.parse(encodeRecord(chain.deployment)), null, 2))

  const tokens = Object.fromEntries(
    CALLERS.map((caller) => [caller, randomBytes(24).toString('hex')]),
  ) as Record<Caller, string>
  const ports = Object.fromEntries(
    await Promise.all(PROCESSES.map(async (name) => [name, await freePort()] as const)),
  ) as Record<ProcessName, number>
  const apiPort = options.apiPort ?? (await freePort())
  const urlOf = (name: ProcessName): string => `http://127.0.0.1:${ports[name]}`
  const operators = localOperators()

  /** Where things are on this machine. Nothing of anybody's key or token. */
  const here: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    DESK_DEPLOYMENT: deploymentFile,
    DESK_DATA_DIR: dataDir,
  }
  /** What each service is told of the desk's secrets and addresses: by the list a host is given too. */
  const told = toldTo({
    tokens,
    keys: {
      relayer: localKey('relayer'),
      riskSigner: localKey('riskSigner'),
      deskSigner: localKey('deskSigner'),
      attestor: localKey('attestor'),
    },
    urls: Object.fromEntries(PROCESSES.map((name) => [name, urlOf(name)])) as Record<
      ProcessName,
      string
    >,
    rpcUrl: chain.rpcUrl,
    // A local node serves any stretch of blocks in one request.
    logRange: '100000',
    seed: options.seed ?? 'desk',
    relayerAddress: operators.relayer.address,
    // The labelled bot accounts of this machine, so that what they do is in no client number here either.
    botAddresses: BOTS.map((label) => localAccount(label).address),
  })
  /** What only a desk on one's own machine is told. */
  const own: Record<ProcessName, Record<string, string>> = {
    simulator: { DESK_CALENDAR: options.calendar === false ? 'off' : 'on' },
    relayer: {},
    // The answers to requests to close have a share of what the node is told it may be asked.
    kernel: { DESK_NODE_REQUESTS_A_MINUTE: '6000' },
    engine: {
      DESK_API_PORT: String(apiPort),
      // On one's own machine nobody needs to be kept from the faucet, and every request comes from one address.
      DESK_FAUCET_PER_MINUTE: '1000',
      DESK_FAUCET_GRANTS_AN_HOUR: '100000',
      DESK_FAUCET_GRANTS_OF_ONE_ADDRESS_AN_HOUR: '100000',
      DESK_SESSION_KEYS_OF_ONE_ADDRESS_AN_HOUR: '100000',
      // A local node has no plan to keep within, and everything here comes from one address: the drills,
      // the walk-through and whoever tries the web app would share what one caller may have asked.
      DESK_NODE_REQUESTS_A_MINUTE: '6000',
    },
    recon: {},
  }
  const directory = path.dirname(fileURLToPath(import.meta.url))
  const children = new Map<ProcessName, ChildProcess>()

  /** Whether a service's process is there: it has neither ended nor been killed. */
  const running = (name: ProcessName): boolean => {
    const child = children.get(name)
    return child?.exitCode === null && child.signalCode === null
  }

  const start = async (name: ProcessName): Promise<void> => {
    if (running(name)) return
    const child = spawn(process.execPath, [path.join(directory, ENTRY[name])], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...here, ...told[name], ...own[name], DESK_PORT: String(ports[name]) },
    })
    children.set(name, child)
    let rest = ''
    const forward = (chunk: Buffer): void => {
      const lines = (rest + chunk.toString('utf8')).split('\n')
      rest = lines.pop() ?? ''
      for (const line of lines) options.onOutput?.(name, line)
    }
    child.stdout.on('data', forward)
    child.stderr.on('data', forward)
    await answers(ports[name], child, `the ${name}`)
    if (name === 'engine') await answers(apiPort, child, 'the open API')
  }

  const kill = (name: ProcessName): Promise<void> =>
    new Promise((resolve) => {
      const child = children.get(name)
      if (child?.exitCode !== null || child.signalCode !== null) {
        resolve()
        return
      }
      child.once('exit', () => {
        resolve()
      })
      child.kill('SIGKILL')
    })

  const stop = async (): Promise<void> => {
    await Promise.all(PROCESSES.map((name) => kill(name)))
    await chain.stop()
    if (ownDir) rmSync(dataDir, { recursive: true, force: true })
  }

  try {
    // The world outside first, then who sends, who signs, who trades, who checks.
    for (const name of PROCESSES) await start(name)
  } catch (error) {
    await stop()
    throw error
  }
  // What the operator's commands need to reach this desk. The keys are those of a local chain,
  // which anybody can derive: they are of no use anywhere else.
  const operatorEnvFile = path.join(dataDir, 'operator.env')
  writeFileSync(
    operatorEnvFile,
    [
      "# The operator's settings for the desk on this machine. Keys of a local chain only.",
      `DESK_API_URL=http://127.0.0.1:${apiPort}`,
      `DESK_SIMULATOR_URL=${urlOf('simulator')}`,
      `DESK_ENGINE_URL=${urlOf('engine')}`,
      `OPERATOR_TOKEN=${tokens.operator}`,
      `DESK_DEPLOYMENT=${deploymentFile}`,
      `DESK_RPC_URL=${chain.rpcUrl}`,
      `DESK_SIGNER_PRIVATE_KEY=${localKey('deskSigner')}`,
      `DEPLOYER_PRIVATE_KEY=${localKey('deployer')}`,
      `ADMIN_PRIVATE_KEY=${localKey('admin')}`,
      ...BOTS.flatMap((label, index) => [
        `BOT_${index + 1}_ADDRESS=${localAccount(label).address}`,
        `BOT_${index + 1}_PRIVATE_KEY=${localKey(label)}`,
      ]),
      '',
    ].join('\n'),
    { mode: 0o600 },
  )
  return {
    apiUrl: `http://127.0.0.1:${apiPort}`,
    simulatorUrl: urlOf('simulator'),
    engineUrl: urlOf('engine'),
    operatorToken: tokens.operator,
    chain,
    deployment: chain.deployment,
    dataDir,
    operatorEnvFile,
    running,
    kill,
    start,
    stop,
  }
}

if (import.meta.url === `file://${process.argv[1] ?? ''}`) {
  const desk = await startLocalDesk({
    // The port the web app asks on one's own machine, unless another is named.
    apiPort: Number(process.env.DESK_API_PORT ?? 8787),
    onOutput: (service, line) => {
      console.log(`${service.padEnd(9)} ${line}`)
    },
  })
  console.log(`\nThe desk runs on this machine. The open API: ${desk.apiUrl}`)
  console.log(
    `The operator's commands reach it with: DESK_ENV_FILE=${desk.operatorEnvFile} pnpm drill list`,
  )
  console.log('Ctrl-C stops it.\n')
  const end = (): void => {
    void desk.stop().finally(() => process.exit(0))
  }
  process.once('SIGINT', end)
  process.once('SIGTERM', end)
}
