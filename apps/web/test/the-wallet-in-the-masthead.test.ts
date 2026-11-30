// The wallet in the masthead.
//
// While a disconnect waits for the wallet to be told, which through WalletConnect's relay can take a while, the
// masthead says "Disconnecting…" and never shows the account as connected: the page holds no account then. Otherwise it
// shows the account the page is connected as, which disconnects it, or the way to connect one.

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { WalletArea } from '../src/components/WalletArea.tsx'

const ALICE = '0xA0a0a0A0A0A0a0a0A0A0a0A0a0A0a0A0A0A0a0a0'
const nothing = (): void => undefined

/** What the masthead shows of a wallet, as text. */
function shown(wallet: { address: `0x${string}` | undefined; disconnecting: boolean }): string {
  return renderToStaticMarkup(
    createElement(WalletArea, {
      wallet: {
        ...wallet,
        disconnect: nothing,
        connect: nothing,
        connecting: false,
        problem: null,
        connectLocal: nothing,
      },
      localChain: false,
    }),
  )
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

describe('the wallet in the masthead', () => {
  it('says "Disconnecting…" while a disconnect waits, and never the account', () => {
    expect(shown({ address: undefined, disconnecting: true })).toBe('Disconnecting…')
  })

  it('shows the account the page is connected as, which disconnects it', () => {
    expect(shown({ address: ALICE, disconnecting: false })).toBe('0xA0a0…a0a0 . Disconnect')
  })

  it('offers to connect a wallet where none is connected', () => {
    expect(shown({ address: undefined, disconnecting: false })).toBe('Connect a wallet')
  })
})
