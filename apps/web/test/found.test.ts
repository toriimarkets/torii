import { describe, expect, it } from 'vitest'
import { metaMaskLink, onPhone, walletFound } from '../src/wallet/found.ts'

const connector = (provider: () => Promise<unknown>, type = 'injected') => ({
  type,
  getProvider: provider,
})

describe('whether a browser wallet is there', () => {
  it('is no where the connector has no provider behind it', async () => {
    expect(await walletFound([connector(() => Promise.resolve(undefined))])).toBe(false)
    expect(await walletFound([connector(() => Promise.resolve(null))])).toBe(false)
    expect(await walletFound([])).toBe(false)
  })

  it('is no where the connector fails to answer', async () => {
    expect(await walletFound([connector(() => Promise.reject(new Error('no provider')))])).toBe(
      false,
    )
  })

  it('is yes as soon as one connector has a provider', async () => {
    const provider = { request: () => Promise.resolve(null) }
    expect(await walletFound([connector(() => Promise.resolve(provider))])).toBe(true)
    expect(
      await walletFound([
        connector(() => Promise.reject(new Error('no provider'))),
        connector(() => Promise.resolve(undefined)),
        connector(() => Promise.resolve(provider)),
      ]),
    ).toBe(true)
  })

  it("asks no connector but the browser's own: WalletConnect's is loaded when a visitor picks it", async () => {
    let asked = 0
    const relay = connector(() => {
      asked += 1
      return Promise.resolve({ request: () => Promise.resolve(null) })
    }, 'walletConnect')
    expect(await walletFound([connector(() => Promise.resolve(undefined)), relay])).toBe(false)
    expect(asked).toBe(0)
  })
})

/** The browsers' own words for themselves, as each sends them. */
const SAFARI_ON_AN_IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1'
const CHROME_ON_AN_IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/142.0.7444.77 Mobile/15E148 Safari/604.1'
const CHROME_ON_ANDROID =
  'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36'
const SAFARI_ON_A_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15'
const CHROME_ON_WINDOWS =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36'

describe('a phone', () => {
  it('is an iPhone in Safari or in Chrome, and Android', () => {
    for (const userAgent of [SAFARI_ON_AN_IPHONE, CHROME_ON_AN_IPHONE, CHROME_ON_ANDROID]) {
      expect(onPhone({ userAgent, maxTouchPoints: 5 })).toBe(true)
    }
  })

  it('is an iPad that asks for the desktop site and names itself a Mac', () => {
    expect(onPhone({ userAgent: SAFARI_ON_A_MAC, maxTouchPoints: 5 })).toBe(true)
  })

  it('is not a computer', () => {
    expect(onPhone({ userAgent: SAFARI_ON_A_MAC, maxTouchPoints: 0 })).toBe(false)
    expect(onPhone({ userAgent: CHROME_ON_WINDOWS, maxTouchPoints: 0 })).toBe(false)
    expect(onPhone({ userAgent: CHROME_ON_WINDOWS, maxTouchPoints: 10 })).toBe(false)
  })
})

describe("MetaMask's link to the page", () => {
  it("opens the site's own address in the app's browser, without its scheme and what follows its path", () => {
    expect(metaMaskLink(new URL('https://example.pages.dev/#portfolio'))).toBe(
      'https://link.metamask.io/dapp/example.pages.dev/',
    )
    expect(metaMaskLink(new URL('https://example.pages.dev/desk/?wallet=test#trade'))).toBe(
      'https://link.metamask.io/dapp/example.pages.dev/desk/',
    )
    expect(metaMaskLink(new URL('http://127.0.0.1:5173/'))).toBe(
      'https://link.metamask.io/dapp/127.0.0.1:5173/',
    )
  })
})
