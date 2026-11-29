import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import type { Address, Hex, TypedDataDomain } from 'viem'
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { baseSepolia } from 'viem/chains'
import {
  createConfig,
  http,
  useConnect,
  useConnection,
  useConnectors,
  useDisconnect,
  useSignMessage,
  useSignTypedData,
  WagmiProvider,
} from 'wagmi'
import { injected } from 'wagmi/connectors'
import { walletFound } from './found.ts'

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
  readonly connect: () => void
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
  const { mutateAsync: signTypedDataAsync } = useSignTypedData()
  const { mutateAsync: signMessageAsync } = useSignMessage()
  const [burner, setBurner] = useState<PrivateKeyAccount | null>(null)
  const [problem, setProblem] = useState<string | null>(null)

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

  const sign = useCallback(
    (data: TypedData): Promise<Hex> => {
      if (burner) {
        return burner.signTypedData(data)
      }
      return signTypedDataAsync(data as Parameters<typeof signTypedDataAsync>[0])
    },
    [burner, signTypedDataAsync],
  )
  const signText = useCallback(
    (message: string): Promise<Hex> =>
      burner ? burner.signMessage({ message }) : signMessageAsync({ message }),
    [burner, signMessageAsync],
  )

  const wallet = useMemo<Wallet>(() => {
    const [first] = connectors
    return {
      address: burner?.address ?? connection.address,
      kind: burner ? 'local' : connection.address ? 'browser' : null,
      hasBrowserWallet: found,
      problem,
      connect: () => {
        if (!first) return
        setProblem(null)
        connect(
          { connector: first },
          {
            onError: (error) => {
              // The library's own words run to several lines. These say what the visitor can act on.
              setProblem(
                error.name === 'UserRejectedRequestError'
                  ? 'The wallet was not connected: the request was declined in the wallet.'
                  : 'The wallet did not connect. Unlock it and try again.',
              )
            },
          },
        )
      },
      connectLocal: () => {
        setBurner(localWallet())
      },
      disconnect: () => {
        if (burner) {
          forgetLocalWallet()
          setBurner(null)
          return
        }
        disconnect()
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
  ])

  return <WalletContext.Provider value={wallet}>{children}</WalletContext.Provider>
}

export function WalletProvider({ children }: { readonly children: ReactNode }) {
  return (
    <WagmiProvider config={wagmiConfig}>
      <WalletInner>{children}</WalletInner>
    </WagmiProvider>
  )
}

export function useWallet(): Wallet {
  const wallet = useContext(WalletContext)
  if (!wallet) throw new Error('the wallet is used outside its provider')
  return wallet
}
