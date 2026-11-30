import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import type { Address, Chain, Hex, TypedDataDomain } from 'viem'
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { baseSepolia } from 'viem/chains'
import {
  createConfig,
  http,
  useConnect,
  useConnection,
  useConnectors,
  useDisconnect,
  useReconnect,
  WagmiProvider,
} from 'wagmi'
import { injected } from 'wagmi/connectors'
import { API_URL } from '../api/desk.ts'
import { useConfig } from '../api/hooks.ts'
import { walletFound } from './found.ts'
import { Plain, problemOf } from './problems.ts'
import { BASE_SEPOLIA, servedForLocalDesk } from './published.ts'
import { endSession, notRetired } from './session.ts'
import {
  holdsNot,
  walletSignMessage,
  walletSignTypedData,
  type Holds,
  type Provider,
} from './signer.ts'

/**
 * The wallet the visitor trades with.
 *
 * The site never holds a wallet's key. It asks the wallet for few signatures: one that
 * registers a session key, one permit for a deposit, and a request to close that a
 * position's take profit and stop loss hold for a day. Everything else is signed by the
 * session key, which lives in this tab and nowhere else: without one, the wallet signs the
 * taking back of the levels, as a personal message.
 *
 * On a local chain there is a second kind of wallet: a key made in this tab, so that the
 * site can be tried on one's own machine without a wallet extension. It is offered on no
 * other chain.
 *
 * The page asks a wallet nothing, not even to connect again after a reload, while the open
 * API's configuration differs from the desk's published deployment (`published.ts`), and it
 * has no signature made for typed data that differs from it either: every signature is of a
 * test network, and of the desk's own contracts.
 */
export interface TypedData {
  readonly domain: TypedDataDomain
  readonly types: Record<string, readonly { readonly name: string; readonly type: string }[]>
  readonly primaryType: string
  readonly message: Record<string, unknown>
}

export interface Wallet {
  readonly address: Address | undefined
  /** `'browser'`: a wallet extension. `'local'`: a key made in this tab, on a local chain only. */
  readonly kind: 'browser' | 'local' | null
  /** Whether a wallet is there to connect: an extension, or the browser of a wallet app. */
  readonly hasBrowserWallet: boolean
  /** Why the last try to connect did not work. Null: it did, or none was made. */
  readonly problem: string | null
  /** What the last disconnect could not finish, in a plain sentence. Null: it finished, or none was made. */
  readonly notice: string | null
  readonly closeNotice: () => void
  /**
   * Connects the browser's wallet. Where the browser has none, it shows where a wallet can be found instead
   * (`choosing`): a tap on "Connect a wallet" never does nothing.
   */
  readonly connect: () => void
  /** Whether the visitor is being shown where to find a wallet, because their browser has none. */
  readonly choosing: boolean
  readonly closeChoice: () => void
  readonly connectLocal: () => void
  readonly disconnect: () => void
  readonly signTypedData: (data: TypedData) => Promise<Hex>
  /** Signs a personal message (EIP-191). */
  readonly signMessage: (message: string) => Promise<Hex>
  readonly connecting: boolean
}

const local = {
  ...baseSepolia,
  id: 31_337,
  name: 'Local chain',
  rpcUrls: { default: { http: ['http://127.0.0.1:8545'] } },
  blockExplorers: undefined,
} as const

/**
 * Whether the page was built for a desk on one's own machine: only then does it sign on the local chain, and offer a
 * test wallet made in the tab.
 */
export const LOCAL_DESK = servedForLocalDesk(API_URL)

/**
 * The networks the page signs on, as a wallet that does not know one is asked to add it: Base Sepolia, and the local
 * chain only for a page built for a local desk.
 */
const CHAINS: ReadonlyMap<number, Chain> = new Map<number, Chain>(
  LOCAL_DESK
    ? [
        [BASE_SEPOLIA.id, BASE_SEPOLIA],
        [local.id, local],
      ]
    : [[BASE_SEPOLIA.id, BASE_SEPOLIA]],
)

export const wagmiConfig = createConfig({
  chains: [baseSepolia, local],
  connectors: [injected()],
  transports: { [baseSepolia.id]: http(), [local.id]: http() },
})

const WalletContext = createContext<Wallet | null>(null)

const LOCAL_SLOT = 'desk.local-wallet'

/** The test wallet of this tab: the one it made before, or a new one. It is good for a local chain only. */
function localWallet(): PrivateKeyAccount {
  try {
    const kept = sessionStorage.getItem(LOCAL_SLOT)
    if (kept && /^0x[0-9a-f]{64}$/.test(kept)) return privateKeyToAccount(kept as Hex)
    const made = generatePrivateKey()
    sessionStorage.setItem(LOCAL_SLOT, made)
    return privateKeyToAccount(made)
  } catch {
    return privateKeyToAccount(generatePrivateKey())
  }
}

function forgetLocalWallet(): void {
  try {
    sessionStorage.removeItem(LOCAL_SLOT)
  } catch {
    // Nothing was kept.
  }
}

function WalletInner({ children }: { readonly children: ReactNode }) {
  const connection = useConnection()
  const connectors = useConnectors()
  const { mutate: connect, isPending } = useConnect()
  const { mutate: disconnect } = useDisconnect()
  const [burner, setBurner] = useState<PrivateKeyAccount | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [choosing, setChoosing] = useState(false)

  // What every request to a wallet is held to: the desk's configuration, against its published deployment. Until it
  // holds, the page asks the wallet nothing, not even to connect again after a reload.
  const config = useConfig()
  const holds = useMemo<Holds>(
    () => ({ config: config.data, local: LOCAL_DESK, chains: CHAINS }),
    [config.data],
  )
  const refused = holdsNot(holds)
  const trusted = refused === null
  const { mutate: reconnect } = useReconnect()
  useEffect(() => {
    if (trusted) reconnect()
  }, [trusted, reconnect])

  // Whether a wallet is really there. Some announce themselves a moment after the page has loaded,
  // so the page asks again when the list of connectors changes, when a wallet says it is ready,
  // and once more a second later.
  const [found, setFound] = useState(false)
  useEffect(() => {
    let live = true
    const look = (): void => {
      void walletFound(connectors).then((there) => {
        if (live) setFound(there)
      })
    }
    look()
    const later = setTimeout(look, 1_000)
    window.addEventListener('ethereum#initialized', look)
    return () => {
      live = false
      clearTimeout(later)
      window.removeEventListener('ethereum#initialized', look)
    }
  }, [connectors])

  // The wallet's provider: the connected connector's, or, while the page is still reconnecting after a reload and has
  // no connector yet, the browser's wallet's.
  const providerOf = useCallback(async (): Promise<Provider> => {
    const connector = connection.connector ?? connectors[0]
    const provider = connector
      ? ((await connector.getProvider().catch(() => undefined)) as Provider | undefined)
      : undefined
    if (!provider) {
      throw new Plain('The wallet is not there any more. Connect a wallet, then try again.')
    }
    return provider
  }, [connection.connector, connectors])

  // Every signature of the wallet's is held to the published deployment first, then names the account the wallet gives
  // right before it signs, on the network the signature names: see `walletSignTypedData`. Nothing the page remembers
  // of the wallet is taken for its word, nor anything the open API says that differs from what was published.
  const sign = useCallback(
    async (data: TypedData): Promise<Hex> => {
      if (burner) return burner.signTypedData(data)
      if (refused !== null) throw new Plain(refused)
      const shown = connection.address
      if (!shown) throw new Plain('No wallet is connected. Connect a wallet, then try again.')
      return walletSignTypedData(await providerOf(), shown, data, holds)
    },
    [burner, refused, connection.address, providerOf, holds],
  )
  const signText = useCallback(
    async (message: string): Promise<Hex> => {
      if (burner) return burner.signMessage({ message })
      if (refused !== null) throw new Plain(refused)
      const shown = connection.address
      if (!shown) throw new Plain('No wallet is connected. Connect a wallet, then try again.')
      return walletSignMessage(await providerOf(), shown, message, holds)
    },
    [burner, refused, connection.address, providerOf, holds],
  )

  const wallet = useMemo<Wallet>(() => {
    const [first] = connectors
    const connectFirst = (): void => {
      if (!first) {
        setChoosing(true)
        return
      }
      connect(
        { connector: first },
        {
          onError: (error) => {
            // The library's own words run to several lines. The sentence says what the visitor can act on, and the
            // wallet's own code and words follow, small, for a screenshot.
            setProblem(problemOf(error, 'The wallet did not connect. Unlock it and try again.'))
          },
        },
      )
    }
    return {
      address: burner?.address ?? connection.address,
      kind: burner ? 'local' : connection.address ? 'browser' : null,
      hasBrowserWallet: found,
      problem,
      connect: () => {
        setProblem(null)
        setNotice(null)
        // No wallet is asked anything before the desk's configuration holds to the published deployment.
        if (refused !== null) {
          setProblem(refused)
          return
        }
        if (found) {
          connectFirst()
          return
        }
        // Asked again at the tap: a wallet app's browser can put its wallet into the page after the page has looked.
        void walletFound(connectors).then((there) => {
          setFound(there)
          if (there) connectFirst()
          else setChoosing(true)
        })
      },
      choosing,
      closeChoice: () => {
        setChoosing(false)
      },
      connectLocal: () => {
        setNotice(null)
        setBurner(localWallet())
      },
      disconnect: () => {
        setProblem(null)
        setNotice(null)
        // The tab's session key goes at once, and the key itself signs its retirement onchain: the wallet is not
        // asked. Where that cannot be sent, the page says so, and until when the chain would still take the key.
        const address = burner?.address ?? connection.address
        if (address) {
          void endSession(address, config.data).then((ended) => {
            if (ended?.retired === false) setNotice(notRetired(ended.until))
          })
        }
        if (burner) {
          forgetLocalWallet()
          setBurner(null)
          return
        }
        disconnect()
      },
      notice,
      closeNotice: () => {
        setNotice(null)
      },
      signTypedData: sign,
      signMessage: signText,
      connecting: isPending,
    }
  }, [
    burner,
    connection.address,
    connectors,
    connect,
    disconnect,
    sign,
    signText,
    isPending,
    found,
    problem,
    notice,
    choosing,
    refused,
    config.data,
  ])

  return <WalletContext.Provider value={wallet}>{children}</WalletContext.Provider>
}

export function WalletProvider({ children }: { readonly children: ReactNode }) {
  return (
    <WagmiProvider config={wagmiConfig} reconnectOnMount={false}>
      <WalletInner>{children}</WalletInner>
    </WagmiProvider>
  )
}

export function useWallet(): Wallet {
  const wallet = useContext(WalletContext)
  if (!wallet) throw new Error('the wallet is used outside its provider')
  return wallet
}
