import { encodeAbiParameters, keccak256, zeroHash, type Hex } from 'viem'

/**
 * The record of one hedge execution, as the desk and the risk kernel both know it.
 *
 * A fill carries the hash of the records of its hedge. The risk kernel fetches each
 * record from the liquidity provider itself and computes the hash again, so that a fill
 * cannot name a hedge that did not happen.
 */
export interface HedgeRecord {
  /** The liquidity provider's name. */
  readonly venue: string
  /** The provider's id for the execution. */
  readonly reportId: string
  readonly symbolId: bigint
  /** Whether the desk bought. */
  readonly isBuy: boolean
  readonly size: bigint
  /** Price times size, summed over the execution's fills, in JPY x 1e4. */
  readonly notionalPx: bigint
  /** When the provider executed, in Unix milliseconds. */
  readonly timeMs: bigint
}

const RECORDS = [
  {
    type: 'tuple[]',
    components: [
      { name: 'venue', type: 'string' },
      { name: 'reportId', type: 'string' },
      { name: 'symbolId', type: 'uint256' },
      { name: 'isBuy', type: 'bool' },
      { name: 'size', type: 'uint256' },
      { name: 'notionalPx', type: 'uint256' },
      { name: 'timeMs', type: 'uint256' },
    ],
  },
] as const

/**
 * The `hedgeRef` of a fill: the hash of its hedge records, in order. A fill that was not
 * hedged outside the desk carries the hash of a record of the desk's own book instead:
 * see `internalRecord`. The zero hash stands for "nothing was executed" and is what a
 * takeover carries.
 */
export function hedgeRefOf(records: readonly HedgeRecord[]): Hex {
  if (records.length === 0) return zeroHash
  return keccak256(encodeAbiParameters(RECORDS, [records]))
}

/** The venue name of a record that is the desk's own book taking the other side. */
export const INTERNAL_VENUE = 'INTERNAL'

/**
 * The record of a fill the desk took on its own book: an order that reduced its inventory,
 * or one small enough for the inventory buffer.
 * @param entryId The id of the entry in the desk's books.
 */
export function internalRecord(
  entryId: string,
  symbolId: bigint,
  isBuy: boolean,
  size: bigint,
  pricePx: bigint,
  timeMs: bigint,
): HedgeRecord {
  return {
    venue: INTERNAL_VENUE,
    reportId: entryId,
    symbolId,
    isBuy,
    size,
    notionalPx: pricePx * size,
    timeMs,
  }
}

/** An order of the desk to a liquidity provider: fill what you can at once at this price or better, cancel the rest. */
export interface HedgeOrder {
  readonly venue: string
  readonly symbolId: bigint
  readonly isBuy: boolean
  readonly size: bigint
  /** The worst price the desk accepts. */
  readonly limitPx: bigint
  /** The desk's own id for the order. A provider takes an id once. */
  readonly orderId: string
  /** For a firm quote: when the desk saw it, in Unix milliseconds. */
  readonly quotedAtMs?: number
}

/**
 * An execution at a liquidity provider as the desk has it in its own records. Reconciliation
 * holds these against the provider's statement, line by line.
 */
export interface DeskExecution {
  readonly record: HedgeRecord
  /** What the provider charged for it, in JPY x 1e4. */
  readonly commissionPx: bigint
}

/** What came back from a liquidity provider. */
export interface HedgeExecution {
  /** The record of what was executed. Null if nothing was. */
  readonly record: HedgeRecord | null
  /** The provider's commission, in JPY x 1e4. */
  readonly commissionPx: bigint
  /** Why nothing, or less than asked, was executed, in the provider's words. */
  readonly reason?: string
}

/** Where the desk's hedge orders go. */
export interface HedgeVenue {
  /**
   * Sends an order and resolves with what the provider did. It rejects if no answer came:
   * that says nothing about the order, which may have been executed all the same.
   */
  readonly execute: (order: HedgeOrder) => Promise<HedgeExecution>
  /**
   * What a provider made of an order of the desk's, by the desk's id for it. Undefined if
   * the provider never saw such an order. This is how the desk finds out about an order
   * whose answer it never got.
   *
   * A provider keeps what it made of an order for some days. With `sentAtMs`, when the desk
   * sent the order, a provider that finds no such order and no longer keeps the orders of
   * that time says so, with an error named `NoLongerKeptError`: "never saw it" would not be
   * what it knows. Its account still shows what it holds.
   */
  readonly orderOf: (
    venue: string,
    orderId: string,
    sentAtMs?: number,
  ) => Promise<HedgeExecution | undefined>
  /** What the desk holds with every provider, by symbol, in units. Positive is long. */
  readonly positions: () => Promise<
    readonly { readonly venue: string; readonly symbolId: bigint; readonly size: bigint }[]
  >
  /**
   * What a provider charges a year for lending a stock, in basis points. Zero if it lends
   * nothing. The desk passes the fee of its short hedges on to short clients.
   */
  readonly borrowFeeBps: (venue: string) => bigint
  /**
   * The margin a provider holds against the desk's positions, and the most it lets the desk
   * use, in JPY x 1e4. With `change`, what it would hold after that many more units of a
   * symbol: positive for a buy.
   */
  readonly margin: (
    venue: string,
    change?: { readonly symbolId: bigint; readonly size: bigint },
  ) => VenueMargin
}

export interface VenueMargin {
  readonly usedPx: bigint
  readonly limitPx: bigint
}
