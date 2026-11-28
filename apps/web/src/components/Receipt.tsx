import { explorerTx } from '../api/desk.ts'
import { price, short, unitOf, whole, type Kind } from '../format.ts'
import type { OrderResult, Wire } from '../types.ts'

const PATHS: Record<number, string> = {
  1: 'Internal offset',
  2: 'Firm quote',
  3: 'Inventory buffer',
  4: 'Hedge-first',
}

/**
 * What became of the last order, as a slip of paper: filled, with the path it took and what
 * the desk did to cover it, or refused, with the reason in a sentence.
 */
export function Receipt(props: {
  readonly result: Wire<OrderResult>
  readonly isBuy: boolean
  readonly kind: Kind
  readonly name: string
  readonly chainId: number
}) {
  const { result, kind } = props
  if (result.status === 'rejected') {
    return (
      <section className="receipt refused" aria-live="polite" aria-label="The last order">
        <h3>Not filled</h3>
        <p>{result.detail}</p>
        <p className="label">{result.reason.replaceAll('_', ' ')}</p>
      </section>
    )
  }
  return (
    <section className="receipt" aria-live="polite" aria-label="The last order">
      <h3>
        {props.isBuy ? 'Bought' : 'Sold'} {props.name}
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
                <span className="label">{PATHS[fill.path] ?? 'Filled'}</span>
              </p>
              <p className="receipt-hedge">
                {fill.hedge ? (
                  <>
                    {/* A fill with a hedge of its own was locked before the desk traded for it: after
                        the lock nothing of the client's can make the fill fail. */}
                    <span className="onchain">The order was locked onchain first.</span> Then the
                    desk hedged <span className="num">{whole(fill.hedge.size)}</span> at{' '}
                    <span className="num">{price(fill.hedge.avgPx, kind)}</span> with{' '}
                    {fill.hedge.venues.join(' and ')}. Your fill:{' '}
                    <span className="num">{price(fill.price, kind)}</span>.
                  </>
                ) : (
                  <>The desk&apos;s own book took the other side.</>
                )}
              </p>
              <p className="receipt-tx">
                Settlement{' '}
                {link ? (
                  <a className="onchain num" href={link} target="_blank" rel="noreferrer">
                    {short(fill.txHash, 10, 6)}
                  </a>
                ) : (
                  <span className="onchain num">{short(fill.txHash, 10, 6)}</span>
                )}
              </p>
            </li>
          )
        })}
      </ul>
      {result.unfilled !== '0' && result.rest && (
        <p className="receipt-rest">
          <span className="num">{whole(result.unfilled)}</span> not filled: {result.rest.detail}
        </p>
      )}
    </section>
  )
}
