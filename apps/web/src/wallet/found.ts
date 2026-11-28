/**
 * Whether a browser wallet is really there.
 *
 * The connector for one exists in every browser, with or without a wallet behind it, so that
 * a wallet has something to announce itself to. Asking each connector for its provider tells
 * the two apart. A connector that fails to answer has none.
 */
export async function walletFound(
  connectors: readonly { readonly getProvider: () => Promise<unknown> }[],
): Promise<boolean> {
  const each = await Promise.all(
    connectors.map((connector) =>
      connector.getProvider().then(
        (provider) => provider !== undefined && provider !== null,
        () => false,
      ),
    ),
  )
  return each.some(Boolean)
}

/** What a visitor is told where no wallet is found. It names no wallet. */
export const NO_WALLET =
  'No wallet was found in this browser. On a phone, open this page in the browser of a wallet app.'
