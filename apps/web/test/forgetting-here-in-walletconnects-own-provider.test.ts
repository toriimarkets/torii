// Forgetting here, in WalletConnect's own provider.
//
// A disconnect that WalletConnect's provider refuses has the session forgotten in this browser alone (`forgetHere`), so
// that the next tap asks the wallet anew. This file runs it on WalletConnect's own provider, 2.26.0 as installed, with a
// storage in memory and no network: `fetch` and `WebSocket` are replaced by ones that refuse and count, and the
// relay's address is a local port where nothing listens. A session is written into the client's own store as a
// connect leaves it: the record, its key, its expiry.
//
//   1  A session in the store is taken up by a later start.
//   2  Where the relay is not reached, the provider's own `disconnect` refuses and the session stands. This case waits
//      for the client to give up, about a quarter of a minute.
//   3  `forgetHere`: the provider holds no session, the store has none, the key of its topic and its expiry are gone,
//      a later start takes nothing up, and nothing was asked of the network.
//   4  `forgetHere` leaves nothing of the session's keys: the key pair the page made for it goes too, as the client's
//      own end of a session deletes it.
//
// From a finding of the independent review (F-94), whose test this is.

import { beforeAll, describe, expect, it, vi } from 'vitest'
import { forgetHere, type Forgettable } from '../src/wallet/walletconnect.ts'

const ALICE = '0xa0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0'
const RELAY = 'ws://127.0.0.1:9'

/** As much of WalletConnect's provider as this file drives, over what the connector's `forgetHere` needs of it. */
interface Real extends Forgettable {
  disconnect(): Promise<void>
  readonly client: Forgettable['client'] & {
    readonly session: Forgettable['client']['session'] & {
      set(topic: string, session: unknown): Promise<void>
      get(topic: string): { readonly topic: string }
    }
    readonly core: Forgettable['client']['core'] & {
      readonly expirer: { set(topic: string, expiry: number): void }
      readonly crypto: {
        generateKeyPair(): Promise<string>
        generateSharedKey(self: string, peer: string): Promise<string>
      }
    }
  }
}

/** What was asked of the network: nothing leaves this machine, and every try is counted. */
const asked = { fetches: 0, sockets: [] as string[] }

/** The provider's storage: what a browser keeps through a reload. */
function memory() {
  const map = new Map<string, string>()
  return {
    getKeys: () => Promise.resolve([...map.keys()]),
    getEntries: () =>
      Promise.resolve(
        [...map.entries()].map(([key, value]) => [key, JSON.parse(value) as unknown]),
      ),
    getItem: (key: string) => {
      const kept = map.get(key)
      return Promise.resolve(kept === undefined ? undefined : (JSON.parse(kept) as unknown))
    },
    setItem: (key: string, value: unknown) => {
      map.set(key, JSON.stringify(value))
      return Promise.resolve()
    },
    removeItem: (key: string) => {
      map.delete(key)
      return Promise.resolve()
    },
  }
}

let init: (options: Record<string, unknown>) => Promise<Real>

/** One start of the provider over a storage, as a load of the page makes it. */
const start = (storage: ReturnType<typeof memory>): Promise<Real> =>
  init({
    projectId: '0123456789abcdef0123456789abcdef',
    relayUrl: RELAY,
    storage,
    telemetryEnabled: false,
    logger: 'silent',
    metadata: { name: 'The desk', description: 'A test', url: 'https://example.test', icons: [] },
  })

/** Writes a session into the client's store as a connect leaves it, and has the provider hold it. */
async function seeded(provider: Real): Promise<{ topic: string; own: string }> {
  const { core } = provider.client
  const own = await core.crypto.generateKeyPair()
  const wallets = await core.crypto.generateKeyPair()
  const topic = await core.crypto.generateSharedKey(own, wallets)
  const expiry = Math.floor(Date.now() / 1_000) + 7 * 86_400
  core.expirer.set(topic, expiry)
  const metadata = {
    name: 'A wallet',
    description: '',
    url: 'https://wallet.example.test',
    icons: [],
  }
  await provider.client.session.set(topic, {
    topic,
    relay: { protocol: 'irn' },
    expiry,
    acknowledged: true,
    controller: wallets,
    namespaces: {
      eip155: {
        accounts: [`eip155:84532:${ALICE}`],
        methods: ['eth_signTypedData_v4', 'personal_sign'],
        events: ['chainChanged', 'accountsChanged'],
      },
    },
    requiredNamespaces: {},
    optionalNamespaces: {},
    pairingTopic: 'a pairing of this test',
    self: { publicKey: own, metadata },
    peer: { publicKey: wallets, metadata },
  })
  provider.session = provider.client.session.get(topic)
  return { topic, own }
}

describe("forgetting here, in WalletConnect's own provider", () => {
  beforeAll(async () => {
    // Each start makes a client of its own over the storage it is given, as a reload does.
    process.env.DISABLE_GLOBAL_CORE = 'true'
    vi.stubGlobal('fetch', () => {
      asked.fetches += 1
      return Promise.reject(new Error('no network in this test'))
    })
    vi.stubGlobal(
      'WebSocket',
      class {
        constructor(url: unknown) {
          asked.sockets.push(new URL(String(url)).origin)
          throw new Error('no network in this test')
        }
        close(): void {
          // Never open.
        }
      },
    )
    const loaded = (await import('@walletconnect/universal-provider')) as unknown as {
      UniversalProvider: { init(options: Record<string, unknown>): Promise<unknown> }
    }
    init = (options) => loaded.UniversalProvider.init(options) as Promise<Real>
  })

  it('1: the premise: a session in the store is taken up by a later start', async () => {
    const storage = memory()
    const { topic } = await seeded(await start(storage))
    const later = await start(storage)
    expect(later.session?.topic).toBe(topic)
    expect(asked).toEqual({ fetches: 0, sockets: [] })
  })

  it("2: the premise: where the relay is not reached, the provider's own disconnect refuses and the session stands", async () => {
    const storage = memory()
    const provider = await start(storage)
    const { topic } = await seeded(provider)
    const answer = await provider.disconnect().then(
      () => 'ended',
      (error: unknown) => `refused: ${error instanceof Error ? error.message : String(error)}`,
    )
    const tried = [...new Set(asked.sockets)]
    expect(answer).toMatch(/^refused: /)
    expect(provider.session?.topic).toBe(topic)
    expect((await start(storage)).session?.topic).toBe(topic)
    expect(tried).toEqual([RELAY])
    expect(asked.fetches).toBe(0)
    asked.sockets.length = 0
  }, 300_000)

  it('3: forgetHere: no session here, none in the store, and no later start takes one up', async () => {
    const storage = memory()
    const provider = await start(storage)
    const { topic } = await seeded(provider)
    await forgetHere(provider)
    const { client } = provider
    expect(provider.session).toBeUndefined()
    expect(client.session.keys).not.toContain(topic)
    expect(client.core.crypto.keychain.has(topic)).toBe(false)
    expect(client.core.expirer.has(topic)).toBe(false)
    expect((await start(storage)).session).toBeUndefined()
    expect(asked).toEqual({ fetches: 0, sockets: [] })
  })

  it("4: forgetHere leaves nothing of the session's keys", async () => {
    const storage = memory()
    const provider = await start(storage)
    const { topic, own } = await seeded(provider)
    await forgetHere(provider)
    const { keychain } = provider.client.core.crypto
    expect(keychain.has(topic)).toBe(false)
    expect(keychain.has(own), "the session's own key pair stays in the keychain").toBe(false)
  })
})
