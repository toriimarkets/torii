import type { SignedQuote } from '@desk/sdk/client'
import { price, short, whole, type Kind } from '../format.ts'
import { spreadText } from '../spread.ts'

/**
 * The desk's two-way price, from the client's side: what a client who sells gets and what a client who buys pays, for
 * each size the desk quotes, with the spread between them. A price is a button: it puts its side and its size on the
 * ticket. Every line is signed by the desk, and the page checks the signature before it shows the line as signed.
 */
export function QuoteBoard(props: {
  readonly kind: Kind
  readonly quotes: readonly SignedQuote[]
  /** The size on the ticket: its line is marked. */
  readonly size: bigint | null
  readonly deskSigner: string | null
  /** Whether every signature on the board was checked against the desk's signer. */
  readonly verified: boolean
  /** Puts a side and a size on the ticket. */
  readonly onPick: (pick: { readonly isBuy: boolean; readonly size: bigint }) => void
  /** Why a size has no price on a side, or on both, and what has one: a line for each. */
  readonly noPrice: { readonly buy: string; readonly sell: string; readonly both: string }
}) {
  const { kind, quotes } = props
  const noBuy = quotes.some(({ quote }) => quote.ask === 0n)
  const noSell = quotes.some(({ quote }) => quote.bid === 0n)
  const why =
    noBuy && noSell
      ? props.noPrice.both
      : noBuy
        ? props.noPrice.buy
        : noSell
          ? props.noPrice.sell
          : null
  return (
    <section className="quotes" aria-label="Prices by size">
      <table>
        <thead>
          <tr>
            <th scope="col" className="label">
              Size
            </th>
            <th scope="col" className="label right" title="What the desk buys at">
              You sell at
            </th>
            <th scope="col" className="label right" title="What the desk sells at">
              You buy at
            </th>
            <th scope="col" className="label right">
              Spread
            </th>
          </tr>
        </thead>
        <tbody>
          {quotes.map(({ quote }) => (
            <tr
              key={quote.size.toString()}
              aria-current={quote.size === props.size ? 'true' : undefined}
            >
              <th scope="row" className="num">
                {whole(quote.size)}
              </th>
              <td className="num right">
                {quote.bid > 0n ? (
                  <button
                    type="button"
                    className="pick"
                    aria-label={`Sell ${whole(quote.size)} at ${price(quote.bid, kind)}`}
                    onClick={() => {
                      props.onPick({ isBuy: false, size: quote.size })
                    }}
                  >
                    {price(quote.bid, kind)}
                  </button>
                ) : (
                  <span aria-label="no price">—</span>
                )}
              </td>
              <td className="num right">
                {quote.ask > 0n ? (
                  <button
                    type="button"
                    className="pick"
                    aria-label={`Buy ${whole(quote.size)} at ${price(quote.ask, kind)}`}
                    onClick={() => {
                      props.onPick({ isBuy: true, size: quote.size })
                    }}
                  >
                    {price(quote.ask, kind)}
                  </button>
                ) : (
                  <span aria-label="no price">—</span>
                )}
              </td>
              <td className="num right faint">
                {spreadText(
                  quote.bid > 0n ? quote.bid : null,
                  quote.ask > 0n ? quote.ask : null,
                  kind,
                )}
              </td>
            </tr>
          ))}
          {quotes.length > 0 && why !== null && (
            <tr className="no-price">
              <td colSpan={4}>{why}</td>
            </tr>
          )}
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
        Prices are quoted by the desk for each size. There is no order book.
      </p>
      <p className="quotes-foot">
        <span className="label">SIM</span>{' '}
        {props.deskSigner && quotes.length > 0 ? (
          <span>
            Each line is signed by the desk,{' '}
            <span className="onchain num">{short(props.deskSigner)}</span>
            {props.verified ? ', and the signatures check.' : '. A signature does NOT check.'} A
            quote is what was shown, not an offer: an order fills at the price of its moment, and
            never past its worst price.
          </span>
        ) : (
          <span>Simulated prices.</span>
        )}
      </p>
    </section>
  )
}
