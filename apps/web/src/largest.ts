import { unitOf, whole } from './format.ts'
import type { SymbolView, Wire } from './types.ts'

/** A side of the desk's price, or both. */
export type Side = 'buy' | 'sell' | 'both'

/** The largest size the desk quotes on a side right now. Null: none. */
export function largestSize(symbol: Wire<SymbolView>, isBuy: boolean): bigint | null {
  const largest = symbol.largest[isBuy ? 'buy' : 'sell']
  return largest === null ? null : BigInt(largest.size)
}

/** When the providers' depth holds a size, the part of the day it is, in words: they show less at night and over lunch. */
function when(phase: string | undefined): string {
  if (phase === 'night' || phase === 'lateNight') return 'at night'
  return phase === 'lunch' ? 'over lunch' : 'now'
}

/**
 * Why a size has no price, and what has one, in one line: the largest size the desk quotes on that side right now, and
 * what holds it. Where the providers' books hold it: "Up to 500 shares at night. The desk only quotes what it can
 * hedge." On both sides, the smaller of the two.
 */
export function noPriceLine(
  symbol: Wire<SymbolView>,
  phase: string | undefined,
  side: Side,
): string {
  const { buy, sell } = symbol.largest
  const largest =
    side === 'buy'
      ? buy
      : side === 'sell'
        ? sell
        : buy === null || sell === null
          ? null
          : BigInt(buy.size) <= BigInt(sell.size)
            ? buy
            : sell
  if (largest === null) {
    const what = side === 'buy' ? 'to buy' : side === 'sell' ? 'to sell' : 'on one side at least'
    return `No price ${what} right now: the desk only quotes what it can hedge.`
  }
  const upTo = `Up to ${whole(largest.size)} ${unitOf(symbol.kind, BigInt(largest.size) !== 1n)}`
  if (largest.by === 'hedge')
    return `${upTo} ${when(phase)}. The desk only quotes what it can hedge.`
  return symbol.stress >= 1
    ? `${upTo} while the desk is on alert: it quotes its smaller sizes only.`
    : `${upTo}: the largest size the desk quotes.`
}
