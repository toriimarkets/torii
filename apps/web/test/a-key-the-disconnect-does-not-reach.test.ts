// A key the disconnect does not reach.
//
// "Disconnect" ends the tab's session keys. Two ways a key could stay in the tab:
//
//   1  Another account's key. The visitor traded as one account, changed the account in the wallet, and traded as the
//      other: the tab holds a key for each (`desk.session.<address>`). "Disconnect" ends the key of the account that
//      is connected then, and with it every other key the tab holds.
//
//   2  A connection that the wallet ends. The wallet disconnects the site, or, with WalletConnect, its owner ends the
//      session in the wallet app. The page's button is not pressed then: the page listens to the connection, and ends
//      every key when it sees the wallet leave.
//
// Expected, both: once the page is connected as nobody, the tab holds no key that signs for an account. Case 1 does
// what the page's handler does. In case 2 the page's own listener is on the connection, as the review's note asks of
// a fix: nothing of the page would hear of it otherwise.
//
// From a finding of the independent review (F-95), whose test this is.

import type { ConfigView } from '@desk/stack/client'
import { baseSepolia } from 'viem/chains'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createConfig, http } from 'wagmi'
import { connect, disconnect, getConnection } from 'wagmi/actions'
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

/** The wallet as `startSession` needs it: it signs once for the key. */
const walletOf = (address: string): Wallet =>
  ({
    address,
    signTypedData: () => Promise.resolve(`0x${'11'.repeat(65)}`),
  }) as unknown as Wallet

describe('a key the disconnect does not reach', () => {
  const tab = new Map<string, string>()

  beforeEach(() => {
    tab.clear()
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => tab.get(key) ?? null,
      setItem: (key: string, value: string) => {
        tab.set(key, value)
      },
      removeItem: (key: string) => {
        tab.delete(key)
      },
    })
  })

  it('1: is not the key of another account the tab traded as', async () => {
    const config = createConfig({
      chains: [baseSepolia],
      connectors: [mock({ accounts: [ALICE, BOB] })],
      transports: { [baseSepolia.id]: http() },
    })
    const connector = config.connectors[0]
    await connect(config, { connector })
    expect(getConnection(config).address).toBe(ALICE)
    await startSession(walletOf(ALICE), CONFIG)
    // The visitor changes the account in the wallet, and trades as the other.
    connector.emitter.emit('change', { accounts: [BOB] })
    expect(getConnection(config).address).toBe(BOB)
    await startSession(walletOf(BOB), CONFIG)

    // "Disconnect", as the page's handler does it: the connected account's key, then the library's disconnect.
    const connected = getConnection(config).address
    if (connected) await endSession(connected, CONFIG)
    await disconnect(config)

    expect(getConnection(config).status).toBe('disconnected')
    expect(loadSession(BOB)).toBeNull()
    expect(loadSession(ALICE), "the tab still holds the first account's key").toBeNull()
  })

  it('2: is not the key of a connection that the wallet ended', async () => {
    const config = createConfig({
      chains: [baseSepolia],
      connectors: [mock({ accounts: [ALICE] })],
      transports: { [baseSepolia.id]: http() },
    })
    const connector = config.connectors[0]
    await connect(config, { connector })
    await startSession(walletOf(ALICE), CONFIG)
    // The page's listener on the connection.
    endSessionsWhenTheWalletLeaves(
      config,
      () => CONFIG,
      () => undefined,
    )

    // The wallet ends the connection: what a connector says when the wallet disconnects the site, and what the page's
    // WalletConnect connector says at the provider's `session_delete`.
    connector.emitter.emit('disconnect')

    expect(getConnection(config).status).toBe('disconnected')
    expect(loadSession(ALICE), 'the tab still holds a key that signs for the account').toBeNull()
  })
})
