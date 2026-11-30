/**
 * The wallet apps the panel names on a phone, by name and with no logo, each opened by a link of its own, so that only
 * that app opens: a bare `wc:` link opens whichever app has claimed the scheme. Each link is the wallet's own:
 *
 * - MetaMask: https://metamask.app.link/wc?uri=, the universal link that carries a WalletConnect link. The domain's
 *   apple-app-site-association gives every path to MetaMask's app.
 * - Coinbase Wallet: its docs give no link that carries a WalletConnect link. Its documented link,
 *   https://go.cb-w.com/dapp?cb_url=, opens this page in the app's own browser, where the wallet is in the page.
 * - Trust Wallet: https://link.trustwallet.com/wc?uri=, the WalletConnect route of its developer docs.
 * - Rainbow: https://rnbwapp.com/wc?uri=, the universal link that carries a WalletConnect link. The domain's
 *   apple-app-site-association gives every path to Rainbow's app.
 *
 * The WalletConnect link is encoded whole, as a `uri` parameter.
 */
export interface WalletApp {
  readonly id: 'metamask' | 'coinbase' | 'trust' | 'rainbow'
  readonly name: string
  /** The link that opens the app: with the WalletConnect link for it, or with this page in its browser. */
  readonly link: (walletConnect: string, page: string) => string
  /** The universal link a later request of the session opens the app by. Null: none, the page is in the app. */
  readonly returnTo: string | null
}

export const WALLET_APPS: readonly WalletApp[] = [
  {
    id: 'metamask',
    name: 'MetaMask',
    link: (walletConnect) =>
      `https://metamask.app.link/wc?uri=${encodeURIComponent(walletConnect)}`,
    returnTo: 'https://metamask.app.link',
  },
  {
    id: 'coinbase',
    name: 'Coinbase Wallet',
    link: (_walletConnect, page) => `https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(page)}`,
    returnTo: null,
  },
  {
    id: 'trust',
    name: 'Trust Wallet',
    link: (walletConnect) =>
      `https://link.trustwallet.com/wc?uri=${encodeURIComponent(walletConnect)}`,
    returnTo: 'https://link.trustwallet.com',
  },
  {
    id: 'rainbow',
    name: 'Rainbow',
    link: (walletConnect) => `https://rnbwapp.com/wc?uri=${encodeURIComponent(walletConnect)}`,
    returnTo: 'https://rnbwapp.com',
  },
]

/** Where the tab keeps the wallet app picked in it. */
const PICKED = 'desk.walletconnect.app'

/**
 * WalletConnect's own key for the app a request opens: before each request it sends to a wallet, its sign client reads
 * it and, on a page that has the focus, opens `<href>/wc?requestId=…&sessionTopic=…`.
 */
export const WALLETCONNECT_DEEPLINK_CHOICE = 'WALLETCONNECT_DEEPLINK_CHOICE'

/** Keeps the wallet app the visitor picked in this tab, or none: "Other wallet" names no app. */
export function pickApp(id: WalletApp['id'] | null): void {
  try {
    if (id === null) sessionStorage.removeItem(PICKED)
    else sessionStorage.setItem(PICKED, id)
  } catch {
    // A tab that keeps nothing opens no app for a later request.
  }
}

/** The wallet app picked in this tab, if any. */
export function pickedApp(): WalletApp | undefined {
  try {
    const id = sessionStorage.getItem(PICKED)
    return WALLET_APPS.find((app) => app.id === id)
  } catch {
    return undefined
  }
}

/**
 * Before a request goes to the wallet: WalletConnect is told to open the app picked in this tab, and no app where this
 * tab picked none, whatever another tab picked.
 */
export function openThePickedApp(): void {
  const app = pickedApp()
  try {
    if (app?.returnTo) {
      localStorage.setItem(
        WALLETCONNECT_DEEPLINK_CHOICE,
        JSON.stringify({ href: app.returnTo, name: app.name }),
      )
    } else {
      localStorage.removeItem(WALLETCONNECT_DEEPLINK_CHOICE)
    }
  } catch {
    // A browser that keeps nothing: the visitor opens the app.
  }
}

/** At a disconnect: the tab's pick goes, and WalletConnect is told to open no app. */
export function forgetThePickedApp(): void {
  pickApp(null)
  try {
    localStorage.removeItem(WALLETCONNECT_DEEPLINK_CHOICE)
  } catch {
    // Nothing was kept.
  }
}
