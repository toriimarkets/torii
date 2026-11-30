import { pickApp, WALLET_APPS } from '../wallet/wallet-apps.ts'

/**
 * Under "Open a wallet app", on a phone: the wallet apps by name, each with its own link, and "Other wallet" last, the
 * bare WalletConnect link that opens whichever app takes such links. The app the visitor taps is kept for this tab, so
 * that a later signature request opens the same app.
 */
export function WalletAppLinks(props: {
  /** The WalletConnect link of this connection. */
  readonly uri: string
  /** This page's address, for a wallet that opens it in its own browser. */
  readonly page: string
}) {
  return (
    <div className="wallet-apps">
      <p className="label">Open a wallet app</p>
      <ul>
        {WALLET_APPS.map((app) => (
          <li key={app.id}>
            <a
              className="button quiet"
              href={app.link(props.uri, props.page)}
              onClick={() => {
                pickApp(app.id)
              }}
            >
              {app.name}
            </a>
          </li>
        ))}
        <li>
          <a
            className="button quiet"
            href={props.uri}
            onClick={() => {
              pickApp(null)
            }}
          >
            Other wallet
          </a>
        </li>
      </ul>
    </div>
  )
}
