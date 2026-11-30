import { useId, useRef, useState, type KeyboardEvent } from 'react'
import { percent, price, usd, whole, type Kind } from '../format.ts'
import { historyWhat } from '../history-words.ts'
import { signed, upOrDown } from '../signs.ts'
import { simText, wallClock } from '../time.ts'
import type { AccountView, ConfigView, PositionView, SymbolView, Wire } from '../types.ts'
import { BudgetCut } from './BudgetCut.tsx'
import { Levels } from './Levels.tsx'
import { Tx } from './Onchain.tsx'
import { TopUp } from './TopUp.tsx'

type Tab = 'positions' | 'orders' | 'history'
const TABS: readonly (readonly [Tab, string])[] = [
  ['positions', 'Positions'],
  ['orders', 'Orders'],
  ['history', 'History'],
]

/** How many lines of the history the tab shows: the newest. */
const HISTORY_LINES = 50

const abs = (value: bigint): bigint => (value < 0n ? -value : value)

/** An order on its way: sent, and not yet answered. */
export interface InFlight {
  readonly symbolId: number
  readonly isBuy: boolean
  readonly size: bigint
}

/**
 * Under the chart, the account's trading in three tabs: its open positions, with what manages each (a take profit and
 * a stop loss, margin to add, and a close); what stands to be done for it (an order being filled, a take profit and
 * stop loss, a request to close); and what was done.
 */
export function TradePanels(props: {
  readonly config: ConfigView
  readonly symbols: readonly Wire<SymbolView>[]
  readonly account: Wire<AccountView> | undefined
  readonly connected: boolean
  /** The symbol on the page: its position is marked, and choosing another position's symbol shows that one. */
  readonly chosen: number
  readonly onChoose: (symbolId: number) => void
  readonly nowMs: number
  readonly busy: boolean
  /** Whether a position can be closed from here: the tab holds a session key. */
  readonly canClose: boolean
  readonly inFlight: InFlight | null
  readonly onClose: (position: Wire<PositionView>) => void
  readonly onSetLevels: (
    symbolId: number,
    levels: { readonly takeProfit: bigint | null; readonly stopLoss: bigint | null },
  ) => void
  readonly onTakeBackLevels: (symbolId: number, nonce: bigint) => void
}) {
  const { account, symbols } = props
  const ids = useId()
  const [tab, setTab] = useState<Tab>('positions')
  /** The position whose take profit and stop loss are open for a change. */
  const [editing, setEditing] = useState<number | null>(null)
  const tabs = useRef<(HTMLButtonElement | null)[]>([])
  const positions = account?.positions ?? []
  const symbolOf = (id: number): Wire<SymbolView> | undefined =>
    symbols.find((one) => one.id === id)
  const nameOf = (id: number): string => symbolOf(id)?.name ?? `Symbol ${String(id)}`
  const kindOf = (id: number): Kind => symbolOf(id)?.kind ?? 'stock'

  const orders = ordersOf(account, props.inFlight)
  const counts: Record<Tab, number | null> = {
    positions: account ? positions.length : null,
    orders: account ? orders.length : null,
    history: null,
  }

  // The tabs are walked with the arrow keys, as a row of tabs is.
  const onKey = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (step === 0) return
    event.preventDefault()
    const next = (index + step + TABS.length) % TABS.length
    const entry = TABS[next]
    if (!entry) return
    setTab(entry[0])
    tabs.current[next]?.focus()
  }

  const editedPosition = positions.find((one) => one.symbolId === editing)
  const editedSymbol = editing === null ? undefined : symbolOf(editing)

  return (
    <div className="panels">
      <div className="panel-tabs" role="tablist" aria-label="Your trading">
        {TABS.map(([id, name], index) => {
          const count = counts[id]
          return (
            <button
              key={id}
              ref={(element) => {
                tabs.current[index] = element
              }}
              type="button"
              role="tab"
              id={`${ids}-tab-${id}`}
              aria-selected={tab === id}
              aria-controls={`${ids}-panel`}
              tabIndex={tab === id ? 0 : -1}
              onClick={() => {
                setTab(id)
              }}
              onKeyDown={(event) => {
                onKey(event, index)
              }}
            >
              {name}
              {count !== null && count > 0 && <span className="panel-count num">{count}</span>}
            </button>
          )
        })}
      </div>
      <div
        className="panel-body"
        role="tabpanel"
        id={`${ids}-panel`}
        aria-labelledby={`${ids}-tab-${tab}`}
      >
        {!props.connected ? (
          <p className="panel-empty">
            {tab === 'positions'
              ? 'Connect a wallet to see your positions.'
              : tab === 'orders'
                ? 'Connect a wallet to see your orders.'
                : 'Connect a wallet to see your trades.'}
          </p>
        ) : !account ? (
          <p className="panel-empty" role="status">
            Loading…
          </p>
        ) : tab === 'positions' ? (
          positions.length === 0 ? (
            <p className="panel-empty">No open positions.</p>
          ) : (
            <>
              <table className="grid-table">
                <thead>
                  <tr>
                    <th scope="col">Symbol</th>
                    <th scope="col">Side</th>
                    <th scope="col" className="r">
                      Size
                    </th>
                    <th scope="col" className="r">
                      Entry
                    </th>
                    <th scope="col" className="r">
                      Mark
                    </th>
                    <th scope="col" className="r">
                      Margin runs out at
                    </th>
                    <th scope="col" className="r">
                      Margin
                    </th>
                    <th scope="col" className="r">
                      P&amp;L
                    </th>
                    <th scope="col" className="r">
                      TP / SL
                    </th>
                    <th scope="col">
                      <span className="visually-hidden">Manage</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {positions.map((position) => {
                    const id = position.symbolId
                    const kind = kindOf(id)
                    const size = BigInt(position.size)
                    const margin = BigInt(position.margin)
                    const pnl = position.unrealised === null ? null : BigInt(position.unrealised)
                    const levels = position.levels
                    return (
                      <tr key={id} aria-current={id === props.chosen ? 'true' : undefined}>
                        <td data-label="Symbol">
                          <button
                            type="button"
                            className="cell-link"
                            onClick={() => {
                              props.onChoose(id)
                            }}
                          >
                            {nameOf(id)}
                          </button>
                        </td>
                        <td data-label="Side" className={size > 0n ? 'up' : 'down'}>
                          {size > 0n ? 'Long' : 'Short'}
                        </td>
                        <td data-label="Size" className="r num">
                          {whole(abs(size))}
                        </td>
                        <td data-label="Entry" className="r num">
                          {price(position.entryPrice, kind)}
                        </td>
                        <td data-label="Mark" className="r num">
                          {price(position.mark, kind)}
                        </td>
                        <td data-label="Margin runs out at" className="r num">
                          {price(position.bankruptcyPrice, kind)}
                        </td>
                        <td data-label="Margin" className="r num">
                          {usd(margin)}
                        </td>
                        <td
                          data-label="P&L"
                          className={`r num ${pnl === null ? '' : upOrDown(pnl)}`}
                        >
                          {pnl === null
                            ? '—'
                            : `${signed(pnl, (value) => usd(value))}${
                                margin > 0n
                                  ? ` (${signed((pnl * 10_000n) / margin, (bps) => percent(bps))})`
                                  : ''
                              }`}
                        </td>
                        <td data-label="TP / SL" className="r num">
                          {levels === null
                            ? '—'
                            : `${levels.takeProfit === null ? '—' : price(levels.takeProfit, kind)} / ${
                                levels.stopLoss === null ? '—' : price(levels.stopLoss, kind)
                              }`}
                        </td>
                        <td className="cell-actions">
                          <button
                            type="button"
                            className="quiet small"
                            aria-expanded={editing === id}
                            onClick={() => {
                              setEditing((was) => (was === id ? null : id))
                            }}
                          >
                            TP / SL
                          </button>
                          <button
                            type="button"
                            className="quiet small"
                            disabled={props.busy || !props.canClose}
                            onClick={() => {
                              props.onClose(position)
                            }}
                          >
                            Close
                          </button>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
              {editedPosition && editedSymbol && (
                <Levels
                  key={`${String(editedSymbol.id)}:${editedPosition.levels?.nonce ?? 'none'}`}
                  symbol={editedSymbol}
                  position={editedPosition}
                  nowMs={props.nowMs}
                  busy={props.busy}
                  onSet={(levels) => {
                    props.onSetLevels(editedSymbol.id, levels)
                  }}
                  onTakeBack={(nonce) => {
                    props.onTakeBackLevels(editedSymbol.id, nonce)
                  }}
                />
              )}
              {positions.map((position) => (
                <TopUp
                  key={`top-up-${String(position.symbolId)}`}
                  config={props.config}
                  position={position}
                  kind={kindOf(position.symbolId)}
                  name={nameOf(position.symbolId)}
                  available={BigInt(account.available)}
                />
              ))}
              {positions.map((position) => (
                <BudgetCut
                  key={`budget-${String(position.symbolId)}`}
                  config={props.config}
                  position={position}
                  kind={kindOf(position.symbolId)}
                  name={nameOf(position.symbolId)}
                  available={BigInt(account.available)}
                  nowMs={props.nowMs}
                />
              ))}
            </>
          )
        ) : tab === 'orders' ? (
          orders.length === 0 ? (
            <p className="panel-empty">No open orders.</p>
          ) : (
            <table className="grid-table">
              <thead>
                <tr>
                  <th scope="col">Symbol</th>
                  <th scope="col">Order</th>
                  <th scope="col">Detail</th>
                  <th scope="col">Status</th>
                  <th scope="col">
                    <span className="visually-hidden">Manage</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {orders.map((order) => {
                  const kind = kindOf(order.symbolId)
                  return (
                    <tr key={order.key}>
                      <td data-label="Symbol">{nameOf(order.symbolId)}</td>
                      <td data-label="Order">{order.what}</td>
                      <td data-label="Detail" className="num">
                        {order.detail(kind)}
                      </td>
                      <td data-label="Status">{order.status(props.config)}</td>
                      <td className="cell-actions">
                        {order.nonce !== null && (
                          <button
                            type="button"
                            className="quiet small"
                            disabled={props.busy}
                            onClick={() => {
                              if (order.nonce !== null) {
                                props.onTakeBackLevels(order.symbolId, order.nonce)
                              }
                            }}
                          >
                            Cancel
                          </button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )
        ) : account.history.length === 0 ? (
          <p className="panel-empty">No trades yet.</p>
        ) : (
          <table className="grid-table">
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Symbol</th>
                <th scope="col">What</th>
                <th scope="col" className="r">
                  Size
                </th>
                <th scope="col" className="r">
                  Price
                </th>
                <th scope="col" className="r">
                  Amount
                </th>
                <th scope="col">Settlement</th>
              </tr>
            </thead>
            <tbody>
              {account.history.slice(0, HISTORY_LINES).map((entry, index) => {
                const kind = kindOf(entry.symbolId)
                const fill = entry.kind === 'fill'
                return (
                  <tr key={`${String(entry.timeMs)}-${String(index)}`}>
                    <td data-label="Time" className="num">
                      {simText(props.config, entry.timeMs)}
                    </td>
                    <td data-label="Symbol">{nameOf(entry.symbolId)}</td>
                    <td data-label="What" className={fill ? (entry.isBuy ? 'up' : 'down') : ''}>
                      {historyWhat(entry)}
                    </td>
                    <td data-label="Size" className="r num">
                      {entry.kind === 'interest' ? '' : whole(entry.size)}
                    </td>
                    <td data-label="Price" className="r num">
                      {entry.kind === 'interest' ? '' : price(entry.price, kind)}
                    </td>
                    <td data-label="Amount" className="r num">
                      {usd(entry.amount)}
                    </td>
                    <td data-label="Settlement">
                      <Tx chainId={props.config.chainId} hash={entry.txHash} />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}

/** A line of the Orders tab. */
interface OrderLine {
  readonly key: string
  readonly symbolId: number
  readonly what: string
  readonly detail: (kind: Kind) => string
  readonly status: (config: ConfigView) => string
  /** What cancels it: the nonce of a take profit and stop loss. Null: it cannot be cancelled here. */
  readonly nonce: bigint | null
}

/**
 * What stands to be done for an account: an order on its way, margin held for an order while it is filled, a take
 * profit and stop loss that wait for their price, and a request to close that waits for the desk.
 */
function ordersOf(account: Wire<AccountView> | undefined, inFlight: InFlight | null): OrderLine[] {
  if (!account) return []
  const lines: OrderLine[] = []
  const held = new Set(account.lockedForOrders.map((one) => one.symbolId))
  if (inFlight && !held.has(inFlight.symbolId)) {
    lines.push({
      key: 'on-its-way',
      symbolId: inFlight.symbolId,
      what: `Market ${inFlight.isBuy ? 'buy' : 'sell'}`,
      detail: () => whole(inFlight.size),
      status: () => 'Filling…',
      nonce: null,
    })
  }
  for (const one of account.lockedForOrders) {
    lines.push({
      key: `held-${String(one.symbolId)}`,
      symbolId: one.symbolId,
      what: 'Market order',
      detail: () => `Margin held ${usd(BigInt(one.amount))}`,
      status: () => 'Filling…',
      nonce: null,
    })
  }
  for (const position of account.positions) {
    const levels = position.levels
    if (levels !== null) {
      lines.push({
        key: `levels-${String(position.symbolId)}`,
        symbolId: position.symbolId,
        what: 'Take profit / stop loss',
        detail: (kind) =>
          `TP ${levels.takeProfit === null ? '—' : price(levels.takeProfit, kind)} · SL ${
            levels.stopLoss === null ? '—' : price(levels.stopLoss, kind)
          }`,
        status: () => `Waiting, until ${wallClock(levels.expiresAtMs)}`,
        nonce: BigInt(levels.nonce),
      })
    }
    const asked = position.closeRequest
    if (asked !== null) {
      lines.push({
        key: `close-${String(position.symbolId)}`,
        symbolId: position.symbolId,
        what: 'Close request',
        detail: () => whole(abs(BigInt(position.size))),
        status: (config) => `Asked ${simText(config, asked.atMs)}`,
        nonce: null,
      })
    }
  }
  return lines
}
