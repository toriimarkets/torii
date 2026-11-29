import type { AccountView, SymbolView, Wire } from './types.ts'

const USD = 1_000_000n
const BPS = 10_000n

/** What an order means in figures before anything is signed, as the ticket and the first trade show it. */
export interface OrderFigures {
  /** The most leverage the margin rule allows at this price, times 100, a little inside it. Null: no price. */
  readonly maxX100: number | null
  /** The leverage the order carries, times 100: the one asked for, or the most where that is less. */
  readonly chosenX100: number
  /** The order's margin rate. */
  readonly marginBps: bigint
  /** The worst price the order accepts: the price shown, and the slippage past it. Null: no price. */
  readonly worstPrice: bigint | null
  /** What the order is worth, in collateral. */
  readonly notional: bigint | null
  /** The margin the fill posts: by the order's rate, or what the position lacks of the least margin where that is more. */
  readonly margin: bigint | null
  /** Whether the least margin, and not the rate, sets what the fill posts. */
  readonly byLeast: boolean
  /** What the position lacks of the least margin before this order. */
  readonly missing: bigint
  /** What the margin posted is of the notional, in basis points. */
  readonly carriedBps: bigint
  /** The price at which the margin posted is used up. Null: no price. */
  readonly usedUpAt: bigint | null
}

/**
 * The figures of an order, by the margin rule the desk holds it to. The leverage stops at what the rule allows at this
 * price, a little inside it: an order that is hedged first is locked before its hedge, and the lock sets aside what a
 * fill would need anywhere up to the order's worst price, so the margin has to meet the rule there, which asks a
 * little more than at the quote. A position carries a least margin, whatever its size, and what the account holds on
 * this side of the symbol already counts towards it.
 * @param shown The desk's price for the side and size: what a buy pays, or what a sell gets. Null: none shown.
 */
export function orderFigures(input: {
  readonly symbol: Wire<SymbolView>
  readonly isBuy: boolean
  readonly size: bigint | null
  readonly leverageX100: number
  readonly slippageBps: number
  readonly shown: bigint | null
  readonly fxMark: bigint | null
  readonly account: Wire<AccountView> | undefined
}): OrderFigures {
  const { symbol, isBuy, size, shown, account } = input
  const least = symbol.minMarginBps
    ? BigInt(isBuy ? symbol.minMarginBps.long : symbol.minMarginBps.short)
    : null
  const maxX100 =
    least === null ? null : Number((BPS * 100n) / (least + 30n + BigInt(input.slippageBps)))
  const chosenX100 = maxX100 === null ? input.leverageX100 : Math.min(input.leverageX100, maxX100)
  const marginBps = (BPS * 100n + BigInt(chosenX100) - 1n) / BigInt(Math.max(chosenX100, 1))
  const worstPrice =
    shown === null
      ? null
      : isBuy
        ? (shown * (BPS + BigInt(input.slippageBps))) / BPS
        : (shown * (BPS - BigInt(input.slippageBps))) / BPS + 1n
  const fx = symbol.kind === 'fx' ? shown : input.fxMark
  const notional = size !== null && shown !== null && fx ? (size * shown * USD) / fx : null
  const byRate = notional === null ? null : (notional * marginBps + BPS - 1n) / BPS
  const held = account?.positions.find(
    (position) => position.symbolId === symbol.id && BigInt(position.size) > 0n === isBuy,
  )
  const missing = BigInt(symbol.leastMargin) - BigInt(held?.margin ?? '0')
  const byLeast = byRate !== null && missing > byRate
  const margin = byLeast ? missing : byRate
  const carriedBps =
    byLeast && notional !== null && notional > 0n ? (missing * BPS) / notional : marginBps
  // The price at which the margin is gone: the fill's price less, or plus, the margin a unit carries.
  const usedUpAt =
    shown === null
      ? null
      : isBuy
        ? carriedBps >= BPS
          ? 0n
          : (shown * (BPS - carriedBps)) / BPS
        : (shown * (BPS + carriedBps)) / BPS
  return {
    maxX100,
    chosenX100,
    marginBps,
    worstPrice,
    notional,
    margin,
    byLeast,
    missing,
    carriedBps,
    usedUpAt,
  }
}

/**
 * Where the price at which an order's margin runs out lies against today's limit band, in a line. For a stock the
 * margin rule puts it beyond the band; for the index and the currency pair high leverage can put it inside, where a
 * move within the day can use the whole margin, and the line says so.
 */
export function usedUpWords(usedUpAt: bigint | null, symbol: Wire<SymbolView>): string | null {
  if (usedUpAt === null) return null
  const low = BigInt(symbol.band.low)
  const high = BigInt(symbol.band.high)
  return usedUpAt < low || usedUpAt > high
    ? "That price lies beyond today's limit band."
    : "That price lies inside today's limit band: a move within the day can use the whole margin."
}
