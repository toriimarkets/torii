import { CLOSE_ONLY_NOW, NOTHING_NOW, plainOr } from './plain.ts'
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
  /** Why it is not more, in a plain sentence. Null when everything can be done. */
  readonly why: string | null
}

export function nowOf(symbol: Wire<Pick<SymbolView, 'state' | 'opening' | 'closing'>>): Now {
  if (symbol.opening.open) return { can: 'open', label: 'Open', why: null }
  if (symbol.state === 'frozen') {
    return { can: 'frozen', label: 'Frozen', why: openingWhy(symbol) }
  }
  if (symbol.closing.open) return { can: 'close', label: 'Close only', why: openingWhy(symbol) }
  return { can: 'none', label: 'No trading now', why: closingWhy(symbol) }
}

/**
 * Why no position can be opened in a symbol right now, in plain words: the open API's sentence where it is plain, and
 * the page's own where the API's speaks of the desk's inner workings. Null where a position can be opened.
 */
export function openingWhy(symbol: Wire<Pick<SymbolView, 'opening'>>): string | null {
  return symbol.opening.open ? null : plainOr(symbol.opening.why, CLOSE_ONLY_NOW)
}

/** Why no position can be reduced in a symbol right now, in plain words in the same way. Null where one can. */
export function closingWhy(symbol: Wire<Pick<SymbolView, 'closing'>>): string | null {
  return symbol.closing.open ? null : plainOr(symbol.closing.why, NOTHING_NOW)
}
