import { short } from '../format.ts'
import { splitProblem } from '../wallet/problems.ts'
import type { Wallet } from '../wallet/wallet.tsx'

/**
 * The wallet in the masthead: the account the page is connected as, which disconnects it; while a disconnect waits for
 * the wallet to be told, "Disconnecting…", and never the account; and otherwise the way to connect one.
 */
export function WalletArea(props: {
  readonly wallet: Pick<
    Wallet,
    | 'address'
    | 'disconnecting'
    | 'disconnect'
    | 'connect'
    | 'connecting'
    | 'problem'
    | 'connectLocal'
  >
  /** Whether the page offers a wallet made in the tab: on a local chain only. */
  readonly localChain: boolean
}) {
  const { wallet } = props
  return (
    <div className="wallet">
      {wallet.disconnecting ? (
        <span className="label" role="status">
          Disconnecting…
        </span>
      ) : wallet.address ? (
        <button type="button" className="quiet" onClick={wallet.disconnect}>
          <span className="onchain num">{short(wallet.address)}</span>
          <span className="visually-hidden">. Disconnect</span>
        </button>
      ) : (
        <>
          <button
            type="button"
            className="quiet"
            onClick={wallet.connect}
            disabled={wallet.connecting}
          >
            Connect a wallet
          </button>
          {wallet.problem && (
            <span className="label" role="status" title={splitProblem(wallet.problem).sentence}>
              Not connected
            </span>
          )}
          {props.localChain && (
            <button type="button" className="quiet" onClick={wallet.connectLocal}>
              Use a test wallet
            </button>
          )}
        </>
      )}
    </div>
  )
}
