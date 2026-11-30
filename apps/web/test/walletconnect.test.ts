import { baseSepolia } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import {
  ANSWERED_BY_THE_PROVIDER,
  guarded,
  sessionAccounts,
  SIGNATURES,
  walletConnect,
  WALLETCONNECT_EVENTS,
  WALLETCONNECT_METHODS,
  type RelayProvider,
} from '../src/wallet/walletconnect.ts'

const ALICE = '0xa0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0'
const ALICE_CHECKED = '0xA0a0a0A0A0A0a0a0A0A0a0A0a0A0a0A0A0A0a0a0'
const BOB_CHECKED = '0xB0B0b0B0B0B0B0b0B0B0B0b0b0b0b0B0b0b0B0B0'
const BOB = '0xb0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0'
const URI = 'wc:pairing@2?relay-protocol=irn&symKey=made-up'

type Listener = (...values: never[]) => void

/** A provider of WalletConnect's that the test drives: the wallet's answers are set before each step. */
function relay(
  options: {
    accounts?: readonly string[]
    methods?: readonly string[]
    decline?: boolean
    chainId?: number
  } = {},
) {
  const listeners = new Map<string, Listener[]>()
  const asked: { method: string; params?: unknown }[] = []
  const connected: unknown[] = []
  const state = { disconnects: 0 }
  const provider: RelayProvider & { session?: RelayProvider['session'] } = {
    session: undefined,
    connect: (parameters) => {
      connected.push(parameters)
      // The pairing link is made first, as the provider does, then the wallet answers.
      for (const listener of listeners.get('display_uri') ?? [])
        (listener as (uri: string) => void)(URI)
      if (options.decline) return Promise.reject(new Error('User rejected the session'))
      provider.session = {
        namespaces: {
          eip155: {
            accounts: options.accounts ?? [`eip155:${String(baseSepolia.id)}:${ALICE}`],
            methods: options.methods ?? WALLETCONNECT_METHODS,
          },
        },
      }
      return Promise.resolve(provider.session)
    },
    disconnect: () => {
      state.disconnects += 1
      provider.session = undefined
      return Promise.resolve()
    },
    request: ({ method, params }) => {
      asked.push({ method, params })
      if (method === 'eth_chainId') return Promise.resolve(options.chainId ?? baseSepolia.id)
      return Promise.resolve(null)
    },
    on: (event, listener) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
    },
    removeListener: (event, listener) => {
      listeners.set(
        event,
        (listeners.get(event) ?? []).filter((one) => one !== listener),
      )
    },
  }
  const emit = (event: string, value: unknown): void => {
    for (const listener of listeners.get(event) ?? []) (listener as (v: unknown) => void)(value)
  }
  return { provider, asked, connected, state, emit, listeners }
}

/** The connector as wagmi makes it, with a storage of its own and an emitter that writes down what it says. */
function connectorOf(provider: RelayProvider, stored = new Map<string, unknown>()) {
  const uris: (string | null)[] = []
  let loads = 0
  const emitted: { event: string; value: unknown }[] = []
  const make = walletConnect({
    projectId: 'a made-up project',
    metadata: { name: 'The desk', description: 'A test', url: 'https://example.test', icons: [] },
    onUri: (uri) => uris.push(uri),
    load: () => {
      loads += 1
      return Promise.resolve(provider)
    },
  })
  const connector = make({
    chains: [baseSepolia],
    emitter: {
      emit: (event: string, value?: unknown) => emitted.push({ event, value }),
    },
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
  return { connector, uris, emitted, stored, loads: () => loads }
}

describe('the WalletConnect connector', () => {
  it("opens a session on the page's network for what the page signs and nothing more", async () => {
    const wallet = relay()
    const { connector, uris, stored } = connectorOf(wallet.provider)
    const result = await connector.connect()
    expect(wallet.connected).toEqual([
      {
        optionalNamespaces: {
          eip155: {
            chains: [`eip155:${String(baseSepolia.id)}`],
            methods: WALLETCONNECT_METHODS,
            events: WALLETCONNECT_EVENTS,
          },
        },
      },
    ])
    expect(WALLETCONNECT_METHODS).toEqual([
      'eth_signTypedData_v4',
      'personal_sign',
      'wallet_switchEthereumChain',
      'wallet_addEthereumChain',
    ])
    // The link to scan is given while the wallet decides, and taken back once it has.
    expect(uris).toEqual([URI, null])
    expect(result).toEqual({ accounts: [ALICE_CHECKED], chainId: baseSepolia.id })
    expect([...stored.values()]).toEqual([true])
  })

  it('takes the link back when the wallet declines, and keeps nothing', async () => {
    const wallet = relay({ decline: true })
    const { connector, uris, stored } = connectorOf(wallet.provider)
    await expect(connector.connect()).rejects.toThrow('User rejected the session')
    expect(uris).toEqual([URI, null])
    expect(stored.size).toBe(0)
  })

  it('opens no relay at load for a visitor who had no session, and resumes one who had', async () => {
    const wallet = relay()
    const fresh = connectorOf(wallet.provider)
    expect(await fresh.connector.isAuthorized()).toBe(false)
    expect(fresh.loads()).toBe(0)
    // A reconnect is no visitor's act: without a session it loads nothing and opens none.
    await expect(fresh.connector.connect({ isReconnecting: true })).rejects.toThrow(
      'no WalletConnect session to resume',
    )
    expect(wallet.connected).toEqual([])
    expect(fresh.loads()).toBe(0)

    await fresh.connector.connect()
    const again = connectorOf(wallet.provider, fresh.stored)
    expect(await again.connector.isAuthorized()).toBe(true)
    expect(await again.connector.connect({ isReconnecting: true })).toEqual({
      accounts: [ALICE_CHECKED],
      chainId: baseSepolia.id,
    })
    expect(wallet.connected).toHaveLength(1)
  })

  it("holds only accounts on the page's network, each once and with its checksum", async () => {
    const wallet = relay({
      accounts: [
        `eip155:1:${BOB}`,
        `eip155:${String(baseSepolia.id)}:${ALICE}`,
        `eip155:${String(baseSepolia.id)}:${ALICE_CHECKED}`,
        `eip155:${String(baseSepolia.id)}:not-an-address`,
        `solana:${String(baseSepolia.id)}:${BOB}`,
      ],
    })
    const { connector } = connectorOf(wallet.provider)
    await connector.connect()
    expect(await connector.getAccounts()).toEqual([ALICE_CHECKED])
    expect(sessionAccounts(wallet.provider)).toEqual([BOB_CHECKED, ALICE_CHECKED])
  })

  it('ends a session without both kinds of signature the page asks for', async () => {
    expect(SIGNATURES).toEqual(['eth_signTypedData_v4', 'personal_sign'])
    for (const methods of [['personal_sign'], ['eth_signTypedData_v4'], []]) {
      const wallet = relay({ methods })
      const { connector, stored } = connectorOf(wallet.provider)
      await expect(connector.connect()).rejects.toThrow(
        'did not approve both kinds of signature the desk asks for',
      )
      expect(wallet.state.disconnects).toBe(1)
      expect(stored.size).toBe(0)
    }
  })

  it('hands the page a provider that asks the wallet only what the session holds', async () => {
    const wallet = relay({ methods: ['eth_signTypedData_v4', 'personal_sign'] })
    const { connector } = connectorOf(wallet.provider)
    await connector.connect()
    const provider = await connector.getProvider()
    if (!provider) throw new Error('no provider after a connect')
    expect(provider).not.toBe(wallet.provider)
    // What the provider answers itself, and what the session holds of the four, go through.
    for (const method of [...ANSWERED_BY_THE_PROVIDER, 'eth_signTypedData_v4', 'personal_sign']) {
      await provider.request({ method })
    }
    expect(wallet.asked.map((one) => one.method)).toEqual([
      'eth_chainId',
      ...ANSWERED_BY_THE_PROVIDER,
      'eth_signTypedData_v4',
      'personal_sign',
    ])
    // One of the four that the session does not hold, and anything that is none of the four, is refused here as a
    // wallet refuses a method it does not take, and the provider never sees it.
    for (const method of [
      'wallet_addEthereumChain',
      'wallet_requestPermissions',
      'eth_sendTransaction',
    ]) {
      await expect(provider.request({ method })).rejects.toMatchObject({ code: 4200 })
    }
    expect(wallet.asked).toHaveLength(1 + ANSWERED_BY_THE_PROVIDER.length + 2)
    // The same provider each time.
    expect(await connector.getProvider()).toBe(provider)
    expect(guarded(wallet.provider)).not.toBe(provider)
  })

  it("ends a session that holds no account on the page's network", async () => {
    const wallet = relay({ accounts: [`eip155:1:${BOB}`] })
    const { connector, stored } = connectorOf(wallet.provider)
    await expect(connector.connect()).rejects.toThrow('no account on the desk’s network')
    expect(wallet.state.disconnects).toBe(1)
    expect(stored.size).toBe(0)
  })

  it('says when the wallet ends the session or changes its account or its network', async () => {
    const wallet = relay()
    const { connector, emitted, stored } = connectorOf(wallet.provider)
    await connector.connect()
    wallet.emit('accountsChanged', [BOB])
    wallet.emit('chainChanged', '0x14a34')
    wallet.emit('accountsChanged', [])
    // The end of a session is said once what the page keeps of it is gone.
    await Promise.resolve()
    await Promise.resolve()
    expect(emitted.slice(0, 3)).toEqual([
      { event: 'change', value: { accounts: [BOB_CHECKED] } },
      { event: 'change', value: { chainId: baseSepolia.id } },
      { event: 'disconnect', value: undefined },
    ])
    await connector.connect()
    wallet.emit('session_delete', { topic: 'made-up' })
    await Promise.resolve()
    await Promise.resolve()
    expect(emitted.at(-1)).toEqual({ event: 'disconnect', value: undefined })
    expect(stored.size).toBe(0)
  })

  it("moves the wallet only to the page's own networks", async () => {
    const wallet = relay()
    const { connector } = connectorOf(wallet.provider)
    await connector.connect()
    if (!connector.switchChain) throw new Error('no switchChain')
    expect(await connector.switchChain({ chainId: baseSepolia.id })).toBe(baseSepolia)
    expect(wallet.asked.at(-1)).toEqual({
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: '0x14a34' }],
    })
    await expect(connector.switchChain({ chainId: 1 })).rejects.toThrow(
      'not one of the page’s networks',
    )
  })

  it('loads nothing and has no provider until the visitor picks WalletConnect, or a session stood', async () => {
    const wallet = relay()
    const fresh = connectorOf(wallet.provider)
    expect(await fresh.connector.getProvider()).toBeUndefined()
    expect(fresh.loads()).toBe(0)
    // The visitor picks it: the provider is loaded, and handed to the page from then on.
    await fresh.connector.connect()
    expect(fresh.loads()).toBe(1)
    expect(await fresh.connector.getProvider()).toBeDefined()
    // A later page of the same visitor, whose storage says the session stood: the provider is there to resume it.
    const later = connectorOf(wallet.provider, fresh.stored)
    expect(await later.connector.getProvider()).toBeDefined()
    expect(later.loads()).toBe(1)
  })

  it('forgets a session that ended while the page was closed, and loads nothing at the next load', async () => {
    const wallet = relay()
    const first = connectorOf(wallet.provider)
    await first.connector.connect()
    expect(first.stored.get('walletConnect.standing')).toBe(true)
    // The session expires while the page is closed, and the provider drops it when it starts.
    wallet.provider.session = undefined
    const later = connectorOf(wallet.provider, first.stored)
    expect(await later.connector.getProvider()).toBeDefined()
    expect(await later.connector.isAuthorized()).toBe(false)
    expect(later.stored.has('walletConnect.standing')).toBe(false)
    // The load after that has nothing of WalletConnect's, and a reconnect loads nothing either.
    const next = connectorOf(wallet.provider, later.stored)
    expect(await next.connector.getProvider()).toBeUndefined()
    await expect(next.connector.connect({ isReconnecting: true })).rejects.toThrow(
      'no WalletConnect session to resume',
    )
    expect(next.loads()).toBe(0)
    expect(wallet.connected).toHaveLength(1)
  })

  it('loads the provider once, and again after a load that failed', async () => {
    const wallet = relay()
    let tries = 0
    const make = walletConnect({
      projectId: 'a made-up project',
      metadata: { name: 'The desk', description: 'A test', url: 'https://example.test', icons: [] },
      onUri: () => undefined,
      load: () => {
        tries += 1
        return tries === 1 ? Promise.reject(new Error('offline')) : Promise.resolve(wallet.provider)
      },
    })
    // A visitor whose session stood: the page's storage says so, and the provider is loaded when asked for.
    const stored = new Map<string, unknown>([['walletConnect.standing', true]])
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
    await expect(connector.getProvider()).rejects.toThrow('offline')
    const handed = await connector.getProvider()
    expect(handed).toBeDefined()
    expect(await connector.getProvider()).toBe(handed)
    expect(tries).toBe(2)
    // Each event of the provider is listened to once.
    expect(wallet.listeners.get('display_uri')).toHaveLength(1)
  })
})
