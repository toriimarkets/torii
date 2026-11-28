import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  BPS,
  hedgesByClass,
  INSTRUMENTS,
  RISK,
  shareOfBps,
  shareRoom,
  STARTING_VALUES,
  yen,
  type AssetClass,
  type HedgeHolding,
} from '../src/index.ts'

const FX = yen('160')
const classOf = (symbolId: number): AssetClass | undefined =>
  INSTRUMENTS.find((instrument) => instrument.id === symbolId)?.kind
const MARKS = new Map<number, bigint>([
  [1, FX],
  [2, yen(64_000)],
  [3, yen(3_200)],
  [4, yen(4_800)],
])
const priceOf = (symbolId: number) => {
  const markPx = MARKS.get(symbolId)
  return markPx === undefined ? null : { markPx, fxPx: symbolId === 1 ? markPx : FX }
}
const usd = (dollars: bigint): bigint => dollars * 1_000_000n

describe("one provider's part of the hedges of an asset class", () => {
  it('is its gross open hedge notional at the mark, in collateral, by asset class', () => {
    const holdings: HedgeHolding[] = [
      { venue: 'LP-01', symbolId: 1, size: 150_000n },
      { venue: 'LP-02', symbolId: 1, size: -50_000n },
      // Ten units of the index at 64,000 yen are 640,000 yen: 4,000 dollars.
      { venue: 'LP-01', symbolId: 2, size: 10n },
      // 1,000 shares at 3,200 yen and 500 at 4,800 yen: 20,000 and 15,000 dollars.
      { venue: 'LP-S1', symbolId: 3, size: 1_000n },
      { venue: 'LP-S1', symbolId: 4, size: -500n },
      { venue: 'LP-S2', symbolId: 3, size: -25n },
    ]
    const classes = hedgesByClass(holdings, classOf, priceOf)
    // A long and a short do not cancel: each is exposure to the provider that holds it.
    expect(classes.fx.total).toBe(usd(200_000n))
    expect(classes.fx.byVenue.get('LP-01')).toBe(usd(150_000n))
    expect(classes.fx.byVenue.get('LP-02')).toBe(usd(50_000n))
    expect(classes.index.total).toBe(usd(4_000n))
    expect(classes.index.byVenue.get('LP-01')).toBe(usd(4_000n))
    expect(classes.stock.byVenue.get('LP-S1')).toBe(usd(35_000n))
    expect(classes.stock.byVenue.get('LP-S2')).toBe(usd(500n))
    expect(classes.stock.total).toBe(usd(35_500n))
    expect(shareOfBps(usd(150_000n), classes.fx.total)).toBe(7_500n)
    expect(shareOfBps(0n, 0n)).toBe(0n)
  })

  it('leaves out a symbol with no price and a position of nothing', () => {
    const classes = hedgesByClass(
      [
        { venue: 'LP-S1', symbolId: 5, size: 300n },
        { venue: 'LP-S1', symbolId: 3, size: 0n },
        { venue: 'LP-S1', symbolId: 99, size: 300n },
      ],
      classOf,
      priceOf,
    )
    expect(classes.stock.total).toBe(0n)
    expect(classes.stock.byVenue.size).toBe(0)
  })
})

const FLOOR = usd(STARTING_VALUES.lpShareFloorUsd)
/** The currency pair and the index have twelve providers. */
const TWELVE = 12

/** What a provider holds of a class once its own leg is in it, in basis points of the class. */
const shareAfter = (part: bigint, total: bigint, leg: bigint): bigint =>
  ((part + leg) * BPS) / (total + leg)

/**
 * One provider's share of an asset class's hedges, judged after the leg it would take, in a class of
 * any size.
 *
 * From a finding of the independent review. The share was judged before the hedge and as if all of the
 * hedge landed: a provider at 49.99% of a class was given half of a hedge of 3,000,000, which left it at
 * 50.00% if the whole hedge landed and at 94.11% if only its own leg did. And with 200,000 or less in a
 * class the rule was not in force at all, so the first large hedge could leave one provider with all of it.
 */
describe("one provider's room in an asset class's hedges", () => {
  it('is half of the class with its own leg in it, and a floor that any provider may hold', () => {
    expect(RISK.lpMaxShareOfHedgesBps).toBe(5_000n)
    expect(STARTING_VALUES.lpShareFloorUsd).toBe(100_000n)
    // The review's case: 99,990 of 200,001. Its own leg may take it to half of the class with that leg in it.
    const room = shareRoom(usd(99_990n), usd(200_001n), TWELVE, FLOOR)
    expect(room).toBe(usd(200_001n) - 2n * usd(99_990n))
    if (room === null) throw new Error('the rule is in force')
    expect(shareAfter(usd(99_990n), usd(200_001n), room)).toBe(5_000n)
    // Whatever the rest of the hedge does: before, it was given 1,500,010.50 of a hedge of 3,000,000.
    expect(room).toBeLessThan(usd(1_500_010n))
  })

  it('holds in a class of 200,000 or less, where it was not in force before', () => {
    // All of a class of 200,000 at one provider: it takes nothing more. Before, it could take any hedge.
    expect(shareRoom(usd(200_000n), usd(200_000n), TWELVE, FLOOR)).toBe(0n)
    // A class that holds nothing yet: any leg would be all of it, so the floor is what a provider may take.
    expect(shareRoom(0n, 0n, TWELVE, FLOOR)).toBe(FLOOR)
    // A young class: up to the floor, whatever the share.
    expect(shareRoom(usd(30_000n), usd(50_000n), TWELVE, FLOOR)).toBe(usd(70_000n))
    // At the floor: nothing more until the class is large enough for half of it to be more.
    expect(shareRoom(FLOOR, usd(150_000n), TWELVE, FLOOR)).toBe(0n)
    expect(shareRoom(FLOOR, usd(250_000n), TWELVE, FLOOR)).toBe(usd(50_000n))
  })

  it('is not in force where too few providers hedge a class: stocks have two', () => {
    expect(STARTING_VALUES.lpShareMinProviders).toBe(3)
    expect(shareRoom(usd(5_000_000n), usd(5_000_000n), 2, FLOOR)).toBeNull()
    expect(shareRoom(usd(5_000_000n), usd(5_000_000n), 3, FLOOR)).toBe(0n)
  })

  it('leaves every provider that takes all of its room inside its share or the floor, and no unit more', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: usd(10_000_000n) }),
        fc.bigInt({ min: 0n, max: usd(10_000_000n) }),
        (a, b) => {
          const [part, total] = a <= b ? [a, b] : [b, a]
          const room = shareRoom(part, total, TWELVE, FLOOR)
          if (room === null) return false
          const inside = (leg: bigint): boolean =>
            part + leg <= FLOOR || (part + leg) * BPS <= RISK.lpMaxShareOfHedgesBps * (total + leg)
          // A provider with no room takes nothing, though it may hold more than either already: nothing is
          // moved between providers to bring a share down. Its room keeps it inside, and one unit more not.
          return room === 0n ? !inside(1n) : inside(room) && !inside(room + 1n)
        },
      ),
    )
  })
})
