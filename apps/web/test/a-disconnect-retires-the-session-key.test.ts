// A disconnect retires the session key.
//
// "Disconnect" ends the tab's session key: the page deletes it from the tab at once, before anything is asked of
// anybody, and then the key itself signs its retirement, which the open API sends onchain, so that the wallet is not
// asked. Where the retirement cannot be sent, offline or with the open API away, the key is deleted all the same, and
// the page says so plainly, with the time until which the chain would still take the key.

import { SESSION_REVOKE_TYPES } from '@desk/sdk/client'
import { domainOf, type ConfigView } from '@desk/stack/client'
import { recoverTypedDataAddress, type Address, type Hex } from 'viem'
import { baseSepolia } from 'viem/chains'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createConfig, http } from 'wagmi'
import { connect, disconnect } from 'wagmi/actions'
import { mock } from 'wagmi/connectors'
import {
  endSession,
  endSessionsWhenTheWalletLeaves,
  loadSession,
  notRetired,
  startSession,
  type Ended,
} from '../src/wallet/session.ts'
import type { Wallet } from '../src/wallet/wallet.tsx'

const sent = vi.hoisted(() => ({ revoke: vi.fn() }))
// The desk registers the key, and is handed the retirement: the open API is not asked in this test.
vi.mock('../src/api/desk.ts', () => ({
  desk: {
    session: () => Promise.resolve({ status: 'success' }),
    revokeSession: sent.revoke,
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
const walletOf = (address: Address): Wallet =>
  ({
    address,
    signTypedData: () => Promise.resolve(`0x${'11'.repeat(65)}`),
  }) as unknown as Wallet
const WALLET = walletOf(ALICE)

/** The tab's storage. */
function tab(): Map<string, string> {
  const kept = new Map<string, string>()
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => {
      kept.set(key, value)
    },
    removeItem: (key: string) => {
      kept.delete(key)
    },
  })
  return kept
}

describe('a disconnect', () => {
  beforeEach(() => {
    sent.revoke.mockReset()
  })

  it('deletes the key from the tab at once, and has the key itself sign its retirement', async () => {
    const kept = tab()
    const started = await startSession(WALLET, CONFIG)
    sent.revoke.mockResolvedValue({ status: 'success', txHash: `0x${'22'.repeat(32)}` })
    const ending = endSession(ALICE, CONFIG)
    // Gone before anything was asked of anybody.
    expect(kept.size).toBe(0)
    expect(loadSession(ALICE)).toBeNull()
    expect(await ending).toEqual({ retired: true })
    expect(sent.revoke).toHaveBeenCalledTimes(1)
    const [body] = sent.revoke.mock.calls[0] as [
      { revocation: { trader: Address; key: Address }; signature: Hex },
    ]
    expect(body.revocation).toEqual({ trader: ALICE, key: started.key.address })
    const signer = await recoverTypedDataAddress({
      domain: domainOf(CONFIG, 'settlement'),
      types: SESSION_REVOKE_TYPES,
      primaryType: 'SessionRevoke',
      message: body.revocation,
      signature: body.signature,
    })
    expect(signer).toBe(started.key.address)
  })

  it('deletes the key all the same where the retirement cannot be sent, and says until when it is taken', async () => {
    tab()
    const started = await startSession(WALLET, CONFIG)
    sent.revoke.mockRejectedValue(new TypeError('Failed to fetch'))
    expect(await endSession(ALICE, CONFIG)).toEqual({ retired: false, until: started.validUntil })
    expect(loadSession(ALICE)).toBeNull()
    // Without the desk's configuration nothing can be signed, and nothing is sent.
    const again = await startSession(WALLET, CONFIG)
    sent.revoke.mockReset()
    expect(await endSession(ALICE, undefined)).toEqual({ retired: false, until: again.validUntil })
    expect(sent.revoke).not.toHaveBeenCalled()
    expect(loadSession(ALICE)).toBeNull()
  })

  it('asks nobody where the tab holds no key of the wallet', async () => {
    tab()
    expect(await endSession(ALICE, CONFIG)).toBeNull()
    expect(sent.revoke).not.toHaveBeenCalled()
  })

  it('says plainly what was deleted and what could not be done', () => {
    expect(notRetired(1_800_000_000n)).toMatch(
      /^The session key was deleted from this tab, but it could not be retired onchain just now\. It stops working by itself at \d\d:\d\d:\d\d, your time\.$/,
    )
  })
})

describe('every key the tab holds', () => {
  beforeEach(() => {
    sent.revoke.mockReset()
  })

  it('goes at once at a disconnect, and each signs its own retirement', async () => {
    const kept = tab()
    const alice = await startSession(WALLET, CONFIG)
    const bob = await startSession(walletOf(BOB), CONFIG)
    sent.revoke.mockResolvedValue({ status: 'success', txHash: `0x${'22'.repeat(32)}` })
    // The connected wallet's key, and with it every other the tab holds.
    const ending = endSession(BOB, CONFIG)
    // Every key, and the tab's list of them, gone before anything was asked of anybody.
    expect(kept.size).toBe(0)
    expect(await ending).toEqual({ retired: true })
    const signers = await Promise.all(
      (
        sent.revoke.mock.calls as [
          { revocation: { trader: Address; key: Address }; signature: Hex },
        ][]
      ).map(([body]) =>
        recoverTypedDataAddress({
          domain: domainOf(CONFIG, 'settlement'),
          types: SESSION_REVOKE_TYPES,
          primaryType: 'SessionRevoke',
          message: body.revocation,
          signature: body.signature,
        }),
      ),
    )
    expect(signers.sort()).toEqual([alice.key.address, bob.key.address].sort())
  })

  it('says until when the latest key that was not retired is taken', async () => {
    tab()
    await startSession(WALLET, CONFIG)
    const bob = await startSession(walletOf(BOB), CONFIG)
    sent.revoke.mockImplementation((body: { revocation: { trader: Address } }) =>
      body.revocation.trader === BOB
        ? Promise.reject(new TypeError('Failed to fetch'))
        : Promise.resolve({ status: 'success' }),
    )
    expect(await endSession(undefined, CONFIG)).toEqual({ retired: false, until: bob.validUntil })
    expect(loadSession(ALICE)).toBeNull()
    expect(loadSession(BOB)).toBeNull()
  })

  it('asks nobody where the tab holds no key', async () => {
    tab()
    expect(await endSession(undefined, CONFIG)).toBeNull()
    expect(sent.revoke).not.toHaveBeenCalled()
  })

  it('goes when the page finds itself connected as nobody, and not when it connects', async () => {
    tab()
    const config = createConfig({
      chains: [baseSepolia],
      connectors: [mock({ accounts: [ALICE] })],
      transports: { [baseSepolia.id]: http() },
    })
    const told: (Ended | null)[] = []
    const stop = endSessionsWhenTheWalletLeaves(
      config,
      () => CONFIG,
      (ended) => told.push(ended),
    )
    await startSession(WALLET, CONFIG)
    await connect(config, { connector: config.connectors[0] })
    expect(loadSession(ALICE)).not.toBeNull()
    sent.revoke.mockResolvedValue({ status: 'success' })
    await disconnect(config)
    expect(loadSession(ALICE)).toBeNull()
    await vi.waitFor(() => {
      expect(told).toEqual([{ retired: true }])
    })
    stop()
  })

  it('goes when the wallet switches the page to another account', async () => {
    tab()
    const config = createConfig({
      chains: [baseSepolia],
      connectors: [mock({ accounts: [ALICE, BOB] })],
      transports: { [baseSepolia.id]: http() },
    })
    const told: (Ended | null)[] = []
    const stop = endSessionsWhenTheWalletLeaves(
      config,
      () => CONFIG,
      (ended) => told.push(ended),
    )
    const connector = config.connectors[0]
    await connect(config, { connector })
    await startSession(WALLET, CONFIG)
    sent.revoke.mockResolvedValue({ status: 'success' })
    connector.emitter.emit('change', { accounts: [BOB] })
    expect(loadSession(ALICE)).toBeNull()
    await vi.waitFor(() => {
      expect(told).toEqual([{ retired: true }])
    })
    stop()
  })
})
