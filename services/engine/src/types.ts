import { ONCHAIN, STARTING_VALUES } from '@desk/params'
import type { PathId, Rejection } from '@desk/sdk'
import type { Hex } from 'viem'
import { DEFAULT_SPREAD, type SpreadConfig } from './spread.ts'

type ByKind<T> = Readonly<Record<'fx' | 'index' | 'stock', T>>

export interface EngineConfig {
  /** What the desk adds to its hedge cost, in hundredths of a basis point. */
  readonly markupCentiBps: ByKind<bigint>
  /**
   * The least the desk keeps on a hedged fill, in the same unit. A hedge is sent no closer
   * to the client's worst price than this, so that no fill costs the desk money.
   */
  readonly minProfitCentiBps: ByKind<bigint>
  /** The grid client prices sit on, in price units. */
  readonly priceGridPx: ByKind<bigint>
  /**
   * On the instant paths: if the price moves by more than this during the fixed delay, in
   * hundredths of a basis point, the order goes hedge-first instead.
   */
  readonly instantMoveCentiBps: ByKind<bigint>
  /** The day's slippage budget is never smaller than this, in collateral units. */
  readonly slippageFloorUsd: bigint
  /** The index and the currency pair: an order of up to this much notional, in USD, may go through the buffer. */
  readonly smallOrderUsd: bigint
  /** The longest an order may stay valid, in seconds. The contracts assume no more. */
  readonly maxOrderValiditySeconds: bigint
  /** How long a fill has to settle after it was issued, in seconds. */
  readonly settleWindowSeconds: bigint
  /**
   * How long a lock stands: the time the desk has to hedge an order after it is locked, and to have
   * the fill in a block. The contracts allow no more than a fill has to settle. Shorter is better
   * for everybody: for that long the account's margin is set aside, and nothing else is done to
   * the position.
   */
  readonly lockWindowSeconds: bigint
  /**
   * How far a lock lets a fill come in better than the price that was expected when the order was
   * locked, in basis points: a hedge that trades better than planned is the client's gain up to
   * here. It stays well inside how far the risk kernel lets a price be from its own mark.
   */
  readonly lockRoomBps: ByKind<bigint>
  /**
   * How many whole seconds must come after the present one before an order runs out, by this clock, for
   * a piece of it to be locked. The chain takes an order until the end of its last second. A lock sent in
   * that second can reach a block of the next one, always on a chain that makes a block a second, and is
   * refused there for its time after the desk has paid for it. With one, an order has between one and
   * two seconds left when it is locked.
   */
  readonly leastValidityToLockSeconds: bigint
  /**
   * What one liquidity provider may hold of an asset class's hedges whatever its share of the class, in
   * USD: beyond it, no more than its share (`shareRoom` in `packages/params`). A class that holds little
   * cannot be split by a share of its own size, and an empty one not at all.
   */
  readonly lpShareFloorUsd: bigint
  /** Overnight interest, in basis points per year: the yen benchmark rate, and what the desk adds or takes off. */
  readonly overnight: { readonly benchmarkBps: bigint; readonly markupBps: bigint }
  /** The bounds inside which the spread engine widens a price by itself. */
  readonly spread: SpreadConfig
}

/** Starting values. A stock's markup must exceed the commission of the provider that fills at the exchange. */
export const DEFAULT_ENGINE_CONFIG: EngineConfig = {
  markupCentiBps: { fx: 50n, index: 300n, stock: 1_000n },
  minProfitCentiBps: { fx: 10n, index: 100n, stock: 200n },
  priceGridPx: { fx: 10n, index: 10_000n, stock: 1_000n },
  instantMoveCentiBps: { fx: 30n, index: 100n, stock: 100n },
  slippageFloorUsd: 25_000_000n,
  smallOrderUsd: 10_000n,
  maxOrderValiditySeconds: BigInt(ONCHAIN.orderValiditySeconds),
  settleWindowSeconds: 30n,
  lockWindowSeconds: 20n,
  lockRoomBps: { fx: 5n, index: 10n, stock: 30n },
  leastValidityToLockSeconds: 1n,
  lpShareFloorUsd: STARTING_VALUES.lpShareFloorUsd,
  overnight: STARTING_VALUES.overnight,
  spread: DEFAULT_SPREAD,
}

/** One fill of an order, as the client is told about it. */
/** What the engine would try first of an order that only opens, and how much of it it could fill now. */
export interface FirstPiece {
  readonly path: PathId
  readonly size: bigint
  /** How much of the piece it could fill now. Nothing: the order fills nothing. */
  readonly takes: bigint
  /** The price it would fill at. Null if it takes nothing. */
  readonly price: bigint | null
}

export interface FillReport {
  readonly price: bigint
  readonly size: bigint
  readonly fxRate: bigint
  readonly path: PathId
  /** Whether the fill opened or increased a position. */
  readonly opening: boolean
  /** What the desk did to cover the fill. Null if its own book took the other side. */
  readonly hedge: {
    readonly size: bigint
    /** The average price of the hedge, rounded against the desk. */
    readonly avgPx: bigint
    readonly venues: readonly string[]
  } | null
  /** The settlement transaction. It is on its way when the client is told: the client does not wait for it. */
  readonly txHash: Hex
}

export type OrderResult =
  | {
      readonly status: 'filled'
      readonly fills: readonly FillReport[]
      /** What was not filled, and why, if the order was filled in part. */
      readonly unfilled: bigint
      readonly rest?: Rejection
    }
  | ({ readonly status: 'rejected' } & Rejection)

/**
 * A symbol's books at a moment, with what stands between them, the chain and the providers at
 * that moment.
 */
export interface BooksNow {
  readonly symbolId: number
  /** The clients' net position in the books. */
  readonly client: bigint
  /** The desk's position at each provider, in the books. */
  readonly hedge: ReadonlyMap<string, bigint>
  /**
   * Fills that are signed and that the chain has not answered, each by what it moves the clients' net
   * position. `posted`: the books hold it already, so the chain is behind by it until a block takes
   * it. Not posted: the books take it once the chain has, so the chain may be ahead by it. Each is
   * named by its digest, which the chain marks as used once it takes the fill, and by the transaction
   * the relayer sent it in, once the relayer has said so: whoever holds the books against the chain
   * asks the chain about each, and does not take the engine's word for it.
   */
  readonly fills: readonly {
    readonly client: bigint
    readonly posted: boolean
    readonly digest: Hex
    readonly txHash?: Hex
  }[]
  /**
   * What the providers hold or may hold that the books do not yet: an execution that no posting
   * accounts for, by its size, and an order without an answer, of which anything up to its size
   * may have executed (`upTo`). Positive: the desk bought. `id` names it: the provider's id for an
   * execution, the engine's for an order.
   */
  readonly hedges: readonly {
    readonly venue: string
    readonly size: bigint
    readonly upTo: boolean
    readonly id: string
  }[]
}
