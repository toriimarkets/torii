// What a reload loads.
//
// The page reconnects at load, once the desk's configuration holds (`reconnect()` in wallet.tsx). wagmi's `reconnect`
// (@wagmi/core 3.6.9) asks every connector for its provider first, and passes by one that has none; only then does it
// ask whether it is authorized. So the connector has no provider until the visitor picks WalletConnect, or the page's
// storage says a session stood: nothing of WalletConnect's is fetched or started for a visitor who never picked it.
//
// This file makes the wallet configuration as the page does, with the connector and a `load` that counts, and has
// wagmi reconnect as the page does at load, for a visitor whose storage holds nothing.
//
// From a finding of the independent review (F-93), whose test this is.

import { baseSepolia } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { createConfig, createStorage, http } from 'wagmi'
import { reconnect } from 'wagmi/actions'
import { walletConnect, type RelayProvider } from '../src/wallet/walletconnect.ts'

/** A storage of the page's own, empty or with what a test puts in it. */
function memory(initial: Record<string, string> = {}) {
  const kept = new Map(Object.entries(initial))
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

function page(kept: ReturnType<typeof memory>) {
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

describe('what a reload loads', () => {
  it("loads nothing of WalletConnect's for a visitor who never picked it", async () => {
    const kept = memory()
    const { config, loads } = page(kept)
    await reconnect(config)
    expect(
      loads.count,
      "WalletConnect's provider was loaded for a visitor who never picked it",
    ).toBe(0)
  })
})
