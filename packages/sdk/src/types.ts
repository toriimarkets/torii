import type { Address, Hex } from 'viem'

/**
 * The messages of the protocol, as the contracts define them in `DeskTypes.sol`.
 *
 * Units, as everywhere: a price is JPY x 1e4, an FX rate is USD/JPY x 1e4, a size is a
 * whole number of units, collateral has six decimals, a ratio is in basis points, and a
 * time is in Unix seconds.
 */

/** What a client signs. */
export interface Order {
  readonly trader: Address
  readonly symbolId: bigint
  readonly isBuy: boolean
  /** The most the order may fill, over one or more fills. */
  readonly size: bigint
  /** The worst price the client accepts: the highest for a buy, the lowest for a sell. */
  readonly worstPrice: bigint
  /** Margin the client posts on what this order opens, in basis points of its notional. */
  readonly marginBps: bigint
  /** If set, the order may only reduce a position. */
  readonly reduceOnly: boolean
  /** A fill must be issued at or before this time. */
  readonly expiry: bigint
  /** Makes two otherwise equal orders different. */
  readonly nonce: bigint
  /** Tags the front end that sent the order. */
  readonly originId: Hex
}

/**
 * A two-way price the desk showed for a size, at an instant and for a short while. The desk
 * signs it, so that a client can prove what it was shown. It is evidence, not an offer: an
 * order is filled at the price of its hedge, never beyond the worst price the client signed.
 */
export interface Quote {
  readonly symbolId: bigint
  /** The size both prices are for, in units of the symbol. */
  readonly size: bigint
  /** What a client who sells this size would get, in JPY x 1e4. Zero: the desk shows no price on that side. */
  readonly bid: bigint
  /** What a client who buys this size would pay. Zero: no price on that side. */
  readonly ask: bigint
  /** When the desk showed it, in Unix milliseconds. */
  readonly issuedAt: bigint
  /** The last millisecond at which it stands. */
  readonly validUntil: bigint
  /** The desk's number for the quote. No two quotes of the desk have the same. */
  readonly quoteId: bigint
}

/** A quote with the desk's signature over it. */
export interface SignedQuote {
  readonly quote: Quote
  readonly signature: Hex
}

/** How an order was executed. The contract stores the number. */
export const PATH = { internalOffset: 1, firmQuote: 2, inventoryBuffer: 3, hedgeFirst: 4 } as const
export type PathId = (typeof PATH)[keyof typeof PATH]

/** What the desk and the risk kernel both sign: one execution of an order. */
export interface Fill {
  /** EIP-712 hash of the client's order, or of the forced instruction this fill carries out. */
  readonly orderHash: Hex
  readonly price: bigint
  readonly size: bigint
  /** USD/JPY x 1e4. It converts JPY notional and JPY profit and loss into collateral. */
  readonly fxRate: bigint
  /** One of `PATH`. 0 where nothing was executed, as in a takeover. */
  readonly path: number
  /** Hash of the hedge execution record. */
  readonly hedgeRef: Hex
  readonly issuedAt: bigint
  /** The fill settles at or before this time. */
  readonly deadline: bigint
}

/**
 * What the desk and the risk kernel sign before the desk hedges an order: a lock on a part of
 * it. The contract checks the client's authority when the lock is made, for the last time, and
 * sets aside the margin and the room of every fill the lock allows. A fill under it is no larger
 * than `size`, lies between the order's worst price and `price`, and converts at `fxRate`.
 */
export interface OrderLock {
  /** EIP-712 hash of the client's order. */
  readonly orderHash: Hex
  /** The most that may fill under the lock. The order is spent by this much, whether a fill follows or not. */
  readonly size: bigint
  /** The best price for the client that a fill may have. */
  readonly price: bigint
  /** The rate a fill converts at. For the currency pair it is the lock's price, and a fill converts at its own. */
  readonly fxRate: bigint
  readonly issuedAt: bigint
  /** A fill under the lock settles until this time. After it anyone may release the lock. */
  readonly deadline: bigint
}

/** A client's permission for a session key to sign orders. */
export interface Session {
  readonly trader: Address
  readonly key: Address
  readonly validUntil: bigint
  /** The most notional one order may carry, in collateral units. */
  readonly maxNotionalPerOrder: bigint
}

/** A client's word that a session key is retired. The wallet or the key itself may sign it. */
export interface SessionRevoke {
  readonly trader: Address
  readonly key: Address
}

/** A client's request to move free collateral into the margin of a position. */
export interface MarginAdd {
  readonly trader: Address
  readonly symbolId: bigint
  readonly amount: bigint
  readonly nonce: bigint
  readonly deadline: bigint
}

/**
 * A client's request that the desk close a position, or the taking back of one. The desk answers
 * with a fill of its own, in every state of the symbol but a pause. If the position still stands
 * two simulated days later, the client can close it without the desk.
 */
export interface CloseRequest {
  readonly trader: Address
  readonly symbolId: bigint
  /** False takes a request back. */
  readonly close: boolean
  readonly nonce: bigint
  readonly deadline: bigint
}

/** A client's request to withdraw free collateral. The vault checks it, not the settlement contract. */
export interface Withdraw {
  readonly trader: Address
  readonly amount: bigint
  readonly nonce: bigint
  readonly deadline: bigint
}

/** What the desk may do without the client's order. The contract stores the number. */
export const FORCED_ACTION = {
  forceReduce: 1,
  takeOver: 2,
  settleTakeoverLong: 3,
  settleTakeoverShort: 4,
  /** The desk closes a position, or part of it, because its owner asked it to. */
  closeOnRequest: 5,
  /** A reduction of a position on a side that stands over its budget. */
  reduceForBudget: 6,
  /**
   * The lock of a reduction by force, before the desk closes its hedge for it. Its fill carries no
   * hedge: the most units the reduction may take, and the price and rate at which the position is
   * under-margined.
   */
  lockReduction: 7,
  /**
   * The lock of a reduction for the budget, before the desk closes its hedge for it. Its fill carries no
   * hedge: the most units the reduction may take, at a price near the one its side was counted from.
   */
  lockBudgetReduction: 8,
  /**
   * The lock of a close on request, before the desk closes its hedge for it, while the request stands.
   * Its fill carries no hedge: the most units the close may take.
   */
  lockCloseOnRequest: 9,
} as const
export type ForcedActionId = (typeof FORCED_ACTION)[keyof typeof FORCED_ACTION]

/**
 * Which reduction the lock of a reduction on a position serves: the position's `lockedFor`. A lock
 * serves the reduction it was made for and no other. Its fill is held to the lock's price or worse for
 * the client, and to its FX rate, since the lock holds the profit a fill at that price can pay.
 */
export const REDUCTION_LOCK = { byForce: 0, forTheBudget: 1, onRequest: 2 } as const
export type ReductionLockKind = (typeof REDUCTION_LOCK)[keyof typeof REDUCTION_LOCK]

/**
 * A forced instruction. Its hash is the `orderHash` of the fill that carries it out, so the
 * fill cannot be used for anything else.
 */
export interface Forced {
  readonly action: ForcedActionId
  /** The client, or the zero address for a takeover book. */
  readonly account: Address
  readonly symbolId: bigint
  readonly nonce: bigint
}

/** One position's overnight interest. Positive: the client pays. Negative: the client receives. */
export interface InterestItem {
  readonly account: Address
  readonly symbolId: bigint
  readonly amount: bigint
}

/** A permit for the collateral token (ERC-2612). */
export interface Permit {
  readonly owner: Address
  readonly spender: Address
  readonly value: bigint
  readonly nonce: bigint
  readonly deadline: bigint
}

/** What clients may do in a symbol, as the limits contract numbers it. */
export const SYMBOL_STATE = { open: 0, closeOnly: 1, frozen: 2 } as const
export type SymbolStateId = (typeof SYMBOL_STATE)[keyof typeof SYMBOL_STATE]

/** The limit a frozen stock is locked at. */
export const LOCK = { none: 0, up: 1, down: 2 } as const
export type LockId = (typeof LOCK)[keyof typeof LOCK]

/**
 * Why an order was not filled. The list is fixed: a front end can rely on it.
 *
 *   HEDGE_UNAVAILABLE        the desk could not cover the trade, so it did not take it
 *   PRICE_MOVED              the price went past the order's worst price, or was no longer the market's
 *   BUDGET_FULL              the symbol's loss budget has no room at this leverage
 *   CLOSE_ONLY               positions can only be reduced right now
 *   FROZEN                   nothing trades in the symbol right now
 *   NEAR_LIMIT               the stock has used 80% of its daily price limit: nothing new is opened in it, on either side
 *   SIDE_FULL                every place on this side of the stock is taken: a position there can be added to, and no new one opened
 *   MARGIN_INSUFFICIENT      the margin, or the free collateral behind it, is too small
 *   RATE_LIMIT               too much at once
 *   ORDER_USED               the order was worked or filled already: an order is worked once
 *   RISK_KERNEL_UNAVAILABLE  the risk kernel did not answer, and nothing settles without it
 *   UNITED_STATES            the order came from a network address in the United States, where nothing opens
 *   DECLARATION_NEEDED       the account has not declared that its owner is not a U.S. person and not in the United States
 *
 * The last two refuse what an order opens, and nothing it closes: a position is reduced and closed from anywhere.
 */
export const REJECT_REASONS = [
  'HEDGE_UNAVAILABLE',
  'PRICE_MOVED',
  'BUDGET_FULL',
  'CLOSE_ONLY',
  'FROZEN',
  'NEAR_LIMIT',
  'SIDE_FULL',
  'MARGIN_INSUFFICIENT',
  'RATE_LIMIT',
  'ORDER_USED',
  'RISK_KERNEL_UNAVAILABLE',
  'POSITIONS_FULL',
  'UNITED_STATES',
  'DECLARATION_NEEDED',
] as const
export type RejectReason = (typeof REJECT_REASONS)[number]

/** What an order is told that would open a position, sent from a network address in the United States. */
export const NOT_IN_THE_UNITED_STATES =
  'Opening positions is not available in the United States. You can still view prices, and close positions or withdraw.'

/** What an order is told that would open a position of an account that has not declared. */
export const DECLARE_FIRST =
  'Confirm first that you are not a U.S. person and that you are not in the United States. An account opens its first position once it has declared this.'

/**
 * What an order is told that would open a position in a symbol where its account holds none while as many
 * positions stand as the desk holds at once: as many as the risk kernel can answer requests to close for before any
 * of them opens the hatch. It does not pass in a moment.
 */
export function positionsFullDetail(atOnce: number): string {
  return `The desk holds ${String(atOnce)} positions at once, as many as it can close in time when their owners ask, and that many stand: a new one opens once one of them has closed. A position this account holds can be added to, reduced and closed.`
}

/** What an order is told that would open a position of an account that holds as many as one account may at once. */
export function accountPositionsFullDetail(ofAnAccount: number): string {
  return `This account holds ${String(ofAnAccount)} positions, as many as one account may hold at once: a position in another symbol opens once one of them has closed. A position it holds can be added to, reduced and closed.`
}

/**
 * What an order is told that would open a position while the orders of the network address it came from have opened as
 * many that stand as one address may, whatever accounts they are of.
 */
export function addressPositionsFullDetail(ofAnAddress: number): string {
  return `The orders of the network address this came from have opened ${String(ofAnAddress)} positions that stand, whatever accounts they are of, as many as one network address may at once: another opens once one of them has closed. A position an account holds can be added to, reduced and closed.`
}

/**
 * How the `detail` of a refusal ends when the refusal passes by itself: the same order, signed
 * again, may be filled a moment later. `CLOSE_ONLY` can last all night or a second, and these
 * words are what tells a client which.
 */
export const TRY_AGAIN = 'Try again in a moment.'

/**
 * Whether a refusal passes by itself, so that the order is worth sending again: the price moved, no
 * provider filled the hedge, the desk had too much to do that second, or it ends with `TRY_AGAIN`.
 */
export function passesByItself(refusal: {
  /** One of the reasons of a refusal. A string, so that a refusal that came over the wire can be asked about. */
  readonly reason: string
  readonly detail: string
}): boolean {
  return (
    refusal.reason === 'PRICE_MOVED' ||
    refusal.reason === 'HEDGE_UNAVAILABLE' ||
    refusal.reason === 'RATE_LIMIT' ||
    refusal.detail.endsWith(TRY_AGAIN)
  )
}

/** An order, or one fill of it, that was turned down. */
export interface Rejection {
  readonly ok: false
  readonly reason: RejectReason
  /** One sentence for a person. One that ends with `TRY_AGAIN` says that the refusal passes by itself. */
  readonly detail: string
  /** With `BUDGET_FULL` for a stock: the least margin, in basis points of notional, that still fits. */
  readonly minMarginBps?: bigint
  /** The same as leverage with two decimals: 173 is 1.73 times. */
  readonly maxLeverageX100?: bigint
}

/**
 * What was asked for is older than the service keeps it. Asking again later finds the same: an empty
 * answer would have read as "there was nothing", which is not what the service knows.
 */
export class NoLongerKeptError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NoLongerKeptError'
  }
}

/** A request that no market condition explains: a bad signature, a size the symbol does not trade. */
export class InvalidRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidRequestError'
  }
}
