import { STARTING_VALUES } from '@desk/params'
import type {
  Fill,
  Forced,
  HedgeRecord,
  InterestItem,
  Order,
  OrderLock,
  Rejection,
} from '@desk/sdk'
import type { Address, Hex } from 'viem'
import type { StressLevel } from './stress.ts'

/** What the engine asks before it hedges: would the kernel sign a fill like this? */
export interface PreTradeRequest {
  readonly order: Order
  readonly clientSig: Hex
  /** The part of the order the fill would carry. */
  readonly size: bigint
  /** The price and the FX rate the engine expects to fill at. */
  readonly price: bigint
  readonly fxRate: bigint
  /**
   * The piece will be locked before its hedge. A lock sets aside what a fill needs anywhere up to
   * the order's worst price, so the kernel looks at that price as well.
   */
  readonly locked?: boolean
  /**
   * The network address the order came from through the open API, by its key: an IPv6 /64 is one. The kernel counts the
   * positions that the orders of each address have opened against its share. Left out for an order that did not come
   * through the open API.
   */
  readonly source?: string
}

/** The kernel's word that a fill like the one asked about fits. It holds the room for it until it lapses. */
export interface Reservation {
  readonly ok: true
  readonly reservationId: string
  /** Whether the fill opens or increases a position. */
  readonly opening: boolean
  /** The band of the day, as the kernel read it with everything else: a lock's price must lie inside it. */
  readonly band: { readonly low: bigint; readonly high: bigint }
}

export type PreTradeResult = Reservation | Rejection

/** What the engine sends to have a fill signed. */
export interface CosignRequest {
  /** The room the kernel holds for a fill in one step. Not looked at for a fill under a lock. */
  readonly reservationId: string
  readonly order: Order
  readonly clientSig: Hex
  /**
   * The lock the fill settles under, for an order that was hedged first. The lock took the fill's
   * margin and its room, and nothing of the client is looked at again.
   */
  readonly lock?: OrderLock
  readonly fill: Fill
  /** The desk's own signature over the fill. The kernel signs nothing the desk did not. */
  readonly deskSig: Hex
  /** The records of the hedge. Their hash is the fill's `hedgeRef`. */
  readonly hedge: readonly HedgeRecord[]
}

export type CosignResult = { readonly ok: true; readonly riskSig: Hex } | Rejection

/** What the engine sends to have a lock signed, before it hedges a piece of an order. */
export interface LockRequest {
  /** The room the kernel holds for that piece. The lock takes it over. */
  readonly reservationId: string
  readonly order: Order
  readonly clientSig: Hex
  readonly lock: OrderLock
  /** The desk's own signature over the lock. The kernel signs nothing the desk did not. */
  readonly deskSig: Hex
}

/**
 * Why a lock ended without a fill. A hedge that did not trade, or a provider that was away, is
 * not the client's doing. A worst price that the market left is a reason in the order itself.
 */
export type LockEnd = 'no hedge' | 'the price left the order'

/** What the engine sends to have a forced action signed: a reduction, a takeover, the closing of a takeover book. */
export interface ForcedRequest {
  /** The instruction. Its hash is the fill's `orderHash`. */
  readonly forced: Forced
  readonly fill: Fill
  readonly deskSig: Hex
  /** The records of the hedge that was closed. Empty for a takeover: nothing can be traded at a locked limit. */
  readonly hedge: readonly HedgeRecord[]
}

/** What the engine sends to have the overnight interest of a day signed. */
export interface InterestRequest {
  readonly day: bigint
  readonly items: readonly InterestItem[]
  /** The desk's own signature over the day and the items. */
  readonly deskSig: Hex
}

/** What the engine may ask of the risk kernel. */
export interface RiskApi {
  /** Whether the kernel is running. If it is not, nothing settles. */
  readonly alive: () => boolean
  /**
   * The engine says it is there. It does so every second. A kernel that stops hearing it
   * closes every symbol to new positions, because nothing could be reduced any more.
   */
  readonly heartbeat: () => void
  readonly preTrade: (request: PreTradeRequest) => Promise<PreTradeResult>
  readonly cosign: (request: CosignRequest) => Promise<CosignResult>
  /**
   * Signs a lock on a piece of an order, before the desk hedges it: everything a fill under the
   * lock could need is there, at either end of the lock's range of prices.
   */
  readonly cosignLock: (request: LockRequest) => Promise<CosignResult>
  /** A lock ended without a fill, and was released or will be. What it held is free again. */
  readonly lockEnded: (lockHash: Hex, why: LockEnd) => void
  /** Gives back a reservation that will not be used: the hedge did not fill. */
  readonly release: (reservationId: string) => void
  /** Signs a forced action, if the kernel's own reading of the position calls for it. */
  readonly cosignForced: (request: ForcedRequest) => Promise<CosignResult>
  /** Signs a day's overnight interest, if each amount is what the kernel computes from its own prices. */
  readonly cosignInterest: (request: InterestRequest) => Promise<CosignResult>
  /**
   * The positions that stand, or may, by `account:symbol`: the kernel signs every fill, and knows them whatever the
   * chain's events say. The engine's charge of the night asks for them when it may have missed a fill's event.
   */
  readonly standing: () => Promise<readonly string[]>
  /** How strained a symbol is, from 0 to 3. From 1 on the engine widens spreads and closes its instant paths. */
  readonly stressOf: (symbolId: number) => StressLevel
}

/**
 * What the risk kernel asks of the engine. The kernel decides that a position must be
 * reduced or taken over. The engine does it, hedge first, and comes back for the signature.
 */
export interface ForcedExecutor {
  readonly forceReduce: (account: Address, symbolId: bigint, size: bigint) => Promise<void>
  /**
   * Reduces a position on a side that stands over its budget, by its share of what the side is
   * over. A hedge close at a real price and no fee, as when the client reduces.
   */
  readonly reduceForBudget: (account: Address, symbolId: bigint, size: bigint) => Promise<void>
  /**
   * Closes a position, or part of it, because its owner asked the desk to. A hedge close at a
   * real price and no fee, in every state of the symbol but a pause.
   */
  readonly closeOnRequest: (account: Address, symbolId: bigint, size: bigint) => Promise<void>
  readonly takeOver: (account: Address, symbolId: bigint) => Promise<void>
  readonly settleTakeover: (symbolId: bigint, isLong: boolean, size: bigint) => Promise<void>
  /**
   * A client has left through the escape hatch. The kernel says no more than that: the engine
   * reads the chain's events itself and books what it finds there.
   */
  readonly lookForExits: () => Promise<void>
}

/**
 * The kernel's own look at the desk's hedges. It asks the liquidity providers, not the
 * engine. Each ask is a question to somebody outside the kernel, so each takes a moment.
 */
export interface HedgeView {
  /** The desk's net position over all providers by symbol id, in units. Positive is long. A symbol with nothing is left out. */
  readonly netPositions: () => Promise<ReadonlyMap<number, bigint>>
  /** A provider's record of an execution, if there is one. */
  readonly record: (venue: string, reportId: string) => Promise<HedgeRecord | undefined>
  /** The desk's account with each provider: cash and open lots, in JPY x 1e4. For the capital identity. */
  readonly accounts: () => Promise<
    readonly {
      readonly cashPx: bigint
      readonly positions: readonly {
        readonly symbolId: number
        readonly size: bigint
        readonly costPx: bigint
      }[]
    }[]
  >
  /** The most any provider charges a year for lending a stock, in basis points. */
  readonly maxBorrowFeeBps: () => Promise<bigint>
}

export interface KernelConfig {
  /** How far a fill's price may be from the kernel's own mark, in basis points. */
  readonly priceToleranceBps: Readonly<Record<'fx' | 'index' | 'stock', bigint>>
  /** The most a hedged fill may differ from its hedge price, in basis points, in the desk's favour. */
  readonly maxMarkupBps: Readonly<Record<'fx' | 'index' | 'stock', bigint>>
  /**
   * The same for a forced action, where the desk charges nothing: room for the provider's
   * commission and for rounding to the price grid, no more.
   */
  readonly forcedMarkupBps: Readonly<Record<'fx' | 'index' | 'stock', bigint>>
  /**
   * A fill on the desk's own book may be this much better than the best price the kernel
   * sees a provider show, and no more: the two look at the market a moment apart.
   */
  readonly instantToleranceBps: Readonly<Record<'fx' | 'index' | 'stock', bigint>>
  /** How old a hedge execution may be when its fill is signed, in milliseconds. */
  readonly hedgeFreshMs: number
  /** How far the engine's clock may be from the kernel's, in seconds. */
  readonly clockToleranceSeconds: bigint
  /** Overnight interest, in basis points per year: the yen benchmark rate, and what the desk adds or takes off. */
  readonly overnight: { readonly benchmarkBps: bigint; readonly markupBps: bigint }
  /** How far an interest amount may be from the kernel's own figure, in basis points: the two mark a moment apart. */
  readonly interestToleranceBps: bigint
  /**
   * How long a position takes no new lock after a lock of an order of it that only reduced ended
   * unfilled because the market had left the order's worst price, in milliseconds. Such a lock cost the
   * desk two transactions for nothing, and nothing in the order's account stops the next one: it is
   * counted apart from the misses that close an account to opening.
   */
  readonly reducingMissPauseMs: number
  /**
   * How many whole seconds must come after the present one, by the kernel's clock, before an order runs
   * out, for the kernel to sign a lock of it. A lock sent in the order's last second can reach a block of
   * the next one, and is refused there for its time after the desk has paid for it.
   */
  readonly leastValidityToLockSeconds: bigint
}

/** Starting values. */
export const DEFAULT_KERNEL_CONFIG: KernelConfig = {
  priceToleranceBps: { fx: 20n, index: 40n, stock: 120n },
  maxMarkupBps: { fx: 15n, index: 25n, stock: 80n },
  forcedMarkupBps: { fx: 2n, index: 3n, stock: 6n },
  instantToleranceBps: { fx: 1n, index: 2n, stock: 4n },
  hedgeFreshMs: 10_000,
  clockToleranceSeconds: 3n,
  overnight: STARTING_VALUES.overnight,
  interestToleranceBps: 200n,
  reducingMissPauseMs: 10_000,
  leastValidityToLockSeconds: 1n,
}
