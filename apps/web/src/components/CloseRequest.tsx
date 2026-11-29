import { ProblemNote } from './ProblemNote.tsx'
import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { simText, wallClock } from '../time.ts'
import type { ConfigView, PositionView, SymbolView, Wire } from '../types.ts'
import { requestClose } from '../wallet/session.ts'
import { problemOf } from '../wallet/problems.ts'
import { useWallet } from '../wallet/wallet.tsx'

/**
 * The request to close: what a client has left where an order cannot close a position.
 *
 * A position is closed with an order. In a frozen symbol, in a pause, or while the desk takes no
 * order, no order closes anything. The owner of a position can then ask the desk to close it. The
 * desk answers with a fill of its own as soon as it can hedge, at the price of its hedge and
 * without a fee, in every state of the symbol but a pause. If the position still stands two
 * simulated days after the request, its owner closes it without the desk, on the settlement
 * contract itself.
 *
 * It shows nothing for a position that an order can close and that nobody asked to close.
 */
export function CloseRequest(props: {
  readonly config: ConfigView
  readonly position: Wire<PositionView>
  readonly symbol: Wire<SymbolView>
}) {
  const { config, position, symbol } = props
  const wallet = useWallet()
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const asked = position.closeRequest
  if (asked === null && symbol.closing.open) return null

  const act = (close: boolean): void => {
    setBusy(true)
    setProblem(null)
    requestClose(wallet, config, position.symbolId, close)
      .catch((error: unknown) => {
        setProblem(problemOf(error))
      })
      .finally(() => {
        setBusy(false)
        void queryClient.invalidateQueries({ queryKey: ['account'] })
      })
  }
  return (
    <div className="top-up" role="status">
      {asked === null ? (
        <>
          <p>
            <strong>An order cannot close this position right now.</strong> {symbol.closing.why} You
            can ask the desk to close it. It then closes it with a fill of its own as soon as it can
            hedge, at the price of its hedge and without a fee.
          </p>
          <p className="top-up-act">
            <button
              type="button"
              className="quiet"
              disabled={busy}
              onClick={() => {
                act(true)
              }}
            >
              {busy ? 'Asking…' : `Ask the desk to close ${symbol.name}`}
            </button>
            <span className="top-up-note">
              A request has no worst price: the desk closes at what its hedge trades at. No gas.
            </span>
          </p>
        </>
      ) : (
        <>
          <p>
            <strong>You asked the desk to close this position</strong>, at{' '}
            <span className="num">{simText(config, asked.atMs)}</span>. It closes it as soon as it
            can hedge, at the price of its hedge and without a fee, and not while the desk is
            paused. When many ask at once it answers one account after another, the one that has
            waited longest first, at most four a minute. If the position still stands at{' '}
            <span className="num">{wallClock(asked.withoutTheDeskFromMs)}</span>, you can close it
            without the desk from the next daily statement on: <code>escapeClose</code> on the
            settlement contract, at the last attested mark, or at the far end of the day&apos;s band
            if the stock is frozen locked at its limit against you and the daily statement says it
            closed locked there. Nothing can be added to the position while the request stands.
          </p>
          <p className="top-up-act">
            <button
              type="button"
              className="quiet"
              disabled={busy}
              onClick={() => {
                act(false)
              }}
            >
              {busy ? 'Taking it back…' : 'Take the request back'}
            </button>
            <span className="top-up-note">
              Taken back, the request has the desk close nothing more. A close that the desk has
              begun already, locked onchain before you took the request back, still goes through.
            </span>
          </p>
        </>
      )}
      {problem && (
        <p className="top-up-note">
          <ProblemNote text={problem} />
        </p>
      )}
    </div>
  )
}
