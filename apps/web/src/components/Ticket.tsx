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
import { offerOf, onceLine, startNote, stepAction, type Step } from '../first-steps.ts'
import { spreadText } from '../spread.ts'
import { orderFigures, usedUpWords } from '../ticket-math.ts'
import type { AccountView, SymbolView, Wire } from '../types.ts'
import { InfoTip } from './InfoTip.tsx'

/** What the ticket hands over when its button is pressed. */
export interface TicketOrder {
  readonly isBuy: boolean
  readonly size: bigint
  readonly worstPrice: bigint
  readonly marginBps: bigint
  /** A take profit and a stop loss to set on the position once the order is filled. Null: none. */
  readonly levels: { readonly takeProfit: bigint | null; readonly stopLoss: bigint | null } | null
}

/** What the ticket shows before the order is sent: where its margin would be used up. */
export interface TicketPreview {
  readonly price: bigint
  readonly isLong: boolean
}

export type { Step } from '../first-steps.ts'

/** A side, and a size if one is named, that the page hands the ticket: the phone's Buy or Sell was tapped. */
export interface TicketPick {
  readonly isBuy: boolean
  readonly size?: bigint
  /** Counts the choices, so that choosing the same side again is a choice too. */
  readonly seq: number
}

const SLIPPAGES = [10, 30, 50, 100] as const

/**
 * The order ticket, as an exchange's: the two prices to sell and to buy at, with the spread between them, which choose
 * the side; the size; the leverage; a take profit and a stop loss, folded away until asked for; the margin, the fee and
 * where the margin runs out; and one button. A market order: it fills at the price of its moment, never worse than the
 * slippage allows.
 */
export function Ticket(props: {
  readonly symbol: Wire<SymbolView>
  /** The desk's prices for the size on the ticket. Null: none shown. */
  readonly bid: bigint | null
  readonly ask: bigint | null
  /** The two prices the ticket shows to choose a side by: those of the size on it, or of the smallest it quotes. */
  readonly shownBid: bigint | null
  readonly shownAsk: bigint | null
  /** Why the spread is wider than usual right now, in a line. Null: it is not. */
  readonly wider: string | null
  /** USD/JPY, to say amounts in collateral. */
  readonly fxMark: bigint | null
  readonly account: Wire<AccountView> | undefined
  /** The next thing that stands between the visitor and an order, which the button says and does. */
  readonly step: Step
  /** The network the desk's contracts are on, which a wallet elsewhere is asked to switch to. */
  readonly deskChainId: number
  /** What the faucet gives an address once, as the button's line says it: "5,000". */
  readonly faucetAmount: string
  /** Whether the account still declares, at its start: the box must be ticked before the wallet signs. */
  readonly declares: boolean
  /** What the step's button does, and whether it is under way. */
  readonly onStep: () => void
  readonly busy: boolean
  /** What is under way, if more can be said of it than that something is. */
  readonly busyText?: string
  /** A side that the page chose for the ticket. */
  readonly pick?: TicketPick | null
  /** While a stock is shut for the night: real minutes until it opens. Null: it is not. */
  readonly opensIn: number | null
  /** The phase of the simulated day, as the open API names it: a size with no price says when it has one. */
  readonly phase?: string
  /** Is handed the ticket's button, or what stands in its place at night: the page watches whether it is on screen. */
  readonly actionRef?: (element: HTMLElement | null) => void
  readonly onSize: (size: bigint | null) => void
  /** Is told where the order's margin would run out, for whatever shows it beside the ticket. */
  readonly onPreview?: (preview: TicketPreview | null) => void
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
  const [levelsOpen, setLevelsOpen] = useState(false)
  const [takeProfitText, setTakeProfitText] = useState('')
  const [stopLossText, setStopLossText] = useState('')
  /** Whether the visitor has ticked the declaration, before the account's first position. */
  const [declared, setDeclared] = useState(false)

  // Another symbol: its own smallest size.
  useEffect(() => {
    setSizeText(symbol.quoteSizes[0] ?? symbol.sizeStep)
  }, [symbol.id, symbol.quoteSizes, symbol.sizeStep])
  // A side the page chose, and its size if it named one.
  const { pick } = props
  useEffect(() => {
    if (!pick) return
    setIsBuy(pick.isBuy)
    if (pick.size !== undefined) setSizeText(pick.size.toString())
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
  const { maxX100, chosenX100, marginBps, worstPrice, margin, carriedBps, usedUpAt } = figures
  useEffect(() => {
    onPreview?.(usedUpAt === null || size === null ? null : { price: usedUpAt, isLong: isBuy })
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
  // The collateral: the faucet's grant, or a deposit of what the wallet holds. An address that has had the grant and
  // whose wallet holds none has nothing to get here: the button says "Insufficient balance" over the faucet's line,
  // and cannot be pressed.
  const offer = offerOf(account)
  const nothingToGet = props.step === 'collateral' && account !== undefined && offer === null
  const action =
    props.step === null
      ? `${isBuy ? 'Buy' : 'Sell'} ${size === null ? '' : whole(size)} ${name}`
      : nothingToGet
        ? 'Insufficient balance'
        : stepAction(props.step, props.deskChainId, offer ?? 'get')
  // At night a stock takes no opening: the ticket says when it opens in place of its button.
  const shutForTheNight = props.step === null && props.opensIn !== null && closed
  const withLevels = takeProfit !== null || stopLoss !== null
  const note =
    props.problem !== null
      ? null
      : shutForTheNight
        ? 'A position in it can still be closed.'
        : nothingToGet
          ? onceLine(props.faucetAmount)
          : (why ?? (props.step === 'start' ? startNote(props.declares) : null))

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
      <fieldset className="t-sides">
        <legend className="visually-hidden">Side</legend>
        <label className="t-side t-sell">
          <input
            type="radio"
            name={`${ids}-side`}
            checked={!isBuy}
            onChange={() => {
              setIsBuy(false)
            }}
          />
          <span className="t-side-name">Sell</span>
          <span className="t-side-price num">{price(props.shownBid, symbol.kind)}</span>
        </label>
        <p className="t-spread">
          <span className="t-spread-label">Spread</span>
          <span className="t-spread-figures num">
            {spreadText(props.shownBid, props.shownAsk, symbol.kind)}
          </span>
          {props.wider !== null && (
            <InfoTip label="Why the spread is wider now">{props.wider}</InfoTip>
          )}
        </p>
        <label className="t-side t-buy">
          <input
            type="radio"
            name={`${ids}-side`}
            checked={isBuy}
            onChange={() => {
              setIsBuy(true)
            }}
          />
          <span className="t-side-name">Buy</span>
          <span className="t-side-price num">{price(props.shownAsk, symbol.kind)}</span>
        </label>
      </fieldset>

      <div className="t-field">
        <div className="t-row">
          <label htmlFor={`${ids}-size`}>Size</label>
          <span className="t-faint">{unitOf(symbol.kind, true)}</span>
        </div>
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

      <div className="t-field">
        <div className="t-row">
          <label htmlFor={`${ids}-leverage`}>Leverage</label>
          <output htmlFor={`${ids}-leverage`} className="t-value num">
            {showLeverage(BigInt(chosenX100))}
          </output>
        </div>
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
        <div className="t-row t-faint">
          <span>1.00×</span>
          {maxX100 === null ? (
            <span>No price, so no leverage</span>
          ) : (
            <button
              type="button"
              className="t-max num"
              onClick={() => {
                setLeverageX100(maxX100)
              }}
            >
              Max {showLeverage(BigInt(maxX100))}
            </button>
          )}
        </div>
        {figures.byLeast && (
          <p className="t-hint">
            A position carries at least{' '}
            <span className="num">{usd(BigInt(symbol.leastMargin))}</span> of margin: this order
            posts <span className="num">{usd(figures.missing)}</span> more, so{' '}
            <span className="num">
              {showLeverage((10_000n * 100n) / (carriedBps > 0n ? carriedBps : 1n))}
            </span>
            .
          </p>
        )}
      </div>

      <div className="t-row t-slippage">
        <label htmlFor={`${ids}-slippage`}>Max slippage</label>
        <span className="t-slippage-end">
          <span className="t-faint num">
            {worstPrice === null ? '' : `${isBuy ? '≤' : '≥'} ${price(worstPrice, symbol.kind)}`}
          </span>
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
        </span>
      </div>

      <div className="t-fold">
        <button
          type="button"
          className="t-fold-head"
          aria-expanded={levelsOpen}
          aria-controls={`${ids}-levels`}
          onClick={() => {
            setLevelsOpen((was) => !was)
          }}
        >
          <span>Take profit / Stop loss</span>
          <span className="t-faint num">
            {withLevels
              ? `${takeProfit === null ? '—' : price(takeProfit, symbol.kind)} / ${
                  stopLoss === null ? '—' : price(stopLoss, symbol.kind)
                }`
              : 'Off'}
          </span>
        </button>
        {levelsOpen && (
          <div className="t-fold-body" id={`${ids}-levels`}>
            <div className="levels-inputs">
              <label>
                <span className="t-faint">Take profit</span>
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
                <span className="t-faint">Stop loss</span>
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
            <p className="t-hint">
              At either level the desk closes the whole position at its price then, usually within a
              minute. Your wallet signs once after the fill; the levels last 24 hours.
            </p>
          </div>
        )}
      </div>

      <dl className="t-summary">
        <div>
          <dt>Margin</dt>
          <dd className="num">{usd(margin)}</dd>
        </div>
        <div>
          <dt>
            Fee <InfoTip label="About the fee">No fee: the price includes the spread.</InfoTip>
          </dt>
          <dd className="num">{usd(0n)}</dd>
        </div>
        <div>
          <dt>
            Margin runs out at{' '}
            {usedUpAt !== null && (
              <InfoTip label="About this price">{usedUpWords(usedUpAt, symbol)}</InfoTip>
            )}
          </dt>
          <dd className="num">{price(usedUpAt, symbol.kind)}</dd>
        </div>
      </dl>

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
        <p className="opens-at" role="status" ref={props.actionRef}>
          Opens at {STOCKS_OPEN_AT}, in about <span className="num">{props.opensIn}</span> min
        </p>
      ) : (
        <button
          type="submit"
          ref={props.actionRef}
          className={`t-submit${props.step === null ? (isBuy ? ' buy' : ' sell') : ''}`}
          disabled={
            props.busy ||
            nothingToGet ||
            props.step === 'loading' ||
            (props.step === null && why !== null) ||
            (props.step === 'start' && props.declares && !declared)
          }
        >
          {props.busy ? (props.busyText ?? 'Working…') : action}
        </button>
      )}
      {/* Always there, so that what it comes to say is read out: empty, it takes no room. */}
      <p className="ticket-note" role="status">
        {props.problem !== null ? <ProblemNote text={props.problem} /> : note}
      </p>
      {over && (
        <button
          type="button"
          className="quiet small set-largest"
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
