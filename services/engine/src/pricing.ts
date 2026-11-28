import { divCeil, divFloor, type Px } from '@desk/params'

/**
 * Prices as the desk makes them. A client's price starts from what the hedge costs, never
 * from a quote the desk cannot trade on, and every rounding is in the desk's favour.
 */

const CENTI_BPS = 1_000_000n
const BPS = 10_000n

/**
 * The client's price for a hedge cost: the cost plus the markup for a buy, less it for a
 * sell, moved to the grid away from the cost.
 */
export function clientPrice(
  isBuy: boolean,
  unitCostPx: Px,
  markupCentiBps: bigint,
  gridPx: Px,
): Px {
  if (isBuy) {
    const raw = divCeil(unitCostPx * (CENTI_BPS + markupCentiBps), CENTI_BPS)
    return divCeil(raw, gridPx) * gridPx
  }
  const raw = divFloor(unitCostPx * (CENTI_BPS - markupCentiBps), CENTI_BPS)
  return divFloor(raw, gridPx) * gridPx
}

/**
 * The worst price at which a hedge may fill so that the client can still be filled inside
 * the order's worst price with the least profit kept: for a client's buy the highest, for a
 * sell the lowest. The provider's commission is counted.
 */
export function hedgeLimit(
  isBuy: boolean,
  worstPricePx: Px,
  commissionBps: bigint,
  minProfitCentiBps: bigint,
): Px {
  return isBuy
    ? divFloor(
        worstPricePx * BPS * CENTI_BPS,
        (BPS + commissionBps) * (CENTI_BPS + minProfitCentiBps),
      )
    : divCeil(
        worstPricePx * BPS * CENTI_BPS,
        (BPS - commissionBps) * (CENTI_BPS - minProfitCentiBps),
      )
}

/** The better of two limits for the desk: the lower for a buy, the higher for a sell. */
export function tighter(isBuy: boolean, a: Px, b: Px): Px {
  return isBuy ? (a < b ? a : b) : a > b ? a : b
}

/** Whether a price is past an order's worst price. */
export function pastWorst(isBuy: boolean, pricePx: Px, worstPricePx: Px): boolean {
  return isBuy ? pricePx > worstPricePx : pricePx < worstPricePx
}
