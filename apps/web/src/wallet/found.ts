/**
 * Whether a browser wallet is really there, and where a visitor without one can find one.
 *
 * The connector for one exists in every browser, with or without a wallet behind it, so that
 * a wallet has something to announce itself to. Asking each connector for its provider tells
 * the two apart. A connector that fails to answer has none. Only the browser's own are asked:
 * WalletConnect's provider is there whatever the browser holds, and is loaded when a visitor
 * picks it, not to find a wallet.
 */
export async function walletFound(
  connectors: readonly {
    readonly type: string
    readonly getProvider: () => Promise<unknown>
  }[],
): Promise<boolean> {
  const each = await Promise.all(
    connectors
      .filter((connector) => connector.type === 'injected')
      .map((connector) =>
        connector.getProvider().then(
          (provider) => provider !== undefined && provider !== null,
          () => false,
        ),
      ),
  )
  return each.some(Boolean)
}

/** What the page knows of the device it is on. */
export interface Device {
  readonly userAgent: string
  /** How many touches the screen takes at once: none on a computer. */
  readonly maxTouchPoints: number
}

/**
 * Whether the page is on a phone or a tablet. There a wallet lives in its app, whose own browser has it in the page: the
 * device's other browsers have none, even with the app installed. An iPad asks for the desktop site and names itself a
 * Mac, and only its touch screen tells it apart.
 */
export function onPhone(device: Device): boolean {
  if (/\b(iPhone|iPad|iPod|Android)\b/.test(device.userAgent)) return true
  return /\bMacintosh\b/.test(device.userAgent) && device.maxTouchPoints > 1
}

/**
 * MetaMask's link that opens a page in the browser of its app, and leads to the app's download where it is not installed.
 * The page is written without its scheme, as MetaMask's documentation writes it, and without what follows its path: the
 * site opens on its Trade page.
 */
export function metaMaskLink(page: { readonly host: string; readonly pathname: string }): string {
  return `https://link.metamask.io/dapp/${page.host}${page.pathname}`
}
