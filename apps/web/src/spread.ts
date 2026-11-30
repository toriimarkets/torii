import { fixed, percent, priceDecimals, type Kind } from './format.ts'
import type { SymbolView, Wire } from './types.ts'

/**
 * A spread as the amount between the two prices and as a share of their middle, the amount first and with the
 * price's own decimals: "10.0 JPY · 0.29%" for a stock, "0.034 JPY · 0.02%" for the currency pair. A dash where a
 * side has no price.
 */
export function spreadText(
  bid: string | bigint | null | undefined,
  ask: string | bigint | null | undefined,
  kind: Kind,
): string {
  if (bid === null || bid === undefined || ask === null || ask === undefined) return '—'
  const low = BigInt(bid)
  const high = BigInt(ask)
  if (low <= 0n || high <= 0n || high < low) return '—'
  const amount = high - low
  // Of the middle of the two, in basis points, rounded half up: 2 bp is "0.02%".
  const bps = (amount * 20_000n + (high + low) / 2n) / (high + low)
  return `${fixed(amount, 4, priceDecimals(kind))} JPY · ${percent(bps)}`
}

/** What a session that widens a spread is called in the line that says so. */
const SESSION_WORDS: Readonly<Record<string, string>> = {
  lunch: 'Lunch break',
  afterClose: 'After the close',
  night: 'Night',
  lateNight: 'Late night',
}

/**
 * Why the desk's spread is wider than the day's usual right now, in one line, from what the open API says widens it:
 * the session, a price that moves more than usual, an alert of the desk's. Null where nothing does. A client's screen
 * does not name the alert: the line says what it does, that the largest sizes are not quoted, "Wider spread and fewer
 * sizes for now." The session widens a spread and quotes the same sizes.
 */
export function widerWhy(symbol: Wire<Pick<SymbolView, 'spread'>>, phase: string): string | null {
  const { pct, volPct, sessionPct, eventPct } = symbol.spread
  if (BigInt(pct) <= 100n) return null
  const alert = BigInt(eventPct) > 100n
  const causes = [
    ...(BigInt(sessionPct) > 100n ? [SESSION_WORDS[phase] ?? 'This session'] : []),
    ...(BigInt(volPct) > 100n ? ['a fast market'] : []),
  ]
  if (causes.length === 0) return alert ? 'Wider spread and fewer sizes for now.' : null
  const head = causes.join(', ')
  const cause = `${head.charAt(0).toUpperCase()}${head.slice(1)}`
  return `${cause}: wider spread${alert ? ', and fewer sizes for now' : ''}.`
}
