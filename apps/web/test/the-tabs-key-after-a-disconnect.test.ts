// The tab's key after a disconnect.
//
// The page has the wallet sign once for a session key: a private key made in the tab, kept in the tab's storage under
// `desk.session.<address>`, registered onchain for an hour, and good for orders and margin top-ups up to a cap. The
// trade page takes the kept key up as soon as that account is connected (`loadSession` on `wallet.address`), and an
// order is then one click with no word from the wallet. "Disconnect" ends the key: the page deletes it from the tab at
// once and has the key sign its own retirement (`endSession`), and then disconnects the wallet.
//
// That handler lives in a React hook, and the web app's tests have no page to run it in. This file does what the
// handler does: it connects a wallet, has the session made by the page's own `startSession`, ends it with the page's
// own `endSession`, disconnects with wagmi's `disconnect`, and asks the tab for the account's session with the page's
// own `loadSession`. The open API is not asked in this test, so the retirement is not sent: the key goes all the same.
//
// From a finding of the independent review (F-95), whose test this is.

import type { ConfigView } from '@desk/stack/client'
import { baseSepolia } from 'viem/chains'
import { describe, expect, it, vi } from 'vitest'
import { createConfig, http } from 'wagmi'
import { connect, disconnect, getConnection } from 'wagmi/actions'
import { mock } from 'wagmi/connectors'
import { endSession, loadSession, startSession } from '../src/wallet/session.ts'
import type { Wallet } from '../src/wallet/wallet.tsx'

// The desk registers the key: the open API is not asked in this test.
vi.mock('../src/api/desk.ts', () => ({
  desk: { session: () => Promise.resolve({ status: 'success' }) },
}))

const ALICE = '0xA0a0a0A0A0A0a0a0A0A0a0A0a0A0a0A0A0A0a0a0'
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

describe("the tab's key after a disconnect", () => {
  it('is not held by the tab any more', async () => {
    // The tab's storage.
    const tab = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => tab.get(key) ?? null,
      setItem: (key: string, value: string) => {
        tab.set(key, value)
      },
      removeItem: (key: string) => {
        tab.delete(key)
      },
    })
    const config = createConfig({
      chains: [baseSepolia],
      connectors: [mock({ accounts: [ALICE] })],
      transports: { [baseSepolia.id]: http() },
    })
    await connect(config, { connector: config.connectors[0] })
    expect(getConnection(config).address).toBe(ALICE)

    // The wallet signs once, and the page makes and keeps the key.
    const wallet = {
      address: ALICE,
      signTypedData: () => Promise.resolve(`0x${'11'.repeat(65)}`),
    } as unknown as Wallet
    const started = await startSession(wallet, CONFIG)
    expect(loadSession(ALICE)?.key.address).toBe(started.key.address)

    // "Disconnect", as the page's handler does it.
    await endSession(ALICE, CONFIG)
    await disconnect(config)
    const kept = loadSession(ALICE)
    expect(getConnection(config).status).toBe('disconnected')
    expect(kept, 'the tab still holds a key that signs for the account').toBeNull()
  })
})
