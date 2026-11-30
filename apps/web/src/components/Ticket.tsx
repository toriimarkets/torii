import { ProblemNote } from './ProblemNote.tsx'
import { DECLARATION } from '@desk/sdk/client'
import { useEffect, useId, useMemo, useState } from 'react'
import {
  leverage as showLeverage,
  percent,
  price,
  tidiedLevel,
  typedLevel,
  unitOf,
  usd,
  whole,
} from '../format.ts'
import { largestSize, noPriceLine } from '../largest.ts'
import { openingWhy } from '../now.ts'
import { STOCKS_OPEN_AT } from '../opens.ts'
import { orderFigures, usedUpWords } from '../ticket-math.ts'
import type { AccountView, SymbolView, Wire } from '../types.ts'

/** What the ticket hands over when its button is pressed. */
export interface TicketOrder {
  readonly isBuy: boolean
  readonly size: bigint
  readonly worstPrice: bigint
  readonly marginBps: bigint
  /** A take profit and a stop loss to set on the position once the order is filled. Null: none. */
  readonly levels: { readonly takeProfit: bigint | null; readonly stopLoss: bigint | null } | null
}

/** What the ticket shows on the band ruler before the order is sent: where its margin would be used up. */
export interface TicketPreview {
  readonly price: bigint
  readonly isLong: boolean
}

/**
 * What stands between the visitor and an order, in the order it is dealt with. `start`: the session, and before an
 * account's first position its declaration, which the session's key signs: one signature of the wallet's for both.
 * Null: nothing does.
 */
export type Step = 'connect' | 'collateral' | 'start' | null

/** A side and a size that the quote panel hands the ticket: a line of it was chosen. */
export interface TicketPick {
  readonly isBuy: boolean
  readonly size: bigint
  /** Counts the choices, so that choosing the same line again is a choice too. */
  readonly seq: number
}

const SLIPPAGES = [10, 30, 50, 100] as const

/**
 * The order ticket.
 *
 * A market order: one side, one size, one leverage, and one button. The leverage stops at what the margin rule
 * allows at this price, and says so. Under it the ticket states in figures what the order means before anything is
 * signed: its value, the margin it posts, the worst price it accepts, and the price at which that margin is used up.
 * A take profit and a stop loss can come with it: once the order is filled, the wallet signs a request to close for a
 * day, and the desk sends it when its price reaches either level.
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
  /** Whether the account still declares, at its start: the box must be ticked before the wallet signs. */
  readonly declares: boolean
  /** What the step's button does, and whether it is under way. */
  readonly onStep: () => void
  readonly busy: boolean
  /** What is under way, if more can be said of it than that something is. */
  readonly busyText?: string
  /** A line of the quote panel that was chosen. */
  readonly pick?: TicketPick | null
  /** While a stock is shut for the night: real minutes until it opens. Null: it is not. */
  readonly opensIn: number | null
  /** The phase of the simulated day, as the open API names it: a size with no price says when it has one. */
  readonly phase?: string
  /** Start here is open above: its button is the screen's one primary button, and the ticket's is drawn in outline. */
  readonly second?: boolean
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
  const [takeProfitText, setTakeProfitText] = useState('')
  const [stopLossText, setStopLossText] = useState('')
  /** Whether the visitor has ticked the declaration, before the account's first position. */
  const [declared, setDeclared] = useState(false)

  // Another symbol: its own smallest size.
  useEffect(() => {
    setSizeText(symbol.quoteSizes[0] ?? symbol.sizeStep)
  }, [symbol.id, symbol.quoteSizes, symbol.sizeStep])
  // A line of the quote panel: its side and its size.
  const { pick } = props
  useEffect(() => {
    if (!pick) return
    setIsBuy(pick.isBuy)
    setSizeText(pick.size.toString())
  }, [pick])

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

  const shown = isBuy ? props.ask : props.bid
  const figures = orderFigures({
    symbol,
    isBuy,
    size,
    leverageX100,
    slippageBps,
    shown,
    fxMark: props.fxMark,
    account,
  })
  const { maxX100, chosenX100, marginBps, worstPrice, notional, margin, carriedBps, usedUpAt } =
    figures
  useEffect(() => {
    onPreview(usedUpAt === null || size === null ? null : { price: usedUpAt, isLong: isBuy })
  }, [usedUpAt, size, isBuy, onPreview])

  // The levels: a take profit beyond the price on the position's side, a stop loss short of it, both in the band.
  const takeProfit = takeProfitText === '' ? null : typedLevel(takeProfitText, symbol.kind)
  const stopLoss = stopLossText === '' ? null : typedLevel(stopLossText, symbol.kind)
  const low = BigInt(symbol.band.low)
  const high = BigInt(symbol.band.high)
  const mark = symbol.mark === null ? null : BigInt(symbol.mark)
  const levelWhy = (() => {
    if (
      (takeProfitText !== '' && takeProfit === null) ||
      (stopLossText !== '' && stopLoss === null)
    ) {
      return 'A level is a price in yen, such as 3450.5.'
    }
    if (mark === null) return null
    if (takeProfit !== null && (isBuy ? takeProfit <= mark : takeProfit >= mark)) {
      return `A take profit of a ${isBuy ? 'buy' : 'sell'} is ${isBuy ? 'above' : 'below'} the price.`
    }
    if (stopLoss !== null && (isBuy ? stopLoss >= mark : stopLoss <= mark)) {
      return `A stop loss of a ${isBuy ? 'buy' : 'sell'} is ${isBuy ? 'below' : 'above'} the price.`
    }
    for (const level of [takeProfit, stopLoss]) {
      if (level !== null && (level <= low || level >= high)) {
        return `A level lies inside today's band, ${price(low, symbol.kind)} to ${price(high, symbol.kind)}.`
      }
    }
    return null
  })()

  const available = account ? BigInt(account.available) : null
  // What the desk has locked for an order in this symbol that it is hedging right now: the most margin a fill of it
  // can need. It shows for the second or two of the hedge, and until the lock is given back if no fill came.
  const setAside = account?.lockedForOrders.find((one) => one.symbolId === symbol.id)
  const short = margin !== null && available !== null && margin > available
  const closed = !symbol.opening.open
  // The largest size the desk quotes on this side right now: above it there is no price, and the ticket says why.
  const largest = largestSize(symbol, isBuy)
  const over = props.step === null && size !== null && largest !== null && size > largest
  const why =
    props.step === null
      ? size === null
        ? `A size is a multiple of ${whole(step)}.`
        : largest === null || size > largest
          ? noPriceLine(symbol, props.phase, isBuy ? 'buy' : 'sell')
          : shown === null
            ? 'The desk shows no price for this size.'
            : closed
              ? openingWhy(symbol)
              : short
                ? 'The margin is more than your free collateral.'
                : levelWhy
      : null
  const name = unitOf(symbol.kind, size !== 1n)
  const action =
    props.step === 'connect'
      ? 'Connect a wallet to trade'
      : props.step === 'collateral'
        ? 'Get 5,000 test collateral'
        : props.step === 'start'
          ? 'Sign once to start'
          : `${isBuy ? 'Buy' : 'Sell'} ${size === null ? '' : whole(size)} ${name}`
  // At night a stock takes no opening: the ticket says when it opens in place of its button.
  const shutForTheNight = props.step === null && props.opensIn !== null && closed
  const withLevels = takeProfit !== null || stopLoss !== null

  return (
    <form
      className="ticket"
      aria-label={`Order ticket for ${symbol.name}`}
      onSubmit={(event) => {
        event.preventDefault()
        if (props.step !== null) {
          if (props.step === 'start' && props.declares && !declared) return
          props.onStep()
          return
        }
        if (size === null || worstPrice === null || why !== null) return
        props.onOrder({
          isBuy,
          size,
          worstPrice,
          marginBps,
          levels: withLevels ? { takeProfit, stopLoss } : null,
        })
      }}
    >
      <div className="ticket-tabs" role="tablist" aria-label="Order type">
        <span role="tab" aria-selected="true" className="ticket-tab">
          Market
        </span>
      </div>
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
        {figures.byLeast && (
          <p className="hint">
            A position carries margin of at least{' '}
            <span className="num">{usd(BigInt(symbol.leastMargin))}</span>, whatever its size. This
            order posts <span className="num">{usd(figures.missing)}</span> to reach it:{' '}
            <span className="num">
              {showLeverage((10_000n * 100n) / (carriedBps > 0n ? carriedBps : 1n))}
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
          Max slippage
        </label>
        <select
          id={`${ids}-slippage`}
          value={slippageBps}
          onChange={(event) => {
            setSlippageBps(Number(event.target.value))
          }}
        >
          {SLIPPAGES.map((bps) => (
            <option key={bps} value={bps}>
              {percent(bps)}
            </option>
          ))}
        </select>
        <p className="hint">
          How far past the price shown your fill may be, if the price moves before the desk fills.
          Never further: past it, the order is not filled.
        </p>
      </div>

      <fieldset className="field levels-field">
        <legend className="label">Take profit and stop loss, optional</legend>
        <div className="levels-inputs">
          <label>
            <span className="hint">Take profit</span>
            <input
              className="num"
              inputMode="decimal"
              autoComplete="off"
              placeholder="—"
              value={takeProfitText}
              aria-invalid={takeProfitText !== '' && takeProfit === null}
              onChange={(event) => {
                setTakeProfitText(event.target.value.replace(/[^\d.,]/g, ''))
              }}
              onBlur={() => {
                setTakeProfitText(tidiedLevel(takeProfitText, symbol.kind))
              }}
            />
          </label>
          <label>
            <span className="hint">Stop loss</span>
            <input
              className="num"
              inputMode="decimal"
              autoComplete="off"
              placeholder="—"
              value={stopLossText}
              aria-invalid={stopLossText !== '' && stopLoss === null}
              onChange={(event) => {
                setStopLossText(event.target.value.replace(/[^\d.,]/g, ''))
              }}
              onBlur={() => {
                setStopLossText(tidiedLevel(stopLossText, symbol.kind))
              }}
            />
          </label>
        </div>
        <p className="hint">
          When the desk's price reaches either, the desk closes the whole position at its price at
          that moment, usually within a minute: not at the level itself. Once the order is filled,
          your wallet signs once for this, and it lasts 24 hours.
        </p>
      </fieldset>

      <dl className="figures">
        <div>
          <dt>{isBuy ? 'You buy at' : 'You sell at'}</dt>
          <dd className="num">{price(shown, symbol.kind)}</dd>
        </div>
        <div>
          <dt>Never filled past</dt>
          <dd className="num">{price(worstPrice, symbol.kind)}</dd>
        </div>
        <div>
          <dt>Value</dt>
          <dd className="num">{usd(notional)}</dd>
        </div>
        <div>
          <dt>Margin runs out at</dt>
          <dd className="num">{price(usedUpAt, symbol.kind)}</dd>
        </div>
        <div>
          <dt>Free collateral</dt>
          <dd className="num">{usd(available)}</dd>
        </div>
        {setAside !== undefined && (
          <div>
            <dt>Margin held for your order</dt>
            <dd className="num">{usd(BigInt(setAside.amount))}</dd>
          </div>
        )}
        <div className="total">
          <dt>Margin you post, {percent(carriedBps)}</dt>
          <dd className="num">{usd(margin)}</dd>
        </div>
      </dl>
      {props.step === null && usedUpAt !== null && size !== null && (
        <p className="hint">{usedUpWords(usedUpAt, symbol)}</p>
      )}

      {props.step === 'start' && props.declares && (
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
      {shutForTheNight ? (
        <p className="opens-at" role="status">
          Opens at {STOCKS_OPEN_AT}, in about <span className="num">{props.opensIn}</span> min
        </p>
      ) : (
        <button
          type="submit"
          className={props.second ? 'primary second' : 'primary'}
          disabled={
            props.busy ||
            (props.step === null && why !== null) ||
            (props.step === 'start' && props.declares && !declared)
          }
        >
          {props.busy ? (props.busyText ?? 'Working…') : action}
        </button>
      )}
      <p className="ticket-note" role="status">
        {props.problem !== null ? (
          <ProblemNote text={props.problem} />
        ) : (
          ((shutForTheNight ? 'A position in it can still be closed, under the price.' : why) ??
          (props.step === null
            ? withLevels
              ? 'One click, and then your wallet signs once for the levels.'
              : 'One click. Your session key signs, and you pay no gas.'
            : stepNote(props.step, props.declares)))
        )}
      </p>
      {over && (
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
  )
}

function stepNote(step: Exclude<Step, null>, declares: boolean): string {
  if (step === 'connect') return 'You sign. You never send a transaction and never pay gas.'
  if (step === 'start') {
    return declares
      ? 'Your wallet signs once, for a key that lives in this tab for an hour and may place orders of up to 250,000 each. The key then signs your declaration, which the desk keeps with your wallet address and the time.'
      : 'Your wallet signs for a key that lives in this tab for an hour and may place orders of up to 250,000 each.'
  }
  return 'The faucet gives an address 5,000 test collateral once. Your wallet signs a permit, and the desk deposits it for you, with no gas to pay.'
}
