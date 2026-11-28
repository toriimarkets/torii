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
 */
export function SymbolList(props: {
  readonly symbols: readonly Wire<SymbolView>[]
  readonly chosen: number
  readonly onChoose: (id: number) => void
}) {
  return (
    <nav className="symbols" aria-label="Symbols">
      {GROUPS.map(([kind, title]) => {
        const rows = props.symbols.filter((symbol) => symbol.kind === kind)
        if (rows.length === 0) return null
        return (
          <section key={kind}>
            <h2 className="label">{title}</h2>
            <ul>
              {rows.map((symbol) => {
                const now = nowOf(symbol)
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
                      <span className={`symbol-state state-can-${now.can}`}>
                        {now.can === 'open'
                          ? symbol.stress >= 2
                            ? 'Near limit'
                            : symbol.stress === 1
                              ? 'Alert'
                              : ''
                          : now.label}
                      </span>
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
