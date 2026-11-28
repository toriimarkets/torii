import type { SymbolView, Wire } from './types.ts'

/**
 * What a client can do in a symbol at this moment.
 *
 * The limits contract holds a state for each symbol, and the session of the simulated day
 * narrows it: a stock that is open onchain can only be closed at night, and nothing trades
 * in the minute after the close. A label that said "Open" at night would be true of the
 * contract and wrong for the visitor, so every page says this instead.
 */
export interface Now {
  /** `open`: open and close. `close`: close only. `none`: nothing right now. `frozen`: locked at its limit. */
  readonly can: 'open' | 'close' | 'none' | 'frozen'
  /** The label, in a word or two. */
  readonly label: string
  /** Why it is not more, in a sentence. Null when everything can be done. */
  readonly why: string | null
}

export function nowOf(symbol: Wire<Pick<SymbolView, 'state' | 'opening' | 'closing'>>): Now {
  if (symbol.opening.open) return { can: 'open', label: 'Open', why: null }
  if (symbol.state === 'frozen') {
    return { can: 'frozen', label: 'Frozen', why: symbol.opening.why }
  }
  if (symbol.closing.open) return { can: 'close', label: 'Close only', why: symbol.opening.why }
  return { can: 'none', label: 'No trading now', why: symbol.closing.why }
}
