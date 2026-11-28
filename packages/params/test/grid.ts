import { MIN_PRICE_PX, tickSize, yen, type Px, type TickTableId } from '../src/index.ts'

/**
 * Every tick is walked up to here. The rows of the limit table above it are checked at their
 * edges: a walk of every tick up to the table's last row would be a hundred times as long.
 */
const WALK_BELOW_PX = yen(150_000)

/** Every price on the tick grid from 1 yen up to, but not including, 150,000 yen. */
export function gridBases(table: TickTableId): Px[] {
  const bases: Px[] = []
  for (let px = MIN_PRICE_PX; px < WALK_BELOW_PX; px += tickSize(px + 1n, table)) bases.push(px)
  return bases
}
