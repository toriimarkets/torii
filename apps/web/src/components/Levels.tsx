import { useEffect, useId, useState } from 'react'
import { levelPrice, price, tidiedLevel, typedLevel, type Kind } from '../format.ts'
import { until } from '../time.ts'
import type { PositionView, SymbolView, Wire } from '../types.ts'

/** A level as its field shows it: as every price is written, "3,392.0", and empty where there is none. */
function asTyped(value: string | null, kind: Kind): string {
  return value === null ? '' : levelPrice(value, kind)
}

/** How long before its request runs out a pair of levels is offered for renewal first: two hours. */
const RENEW_FROM_MS = 2 * 3_600_000

/**
 * A position's take profit and stop loss. They hold a request to close the position that the wallet signs once and
 * that lasts 24 hours: the panel says until when, and offers to renew it. When the desk's price reaches either level,
 * the desk closes the whole position at its price at that moment, usually within a minute, not at the level itself:
 * the panel says that in so many words.
 */
export function Levels(props: {
  readonly symbol: Wire<SymbolView>
  readonly position: Wire<PositionView>
  readonly nowMs: number
  readonly busy: boolean
  /** Sets the levels: the wallet signs. */
  readonly onSet: (levels: {
    readonly takeProfit: bigint | null
    readonly stopLoss: bigint | null
  }) => void
  /** Takes them back, naming the request they hold. */
  readonly onTakeBack: (nonce: bigint) => void
}) {
  const { symbol, position } = props
  const ids = useId()
  const held = position.levels
  const [editing, setEditing] = useState(held === null)
  const [takeProfitText, setTakeProfitText] = useState(
    asTyped(held?.takeProfit ?? null, symbol.kind),
  )
  const [stopLossText, setStopLossText] = useState(asTyped(held?.stopLoss ?? null, symbol.kind))
  useEffect(() => {
    if (held === null) setEditing(true)
  }, [held])

  const isLong = BigInt(position.size) > 0n
  const takeProfit = takeProfitText === '' ? null : typedLevel(takeProfitText, symbol.kind)
  const stopLoss = stopLossText === '' ? null : typedLevel(stopLossText, symbol.kind)
  const mark = symbol.mark === null ? null : BigInt(symbol.mark)
  const low = BigInt(symbol.band.low)
  const high = BigInt(symbol.band.high)
  const why = (() => {
    if (
      (takeProfitText !== '' && takeProfit === null) ||
      (stopLossText !== '' && stopLoss === null)
    ) {
      return 'A level is a price in yen, such as 3450.5.'
    }
    if (takeProfit === null && stopLoss === null) return 'Set a take profit, a stop loss or both.'
    if (mark === null) return 'The desk shows no price right now.'
    if (takeProfit !== null && (isLong ? takeProfit <= mark : takeProfit >= mark)) {
      return `The take profit of a ${isLong ? 'long' : 'short'} position is ${isLong ? 'above' : 'below'} the price.`
    }
    if (stopLoss !== null && (isLong ? stopLoss >= mark : stopLoss <= mark)) {
      return `The stop loss of a ${isLong ? 'long' : 'short'} position is ${isLong ? 'below' : 'above'} the price.`
    }
    for (const level of [takeProfit, stopLoss]) {
      if (level !== null && (level <= low || level >= high)) {
        return `A level lies inside today's band, ${price(low, symbol.kind)} to ${price(high, symbol.kind)}.`
      }
    }
    return null
  })()

  const expiresAtMs = held?.expiresAtMs ?? null
  const renewSoon = expiresAtMs !== null && expiresAtMs - props.nowMs < RENEW_FROM_MS

  return (
    <section className="levels" aria-label="Take profit and stop loss">
      <h3 className="label">Take profit and stop loss</h3>
      {held !== null && !editing && (
        <>
          <dl className="levels-held">
            <div>
              <dt>Take profit</dt>
              <dd className="num">{levelPrice(held.takeProfit, symbol.kind)}</dd>
            </div>
            <div>
              <dt>Stop loss</dt>
              <dd className="num">{levelPrice(held.stopLoss, symbol.kind)}</dd>
            </div>
            <div>
              <dt>Runs out</dt>
              <dd className={renewSoon ? 'num levels-soon' : 'num'}>
                {expiresAtMs === null ? '—' : until(expiresAtMs, props.nowMs)}
              </dd>
            </div>
          </dl>
          <div className="levels-actions">
            <button
              type="button"
              className="quiet"
              disabled={props.busy}
              onClick={() => {
                props.onSet({
                  takeProfit: held.takeProfit === null ? null : BigInt(held.takeProfit),
                  stopLoss: held.stopLoss === null ? null : BigInt(held.stopLoss),
                })
              }}
            >
              Renew for 24 hours
            </button>
            <button
              type="button"
              className="quiet"
              disabled={props.busy}
              onClick={() => {
                setEditing(true)
              }}
            >
              Change
            </button>
            <button
              type="button"
              className="link"
              disabled={props.busy}
              onClick={() => {
                props.onTakeBack(BigInt(held.nonce))
              }}
            >
              Take back
            </button>
          </div>
        </>
      )}
      {editing && (
        <form
          className="levels-form"
          onSubmit={(event) => {
            event.preventDefault()
            if (why !== null) return
            props.onSet({ takeProfit, stopLoss })
            setEditing(false)
          }}
        >
          <div className="levels-inputs">
            <label htmlFor={`${ids}-tp`}>
              <span className="hint">Take profit</span>
              <input
                id={`${ids}-tp`}
                className="num"
                inputMode="decimal"
                autoComplete="off"
                placeholder="—"
                value={takeProfitText}
                onChange={(event) => {
                  setTakeProfitText(event.target.value.replace(/[^\d.,]/g, ''))
                }}
                onBlur={() => {
                  setTakeProfitText(tidiedLevel(takeProfitText, symbol.kind))
                }}
              />
            </label>
            <label htmlFor={`${ids}-sl`}>
              <span className="hint">Stop loss</span>
              <input
                id={`${ids}-sl`}
                className="num"
                inputMode="decimal"
                autoComplete="off"
                placeholder="—"
                value={stopLossText}
                onChange={(event) => {
                  setStopLossText(event.target.value.replace(/[^\d.,]/g, ''))
                }}
                onBlur={() => {
                  setStopLossText(tidiedLevel(stopLossText, symbol.kind))
                }}
              />
            </label>
          </div>
          <div className="levels-actions">
            <button type="submit" className="quiet" disabled={props.busy || why !== null}>
              Set: your wallet signs once, for 24 hours
            </button>
            {held !== null && (
              <button
                type="button"
                className="link"
                onClick={() => {
                  setEditing(false)
                }}
              >
                Keep as they are
              </button>
            )}
          </div>
          {why !== null && <p className="hint">{why}</p>}
        </form>
      )}
      <p className="hint">
        When the desk's price reaches either level, the desk closes your whole position at its price
        at that moment, usually within a minute: not at the level itself.
      </p>
    </section>
  )
}
