// A late answer of the relay, after the cap.
//
// A disconnect waits ten seconds at the most for the wallet to be told. Then the session is forgotten in this browser
// (`forgetHere`) and the page shows no wallet, while the provider's own disconnect goes on behind it for the rest of its
// minute. A visitor can tap WalletConnect again in that time, and the relay can come back in it. When the relay takes
// the old session's message late, the provider's own disconnect must not clean up the session that the new tap made.
//
// This file runs WalletConnect's own provider, as installed, with a storage in memory. `fetch` refuses and counts.
// `WebSocket` is a relay that stands in this file: it opens, answers what it is asked, and holds its answer to a
// publish until the test lets it go. Nothing leaves this machine.
//
//   1  The control: a publish answered late, and nothing forgotten meanwhile. The provider's disconnect ends the
//      session and cleans up. This shows that the relay of this file is taken for one by the client.
//   2  The case: the disconnect is under way and its publish is held; the session is forgotten here, as at the cap;
//      a new session is made, as by a new tap; then the relay answers the old publish. The new session stands, in the
//      provider and in the client's store, with its key.

import { beforeAll, describe, expect, it, vi } from 'vitest'
import { forgetHere, type Forgettable } from '../src/wallet/walletconnect.ts'

const ALICE = '0xa0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0'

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

/** The relay of this file: what it was asked, and the answers to a publish that it holds. */
const relay = {
  fetches: 0,
  asked: [] as string[],
  hold: false,
  held: [] as (() => void)[],
  release(): void {
    this.hold = false
    for (const answer of this.held.splice(0)) answer()
  },
}

interface Asked {
  readonly id: number
  readonly method: string
  readonly params?: { readonly topics?: readonly string[] }
}

function answerTo(request: Asked): unknown {
  if (request.method === 'irn_subscribe') return 'a subscription of this test'
  if (request.method === 'irn_batchSubscribe') return (request.params?.topics ?? []).map(String)
  if (request.method === 'irn_batchFetchMessages') return { messages: [], hasMore: false }
  return true
}

class StandInRelay {
  readyState = 1
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: unknown) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  constructor() {
    setTimeout(() => this.onopen?.({}), 0)
  }
  send(data: string): void {
    const request = JSON.parse(data) as Asked
    relay.asked.push(request.method)
    const answer = (): void => {
      this.onmessage?.({
        data: JSON.stringify({ id: request.id, jsonrpc: '2.0', result: answerTo(request) }),
      })
    }
    if (request.method === 'irn_publish' && relay.hold) relay.held.push(answer)
    else setTimeout(answer, 0)
  }
  close(): void {
    this.readyState = 3
    this.onclose?.({ code: 1000 })
  }
  on(): void {
    // The client listens for the relay's pings where it runs in Node: this relay sends none.
  }
}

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

const start = (): Promise<Real> =>
  init({
    projectId: '0123456789abcdef0123456789abcdef',
    relayUrl: 'ws://127.0.0.1:9',
    storage: memory(),
    telemetryEnabled: false,
    logger: 'silent',
    metadata: { name: 'The desk', description: 'A test', url: 'https://example.test', icons: [] },
  })

/** Writes a session into the client's store as a connect leaves it, and has the provider hold it. */
async function seeded(provider: Real): Promise<string> {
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
  return topic
}

/** Waits until the relay of this file holds the answer to a publish. */
async function untilAPublishIsHeld(): Promise<void> {
  for (let tries = 0; relay.held.length === 0 && tries < 400; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  expect(
    relay.held.length,
    'the client published nothing to the relay of this file',
  ).toBeGreaterThan(0)
}

const outcome = (work: Promise<void>): Promise<string> =>
  work.then(
    () => 'ended',
    (error: unknown) => `refused: ${error instanceof Error ? error.message : String(error)}`,
  )

describe('a late answer of the relay, after the cap', () => {
  beforeAll(async () => {
    process.env.DISABLE_GLOBAL_CORE = 'true'
    vi.stubGlobal('fetch', () => {
      relay.fetches += 1
      return Promise.reject(new Error('no network in this test'))
    })
    vi.stubGlobal('WebSocket', StandInRelay)
    const loaded = (await import('@walletconnect/universal-provider')) as unknown as {
      UniversalProvider: { init(options: Record<string, unknown>): Promise<unknown> }
    }
    init = (options) => loaded.UniversalProvider.init(options) as Promise<Real>
  })

  it('1: the control: a publish answered late ends the session, where nothing was forgotten', async () => {
    const provider = await start()
    const topic = await seeded(provider)
    relay.hold = true
    const pending = outcome(provider.disconnect())
    await untilAPublishIsHeld()
    expect(provider.session?.topic).toBe(topic)
    relay.release()
    const answer = await pending
    expect(answer).toBe('ended')
    expect(provider.session).toBeUndefined()
    expect(provider.client.session.keys).not.toContain(topic)
    expect(relay.fetches).toBe(0)
  }, 120_000)

  it('2: leaves a session made by a new tap as it is', async () => {
    const provider = await start()
    const old = await seeded(provider)
    relay.hold = true
    const pending = outcome(provider.disconnect())
    await untilAPublishIsHeld()
    // The cap: the session is forgotten in this browser, and the page shows no wallet.
    await forgetHere(provider)
    expect(provider.session).toBeUndefined()
    // A new tap: the wallet approves a new session.
    const fresh = await seeded(provider)
    // The relay comes back, and takes the old session's message.
    relay.release()
    await pending
    expect(provider.session?.topic, 'the new session is gone from the provider').toBe(fresh)
    expect(provider.client.session.keys).toContain(fresh)
    expect(provider.client.core.crypto.keychain.has(fresh)).toBe(true)
    expect(provider.client.session.keys).not.toContain(old)
    expect(relay.fetches).toBe(0)
  }, 120_000)
})
