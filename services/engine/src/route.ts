import { PATH, type PathId } from '@desk/sdk'

/**
 * The router. Each order takes its path by one decision, made from what is known when the
 * order arrives. It is not a sequence of attempts.
 *
 *   1 internal offset   the order reduces what the desk holds for itself
 *   2 firm quote        a provider's firm quote covers the size
 *   3 inventory buffer  a stock order under one board lot, or a small order in the index
 *                       or the currency pair, taken on the desk's own book
 *   4 hedge-first       everything else: the hedge is done before the client is filled
 *
 * A stock order can take more than one path: 350 shares are 300 hedge-first and 50 through
 * the buffer, because a hedge at the exchange comes in board lots.
 */

export interface RouteInput {
  readonly kind: 'fx' | 'index' | 'stock'
  readonly isBuy: boolean
  readonly size: bigint
  /** What the desk holds for itself in the symbol, in units. Positive is long. */
  readonly inventory: bigint
  /** The most it may hold, either way. */
  readonly inventoryCap: bigint
  /**
   * Whether the client may be filled without a hedge at all: an account that keeps beating
   * the desk may not.
   */
  readonly clientNormal: boolean
  /**
   * Whether the buffer is open: a calm market, a symbol away from its limit, the day
   * session, and the day's slippage budget not used up.
   */
  readonly bufferOpen: boolean
  /** A stock's board lot. Zero for the index and the currency pair. */
  readonly boardLot: bigint
  /** The most a firm quote covers on the side the desk would hedge. Zero if there is none. */
  readonly firmSize: bigint
  /** The index and the currency pair: an order up to this size may go through the buffer. */
  readonly smallSize: bigint
}

export interface RoutePiece {
  readonly path: PathId
  readonly size: bigint
}

const abs = (value: bigint): bigint => (value < 0n ? -value : value)

export function route(input: RouteInput): RoutePiece[] {
  const { isBuy, size, inventory, boardLot } = input
  const pieces: RoutePiece[] = []
  const add = (path: PathId, amount: bigint): void => {
    if (amount <= 0n) return
    const last = pieces[pieces.length - 1]
    if (last?.path === path) pieces[pieces.length - 1] = { path, size: last.size + amount }
    else pieces.push({ path, size: amount })
  }

  // A client who buys takes from the desk. If the desk is long, that is what it wants to be rid of.
  const reducible = isBuy ? (inventory > 0n ? inventory : 0n) : inventory < 0n ? -inventory : 0n
  const offset = input.clientNormal ? (size < reducible ? size : reducible) : 0n
  add(PATH.internalOffset, offset)

  const rest = size - offset
  const after = inventory + (isBuy ? -offset : offset)
  const fits = (amount: bigint): boolean =>
    input.clientNormal &&
    input.bufferOpen &&
    abs(after + (isBuy ? -amount : amount)) <= input.inventoryCap

  if (input.kind === 'stock') {
    const odd = boardLot > 0n ? rest % boardLot : 0n
    add(PATH.hedgeFirst, rest - odd)
    if (odd > 0n) add(fits(odd) ? PATH.inventoryBuffer : PATH.hedgeFirst, odd)
    return pieces
  }
  if (rest > 0n) {
    if (rest <= input.smallSize && fits(rest)) add(PATH.inventoryBuffer, rest)
    else if (input.firmSize >= rest) add(PATH.firmQuote, rest)
    else add(PATH.hedgeFirst, rest)
  }
  return pieces
}
