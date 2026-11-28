import type { SignedQuote } from '@desk/sdk/client'
import { percent, price, short, whole, type Kind } from '../format.ts'

/**
 * The desk's two-way price: what it pays a client who sells and what a client who buys
 * pays, for each size it quotes. Every line is signed by the desk, and the page checks the
 * signature before it shows the line as signed.
 */
export function QuoteBoard(props: {
  readonly kind: Kind
  readonly quotes: readonly SignedQuote[]
  /** The size on the ticket: its line is marked. */
  readonly size: bigint | null
  readonly deskSigner: string | null
  /** Whether every signature on the board was checked against the desk's signer. */
  readonly verified: boolean
}) {
  const { kind, quotes } = props
  return (
    <section className="quotes" aria-label="Two-way quotes by size">
      <table>
        <thead>
          <tr>
            <th scope="col" className="label">
              Size
            </th>
            <th scope="col" className="label right">
              Desk buys at
            </th>
            <th scope="col" className="label right">
              Desk sells at
            </th>
            <th scope="col" className="label right">
              Spread
            </th>
          </tr>
        </thead>
        <tbody>
          {quotes.map(({ quote }) => {
            const both = quote.bid > 0n && quote.ask > 0n
            const spreadBps = both
              ? ((quote.ask - quote.bid) * 20_000n) / (quote.ask + quote.bid)
              : null
            return (
              <tr
                key={quote.size.toString()}
                aria-current={quote.size === props.size ? 'true' : undefined}
              >
                <th scope="row" className="num">
                  {whole(quote.size)}
                </th>
                <td className="num right">
                  {quote.bid > 0n ? price(quote.bid, kind) : 'no price'}
                </td>
                <td className="num right">
                  {quote.ask > 0n ? price(quote.ask, kind) : 'no price'}
                </td>
                <td className="num right faint">{spreadBps === null ? '—' : percent(spreadBps)}</td>
              </tr>
            )
          })}
          {quotes.length === 0 && (
            <tr>
              <td colSpan={4} className="faint">
                The desk shows no price for this symbol right now.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <p className="quotes-foot">
        <span className="label">SIM</span>{' '}
        {props.deskSigner && quotes.length > 0 ? (
          <span>
            Each line is signed by the desk,{' '}
            <span className="onchain num">{short(props.deskSigner)}</span>
            {props.verified ? ', and the signatures check.' : '. A signature does NOT check.'} A
            quote is what was shown, not an offer: a fill is priced off the hedge.
          </span>
        ) : (
          <span>Simulated prices.</span>
        )}
      </p>
    </section>
  )
}
