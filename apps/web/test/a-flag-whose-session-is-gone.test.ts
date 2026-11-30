// A flag whose session is gone.
//
// The connector loads WalletConnect's provider only once the visitor has picked it, or where the page's storage says
// a session stood (the flag `walletConnect.standing`). A session can also end while the page is away: it runs out (a
// session lasts some days), or its storage is cleared by the browser while the flag, which wagmi keeps elsewhere,
// stays. At the next load the flag has the provider loaded, which is the only way to find out: the connector finds no
// session there and takes the flag down, so that the load after that loads nothing.
//
// This file plays two loads of such a visitor: the storage holds the flag, and the provider holds no session.
//
// From a finding of the independent review (F-93), whose test this is.

import { baseSepolia } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { createConfig, createStorage, http } from 'wagmi'
import { reconnect } from 'wagmi/actions'
import { walletConnect, type RelayProvider } from '../src/wallet/walletconnect.ts'

function memory() {
  const kept = new Map<string, string>()
  return {
    kept,
    storage: createStorage({
      storage: {
        getItem: (key: string) => kept.get(key) ?? null,
        setItem: (key: string, value: string) => {
          kept.set(key, value)
        },
        removeItem: (key: string) => {
          kept.delete(key)
        },
      },
    }),
  }
}

/** One load of the page: a wallet configuration of its own, around a provider that holds no session. */
function load(kept: ReturnType<typeof memory>) {
  const loads = { count: 0 }
  const provider: RelayProvider = {
    session: undefined,
    connect: () => Promise.reject(new Error('no wallet is there in this test')),
    disconnect: () => Promise.resolve(),
    request: () => Promise.reject(new Error('nothing is asked in this test')),
    on: () => undefined,
    removeListener: () => undefined,
  }
  const config = createConfig({
    chains: [baseSepolia],
    connectors: [
      walletConnect({
        projectId: 'a made-up project',
        metadata: {
          name: 'The desk',
          description: 'A test',
          url: 'https://example.test',
          icons: [],
        },
        onUri: () => undefined,
        load: () => {
          loads.count += 1
          return Promise.resolve(provider)
        },
      }),
    ],
    storage: kept.storage,
    transports: { [baseSepolia.id]: http() },
  })
  return { config, loads }
}

describe('a flag whose session is gone', () => {
  it('is taken down at the first load that finds no session, and loads nothing after that', async () => {
    const kept = memory()
    // The flag as the connector writes it through wagmi's storage.
    await kept.storage.setItem('walletConnect.standing', true)
    const flagKey =
      [...kept.kept.keys()].find((key) => key.includes('walletConnect.standing')) ?? ''
    const first = load(kept)
    await reconnect(first.config)
    const afterFirst = kept.kept.has(flagKey)
    const second = load(kept)
    await reconnect(second.config)
    expect(first.loads.count).toBe(1)
    expect.soft(afterFirst, 'the flag stayed up although no session stood').toBe(false)
    expect
      .soft(second.loads.count, 'the provider was loaded again for a visitor with no session')
      .toBe(0)
  })
})
