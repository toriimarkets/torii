// A wallet that a disconnect cannot reach.
//
// WalletConnect's provider tells the wallet that a session ends before it forgets the session, and offline it tells
// nobody and forgets nothing. The connector then forgets the session in this browser all the same and says so, so
// that the page can say that the wallet app still holds it. A tap takes up only a session that the page's storage says
// stood: any other it ends first, or forgets where the wallet cannot be reached, or, where it can do neither, refuses
// with a sentence. Forgetting here takes the session out of the sign client's store, with its key and its expiry.

import { baseSepolia } from 'viem/chains'
import { describe, expect, it, vi } from 'vitest'
import {
  forgetHere,
  walletConnect,
  WALLETCONNECT_METHODS,
  type Forgettable,
  type RelayProvider,
} from '../src/wallet/walletconnect.ts'

const ALICE = '0xa0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0'
const SESSION = {
  namespaces: {
    eip155: {
      accounts: [`eip155:${String(baseSepolia.id)}:${ALICE}`],
      methods: WALLETCONNECT_METHODS,
    },
  },
}

/** A provider whose wallet is reached while `online` is so, which can forget here if `forgets` is so. */
function provider(options: { session?: typeof SESSION; forgets: boolean }) {
  const seen = { online: true, asked: 0, told: 0, forgot: 0 }
  const made: RelayProvider & { session?: RelayProvider['session'] } = {
    session: options.session,
    connect: () => {
      seen.asked += 1
      made.session = SESSION
      return Promise.resolve(SESSION)
    },
    disconnect: () => {
      if (!seen.online) return Promise.reject(new Error('No internet connection detected.'))
      seen.told += 1
      made.session = undefined
      return Promise.resolve()
    },
    request: ({ method }) =>
      method === 'eth_chainId' ? Promise.resolve(baseSepolia.id) : Promise.resolve(null),
    on: () => undefined,
    removeListener: () => undefined,
    ...(options.forgets
      ? {
          forget: () => {
            seen.forgot += 1
            made.session = undefined
            return Promise.resolve()
          },
        }
      : {}),
  }
  return { made, seen }
}

/** The connector around a provider, with the page's storage and a count of what it was told. */
function connectorOf(relay: RelayProvider, stored = new Map<string, unknown>()) {
  const told = { notReached: 0 }
  const make = walletConnect({
    projectId: 'a made-up project',
    metadata: { name: 'The desk', description: 'A test', url: 'https://example.test', icons: [] },
    onUri: () => undefined,
    onWalletNotReached: () => {
      told.notReached += 1
    },
    load: () => Promise.resolve(relay),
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
  return { connector, stored, told }
}

describe('a disconnect the wallet cannot be told of', () => {
  it('forgets the session here and says so, and the flag comes down', async () => {
    const { made, seen } = provider({ forgets: true })
    const { connector, stored, told } = connectorOf(made)
    await connector.connect()
    expect(stored.get('walletConnect.standing')).toBe(true)
    seen.online = false
    await connector.disconnect()
    expect(seen.told).toBe(0)
    expect(seen.forgot).toBe(1)
    expect(made.session).toBeUndefined()
    expect(told.notReached).toBe(1)
    expect(stored.has('walletConnect.standing')).toBe(false)
  })

  it('waits ten seconds at the most for the wallet to be told, then forgets the session here and says so', async () => {
    const { made, seen } = provider({ forgets: true })
    const { connector, stored, told } = connectorOf(made)
    await connector.connect()
    // The browser is online, and the relay never answers.
    made.disconnect = () => new Promise<void>(() => undefined)
    vi.useFakeTimers()
    try {
      const ending = connector.disconnect()
      await vi.advanceTimersByTimeAsync(9_999)
      expect(seen.forgot).toBe(0)
      expect(told.notReached).toBe(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(seen.forgot).toBe(1)
      expect(told.notReached).toBe(1)
      await ending
      expect(stored.has('walletConnect.standing')).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('tells the wallet, and nothing more is said, where the wallet can be told', async () => {
    const { made, seen } = provider({ forgets: true })
    const { connector, told } = connectorOf(made)
    await connector.connect()
    await connector.disconnect()
    expect(seen.told).toBe(1)
    expect(seen.forgot).toBe(0)
    expect(told.notReached).toBe(0)
  })
})

describe('a tap that finds a session the page does not know to stand', () => {
  it('ends it first, and asks the wallet anew', async () => {
    const { made, seen } = provider({ session: SESSION, forgets: true })
    const { connector } = connectorOf(made)
    await connector.connect()
    expect(seen.told).toBe(1)
    expect(seen.asked).toBe(1)
  })

  it('forgets it here where the wallet cannot be told, and asks the wallet anew', async () => {
    const { made, seen } = provider({ session: SESSION, forgets: true })
    seen.online = false
    const { connector } = connectorOf(made)
    await connector.connect()
    expect(seen.forgot).toBe(1)
    expect(seen.asked).toBe(1)
  })

  it('waits ten seconds at the most for the wallet to be told, then forgets it here and asks the wallet anew', async () => {
    const { made, seen } = provider({ session: SESSION, forgets: true })
    // The browser is online, and the relay never answers.
    made.disconnect = () => new Promise<void>(() => undefined)
    const { connector, told } = connectorOf(made)
    vi.useFakeTimers()
    try {
      const tapping = connector.connect()
      await vi.advanceTimersByTimeAsync(9_999)
      expect(seen.forgot).toBe(0)
      expect(seen.asked).toBe(0)
      await vi.advanceTimersByTimeAsync(1)
      await tapping
      expect(seen.forgot).toBe(1)
      expect(seen.asked).toBe(1)
      // A tap says nothing of the session it ended: the visitor is connecting anew.
      expect(told.notReached).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses with a sentence where it can neither end it nor forget it', async () => {
    const { made, seen } = provider({ session: SESSION, forgets: false })
    seen.online = false
    const { connector } = connectorOf(made)
    await expect(connector.connect()).rejects.toThrow(
      'An earlier WalletConnect session could not be ended. End it in your wallet app, then try again.',
    )
    expect(seen.asked).toBe(0)
  })

  it('takes up a session that the page says stood, as a reload does', async () => {
    const { made, seen } = provider({ session: SESSION, forgets: true })
    const { connector } = connectorOf(made, new Map([['walletConnect.standing', true]]))
    expect(await connector.isAuthorized()).toBe(true)
    await connector.connect({ isReconnecting: true })
    expect(seen.told).toBe(0)
    expect(seen.asked).toBe(0)
  })
})

describe('forgetting a session here', () => {
  /** WalletConnect's provider as far as forgetting needs it, with a record of what was done. */
  function signClient(topic: string | undefined) {
    const done: string[] = []
    const kept = new Set(topic === undefined ? [] : [topic])
    const target: Forgettable = {
      session: topic === undefined ? undefined : { topic, self: { publicKey: 'own-key-pair' } },
      client: {
        session: {
          get keys() {
            return [...kept]
          },
          delete: (key, reason) => {
            kept.delete(key)
            done.push(`session ${key}, ${String(reason.code)} ${reason.message}`)
            return Promise.resolve()
          },
        },
        core: {
          expirer: {
            has: (key) => key === topic,
            del: (key) => {
              done.push(`expiry ${key}`)
            },
          },
          crypto: {
            keychain: { has: (tag) => tag === topic || tag === 'own-key-pair' },
            deleteSymKey: (key) => {
              done.push(`key ${key}`)
              return Promise.resolve()
            },
            deleteKeyPair: (publicKey) => {
              done.push(`key pair ${publicKey}`)
              return Promise.resolve()
            },
          },
        },
      },
    }
    return { target, done, kept }
  }

  it("takes the session out of the sign client's store, with its keys and its expiry, and sends nothing", async () => {
    const { target, done, kept } = signClient('a-topic')
    await forgetHere(target)
    expect(target.session).toBeUndefined()
    expect(kept.size).toBe(0)
    expect(done).toEqual([
      'session a-topic, 6000 User disconnected.',
      'expiry a-topic',
      'key a-topic',
      'key pair own-key-pair',
    ])
  })

  it('does nothing where the provider holds no session', async () => {
    const { target, done } = signClient(undefined)
    await forgetHere(target)
    expect(done).toEqual([])
  })
})
