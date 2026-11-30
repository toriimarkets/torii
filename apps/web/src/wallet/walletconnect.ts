import { createConnector } from 'wagmi'
import { getAddress, isAddress, numberToHex, type Address, type Chain } from 'viem'
import { Plain } from './problems.ts'

/**
 * What a session asks of the wallet: the two kinds of signature the page asks for, typed data and a message, and the
 * moves between networks. The provider answers the accounts and the network itself, from the session.
 */
export const WALLETCONNECT_METHODS = [
  'eth_signTypedData_v4',
  'personal_sign',
  'wallet_switchEthereumChain',
  'wallet_addEthereumChain',
] as const
export const WALLETCONNECT_EVENTS = ['chainChanged', 'accountsChanged'] as const
/** What the provider answers itself, from the session, and sends nowhere else: the accounts, the network, a switch. */
export const ANSWERED_BY_THE_PROVIDER = [
  'eth_accounts',
  'eth_requestAccounts',
  'eth_chainId',
  'wallet_switchEthereumChain',
] as const
/** The signatures the page asks a wallet for. A session without both is of no use to the page, and is ended. */
export const SIGNATURES = ['eth_signTypedData_v4', 'personal_sign'] as const
const NAMESPACE = 'eip155'
/** Written in the page's storage while a session stands, so that a reload opens the relay only for whoever had one. */
const STANDING = 'walletConnect.standing'

/** What the page tells the wallet of itself, shown when the wallet asks its owner to connect. */
export interface WalletConnectMetadata {
  readonly name: string
  readonly description: string
  readonly url: string
  readonly icons: readonly string[]
}

/** What the connector needs of WalletConnect's provider, so that a test can hand it another. */
export interface RelayProvider {
  readonly session?:
    | {
        readonly namespaces: Readonly<
          Record<
            string,
            { readonly accounts: readonly string[]; readonly methods?: readonly string[] }
          >
        >
      }
    | undefined
  connect(parameters: {
    readonly optionalNamespaces: Readonly<
      Record<
        string,
        {
          readonly chains: readonly string[]
          readonly methods: readonly string[]
          readonly events: readonly string[]
        }
      >
    >
  }): Promise<unknown>
  disconnect(): Promise<void>
  request(arguments_: { readonly method: string; readonly params?: unknown }): Promise<unknown>
  on(event: string, listener: (...values: never[]) => void): void
  removeListener(event: string, listener: (...values: never[]) => void): void
  /**
   * Forgets the session in this browser alone, without telling the wallet: for when the wallet cannot be reached. The
   * next connect then asks the wallet anew. WalletConnect's provider, as this module loads it, has it.
   */
  forget?(): Promise<void>
}

export interface WalletConnectOptions {
  /** The project's id at WalletConnect: it ships in the page, and says nothing that is not public. */
  readonly projectId: string
  readonly metadata: WalletConnectMetadata
  /**
   * Told the link that a wallet scans or opens, each time one is made to connect, and null once it is no longer good:
   * the wallet connected, or the attempt ended.
   */
  readonly onUri: (uri: string | null) => void
  /** Told when a disconnect could not reach the wallet: the session was forgotten here, and the wallet app holds it. */
  readonly onWalletNotReached?: () => void
  /** Told right before a request goes to the wallet: a signature, so that the page can say which app WalletConnect opens. */
  readonly beforeWalletAsked?: () => void
  /** Makes the provider. WalletConnect's own by default, loaded the first time it is asked for. */
  readonly load?: (options: {
    readonly projectId: string
    readonly metadata: WalletConnectMetadata
  }) => Promise<RelayProvider>
}

/** WalletConnect's provider, loaded when a visitor first picks it, with its telemetry off, and a way to forget here. */
async function loadUniversal(options: {
  readonly projectId: string
  readonly metadata: WalletConnectMetadata
}): Promise<RelayProvider> {
  const { UniversalProvider } = await import('@walletconnect/universal-provider')
  const provider = await UniversalProvider.init({
    projectId: options.projectId,
    metadata: { ...options.metadata, icons: [...options.metadata.icons] },
    telemetryEnabled: false,
  })
  return Object.assign(provider as unknown as RelayProvider, {
    forget: () => forgetHere(provider as unknown as Forgettable),
  })
}

/** As much of WalletConnect's provider as forgetting its session in this browser needs: public parts of 2.26.0. */
export interface Forgettable {
  session?: { readonly topic: string; readonly self?: { readonly publicKey: string } } | undefined
  readonly client: {
    readonly session: {
      readonly keys: readonly string[]
      delete(
        topic: string,
        reason: { readonly code: number; readonly message: string },
      ): Promise<void>
    }
    readonly core: {
      readonly expirer: { has(key: string): boolean; del(key: string): void }
      readonly crypto: {
        readonly keychain: { has(tag: string): boolean }
        deleteSymKey(topic: string): Promise<void>
        deleteKeyPair(publicKey: string): Promise<void>
      }
    }
  }
}

/** How long a disconnect waits for the wallet to be told through the relay before it forgets the session here. */
export const TELL_THE_WALLET_MS = 10_000

/** The reason the sign client keeps with a session that ends because its owner disconnected. */
const USER_DISCONNECTED = { code: 6000, message: 'User disconnected.' } as const

/**
 * Forgets WalletConnect's session in this browser alone, where the wallet could not be told that it ended. The
 * provider's own disconnect tells the wallet first and forgets only after that, so offline it forgets nothing. Here the
 * session leaves the sign client's store, so that no later start of the provider takes it up again, its key, its
 * expiry and the page's own key pair for it go with it, and the provider holds no session from then on. Nothing is
 * sent to the relay.
 */
export async function forgetHere(provider: Forgettable): Promise<void> {
  const topic = provider.session?.topic
  const own = provider.session?.self?.publicKey
  provider.session = undefined
  if (topic === undefined) return
  const { client } = provider
  if (client.session.keys.includes(topic)) await client.session.delete(topic, USER_DISCONNECTED)
  if (client.core.expirer.has(topic)) client.core.expirer.del(topic)
  if (client.core.crypto.keychain.has(topic)) await client.core.crypto.deleteSymKey(topic)
  // The key pair the page made for the session, as the client's own end of a session deletes it.
  if (own !== undefined && client.core.crypto.keychain.has(own)) {
    await client.core.crypto.deleteKeyPair(own)
  }
}

/** What the page is handed of the provider: requests held to the session, and its events. */
export interface GuardedProvider {
  request(arguments_: { readonly method: string; readonly params?: unknown }): Promise<unknown>
  on(event: string, listener: (...values: never[]) => void): void
  removeListener(event: string, listener: (...values: never[]) => void): void
}

/** Whether the provider holds a session now: read again after anything that may end one. */
function holdsASession(provider: RelayProvider): boolean {
  return provider.session !== undefined
}

/**
 * Tells the wallet through the relay that the session ends, and waits for it ten seconds at the most: where the browser
 * is online and the relay is not reached, the provider would wait a minute. True where the wallet was told.
 */
async function toldInTime(provider: RelayProvider): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const told = await Promise.race([
    provider.disconnect().then(
      () => true,
      () => false,
    ),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => {
        resolve(false)
      }, TELL_THE_WALLET_MS)
    }),
  ])
  clearTimeout(timer)
  return told
}

/** The methods the session holds: those the wallet approved. */
function heldMethods(provider: RelayProvider): readonly string[] {
  return provider.session?.namespaces[NAMESPACE]?.methods ?? []
}

/**
 * WalletConnect's provider as the page is handed it. The provider sends a method to a node of WalletConnect's, with the
 * account where it is a signature's, where its own list does not hold it: one the session no longer holds once the
 * wallet has updated it, or one the page asks that is none of the four. (Until the wallet's first update that list is
 * what the page proposed, and a method the wallet did not approve is refused by the sign client on the page's side.) So
 * a request goes through only where the provider answers it itself, or where it is one of the four and the session
 * holds it. Anything else is refused here, as a wallet refuses a method it does not take (4200), and the provider never
 * sees it.
 */
export function guarded(provider: RelayProvider, beforeWallet?: () => void): GuardedProvider {
  const answered: readonly string[] = ANSWERED_BY_THE_PROVIDER
  const proposed: readonly string[] = WALLETCONNECT_METHODS
  return {
    request: (arguments_) => {
      const { method } = arguments_
      if (answered.includes(method)) return provider.request(arguments_)
      if (proposed.includes(method) && heldMethods(provider).includes(method)) {
        // A request that goes to the wallet: whoever made the provider is told first, so that the app it opens is
        // the one the visitor picked in this tab.
        beforeWallet?.()
        return provider.request(arguments_)
      }
      return Promise.reject(
        Object.assign(new Error(`The wallet's WalletConnect session does not take ${method}.`), {
          code: 4200,
        }),
      )
    },
    on: (event, listener) => {
      provider.on(event, listener)
    },
    removeListener: (event, listener) => {
      provider.removeListener(event, listener)
    },
  }
}

/** What the connector hands the page: the guarded provider, or none before WalletConnect is picked. */
type HandedToPage = GuardedProvider | undefined

/** Whether the session holds both kinds of signature the page asks for. */
export function signsForThePage(provider: RelayProvider): boolean {
  const held = heldMethods(provider)
  return SIGNATURES.every((method) => held.includes(method))
}

/** The addresses a session holds on a network, each once, as written with its checksum. */
export function sessionAccounts(
  provider: RelayProvider,
  chainIds?: ReadonlySet<number>,
): Address[] {
  const out: Address[] = []
  for (const entry of provider.session?.namespaces[NAMESPACE]?.accounts ?? []) {
    const [namespace, chain, address] = entry.split(':')
    if (namespace !== NAMESPACE || address === undefined || !isAddress(address)) continue
    if (chainIds && !chainIds.has(Number(chain))) continue
    const checked = getAddress(address)
    if (!out.includes(checked)) out.push(checked)
  }
  return out
}

/** The network a provider says it is on: a number, or a whole number in hex. */
function chainOf(value: unknown): number {
  const chain =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  if (!Number.isSafeInteger(chain) || chain <= 0) throw new Error('the wallet named no network')
  return chain
}

/**
 * A wallet on another device or in another app, through WalletConnect's relay, as a connector of wagmi's: our own,
 * around WalletConnect's provider alone, with no window of anybody's. The page shows the link to scan or open
 * (`onUri`). A session asks for the page's networks and the methods above, and nothing else.
 */
export function walletConnect(options: WalletConnectOptions) {
  const load = options.load ?? loadUniversal
  let provider: RelayProvider | undefined
  let loading: Promise<RelayProvider> | undefined
  let handed: GuardedProvider | undefined
  /** Whether the visitor has picked WalletConnect on this page. Until then, or a session that stood, nothing loads. */
  let picked = false

  return createConnector<HandedToPage, Record<string, unknown>, { [STANDING]: boolean }>(
    (config) => {
      const chainIds = new Set(config.chains.map((chain) => chain.id))
      const ended = async (): Promise<void> => {
        await config.storage?.removeItem(STANDING)
        config.emitter.emit('disconnect')
      }
      const onAccountsChanged = (accounts: string[]): void => {
        const given = accounts.filter((one) => isAddress(one)).map((one) => getAddress(one))
        if (given.length === 0) void ended()
        else config.emitter.emit('change', { accounts: given })
      }
      const onChainChanged = (chain: string | number): void => {
        config.emitter.emit('change', { chainId: chainOf(chain) })
      }
      const onSessionDelete = (): void => {
        void ended()
      }
      const onDisplayUri = (uri: string): void => {
        options.onUri(uri)
      }
      const relayOf = async (): Promise<RelayProvider> => {
        if (provider) return provider
        loading ??= load({ projectId: options.projectId, metadata: options.metadata }).then(
          (made) => {
            made.on('display_uri', onDisplayUri)
            made.on('accountsChanged', onAccountsChanged)
            made.on('chainChanged', onChainChanged)
            made.on('session_delete', onSessionDelete)
            provider = made
            return made
          },
          (error: unknown) => {
            loading = undefined
            throw error
          },
        )
        return loading
      }
      /** Whether WalletConnect's provider may load: the visitor picked it here, or a session of theirs stood. */
      const mayLoad = async (): Promise<boolean> =>
        picked || Boolean(await config.storage?.getItem(STANDING))
      // There is none until the visitor picks WalletConnect, or the page's storage says a session stood. wagmi asks
      // every connector for its provider when the page reconnects at load, before it asks whether it is authorized,
      // and passes by one that has none: nothing of WalletConnect's is fetched or started for a visitor who never
      // picked it.
      const getProvider = async (): Promise<GuardedProvider | undefined> => {
        if (!(await mayLoad())) return undefined
        const relay = await relayOf()
        handed ??= guarded(relay, options.beforeWalletAsked)
        return handed
      }
      const switchChain = async ({ chainId }: { chainId: number }): Promise<Chain> => {
        const chain = config.chains.find((one) => one.id === chainId)
        if (!chain) throw new Error('not one of the page’s networks')
        await (
          await relayOf()
        ).request({
          method: 'wallet_switchEthereumChain',
          params: [{ chainId: numberToHex(chainId) }],
        })
        return chain
      }
      const getChainId = async (): Promise<number> =>
        chainOf(await (await relayOf()).request({ method: 'eth_chainId' }))

      return {
        id: 'walletConnect',
        name: 'WalletConnect',
        type: 'walletConnect',
        async connect(
          parameters: {
            chainId?: number | undefined
            isReconnecting?: boolean | undefined
            withCapabilities?: boolean | undefined
          } = {},
        ) {
          // A reconnect at load is no visitor's act: it loads nothing for a visitor who had no session.
          if (parameters.isReconnecting && !(await mayLoad()))
            throw new Error('no WalletConnect session to resume')
          if (!parameters.isReconnecting) picked = true
          const relay = await relayOf()
          // A tap takes up only a session that the page's storage says stood. Any other the provider holds, such as one
          // whose end the wallet was not told of, is ended first, as at a disconnect for ten seconds at the most, or
          // forgotten here where the wallet is not reached in them: the tap then asks the wallet anew, with a fresh code.
          if (
            !parameters.isReconnecting &&
            relay.session &&
            !(await config.storage?.getItem(STANDING))
          ) {
            if (!(await toldInTime(relay))) await relay.forget?.().catch(() => undefined)
            if (holdsASession(relay)) {
              throw new Plain(
                'An earlier WalletConnect session could not be ended. End it in your wallet app, then try again.',
              )
            }
          }
          if (!relay.session) {
            // Nor does it open a new session, and it forgets one that ended.
            if (parameters.isReconnecting) {
              await config.storage?.removeItem(STANDING)
              throw new Error('no WalletConnect session to resume')
            }
            try {
              await relay.connect({
                optionalNamespaces: {
                  [NAMESPACE]: {
                    chains: config.chains.map((chain) => `${NAMESPACE}:${String(chain.id)}`),
                    methods: WALLETCONNECT_METHODS,
                    events: WALLETCONNECT_EVENTS,
                  },
                },
              })
            } finally {
              options.onUri(null)
            }
          }
          const accounts = sessionAccounts(relay, chainIds)
          if (accounts.length === 0 || !signsForThePage(relay)) {
            await relay.disconnect().catch(() => undefined)
            await config.storage?.removeItem(STANDING)
            throw new Error(
              accounts.length === 0
                ? 'the wallet gave no account on the desk’s network'
                : 'the wallet did not approve both kinds of signature the desk asks for',
            )
          }
          await config.storage?.setItem(STANDING, true)
          let chainId = await getChainId()
          if (parameters.chainId !== undefined && parameters.chainId !== chainId) {
            chainId = (await switchChain({ chainId: parameters.chainId })).id
          }
          return {
            // As wagmi's own connectors give them: with capabilities when asked, and none known of a wallet here.
            accounts: (parameters.withCapabilities
              ? accounts.map((address) => ({ address, capabilities: {} }))
              : accounts) as never,
            chainId,
          }
        },
        async disconnect() {
          await config.storage?.removeItem(STANDING)
          const relay = await relayOf()
          // The wallet is told through the relay, for ten seconds at the most. Where it was not told, the provider keeps
          // the session until it is: the session is forgotten in this browser all the same, so that the next tap asks
          // the wallet anew, and the page says that the wallet app still holds it.
          if (!(await toldInTime(relay))) {
            await relay.forget?.().catch(() => undefined)
            options.onWalletNotReached?.()
          }
        },
        async getAccounts() {
          return sessionAccounts(await relayOf(), chainIds)
        },
        getChainId,
        getProvider,
        async isAuthorized() {
          // Asked at load when the page reconnects. Nobody's relay is opened for a visitor who had no session.
          if (!(await config.storage?.getItem(STANDING))) return false
          let relay: RelayProvider
          try {
            relay = await relayOf()
          } catch {
            return false
          }
          const usable = sessionAccounts(relay, chainIds).length > 0 && signsForThePage(relay)
          // A session that ended while the page was closed, at its expiry, is dropped by the provider when it starts:
          // the page forgets it too, so that the next load loads nothing of WalletConnect's.
          if (!usable) await config.storage?.removeItem(STANDING)
          return usable
        },
        switchChain,
        onAccountsChanged,
        onChainChanged,
        onDisconnect: onSessionDelete,
      }
    },
  )
}
