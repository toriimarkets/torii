import { averageEntryPx, type Px, type RateCount } from '@desk/params'
import type { Terms } from '@desk/sdk'

/**
 * A position as the kernel reasons about it: what the chain holds, with the fills on top
 * that are signed and on their way.
 */
export interface PositionBook {
  /** Units. Positive is long. */
  readonly size: bigint
  readonly entryPx: Px
  readonly margin: bigint
  /** Notional at entry, in collateral. */
  readonly notional: bigint
  /**
   * A stock: what the position uses of its side's budget and of its side's second cap, as the
   * contract last counted it, with what the fills on their way add. The index and the currency
   * pair: only what the fills on their way add, since the contract counts those by the side.
   */
  readonly usage: bigint
  readonly second: bigint
}

export const EMPTY_BOOK: PositionBook = {
  size: 0n,
  entryPx: 0n,
  margin: 0n,
  notional: 0n,
  usage: 0n,
  second: 0n,
}

/** One fill's effect on a position. */
export interface BookChange {
  readonly isBuy: boolean
  readonly size: bigint
  readonly price: Px
  /** What an opening fill adds. Zero for a fill that reduces. */
  readonly margin: bigint
  readonly notional: bigint
  readonly usage: bigint
  /** What it adds to its side's use of the second cap. Nothing if left out. */
  readonly second?: bigint
}

const abs = (value: bigint): bigint => (value < 0n ? -value : value)

/** Whether a fill on this side opens or increases the position, as opposed to reducing it. */
export function opens(book: PositionBook, isBuy: boolean): boolean {
  return book.size === 0n || book.size > 0n === isBuy
}

/**
 * The position after a fill, as the contract will compute it. An opening fill averages the
 * entry price against the position. A reducing fill releases margin, notional and usage in
 * proportion. A fill never takes a position through zero.
 * @throws {RangeError} if a reducing fill is larger than the position.
 */
export function applyFill(book: PositionBook, change: BookChange): PositionBook {
  const held = abs(book.size)
  if (opens(book, change.isBuy)) {
    const size = held + change.size
    return {
      size: change.isBuy ? size : -size,
      entryPx: averageEntryPx(
        change.isBuy ? 'long' : 'short',
        held,
        book.entryPx,
        change.size,
        change.price,
      ),
      margin: book.margin + change.margin,
      notional: book.notional + change.notional,
      usage: book.usage + change.usage,
      second: book.second + (change.second ?? 0n),
    }
  }
  if (change.size > held) throw new RangeError('a fill never takes a position through zero')
  if (change.size === held) return EMPTY_BOOK
  const left = held - change.size
  const keep = (amount: bigint): bigint => amount - (amount * change.size) / held
  return {
    size: book.size > 0n ? left : -left,
    entryPx: book.entryPx,
    margin: keep(book.margin),
    notional: keep(book.notional),
    usage: keep(book.usage),
    second: keep(book.second),
  }
}

/** What the limits contract keeps for the count of a side of the index or the currency pair. */
export function rateCountOf(terms: Terms): RateCount {
  return {
    isPair: terms.isCurrencyPair,
    countBasePx: terms.countBase,
    fxCountPx: terms.fxCount,
    scenarioBps: terms.scenarioBps,
    closingBps: terms.closingBps,
    maintenanceBps: terms.mmBps,
  }
}
