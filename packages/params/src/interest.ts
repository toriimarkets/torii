import { divCeil, divFloor } from './math.ts'
import type { PositionSide } from './scenarios.ts'
import { notionalUsd } from './settlement.ts'
import { BPS, type Px } from './units.ts'

/** Rates of overnight interest, per year, in basis points. */
export interface OvernightRates {
  /** The benchmark rate of the yen that the notional is in. */
  readonly benchmarkBps: bigint
  /** What the desk adds for a long and takes off for a short. */
  readonly markupBps: bigint
  /** What borrowing the stock costs the desk. It is passed on to a short. Zero where nothing is borrowed. */
  readonly borrowBps: bigint
}

/** A simulated day counts as one day of 365. */
export const DAYS_PER_YEAR = 365n

/**
 * One day's interest on a position, in collateral. Positive: the client pays.
 *
 * A long pays the benchmark rate plus the markup, on its notional at the mark. A short
 * receives the benchmark rate less the markup and the borrow fee, and pays if that is
 * negative. What a client pays rounds up and what a client receives rounds down. There is
 * no overnight risk fee.
 */
export function overnightInterestUsd(
  side: PositionSide,
  size: bigint,
  markPx: Px,
  fxPx: Px,
  rates: OvernightRates,
): bigint {
  const notional = notionalUsd(size, markPx, fxPx)
  const perYear = DAYS_PER_YEAR * BPS
  if (side === 'long') return divCeil(notional * (rates.benchmarkBps + rates.markupBps), perYear)
  const received = rates.benchmarkBps - rates.markupBps - rates.borrowBps
  return received >= 0n
    ? -divFloor(notional * received, perYear)
    : divCeil(notional * -received, perYear)
}
