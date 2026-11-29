import { readFileSync } from 'node:fs'
import path from 'node:path'
import { STARTING_VALUES, type ClockConfig } from '@desk/params'
import {
  fileStore,
  jsonLogger,
  logFilesIn,
  RecentCount,
  systemScheduler,
  type Logger,
  type LogFiles,
  type Scheduler,
  type Store,
} from '@desk/runtime'
import {
  chainAccess,
  deskCalls,
  domainsOf,
  parseDeployment,
  PUBLIC_RPC_URLS,
  testnetChain,
  TxSender,
  type ChainAccess,
  type Deployment,
} from '@desk/sdk'
import { credentialHash, rpcClient, type RpcClient } from '@desk/wire'
import { isHex, type Chain, type PublicClient } from 'viem'
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { webhook, type Webhook } from '../alerts.ts'
import { nodeClients } from './nodes.ts'
import { CALLERS, type Caller } from '../wire/ports.ts'
import { reviveError } from '../wire/errors.ts'

/**
 * What a service that runs as a process of its own reads from its environment.
 *
 * A service is given its own key, its own token and nothing of anybody else's: of the other
 * services it knows where they listen and the hash of their tokens. Nothing here prints a
 * value. A value that is missing is named, and the process ends.
 */
export type Env = Readonly<Record<string, string | undefined>>

export class MissingSettingError extends Error {
  constructor(name: string) {
    super(`${name} is not set`)
    this.name = 'MissingSettingError'
  }
}

export function setting(env: Env, name: string): string {
  const value = env[name]
  if (value === undefined || value === '') throw new MissingSettingError(name)
  return value
}

/**
 * The node the events are read from: the one `.env` names, or else the chain's public endpoint,
 * which serves logs of blocks of any age. A chain without one, such as a local chain, has its
 * events read from its only node.
 */
export function eventsUrlOf(env: Env, chainId: number, rpcUrl: string): string {
  const named = env.DESK_EVENTS_RPC_URL
  if (named !== undefined && named !== '') return named
  return PUBLIC_RPC_URLS[chainId] ?? rpcUrl
}

export function numberSetting(env: Env, name: string, otherwise: number): number {
  const value = env[name]
  if (value === undefined || value === '') return otherwise
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new RangeError(`${name} is not a whole number`)
  }
  return number
}

/** The key a service signs with. The name of the setting is all that is ever said about it. */
export function keySetting(env: Env, name: string): PrivateKeyAccount {
  const value = setting(env, name)
  if (!isHex(value) || value.length !== 66) throw new RangeError(`${name} is not a key`)
  return privateKeyToAccount(value)
}

/** The names of the settings that hold each caller's token, and the one that holds the hashes of all of them. */
export const TOKEN_SETTING: Record<Caller, string> = {
  engine: 'ENGINE_TOKEN',
  kernel: 'KERNEL_TOKEN',
  recon: 'RECON_TOKEN',
  relayer: 'RELAYER_TOKEN',
  simulator: 'SIMULATOR_TOKEN',
  operator: 'OPERATOR_TOKEN',
}
export const HASHES_SETTING = 'TOKEN_HASHES'

/**
 * `engine:<hash>,kernel:<hash>,…` for one service: what that service is given of its callers. Each
 * hash is of what the caller presents to this service and to no other, so the list differs from
 * service to service.
 */
export function hashesOf(tokens: Partial<Record<Caller, string>>, callee: string): string {
  return CALLERS.flatMap((caller) => {
    const token = tokens[caller]
    return token ? [`${caller}:${credentialHash(token, callee)}`] : []
  }).join(',')
}

/** The service behind each setting that says where a service listens. */
const CALLEE_OF: Readonly<Record<string, string>> = {
  SIMULATOR_URL: 'simulator',
  RELAYER_URL: 'relayer',
  KERNEL_URL: 'kernel',
  ENGINE_URL: 'engine',
  RECON_URL: 'recon',
}

/** Who may call this service: each caller's name and the hash of its token. */
export function callersOf(env: Env): Record<string, string> {
  const callers: Record<string, string> = {}
  for (const pair of setting(env, HASHES_SETTING).split(',')) {
    const [name, hash] = pair.split(':')
    if (!name || !hash || !/^[0-9a-f]{64}$/.test(hash)) {
      throw new RangeError(`${HASHES_SETTING} is a list of name:hash`)
    }
    callers[name] = hash
  }
  return callers
}

/** What a process of the desk starts from: the deployment, the clock, time, a log, and its way to the chain. */
export interface ProcessBase {
  readonly env: Env
  readonly deployment: Deployment
  readonly clock: ClockConfig
  readonly scheduler: Scheduler
  readonly logger: Logger
  readonly chain: Chain
  readonly client: PublicClient
  /** Reads that no decision of the desk rests on: the public endpoint, counted apart (`nodeClients`). */
  readonly background: PublicClient
  /**
   * How many requests this process sent in the minutes the desk's budget is held over that the budget counts: to the
   * node of the plan, and reads that the public endpoint answered in its place. Each is counted as it leaves.
   */
  readonly nodeRequests: () => number
  /** How many it sent to the public endpoint in those minutes that the budget does not count: events and background reads. */
  readonly nodeRequestsApart: () => number
  /** The service's own directory: what it writes down so that a restart loses nothing. */
  readonly store: Store
  readonly access: ChainAccess
  readonly calls: ReturnType<typeof deskCalls>
  readonly domains: ReturnType<typeof domainsOf>
  /** A sender for a key of this service. */
  readonly sender: (account: PrivateKeyAccount) => TxSender
  /** This service's way to another one. */
  readonly peer: (urlSetting: string) => RpcClient
}

/**
 * Reads what every service needs.
 *
 * The store is a directory of its own for each deployment of the contracts: a service's
 * record of one deployment says nothing true about another.
 */
export function processBase(service: Caller, env: Env): ProcessBase {
  const scheduler = systemScheduler
  const logger = jsonLogger(scheduler.now, logFilesOf(service, env)).with({ service })
  const deployment = parseDeployment(
    JSON.parse(readFileSync(setting(env, 'DESK_DEPLOYMENT'), 'utf8')) as unknown,
  )
  const clock: ClockConfig = {
    epochMs: deployment.epoch * 1_000,
    daySeconds: deployment.daySeconds,
  }
  const rpcUrl = env.DESK_RPC_URL ?? setting(env, 'BASE_SEPOLIA_RPC_URL')
  const chain = testnetChain(deployment.chainId, rpcUrl)
  // Every request is counted as it leaves, one made again after a failure too: what the budget counts, and apart from it
  // what goes to the public endpoint for the events and the background reads.
  const asked = new RecentCount(scheduler.now, STARTING_VALUES.nodeRequestsOverMinutes * 60_000)
  const askedApart = new RecentCount(
    scheduler.now,
    STARTING_VALUES.nodeRequestsOverMinutes * 60_000,
  )
  // The events from the public endpoint, which serves logs of any age; the rest from the node of the plan.
  const nodes = nodeClients({
    chain,
    rpcUrl,
    publicUrl: eventsUrlOf(env, deployment.chainId, rpcUrl),
    onRequest: () => {
      asked.note()
    },
    onRequestApart: () => {
      askedApart.note()
    },
  })
  const client = nodes.reads
  const store = fileStore(
    path.join(
      setting(env, 'DESK_DATA_DIR'),
      `${deployment.chainId}-${deployment.contracts.settlement.slice(2, 10).toLowerCase()}`,
      service,
    ),
  )
  const access = chainAccess({
    client,
    eventsClient: nodes.events,
    deployment,
    clock,
    scheduler,
    logger,
    maxRangeBlocks: BigInt(numberSetting(env, 'DESK_LOG_RANGE', 100)),
    store,
  })
  return {
    env,
    deployment,
    clock,
    scheduler,
    logger,
    chain,
    client,
    background: nodes.background,
    nodeRequests: () => asked.count,
    nodeRequestsApart: () => askedApart.count,
    store,
    access,
    calls: deskCalls(deployment),
    domains: domainsOf(deployment),
    // What a sender asks and sends goes to the node of the plan and nowhere else. It writes down what it
    // sends in the service's store, so that a start of the service carries on what the one before it left.
    sender: (account) =>
      new TxSender({ public: nodes.sends, account, chain, scheduler, logger, store }),
    peer: (urlSetting) => {
      const callee = CALLEE_OF[urlSetting]
      if (callee === undefined) throw new RangeError(`${urlSetting} names no service`)
      return rpcClient({
        baseUrl: setting(env, urlSetting),
        token: setting(env, TOKEN_SETTING[service]),
        callee,
        scheduler,
        revive: reviveError,
      })
    },
  }
}

/**
 * Where a process sends its alerts, if it is told an address: how to send one there, and how long a
 * message may be. An address that cannot be used ends the start with the name of the setting and
 * nothing of its value.
 */
export function alertsOf(env: Env): Webhook | undefined {
  const url = env.ALERT_WEBHOOK_URL
  if (url === undefined || url === '') return undefined
  let why: string
  try {
    return webhook(url)
  } catch (error) {
    // Its words name nothing of the address. The error itself is left behind all the same.
    why = error instanceof Error ? error.message : 'it is no address'
  }
  throw new Error(`ALERT_WEBHOOK_URL cannot be used: ${why}`)
}

/**
 * Has a process say an error that nobody handled through its logger, and end.
 *
 * A task that fails ends its process: the host starts it again, and a restart loses nothing.
 * What Node prints of such an error by itself is the whole of it, and a failed request to a
 * node carries the node's address, with the provider's key in its path. The logger names no web
 * address beyond its host, so the last line of a process goes through it too.
 */
export function endOnWhatNobodyHandled(logger: Logger): void {
  const end = (error: unknown): void => {
    logger.error('the process ends on an error nobody handled', {
      error: error instanceof Error ? error.message : String(error),
    })
    process.exit(1)
  }
  process.on('uncaughtException', end)
  process.on('unhandledRejection', end)
}

/**
 * Where a service writes its log beside standard output: `logs/<service>` in its data directory, a file a day,
 * kept a week and held to 32 MiB a day (`logFilesIn`). Nowhere, for a process that is told of no data directory.
 */
export function logFilesOf(service: string, env: Env): LogFiles | undefined {
  const directory = env.DESK_DATA_DIR
  return directory ? logFilesIn(path.join(directory, 'logs', service)) : undefined
}

/** Runs a service until the process is told to end, and ends it on a failure nobody handled. */
export function run(name: string, start: (env: Env) => Promise<() => Promise<void> | void>): void {
  const logger = jsonLogger(Date.now, logFilesOf(name, process.env)).with({ service: name })
  endOnWhatNobodyHandled(logger)
  start(process.env).then(
    (stop) => {
      const end = (signal: string): void => {
        logger.warn('the process was told to end', { signal })
        void Promise.resolve(stop()).finally(() => process.exit(0))
      }
      process.once('SIGTERM', () => {
        end('SIGTERM')
      })
      process.once('SIGINT', () => {
        end('SIGINT')
      })
    },
    (error: unknown) => {
      // The name of a missing setting is said. Nothing of any value is.
      logger.error('the service could not start', {
        error: error instanceof Error ? error.message : String(error),
      })
      process.exit(1)
    },
  )
}
