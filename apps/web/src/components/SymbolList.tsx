import { price } from '../format.ts'
import { nowOf } from '../now.ts'
import type { SymbolView, Wire } from '../types.ts'

const GROUPS = [
  ['fx', 'Currency pair'],
  ['index', 'Index'],
  ['stock', 'Stocks'],
] as const

/**
 * The twelve symbols, as rows of a ledger: the code, the name, the price, and what the
 * symbol is open for. The row that is chosen carries a rule on its left. Rows are buttons,
 * so the list is walked with Tab and chosen with Enter.
 *
 * While some symbols take no opening, as stocks at night, those that do come first, under
 * "Open now", and the rest follow under one heading of their own, by kind: under their kind's
 * heading they would read as the whole of that kind. Each row says what its symbol takes.
 */
export function SymbolList(props: {
  readonly symbols: readonly Wire<SymbolView>[]
  readonly chosen: number
  readonly onChoose: (id: number) => void
}) {
  const open = props.symbols.filter((symbol) => symbol.opening.open)
  const split = open.length > 0 && open.length < props.symbols.length
  const sections = split
    ? [
        { key: 'open', title: 'Open now', rows: open },
        {
          key: 'shut',
          title: 'No new positions now',
          rows: GROUPS.flatMap(([kind]) =>
            props.symbols.filter((symbol) => symbol.kind === kind && !symbol.opening.open),
          ),
        },
      ]
    : GROUPS.map(([kind, title]) => ({
        key: kind,
        title,
        rows: props.symbols.filter((symbol) => symbol.kind === kind),
      }))
  return (
    <nav className="symbols" aria-label="Symbols">
      {sections.map(({ key, title, rows }) => {
        if (rows.length === 0) return null
        return (
          <section key={key}>
            <h2 className="label">{title}</h2>
            <ul>
              {rows.map((symbol) => {
                const now = nowOf(symbol)
                // Under "No new positions now" a row says only what is less than closing: the heading says the rest.
                const state =
                  now.can === 'open'
                    ? symbol.stress >= 2
                      ? 'Near limit'
                      : ''
                    : split && now.can === 'close'
                      ? ''
                      : now.label
                return (
                  <li key={symbol.id}>
                    <button
                      type="button"
                      className="symbol-row"
                      aria-pressed={symbol.id === props.chosen}
                      onClick={() => {
                        props.onChoose(symbol.id)
                      }}
                    >
                      <span className="symbol-code num">{symbol.code}</span>
                      <span className="symbol-name">{symbol.name}</span>
                      <span className="symbol-price num">{price(symbol.mark, symbol.kind)}</span>
                      <span className={`symbol-state state-can-${now.can}`}>{state}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </section>
        )
      })}
    </nav>
  )
}
