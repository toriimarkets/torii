// The wallet apps a phone is offered.
//
// A bare WalletConnect link opens whichever app has claimed its scheme. So under "Open a wallet app" a phone is offered
// the wallet apps by name, with no logo, each opened by a link of its own, and "Other wallet", the bare link, last.
// The app picked is kept for the tab, and before a request goes to the wallet the page tells WalletConnect to open
// that app: a later signature request opens the same app.

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { WalletAppLinks } from '../src/components/WalletAppLinks.tsx'
import {
  forgetThePickedApp,
  openThePickedApp,
  pickApp,
  pickedApp,
  WALLETCONNECT_DEEPLINK_CHOICE,
} from '../src/wallet/wallet-apps.ts'
import { guarded, type RelayProvider } from '../src/wallet/walletconnect.ts'

const URI = `wc:${'7f'.repeat(32)}@2?relay-protocol=irn&symKey=${'58'.repeat(32)}`
const PAGE = 'https://preview.example.test/'

/** A storage of the browser's, as a map. */
function storage(): Map<string, string> {
  const kept = new Map<string, string>()
  return kept
}
function stub(name: 'sessionStorage' | 'localStorage', kept: Map<string, string>): void {
  vi.stubGlobal(name, {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => {
      kept.set(key, value)
    },
    removeItem: (key: string) => {
      kept.delete(key)
    },
  })
}

describe('the wallet apps a phone is offered', () => {
  const tab = storage()
  const browser = storage()
  beforeEach(() => {
    tab.clear()
    browser.clear()
    stub('sessionStorage', tab)
    stub('localStorage', browser)
  })

  it('are four by name, each with its own link, then "Other wallet", and no logo', () => {
    const html = renderToStaticMarkup(createElement(WalletAppLinks, { uri: URI, page: PAGE }))
    const links = [...html.matchAll(/<a [^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map(
      ([, href, name]) => [name, href?.replaceAll('&amp;', '&')],
    )
    const encoded = encodeURIComponent(URI)
    expect(links).toEqual([
      ['MetaMask', `https://metamask.app.link/wc?uri=${encoded}`],
      ['Coinbase Wallet', `https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(PAGE)}`],
      ['Trust Wallet', `trust://wc?uri=${encoded}`],
      ['Rainbow', `https://rnbwapp.com/wc?uri=${encoded}`],
      ['Other wallet', URI],
    ])
    expect(html).toContain('Open a wallet app')
    expect(html).not.toMatch(/<img|<svg|<picture/)
  })

  it('keep the app picked in this tab, and have WalletConnect open it for a later request', () => {
    pickApp('metamask')
    expect(pickedApp()?.name).toBe('MetaMask')
    openThePickedApp()
    expect(JSON.parse(browser.get(WALLETCONNECT_DEEPLINK_CHOICE) ?? 'null')).toEqual({
      href: 'https://metamask.app.link',
      name: 'MetaMask',
    })
    // Another app picked: the next request opens that one.
    pickApp('rainbow')
    openThePickedApp()
    expect(JSON.parse(browser.get(WALLETCONNECT_DEEPLINK_CHOICE) ?? 'null')).toEqual({
      href: 'https://rnbwapp.com',
      name: 'Rainbow',
    })
    // Trust Wallet by its own scheme: WalletConnect's client opens trust://wc?requestId=… from it.
    pickApp('trust')
    openThePickedApp()
    expect(JSON.parse(browser.get(WALLETCONNECT_DEEPLINK_CHOICE) ?? 'null')).toEqual({
      href: 'trust://',
      name: 'Trust Wallet',
    })
  })

  it('open no app for a request where this tab picked none, whatever another tab left', () => {
    browser.set(WALLETCONNECT_DEEPLINK_CHOICE, JSON.stringify({ href: 'https://elsewhere.test' }))
    pickApp(null)
    openThePickedApp()
    expect(browser.has(WALLETCONNECT_DEEPLINK_CHOICE)).toBe(false)
    // Coinbase Wallet opens the page in its own browser: a later request needs no app opened.
    pickApp('coinbase')
    openThePickedApp()
    expect(browser.has(WALLETCONNECT_DEEPLINK_CHOICE)).toBe(false)
  })

  it('are forgotten at a disconnect', () => {
    pickApp('trust')
    openThePickedApp()
    expect(browser.has(WALLETCONNECT_DEEPLINK_CHOICE)).toBe(true)
    forgetThePickedApp()
    expect(pickedApp()).toBeUndefined()
    expect(browser.has(WALLETCONNECT_DEEPLINK_CHOICE)).toBe(false)
  })

  it('are pointed to right before a request goes to the wallet, and not for what the provider answers itself', async () => {
    const asked: string[] = []
    const relay: RelayProvider = {
      session: {
        namespaces: {
          eip155: {
            accounts: ['eip155:84532:0xa0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0'],
            methods: ['eth_signTypedData_v4', 'personal_sign'],
          },
        },
      },
      connect: () => Promise.resolve(undefined),
      disconnect: () => Promise.resolve(),
      request: ({ method }) => {
        asked.push(method)
        return Promise.resolve(null)
      },
      on: () => undefined,
      removeListener: () => undefined,
    }
    const handed = guarded(relay, () => {
      asked.push('the app is pointed to')
    })
    await handed.request({ method: 'eth_chainId' })
    await handed.request({ method: 'personal_sign' })
    await expect(handed.request({ method: 'wallet_addEthereumChain' })).rejects.toMatchObject({
      code: 4200,
    })
    expect(asked).toEqual(['eth_chainId', 'the app is pointed to', 'personal_sign'])
  })
})
