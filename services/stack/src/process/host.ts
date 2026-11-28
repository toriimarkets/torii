import type { Deployment } from '@desk/sdk'
import { isHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { alertsOf, type Env } from './config.ts'
import { PROCESSES, seedProblem, toldTo, type ProcessName } from './settings.ts'

/**
 * A desk on a host: five applications, one for each service, named by one prefix.
 *
 * This file decides what each application is told, from the operator's `.env`. It reads
 * values and gives them on. It never puts one into a message: what it says of a setting is
 * its name.
 */

/** The end of each application's name. */
const SUFFIX: Record<ProcessName, string> = {
  simulator: 'sim',
  relayer: 'relayer',
  kernel: 'kernel',
  engine: 'engine',
  recon: 'recon',
}

/** Where a service listens inside the desk, and where the engine serves the open API. */
export const INSIDE_PORT = 8081
export const API_PORT = 8080

/** A prefix is what a host allows in a name: lower-case letters, digits and hyphens. */
export function checkPrefix(prefix: string): string {
  if (!/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(prefix)) {
    throw new HostSettingsError([
      'HOST_APP_PREFIX is 3 to 32 lower-case letters, digits and hyphens, and starts with a letter',
    ])
  }
  return prefix
}

export function appName(prefix: string, service: ProcessName): string {
  return `${prefix}-${SUFFIX[service]}`
}

/** A service as the other applications of the same organisation reach it, over the private network. */
export function insideUrl(prefix: string, service: ProcessName, port = INSIDE_PORT): string {
  return `http://${appName(prefix, service)}.internal:${port}`
}

/** What is wrong with the settings, each by the name of the setting. Never a value. */
export class HostSettingsError extends Error {
  readonly problems: readonly string[]
  constructor(problems: readonly string[]) {
    super(problems.join('\n'))
    this.name = 'HostSettingsError'
    this.problems = problems
  }
}

/** The keys that go to a host, and whose address in the deployment each must be. The relayer runs the faucet. */
const HOST_KEYS = [
  ['relayer', 'RELAYER_PRIVATE_KEY', 'faucetOperator'],
  ['riskSigner', 'RISK_SIGNER_PRIVATE_KEY', 'riskSigner'],
  ['deskSigner', 'DESK_SIGNER_PRIVATE_KEY', 'deskSigner'],
  ['attestor', 'ATTESTOR_PRIVATE_KEY', 'attestor'],
] as const

/** The names in `.env` that must never reach a host, whatever else changes here. */
export const NEVER_ON_A_HOST = [
  'ADMIN_PRIVATE_KEY',
  'GUARDIAN_PRIVATE_KEY',
  'DEPLOYER_PRIVATE_KEY',
  'OPERATOR_TOKEN',
  'EXPLORER_API_KEY',
] as const

/**
 * What each application is told, from the operator's `.env`.
 *
 * It checks before it gives anything on: that nothing is missing, that each key is the one
 * the contracts know for its role, and that the simulated market does not run on the seed of
 * the example file.
 * @throws {HostSettingsError} naming everything that is missing or wrong, at once.
 */
export function hostSettings(
  env: Env,
  deployment: Deployment,
): Record<ProcessName, Record<string, string>> {
  const problems: string[] = []
  const need = (name: string): string => {
    const value = env[name]
    if (value === undefined || value === '') {
      problems.push(`${name} is not set`)
      return ''
    }
    return value
  }
  let prefix = need('HOST_APP_PREFIX')
  if (prefix !== '') {
    try {
      prefix = checkPrefix(prefix)
    } catch (error) {
      problems.push(...(error as HostSettingsError).problems)
    }
  }

  const keys = { relayer: '', riskSigner: '', deskSigner: '', attestor: '' }
  for (const [slot, name, role] of HOST_KEYS) {
    const value = need(name)
    if (value === '') continue
    if (!isHex(value) || value.length !== 66) {
      problems.push(`${name} is not a key`)
      continue
    }
    keys[slot] = value
    const expected = deployment.operators[role]
    if (privateKeyToAccount(value).address.toLowerCase() !== expected.toLowerCase()) {
      problems.push(
        `${name} is not the key of ${expected}, which the deployment record names as ${role}`,
      )
    }
  }

  const rpcUrl = need('BASE_SEPOLIA_RPC_URL')
  if (rpcUrl !== '' && !rpcUrl.startsWith('https://')) {
    problems.push('BASE_SEPOLIA_RPC_URL does not begin with https://')
  }
  // What the node of the events serves, which `pnpm rpc:check` says. Not a secret, and told with the node.
  const logRange = env.DESK_LOG_RANGE ?? ''
  if (logRange !== '' && !/^[1-9]\d{0,6}$/.test(logRange)) {
    problems.push('DESK_LOG_RANGE is not a whole number of blocks')
  }
  // Where the events are read, if not at the chain's public endpoint. It may carry a key, as the node's address does.
  const eventsRpcUrl = env.DESK_EVENTS_RPC_URL ?? ''
  if (eventsRpcUrl !== '' && !eventsRpcUrl.startsWith('https://')) {
    problems.push('DESK_EVENTS_RPC_URL does not begin with https://')
  }
  const seed = need('SIM_SEED')
  const unfit = seed === '' ? null : seedProblem(seed)
  if (unfit) problems.push(unfit)
  const tokens = {
    engine: need('ENGINE_TOKEN'),
    kernel: need('KERNEL_TOKEN'),
    recon: need('RECON_TOKEN'),
    // Of the operator's token the hosts learn the hash. The token stays on the operator's machine.
    operator: need('OPERATOR_TOKEN'),
  }
  const alertWebhookUrl = need('ALERT_WEBHOOK_URL')
  // An address that no alert could be sent to would end the start of the engine and of reconciliation.
  try {
    alertsOf({ ALERT_WEBHOOK_URL: alertWebhookUrl })
  } catch (error) {
    problems.push(error instanceof Error ? error.message : 'ALERT_WEBHOOK_URL cannot be used')
  }
  const botAddresses: string[] = []
  for (let index = 1; index <= 8; index += 1) {
    const address = env[`BOT_${index}_ADDRESS`]
    if (!address) break
    botAddresses.push(address)
  }
  if (problems.length > 0) throw new HostSettingsError(problems)

  return toldTo({
    tokens,
    keys,
    urls: Object.fromEntries(
      PROCESSES.map((service) => [service, insideUrl(prefix, service)]),
    ) as Record<ProcessName, string>,
    rpcUrl,
    ...(logRange === '' ? {} : { logRange }),
    ...(eventsRpcUrl === '' ? {} : { eventsRpcUrl }),
    seed,
    relayerAddress: deployment.operators.faucetOperator,
    alertWebhookUrl,
    apiUrl: insideUrl(prefix, 'engine', API_PORT),
    botAddresses,
    ...(env.TEAM_ADDRESSES ? { teamAddresses: env.TEAM_ADDRESSES } : {}),
  })
}

/**
 * The lines a host's tool reads to set an application's settings: `NAME=value`, one a line.
 *
 * The host's tool does not say how it reads a quote, a space or a `#` in a value. A value
 * with one of those is refused here, so that what a service is told is what `.env` says and
 * never something a parser made of it.
 * @throws {HostSettingsError} naming each setting whose value could be read as something else.
 */
export function secretLines(settings: Readonly<Record<string, string>>): string {
  const lines: string[] = []
  const unsure: string[] = []
  for (const [name, value] of Object.entries(settings)) {
    if (value === '' || /[\s"'`#$\\]/.test(value)) {
      unsure.push(
        `${name} is empty or has a space, a quote, a #, a $ or a backslash in it: the host's tool might not take it as it is written`,
      )
    }
    lines.push(`${name}=${value}`)
  }
  if (unsure.length > 0) throw new HostSettingsError(unsure)
  return `${lines.join('\n')}\n`
}

/** Where the host runs the desk: the cheapest of its regions when this was written. */
export const HOST_REGION = 'iad'
/** The volume of each service that keeps something, and its size in GB. */
export const HOST_VOLUME = 'desk_data'
export const HOST_VOLUME_GB = 1
/**
 * The services with a volume: all five, since each writes down what a restart must find. The relayer's
 * is what it sent and no block has taken yet.
 */
export const WITH_VOLUME: readonly ProcessName[] = [
  'simulator',
  'relayer',
  'kernel',
  'engine',
  'recon',
]
/**
 * The order in which the applications are started for the first time. The market first: the
 * kernel closes a symbol that shows no price for a minute. The kernel last: it closes every
 * symbol when it has not heard the engine for two minutes.
 */
export const START_ORDER: readonly ProcessName[] = [
  'simulator',
  'relayer',
  'engine',
  'recon',
  'kernel',
]

/**
 * Every command of the host's tool that brings the desk up, in order, with the names filled
 * in. It runs none of them and holds no secret: it is what the operator reads before a
 * first deployment and runs a line at a time.
 * @param label Names the image: the commit it was built from.
 */
export function hostPlan(prefix: string, organisation: string, label: string): string {
  const app = (service: ProcessName): string => appName(prefix, service)
  const image = `registry.fly.io/${app('engine')}:${label}`
  // No deployment is given a public address by itself: the host's first deployment of an application with a
  // service would give it an IPv6 address of its own. Only the engine is given one, and it is a shared IPv4
  // address: every limit of the open API is by network address, and one host can hold a whole IPv6 /64.
  const deploy = (service: ProcessName): string[] => [
    `fly deploy --config deploy/fly/${service}.toml --app ${app(service)} --image ${image} --ha=false --no-public-ips`,
    ...(service === 'engine' ? [`fly ips allocate-v4 --shared --app ${app('engine')}`] : []),
  ]
  return [
    '# 1. Once: the five applications, and a volume for each of them.',
    '#    This is where the host starts to cost money.',
    ...PROCESSES.map((service) => `fly apps create ${app(service)} --org ${organisation}`),
    ...WITH_VOLUME.map(
      (service) =>
        `fly volumes create ${HOST_VOLUME} --app ${app(service)} --region ${HOST_REGION} --size ${HOST_VOLUME_GB} --yes`,
    ),
    '',
    '# 2. What each application is told, from .env. It prints names and no value.',
    'pnpm host secrets --dry-run',
    'pnpm host secrets',
    '',
    "# 3. One image for all five, built from this directory and kept in the host's registry.",
    `fly deploy --config deploy/fly/engine.toml --app ${app('engine')} --build-only --push --image-label ${label}`,
    '',
    '# 4. Start them: the market first, the risk kernel last. The engine is given its one public',
    '#    address after it: a shared IPv4 address, and no IPv6 address.',
    ...START_ORDER.flatMap(deploy),
    '',
    '# 5. Look: no address on the internet for the four inside, one shared IPv4 address and no IPv6',
    '#    address for the engine, and the open API answers. If the check cannot reach it at its fly.dev',
    '#    name with only the shared IPv4 address, the engine keeps an IPv6 address, which the open API',
    '#    counts by its /64:',
    `#      fly ips allocate-v6 --app ${app('engine')}   and the check again.`,
    ...PROCESSES.map((service) => `fly ips list --app ${app(service)}`),
    `DESK_API_URL=https://${app('engine')}.fly.dev pnpm host check`,
  ].join('\n')
}
