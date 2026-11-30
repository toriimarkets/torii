import { explorerTx } from '../api/desk.ts'
import { price, short, unitOf, whole, type Kind } from '../format.ts'
import { whyNotFilled } from '../plain.ts'
import type { OrderResult, Wire } from '../types.ts'

/**
 * What became of the last order, as a slip of paper: filled, with each fill's size and price and its settlement on
 * Basescan, or rejected, with the reason in a plain sentence: for a size that could not be filled, the largest size
 * allowed now.
 */
export function Receipt(props: {
  readonly result: Wire<OrderResult>
  readonly isBuy: boolean
  readonly kind: Kind
  readonly name: string
  readonly chainId: number
  /** The order's size, and the largest size allowed now on its side, for a size that could not be filled. */
  readonly sizes?: { readonly ordered: bigint; readonly largest: bigint | null }
}) {
  const { result, kind, sizes } = props
  const of = (size: bigint | undefined) =>
    sizes === undefined || size === undefined ? undefined : { size, largest: sizes.largest, kind }
  if (result.status === 'rejected') {
    return (
      <section className="receipt refused" aria-live="polite" aria-label="The last order">
        <h3>Rejected</h3>
        <p>{whyNotFilled(result, of(sizes?.ordered))}</p>
      </section>
    )
  }
  return (
    <section className="receipt" aria-live="polite" aria-label="The last order">
      <h3>
        Filled: {props.isBuy ? 'bought' : 'sold'} {props.name}
      </h3>
      <ul>
        {result.fills.map((fill, index) => {
          const link = explorerTx(props.chainId, fill.txHash)
          return (
            <li key={index}>
              <p className="receipt-line">
                <span className="num">
                  {whole(fill.size)} {unitOf(kind, fill.size !== '1')} at {price(fill.price, kind)}
                </span>
              </p>
              <p className="receipt-tx">
                {link ? (
                  <>
                    Settlement on Basescan:{' '}
                    <a className="onchain num" href={link} target="_blank" rel="noreferrer">
                      {short(fill.txHash, 10, 6)}
                    </a>
                  </>
                ) : (
                  <>
                    Settlement: <span className="onchain num">{short(fill.txHash, 10, 6)}</span>
                  </>
                )}
              </p>
            </li>
          )
        })}
      </ul>
      {result.unfilled !== '0' && result.rest && (
        <p className="receipt-rest">
          <span className="num">{whole(result.unfilled)}</span> not filled:{' '}
          {whyNotFilled(result.rest, of(BigInt(result.unfilled)))}
        </p>
      )}
    </section>
  )
}
