import { ProblemNote } from './ProblemNote.tsx'
import { DECLARATION } from '@desk/sdk/client'
import { useEffect, useId, useMemo, useState } from 'react'
import { explorerTx } from '../api/desk.ts'
import { useQuotes } from '../api/hooks.ts'
import { leverage as showLeverage, price, unitOf, usd, whole } from '../format.ts'
import { largestSize, noPriceLine } from '../largest.ts'
import { openingWhy } from '../now.ts'
import { stocksShut } from '../opens.ts'
import { orderFigures, usedUpWords } from '../ticket-math.ts'
import type { AccountView, OrderResult, SymbolsView, Wire } from '../types.ts'
import type { Step } from './Ticket.tsx'

const TOYOTA = 3
const USD_JPY = 1
/** What the first trade offers: a board lot of a stock by day, an amount of the currency pair at night. */
const FIRST = {
  stock: { start: 100n, by: 100n, presets: [100n, 200n, 400n] },
  fx: { start: 10_000n, by: 1_000n, presets: [1_000n, 5_000n, 10_000n] },
} as const
const LEVERAGES = [
  ['1×', 100],
  ['2×', 200],
] as const

/** What a first trade hands over when its button is pressed. */
export interface FirstOrder {
  readonly symbolId: number
  readonly size: bigint
  readonly worstPrice: bigint
  readonly marginBps: bigint
}

/**
 * The four steps of a first trade, for a visitor who has never traded here: connect a wallet, get 5,000 test collateral,
 * sign once to start, and buy. Each step has one button, and the panel moves on by itself once a step is done. The
 * third asks for the declaration that the account's owner is not a U.S. person and not in the United States, and the
 * one signature of the wallet's registers the session, whose key then signs the declaration: no second prompt. The
 * fourth lets the visitor choose the size and the leverage, and says live what the order is worth, the margin it posts
 * and where that margin runs out. By day it buys a stock, and at night, when stocks only close, the currency pair.
 * After the fill it points to the receipt and its transaction, then to the portfolio and how to close.
 */
export function StartHere(props: {
  readonly symbols: Wire<SymbolsView>
  readonly chainId: number
  readonly account: Wire<AccountView> | undefined
  /** Whether the desk takes an opening from where this visitor's requests come from. */
  readonly opens: boolean
  readonly step: Step
  readonly declares: boolean
  readonly busy: boolean
  readonly problem: string | null
  readonly onStep: () => void
  readonly onBuy: (order: FirstOrder) => void
  /** The last order the page sent, with what became of it. */
  readonly last: { readonly result: Wire<OrderResult>; readonly symbolId: number } | null
  readonly onPortfolio: () => void
  readonly onClose: (done: boolean) => void
}) {
  const ids = useId()
  const night = stocksShut(props.symbols.phase)
  const symbol = props.symbols.symbols.find((one) => one.id === (night ? USD_JPY : TOYOTA))
  const first = night ? FIRST.fx : FIRST.stock
  const [sizeText, setSizeText] = useState(first.start.toString())
  const [leverageX100, setLeverageX100] = useState(200)
  const [declared, setDeclared] = useState(false)
  const [sent, setSent] = useState(false)
  useEffect(() => {
    setSizeText(first.start.toString())
  }, [first])

  const size = useMemo(() => {
    if (!/^\d{1,12}$/.test(sizeText)) return null
    return BigInt(sizeText)
  }, [sizeText])
  const quotes = useQuotes(symbol?.id ?? TOYOTA, size)
  const ask = quotes.data?.quotes.find(({ quote }) => quote.size === size)?.quote.ask ?? null
  const fxMark = props.symbols.symbols.find((one) => one.id === USD_JPY)?.mark ?? null

  const number =
    props.step === 'connect' ? 1 : props.step === 'collateral' ? 2 : props.step === 'start' ? 3 : 4
  const filled =
    sent && props.last !== null && props.last.result.status === 'filled' ? props.last : null

  if (!symbol) return null
  // A filled order may come in fills: what it bought in all, at the last fill's price, with the first's transaction.
  const fills = filled?.result.status === 'filled' ? filled.result.fills : []
  const boughtSize = fills.reduce((sum, one) => sum + BigInt(one.size), 0n)
  const boughtAt = fills.at(-1)?.price ?? null
  const firstTx = fills[0]?.txHash
  const receiptLink = firstTx === undefined ? null : explorerTx(props.chainId, firstTx)
  const figures = orderFigures({
    symbol,
    isBuy: true,
    size,
    leverageX100,
    slippageBps: 30,
    shown: ask !== null && ask > 0n ? ask : null,
    fxMark: fxMark === null ? null : BigInt(fxMark),
    account: props.account,
  })
  const step = BigInt(symbol.sizeStep)
  // The largest size the desk sells right now: above it there is no price, and the step says why.
  const largest = largestSize(symbol, true)
  const free = props.account ? BigInt(props.account.available) : null
  const lot = night ? step : 100n
  const why = !props.opens
    ? 'Opening positions is not available in the United States.'
    : size === null || size <= 0n || size % lot !== 0n
      ? `A size is a multiple of ${whole(lot)}.`
      : largest === null || size > largest
        ? noPriceLine(symbol, props.symbols.phase, 'buy')
        : !symbol.opening.open
          ? openingWhy(symbol)
          : figures.worstPrice === null
            ? 'The desk shows no price for this size right now.'
            : figures.margin !== null && free !== null && figures.margin > free
              ? `This needs more margin than your free collateral, ${usd(free)}.`
              : null
  const name = night ? 'USD/JPY' : symbol.name

  return (
    <section className="start-here" aria-labelledby={`${ids}-title`}>
      <header className="start-here-head">
        <h2 id={`${ids}-title`}>Start here</h2>
        <p className="label">{filled ? 'Done' : `Step ${String(number)} of 4`}</p>
        <ol className="start-here-steps" aria-label="The four steps">
          {[
            'Connect a wallet',
            'Get 5,000 test collateral',
            'Sign once to start',
            'Your first trade',
          ].map((title, index) => (
            <li
              key={title}
              aria-current={!filled && index + 1 === number ? 'step' : undefined}
              className={filled || index + 1 < number ? 'done' : undefined}
            >
              {title}
            </li>
          ))}
        </ol>
        <button
          type="button"
          className="link start-here-skip"
          onClick={() => {
            props.onClose(filled !== null)
          }}
        >
          {filled ? 'Close' : 'Skip'}
        </button>
      </header>

      {filled ? (
        <div className="start-here-body">
          <p className="start-here-lead">
            You bought <span className="num">{whole(boughtSize)}</span> {name} at{' '}
            <span className="num">{price(boughtAt, symbol.kind)}</span>.
          </p>
          <p>
            The receipt is below the prices.{' '}
            {receiptLink ? (
              <a className="onchain" href={receiptLink} target="_blank" rel="noreferrer">
                See its transaction on Basescan
              </a>
            ) : (
              'On a local chain there is no explorer to see its transaction on.'
            )}
          </p>
          <p>
            Your position is on the{' '}
            <button type="button" className="link" onClick={props.onPortfolio}>
              Portfolio page
            </button>
            . To close it, press “Close it” under your position on this page, or sell the same size.
          </p>
        </div>
      ) : number < 4 ? (
        <div className="start-here-body">
          <p className="start-here-lead">
            {number === 1
              ? 'Connect a wallet. You sign; you never send a transaction and never pay gas.'
              : number === 2
                ? 'The faucet gives an address 5,000 test collateral once. Your wallet signs a permit, and the desk deposits it for you, with no gas to pay.'
                : props.declares
                  ? 'One signature of your wallet starts a session: a key that lives in this tab for an hour and signs your orders. The key then signs your declaration.'
                  : 'One signature of your wallet starts a session: a key that lives in this tab for an hour and signs your orders.'}
          </p>
          {number === 3 && props.declares && (
            <label className="declaration">
              <input
                type="checkbox"
                checked={declared}
                onChange={(event) => {
                  setDeclared(event.target.checked)
                }}
              />
              <span>{DECLARATION}</span>
            </label>
          )}
          <button
            type="button"
            className="primary"
            disabled={props.busy || (number === 3 && props.declares && !declared)}
            onClick={props.onStep}
          >
            {props.busy
              ? 'Working…'
              : number === 1
                ? 'Connect a wallet'
                : number === 2
                  ? 'Get 5,000 test collateral'
                  : 'Sign once to start'}
          </button>
        </div>
      ) : (
        <form
          className="start-here-body start-here-trade"
          onSubmit={(event) => {
            event.preventDefault()
            if (why !== null || size === null || figures.worstPrice === null) return
            setSent(true)
            props.onBuy({
              symbolId: symbol.id,
              size,
              worstPrice: figures.worstPrice,
              marginBps: figures.marginBps,
            })
          }}
        >
          <p className="start-here-lead">
            {night
              ? 'Stocks are shut for the night, so your first trade is in the currency pair: you buy US dollars against the yen.'
              : `Buy ${name} at the desk's price.`}
          </p>
          <div className="field">
            <label htmlFor={`${ids}-size`} className="label">
              {night ? 'Amount, in USD' : 'Size, in shares'}
            </label>
            <div className="stepper">
              <button
                type="button"
                aria-label={`${whole(first.by)} fewer`}
                disabled={size === null || size <= first.by}
                onClick={() => {
                  if (size !== null && size > first.by) setSizeText((size - first.by).toString())
                }}
              >
                −
              </button>
              <input
                id={`${ids}-size`}
                className="num"
                inputMode="numeric"
                autoComplete="off"
                value={sizeText}
                onChange={(event) => {
                  setSizeText(event.target.value.replace(/[^\d]/g, ''))
                }}
              />
              <button
                type="button"
                aria-label={`${whole(first.by)} more`}
                onClick={() => {
                  setSizeText(((size ?? 0n) + first.by).toString())
                }}
              >
                +
              </button>
            </div>
            <div className="chips" role="group" aria-label="Sizes">
              {first.presets.map((preset) => (
                <button
                  key={preset.toString()}
                  type="button"
                  className="chip num"
                  aria-pressed={size === preset}
                  onClick={() => {
                    setSizeText(preset.toString())
                  }}
                >
                  {whole(preset)}
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            <label htmlFor={`${ids}-leverage`} className="label">
              Leverage
            </label>
            <div className="leverage">
              <input
                id={`${ids}-leverage`}
                type="range"
                min={100}
                max={figures.maxX100 ?? 100}
                step={1}
                value={figures.chosenX100}
                disabled={figures.maxX100 === null}
                aria-valuetext={`${(figures.chosenX100 / 100).toFixed(2)} times`}
                onChange={(event) => {
                  setLeverageX100(Number(event.target.value))
                }}
              />
              <output htmlFor={`${ids}-leverage`} className="num">
                {showLeverage(BigInt(figures.chosenX100))}
              </output>
            </div>
            <div className="chips" role="group" aria-label="Leverage">
              {LEVERAGES.map(([text, x100]) => (
                <button
                  key={text}
                  type="button"
                  className="chip num"
                  aria-pressed={figures.chosenX100 === x100}
                  onClick={() => {
                    setLeverageX100(x100)
                  }}
                >
                  {text}
                </button>
              ))}
              <button
                type="button"
                className="chip"
                aria-pressed={figures.maxX100 !== null && figures.chosenX100 === figures.maxX100}
                disabled={figures.maxX100 === null}
                onClick={() => {
                  if (figures.maxX100 !== null) setLeverageX100(figures.maxX100)
                }}
              >
                Most
              </button>
            </div>
          </div>
          <dl className="figures">
            <div>
              <dt>You buy at</dt>
              <dd className="num">{price(ask !== null && ask > 0n ? ask : null, symbol.kind)}</dd>
            </div>
            <div>
              <dt>Value</dt>
              <dd className="num">{usd(figures.notional)}</dd>
            </div>
            <div>
              <dt>Margin runs out at</dt>
              <dd className="num">{price(figures.usedUpAt, symbol.kind)}</dd>
            </div>
            <div className="total">
              <dt>Margin you post</dt>
              <dd className="num">{usd(figures.margin)}</dd>
            </div>
          </dl>
          {figures.usedUpAt !== null && (
            <p className="hint">{usedUpWords(figures.usedUpAt, symbol)}</p>
          )}
          <button type="submit" className="primary" disabled={props.busy || why !== null}>
            {props.busy ? 'Filling…' : `Buy ${size === null ? '' : whole(size)} ${name}`}
          </button>
          <p className="ticket-note" role="status">
            {props.problem !== null ? (
              <ProblemNote text={props.problem} />
            ) : (
              (why ?? 'One click. Your session key signs, and you pay no gas.')
            )}
          </p>
          {size !== null && largest !== null && size > largest && (
            <button
              type="button"
              className="quiet set-largest"
              onClick={() => {
                setSizeText(largest.toString())
              }}
            >
              Set {whole(largest)} {unitOf(symbol.kind, largest !== 1n)}
            </button>
          )}
        </form>
      )}
      {number < 4 && props.problem && (
        <p className="ticket-note" role="status">
          <ProblemNote text={props.problem} />
        </p>
      )}
    </section>
  )
}
