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
import { endSession, loadSession, notRetired, startSession } from '../src/wallet/session.ts'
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
const WALLET = {
  address: ALICE,
  signTypedData: () => Promise.resolve(`0x${'11'.repeat(65)}`),
} as unknown as Wallet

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
