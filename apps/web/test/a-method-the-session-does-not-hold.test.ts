// A method the session does not hold.
//
// WalletConnect's provider, in the version the lockfile pins (2.26.0, dist/index.js), answers `eth_requestAccounts`,
// `eth_accounts`, `eth_chainId` and `wallet_switchEthereumChain` itself, and then:
//
//   return this.namespace.methods.includes(e.request.method)
//     ? await this.client.request(e)                    // to the wallet, through the relay
//     : this.getHttpProvider().request(e.request)       // to https://rpc.walletconnect.org/v1/?chainId=...&projectId=...
//
// `this.namespace.methods` are, when the session is made, the methods the page proposed, and from the wallet's first
// update of the session on, the methods the wallet approved. And `this.client.request` refuses, on the page's side, a
// method that the session's own namespaces do not hold. So two things would reach a host that is neither the open API
// nor the relay: `wallet_requestPermissions`, which the page asks when a signature is refused as from a stale
// connection (4100, `withConnectionRenewed`), and the typed data of a signature, with the account, once a wallet has
// updated its session to one without `eth_signTypedData_v4`. The page is handed a provider of the connector's own,
// which refuses both before WalletConnect's provider sees them.
//
// The provider here is one the test drives, with that rule and nothing else of WalletConnect's: what it would have sent
// to the node it writes down. Cases 3 and 4 are controls of the rule.
//
// From a finding of the independent review (F-92), whose test this is, in its second version.

import { baseSepolia } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { withConnectionRenewed, type Provider } from '../src/wallet/signer.ts'
import {
  walletConnect,
  WALLETCONNECT_METHODS,
  type RelayProvider,
} from '../src/wallet/walletconnect.ts'

const ALICE = '0xa0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0'

/**
 * A provider with the rule of WalletConnect's own for a method. `approved` is what the wallet's session holds; the
 * provider's own list is what the page proposed until `update` has the wallet rewrite the session.
 */
function relay(
  approvedAtFirst: readonly string[],
  wallet: (method: string) => unknown = () => '0xsigned',
) {
  const toTheWallet: string[] = []
  const toTheRpcEndpoint: { method: string; params?: unknown }[] = []
  let approved = approvedAtFirst
  let ofTheProvider: readonly string[] = []
  const provider = {
    session: undefined as unknown,
    connect: (parameters: {
      optionalNamespaces: Record<string, { methods: readonly string[] }>
    }) => {
      ofTheProvider = parameters.optionalNamespaces.eip155?.methods ?? []
      provider.session = {
        namespaces: {
          eip155: { accounts: [`eip155:${String(baseSepolia.id)}:${ALICE}`], methods: approved },
        },
      }
      return Promise.resolve(provider.session)
    },
    disconnect: () => {
      provider.session = undefined
      return Promise.resolve()
    },
    request: ({ method, params }: { method: string; params?: unknown }) => {
      switch (method) {
        case 'eth_requestAccounts':
        case 'eth_accounts':
          return Promise.resolve([ALICE])
        case 'eth_chainId':
          return Promise.resolve(baseSepolia.id)
        case 'wallet_switchEthereumChain':
          return Promise.resolve(null)
      }
      if (!ofTheProvider.includes(method)) {
        toTheRpcEndpoint.push({ method, params })
        return Promise.reject(new Error('the RPC endpoint knows no such method'))
      }
      // The sign client: a method the session's own namespaces do not hold is refused on the page's side.
      if (!approved.includes(method)) {
        return Promise.reject(new Error(`Missing or invalid. request() method: ${method}`))
      }
      toTheWallet.push(method)
      try {
        return Promise.resolve(wallet(method))
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
    },
    on: () => undefined,
    removeListener: () => undefined,
  }
  /** The wallet rewrites the session, as when its owner changes what it shares. */
  const update = (methods: readonly string[]): void => {
    approved = methods
    ofTheProvider = methods
    provider.session = {
      namespaces: { eip155: { accounts: [`eip155:${String(baseSepolia.id)}:${ALICE}`], methods } },
    }
  }
  return { provider: provider as unknown as RelayProvider, toTheWallet, toTheRpcEndpoint, update }
}

/** The connector as wagmi makes it, around that provider, connected. */
async function connected(provider: RelayProvider) {
  const stored = new Map<string, unknown>()
  const make = walletConnect({
    projectId: 'a made-up project',
    metadata: { name: 'The desk', description: 'A test', url: 'https://example.test', icons: [] },
    onUri: () => undefined,
    load: () => Promise.resolve(provider),
  })
  const connector = make({
    chains: [baseSepolia],
    emitter: { emit: () => undefined },
    providers: [],
    storage: {
      key: 'wagmi',
      getItem: (key: string) => Promise.resolve(stored.get(key) ?? null),
      setItem: (key: string, value: unknown) => {
        stored.set(key, value)
        return Promise.resolve()
      },
      removeItem: (key: string) => {
        stored.delete(key)
        return Promise.resolve()
      },
    },
  } as never)
  const outcome = await connector.connect().then(
    () => 'connected',
    (error: unknown) => `refused: ${error instanceof Error ? error.message : String(error)}`,
  )
  return { connector, outcome, provider: (await connector.getProvider()) as unknown as Provider }
}

const answered = (work: Promise<unknown>): Promise<string> =>
  work.then(
    (value) => `answered: ${String(value)}`,
    (error: unknown) => `refused: ${error instanceof Error ? error.message : String(error)}`,
  )
const typedData = JSON.stringify({
  primaryType: 'Permit',
  message: { owner: ALICE, value: '1000' },
})

describe('a method the session does not hold', () => {
  it('1: the renewal of a stale connection is asked of nobody but the wallet', async () => {
    // The wallet refuses the first signature as from a page it does not know, as 4100.
    let signatures = 0
    const wallet = relay(WALLETCONNECT_METHODS, (method) => {
      if (method === 'eth_signTypedData_v4' && (signatures += 1) === 1) {
        throw Object.assign(new Error('Unauthorized'), { code: 4100 })
      }
      return '0xsigned'
    })
    const { provider } = await connected(wallet.provider)
    await answered(
      withConnectionRenewed(provider, () =>
        provider.request({ method: 'eth_signTypedData_v4', params: [ALICE, '{}'] } as never),
      ),
    )
    expect(
      wallet.toTheRpcEndpoint,
      'a request went to a host that is neither the open API nor the relay',
    ).toEqual([])
  })

  it("2: once a wallet has updated its session to one without typed data, a signature's typed data goes to nobody", async () => {
    const wallet = relay(WALLETCONNECT_METHODS)
    const { provider } = await connected(wallet.provider)
    wallet.update(['personal_sign', 'wallet_switchEthereumChain'])
    await answered(
      provider.request({ method: 'eth_signTypedData_v4', params: [ALICE, typedData] } as never),
    )
    expect(
      wallet.toTheRpcEndpoint,
      'typed data went to a host that is neither the open API nor the relay',
    ).toEqual([])
  })

  it('3: a control of the rule: right after an approval without typed data, nothing goes out', async () => {
    const wallet = relay(['personal_sign'])
    const { provider, outcome } = await connected(wallet.provider)
    if (outcome === 'connected') {
      await answered(
        provider.request({ method: 'eth_signTypedData_v4', params: [ALICE, typedData] } as never),
      )
    }
    expect(wallet.toTheRpcEndpoint).toEqual([])
    expect(wallet.toTheWallet).toEqual([])
  })

  it('4: a control: with the four approved, a signature goes to the wallet', async () => {
    const wallet = relay(WALLETCONNECT_METHODS)
    const { provider, outcome } = await connected(wallet.provider)
    const result = await answered(
      provider.request({ method: 'eth_signTypedData_v4', params: [ALICE, '{}'] } as never),
    )
    expect(outcome).toBe('connected')
    expect(result).toBe('answered: 0xsigned')
    expect(wallet.toTheRpcEndpoint).toEqual([])
  })
})
