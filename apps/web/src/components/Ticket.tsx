import { DECLARATION } from '@desk/sdk/client'
import { useEffect, useId, useMemo, useState } from 'react'
import { leverage as showLeverage, percent, price, unitOf, usd, whole } from '../format.ts'
import type { AccountView, SymbolView, Wire } from '../types.ts'

/** What the ticket hands over when its button is pressed. */
export interface TicketOrder {
  readonly isBuy: boolean
  readonly size: bigint
  readonly worstPrice: bigint
  readonly marginBps: bigint
}

/** What the ticket shows on the band ruler before the order is sent: where its margin would be used up. */
export interface TicketPreview {
  readonly price: bigint
  readonly isLong: boolean
}

/** What stands between the visitor and an order, in the order it is dealt with. Null: nothing does. */
export type Step = 'connect' | 'session' | 'collateral' | 'declare' | null

const USD = 1_000_000n
const BPS = 10_000n

/**
 * The order ticket.
 *
 * One side, one size, one leverage, and one button. The leverage control stops at what the
 * margin rule allows at this price, and says so. Under it the ticket states in figures what
 * the order means before anything is signed: its notional, the margin it posts, the worst
 * price it accepts, and the price at which that margin is used up.
 */
export function Ticket(props: {
  readonly symbol: Wire<SymbolView>
  /** The desk's prices for the size on the ticket. Null: none shown. */
  readonly bid: bigint | null
  readonly ask: bigint | null
  /** USD/JPY, to say amounts in collateral. */
  readonly fxMark: bigint | null
  readonly account: Wire<AccountView> | undefined
  readonly step: Step
  /** What the step's button does, and whether it is under way. */
  readonly onStep: () => void
  readonly busy: boolean
  /** What is under way, if more can be said of it than that something is. */
  readonly busyText?: string
  readonly onSize: (size: bigint | null) => void
  readonly onPreview: (preview: TicketPreview | null) => void
  readonly onOrder: (order: TicketOrder) => void
  /** Why the last thing the ticket tried did not work, in a sentence. */
  readonly problem: string | null
}) {
  const { symbol, account } = props
  const ids = useId()
  const [isBuy, setIsBuy] = useState(true)
  const [sizeText, setSizeText] = useState(() => symbol.quoteSizes[0] ?? symbol.sizeStep)
  const [leverageX100, setLeverageX100] = useState(200)
  const [slippageBps, setSlippageBps] = useState(30)
  /** Whether the visitor has ticked the declaration, before the account's first position. */
  const [declared, setDeclared] = useState(false)

  // Another symbol: its own smallest size.
  useEffect(() => {
    setSizeText(symbol.quoteSizes[0] ?? symbol.sizeStep)
  }, [symbol.id, symbol.quoteSizes, symbol.sizeStep])

  const step = BigInt(symbol.sizeStep)
  const size = useMemo(() => {
    if (!/^\d{1,12}$/.test(sizeText)) return null
    const number = BigInt(sizeText)
    return number > 0n && number % step === 0n ? number : null
  }, [sizeText, step])
  // The stepper moves by the smallest size the desk quotes: a board lot for a stock.
  const by = BigInt(symbol.quoteSizes[0] ?? symbol.sizeStep)
  const { onSize, onPreview } = props
  useEffect(() => {
    onSize(size)
  }, [size, onSize])

  const least = symbol.minMarginBps
    ? BigInt(isBuy ? symbol.minMarginBps.long : symbol.minMarginBps.short)
    : null
  // The most leverage the margin rule allows right now, a little inside it. An order that is hedged first
  // is locked before its hedge, and the lock sets aside what a fill would need anywhere up to the order's
  // worst price: so the margin has to meet the rule there, which asks a little more than at the quote.
  const maxX100 = least === null ? null : Number((BPS * 100n) / (least + 30n + BigInt(slippageBps)))
  const chosenX100 = maxX100 === null ? leverageX100 : Math.min(leverageX100, maxX100)
  const marginBps = (BPS * 100n + BigInt(chosenX100) - 1n) / BigInt(Math.max(chosenX100, 1))
  const shown = isBuy ? props.ask : props.bid
  const worstPrice =
    shown === null
      ? null
      : isBuy
        ? (shown * (BPS + BigInt(slippageBps))) / BPS
        : (shown * (BPS - BigInt(slippageBps))) / BPS + 1n
  const fx = symbol.kind === 'fx' ? shown : props.fxMark
  const notional = size !== null && shown !== null && fx ? (size * shown * USD) / fx : null
  const byRate = notional === null ? null : (notional * marginBps + BPS - 1n) / BPS
  // A position carries a least margin, whatever its size. What the account holds on this side of the
  // symbol already counts towards it. A fill posts its share by the order's rate, and what the position
  // then still lacks of the least margin: the contract takes both out of free collateral.
  const held = account?.positions.find(
    (position) => position.symbolId === symbol.id && BigInt(position.size) > 0n === isBuy,
  )
  const missing = BigInt(symbol.leastMargin) - BigInt(held?.margin ?? '0')
  const byLeast = byRate !== null && missing > byRate
  const margin = byLeast ? missing : byRate
  // What the order's margin is of its notional: the order's rate, or more where the least margin is posted.
  const carriedBps =
    byLeast && notional !== null && notional > 0n ? (missing * BPS) / notional : marginBps
  // The price at which the margin is gone: the fill's price less, or plus, the margin a unit carries.
  const usedUpAt =
    shown === null
      ? null
      : isBuy
        ? carriedBps >= BPS
          ? 0n
          : (shown * (BPS - carriedBps)) / BPS
        : (shown * (BPS + carriedBps)) / BPS
  useEffect(() => {
    onPreview(usedUpAt === null || size === null ? null : { price: usedUpAt, isLong: isBuy })
  }, [usedUpAt, size, isBuy, onPreview])

  const available = account ? BigInt(account.available) : null
  // What the desk has locked for an order in this symbol that it is hedging right now: the most margin a
  // fill of it can need. It shows for the second or two of the hedge, and until the lock is given back if
  // no fill came.
  const setAside = account?.lockedForOrders.find((one) => one.symbolId === symbol.id)
  const short = margin !== null && available !== null && margin > available
  const closed = !symbol.opening.open
  const why =
    props.step === null
      ? size === null
        ? `A size is a multiple of ${whole(step)}.`
        : shown === null
          ? 'The desk shows no price for this size.'
          : closed
            ? symbol.opening.why
            : short
              ? 'The margin is more than your free collateral.'
              : null
      : null
  const name = unitOf(symbol.kind, size !== 1n)
  const action =
    props.step === 'connect'
      ? 'Connect a wallet to trade'
      : props.step === 'session'
        ? 'Sign once to start a session'
        : props.step === 'collateral'
          ? 'Get 5,000 test collateral'
          : props.step === 'declare'
            ? 'Confirm and continue'
            : `${isBuy ? 'Buy' : 'Sell'} ${size === null ? '' : whole(size)} ${name}`

  return (
    <form
      className="ticket"
      aria-label={`Order ticket for ${symbol.name}`}
      onSubmit={(event) => {
        event.preventDefault()
        if (props.step !== null) {
          if (props.step === 'declare' && !declared) return
          props.onStep()
          return
        }
        if (size === null || worstPrice === null || why !== null) return
        props.onOrder({ isBuy, size, worstPrice, marginBps })
      }}
    >
      <fieldset className="side">
        <legend className="visually-hidden">Side</legend>
        <label>
          <input
            type="radio"
            name={`${ids}-side`}
            checked={isBuy}
            onChange={() => {
              setIsBuy(true)
            }}
          />
          <span>Buy</span>
        </label>
        <label>
          <input
            type="radio"
            name={`${ids}-side`}
            checked={!isBuy}
            onChange={() => {
              setIsBuy(false)
            }}
          />
          <span>Sell</span>
        </label>
      </fieldset>

      <div className="field">
        <label htmlFor={`${ids}-size`} className="label">
          Size, in {unitOf(symbol.kind, true)}
        </label>
        <div className="stepper">
          <button
            type="button"
            aria-label={`${whole(by)} fewer`}
            disabled={size === null || size <= by}
            onClick={() => {
              if (size !== null && size > by) setSizeText((size - by).toString())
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
            aria-invalid={size === null}
            onChange={(event) => {
              setSizeText(event.target.value.replace(/[^\d]/g, ''))
            }}
          />
          <button
            type="button"
            aria-label={`${whole(by)} more`}
            onClick={() => {
              setSizeText(((size ?? 0n) + by).toString())
            }}
          >
            +
          </button>
        </div>
        <div className="chips" role="group" aria-label="Sizes the desk quotes">
          {symbol.quoteSizes.map((quoted) => (
            <button
              key={quoted}
              type="button"
              className="chip num"
              aria-pressed={sizeText === quoted}
              onClick={() => {
                setSizeText(quoted)
              }}
            >
              {whole(quoted)}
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
            max={maxX100 ?? 100}
            step={1}
            value={chosenX100}
            disabled={maxX100 === null}
            aria-valuetext={`${(chosenX100 / 100).toFixed(2)} times`}
            onChange={(event) => {
              setLeverageX100(Number(event.target.value))
            }}
          />
          <output htmlFor={`${ids}-leverage`} className="num">
            {showLeverage(BigInt(chosenX100))}
          </output>
        </div>
        {byLeast && (
          <p className="hint">
            A position carries margin of at least{' '}
            <span className="num">{usd(BigInt(symbol.leastMargin))}</span>, whatever its size. This
            order posts <span className="num">{usd(missing)}</span> to reach it:{' '}
            <span className="num">
              {showLeverage((BPS * 100n) / (carriedBps > 0n ? carriedBps : 1n))}
            </span>
            , not <span className="num">{showLeverage(BigInt(chosenX100))}</span>.
          </p>
        )}
        <p className="hint">
          {maxX100 === null ? (
            'No price, so no leverage to offer.'
          ) : (
            <>
              The margin rule allows up to{' '}
              <span className="num">{showLeverage(BigInt(maxX100))}</span> at this price.{' '}
              <button
                type="button"
                className="link"
                onClick={() => {
                  setLeverageX100(maxX100)
                }}
              >
                Use the most
              </button>
            </>
          )}
        </p>
      </div>

      <div className="field">
        <label htmlFor={`${ids}-slippage`} className="label">
          Worst price: how far past the quote
        </label>
        <select
          id={`${ids}-slippage`}
          value={slippageBps}
          onChange={(event) => {
            setSlippageBps(Number(event.target.value))
          }}
        >
          {[10, 30, 50, 100].map((bps) => (
            <option key={bps} value={bps}>
              {percent(bps)}
            </option>
          ))}
        </select>
      </div>

      <dl className="figures">
        <div>
          <dt>{isBuy ? 'Desk sells at' : 'Desk buys at'}</dt>
          <dd className="num">{price(shown, symbol.kind)}</dd>
        </div>
        <div>
          <dt>Never filled past</dt>
          <dd className="num">{price(worstPrice, symbol.kind)}</dd>
        </div>
        <div>
          <dt>Notional</dt>
          <dd className="num">{usd(notional)}</dd>
        </div>
        <div>
          <dt>Margin used up at</dt>
          <dd className="num">{price(usedUpAt, symbol.kind)}</dd>
        </div>
        <div>
          <dt>Free collateral</dt>
          <dd className="num">{usd(available)}</dd>
        </div>
        {setAside !== undefined && (
          <div>
            <dt>Locked for your order</dt>
            <dd className="num">{usd(BigInt(setAside.amount))}</dd>
          </div>
        )}
        <div className="total">
          <dt>Margin you post, {percent(carriedBps)}</dt>
          <dd className="num">{usd(margin)}</dd>
        </div>
      </dl>

      {props.step === 'declare' && (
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
        type="submit"
        className="primary"
        disabled={
          props.busy ||
          (props.step === null && why !== null) ||
          (props.step === 'declare' && !declared)
        }
      >
        {props.busy ? (props.busyText ?? 'Working…') : action}
      </button>
      <p className="ticket-note" role="status">
        {props.problem ??
          why ??
          (props.step === null
            ? 'One click. Your session key signs, and the relayer pays the gas.'
            : stepNote(props.step))}
      </p>
    </form>
  )
}

function stepNote(step: Exclude<Step, null>): string {
  if (step === 'connect') return 'You sign. You never send a transaction and never pay gas.'
  if (step === 'declare') {
    return 'Asked once, before your first position. Your session key signs it, and the desk keeps it with your wallet address and the time.'
  }
  if (step === 'session') {
    return 'Your wallet signs for a key that lives in this tab for an hour and may place orders of up to 250,000 each.'
  }
  return 'The faucet gives an address 5,000 once. Your wallet signs a permit, and the relayer deposits it.'
}
