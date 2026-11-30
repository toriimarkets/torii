// A load after which the wallet does not come back.
//
// The page ends every session key of the tab whenever it sees the wallet leave, a load after which the wallet does not
// come back among them (`endSessionsWhenTheWalletLeaves`).
//
//   1  A load after which the wallet does not come back. The tab keeps its keys through a reload, and the library keeps
//      the last connection: while the page tries to connect again it shows that account. Where the wallet does not come
//      back, the page ends connected as nobody from "reconnecting": that is how a page learns that a session was ended
//      from the wallet app while it was closed, asleep or offline. Once the load has settled with no wallet, the tab
//      holds no key.
//
//   2  The control: the same load, with a wallet that comes back. The key is kept.
//
//   3  A name under the keys' prefix that is no address is passed over, and every key of the tab is still ended.
//
// From a finding of the independent review (F-95), whose test this is.

import type { ConfigView } from '@desk/stack/client'
import { baseSepolia } from 'viem/chains'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createConfig, createStorage, http } from 'wagmi'
import { connect, getConnection, reconnect, watchConnection } from 'wagmi/actions'
import { mock } from 'wagmi/connectors'
import {
  endSession,
  endSessionsWhenTheWalletLeaves,
  loadSession,
  startSession,
} from '../src/wallet/session.ts'
import type { Wallet } from '../src/wallet/wallet.tsx'

// The desk registers a key and takes its retirement: the open API is not asked in this test.
vi.mock('../src/api/desk.ts', () => ({
  desk: {
    session: () => Promise.resolve({ status: 'success' }),
    revokeSession: () => Promise.resolve({ status: 'success' }),
  },
}))

const ALICE = '0xA0a0a0A0A0A0a0a0A0A0a0A0a0A0a0A0A0A0a0a0'
const BOB = '0xB0B0b0B0B0B0B0b0B0B0B0b0b0b0b0B0b0b0B0B0'
const CONFIG = {
  chainId: baseSepolia.id,
  domains: {
    settlement: {
      name: 'A settlement',
      version: '1',
      verifyingContract: '0x5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e',
    },
  },
} as unknown as ConfigView

const walletOf = (address: string): Wallet =>
  ({
    address,
    signTypedData: () => Promise.resolve(`0x${'11'.repeat(65)}`),
  }) as unknown as Wallet

/** What a browser keeps for the page through a reload of the tab: the library's own storage. */
function kept() {
  const map = new Map<string, string>()
  return createStorage({
    storage: {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value)
      },
      removeItem: (key: string) => {
        map.delete(key)
      },
    },
  })
}

/** One load of the page over what the browser kept, with the page's listener on its connection. */
async function load(storage: ReturnType<typeof kept>, comesBack: boolean) {
  const config = createConfig({
    chains: [baseSepolia],
    connectors: [mock({ accounts: [ALICE], features: { reconnect: comesBack } })],
    storage,
    transports: { [baseSepolia.id]: http() },
  })
  // The library reads what it kept of the last connection by itself, a moment after it is made.
  await new Promise((resolve) => setTimeout(resolve, 20))
  const shown: string[] = []
  watchConnection(config, {
    onChange(now) {
      shown.push(`${now.status}${now.address ? ` as ${now.address.slice(0, 6)}` : ''}`)
    },
  })
  endSessionsWhenTheWalletLeaves(
    config,
    () => CONFIG,
    () => undefined,
  )
  return { config, shown }
}

describe('a load after which the wallet does not come back', () => {
  const tab = new Map<string, string>()

  beforeEach(() => {
    tab.clear()
    vi.stubGlobal('sessionStorage', {
      get length() {
        return tab.size
      },
      key: (index: number) => [...tab.keys()][index] ?? null,
      getItem: (key: string) => tab.get(key) ?? null,
      setItem: (key: string, value: string) => {
        tab.set(key, value)
      },
      removeItem: (key: string) => {
        tab.delete(key)
      },
    })
  })

  /** A visit: the wallet connects, the page makes its key, and the tab is left as it is, with no disconnect. */
  async function visited(storage: ReturnType<typeof kept>): Promise<void> {
    const first = await load(storage, true)
    await connect(first.config, { connector: first.config.connectors[0] })
    await startSession(walletOf(ALICE), CONFIG)
    expect(loadSession(ALICE)).not.toBeNull()
    // The library writes the connection down for the next load.
    await new Promise((resolve) => setTimeout(resolve, 20))
  }

  it('1: leaves no key in the tab once the load has settled with no wallet', async () => {
    const storage = kept()
    await visited(storage)
    const second = await load(storage, false)
    await reconnect(second.config)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(getConnection(second.config).status).toBe('disconnected')
    expect(loadSession(ALICE), 'the tab still holds a key that signs for the account').toBeNull()
  })

  it('2: the control: keeps the key where the wallet comes back', async () => {
    const storage = kept()
    await visited(storage)
    const second = await load(storage, true)
    // The wallet is still connected to the site, as a browser's wallet is after a reload.
    await second.config.connectors[0].connect()
    await reconnect(second.config)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(getConnection(second.config).status).toBe('connected')
    expect(loadSession(ALICE)).not.toBeNull()
  })

  it('3: hardening: ends every key whatever else the tab holds under the same prefix', async () => {
    tab.set('desk.session.not-an-address', '{}')
    await startSession(walletOf(ALICE), CONFIG)
    await startSession(walletOf(BOB), CONFIG)
    // The tab as a page before the list of keys left it: the keys, and no list.
    tab.delete('desk.sessions')
    await endSession(undefined, CONFIG).then(
      () => 'ended',
      (error: unknown) => `threw: ${error instanceof Error ? error.name : String(error)}`,
    )
    expect(loadSession(ALICE), "the tab still holds the first account's key").toBeNull()
    expect(loadSession(BOB), "the tab still holds the second account's key").toBeNull()
  })
})
