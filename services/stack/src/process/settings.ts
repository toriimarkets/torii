import type { Caller } from '../wire/ports.ts'
import { hashesOf, HASHES_SETTING, TOKEN_SETTING } from './config.ts'

/** The services that run as processes. */
export const PROCESSES = ['simulator', 'relayer', 'kernel', 'engine', 'recon'] as const
export type ProcessName = (typeof PROCESSES)[number]

/**
 * Everything that is decided for one desk and that its services must be told: the secrets,
 * and where each service listens.
 */
export interface DeskSettings {
  /** Each caller's token. Of these a service is told its own, and of each caller the hash of what that caller presents to it. */
  readonly tokens: Readonly<Partial<Record<Caller, string>>>
  /** The key of each service that holds one. */
  readonly keys: {
    readonly relayer: string
    readonly riskSigner: string
    readonly deskSigner: string
    readonly attestor: string
  }
  /** Where each service listens inside the desk, as the others reach it. */
  readonly urls: Readonly<Record<ProcessName, string>>
  /** The node the services read the chain through. The address carries a key of its own. */
  readonly rpcUrl: string
  /**
   * The blocks of logs that node serves in one request, as `pnpm rpc:check` finds it. Told with the
   * node to every service that has one. Left out, a service takes 100.
   */
  readonly logRange?: string
  /**
   * The node the services read the chain's events from, when it is not the chain's public
   * endpoint. It may carry a key of its own. Told with the node to every service that has one.
   */
  readonly eventsRpcUrl?: string
  /** Everything random in the simulated market derives from this. */
  readonly seed: string
  /** The relayer's address, for the engine's watch of its gas. */
  readonly relayerAddress: string
  /** Where an alert goes when something needs a person. Without it nobody is told. */
  readonly alertWebhookUrl?: string
  /** The open API as reconciliation reaches it, for its watch of the desk's status. */
  readonly apiUrl?: string
  /** The labelled bot accounts, whose activity is in no client number. */
  readonly botAddresses?: readonly string[]
  /** Other accounts of the team, as `0x…,0x…`. */
  readonly teamAddresses?: string
}

/**
 * What each service is told, by the name of the setting.
 *
 * This is the one list, for a desk on this machine and for a desk on a host. A service is
 * told its own key and its own token and nothing of another's: of the other services it
 * learns where they listen, and of each caller the hash of what that caller presents to it
 * and to no other service. A service that calls nobody is told no address, and one that sends
 * nothing is told no node.
 */
export function toldTo(desk: DeskSettings): Record<ProcessName, Record<string, string>> {
  const hashesFor = (callee: ProcessName): Record<string, string> => ({
    [HASHES_SETTING]: hashesOf(desk.tokens, callee),
  })
  const own = (caller: Caller): Record<string, string> => {
    const token = desk.tokens[caller]
    return token ? { [TOKEN_SETTING[caller]]: token } : {}
  }
  const node = {
    DESK_RPC_URL: desk.rpcUrl,
    ...(desk.logRange ? { DESK_LOG_RANGE: desk.logRange } : {}),
    ...(desk.eventsRpcUrl ? { DESK_EVENTS_RPC_URL: desk.eventsRpcUrl } : {}),
  }
  const alert = desk.alertWebhookUrl ? { ALERT_WEBHOOK_URL: desk.alertWebhookUrl } : {}
  const bots = Object.fromEntries(
    (desk.botAddresses ?? []).map((address, index) => [`BOT_${index + 1}_ADDRESS`, address]),
  )
  return {
    simulator: { ...hashesFor('simulator'), SIM_SEED: desk.seed },
    relayer: { ...hashesFor('relayer'), ...node, RELAYER_PRIVATE_KEY: desk.keys.relayer },
    kernel: {
      ...hashesFor('kernel'),
      ...own('kernel'),
      ...node,
      RISK_SIGNER_PRIVATE_KEY: desk.keys.riskSigner,
      SIMULATOR_URL: desk.urls.simulator,
      ENGINE_URL: desk.urls.engine,
      // Who the desk's own bots are: only they open positions in the stock set aside for the limit lock.
      ...bots,
    },
    engine: {
      ...hashesFor('engine'),
      ...own('engine'),
      ...node,
      DESK_SIGNER_PRIVATE_KEY: desk.keys.deskSigner,
      SIMULATOR_URL: desk.urls.simulator,
      KERNEL_URL: desk.urls.kernel,
      RELAYER_URL: desk.urls.relayer,
      RECON_URL: desk.urls.recon,
      RELAYER_ADDRESS: desk.relayerAddress,
      ...bots,
      ...(desk.teamAddresses ? { TEAM_ADDRESSES: desk.teamAddresses } : {}),
      ...alert,
    },
    recon: {
      ...hashesFor('recon'),
      ...own('recon'),
      ...node,
      ATTESTOR_PRIVATE_KEY: desk.keys.attestor,
      SIMULATOR_URL: desk.urls.simulator,
      ENGINE_URL: desk.urls.engine,
      KERNEL_URL: desk.urls.kernel,
      // A fill on its way counts only in a transaction from the relayer's address.
      RELAYER_ADDRESS: desk.relayerAddress,
      // Its watch reads the desk's status and sends the alert: it needs both or neither.
      ...(desk.alertWebhookUrl && desk.apiUrl ? { ...alert, DESK_API_URL: desk.apiUrl } : {}),
    },
  }
}

/** The seed in `.env.example`. A public desk must not run on it: whoever knows the seed knows tomorrow's prices. */
export const EXAMPLE_SEED = 'desk'

/**
 * Why a seed must not run a desk that others can reach, if it must not. Everything random in
 * the simulated market follows from the seed, the drills' calendar included. The message
 * names the setting and repeats no value.
 */
export function seedProblem(seed: string): string | null {
  if (seed === EXAMPLE_SEED) {
    return 'SIM_SEED is the seed of the example file: whoever knows the seed knows the prices to come'
  }
  if (seed.length < 16) {
    return 'SIM_SEED is shorter than 16 characters: `pnpm keys:generate` writes a random one'
  }
  return null
}
