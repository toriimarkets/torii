import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  hedgeLevels,
  midOf,
  sweep,
  unitCost,
  type PriceSource,
  type SourceBook,
} from '../src/index.ts'

const source = (id: string, overrides: Partial<PriceSource> = {}): PriceSource => ({
  id,
  sourceClass: 'bank',
  tradable: true,
  commissionBps: 0n,
  lotSize: 1n,
  firm: false,
  latencyMs: 10,
  ...overrides,
})
const book = (
  sourceId: string,
  bids: [bigint, bigint][],
  asks: [bigint, bigint][],
): SourceBook => ({
  sourceId,
  symbolId: 3,
  timeMs: 0,
  bids: bids.map(([px, size]) => ({ px, size })),
  asks: asks.map(([px, size]) => ({ px, size })),
})

// A stock at about 3,418 yen. One provider fills at the exchange book in board lots for
// 3 bps; the other makes a wider price for any size.
const dma = source('LP-S1', { sourceClass: 'dma', commissionBps: 3n, lotSize: 100n })
const synthetic = source('LP-S2', { sourceClass: 'synthetic' })
const feed = source('EXCHANGE', { sourceClass: 'exchange', tradable: false })
const books = [
  { source: feed, book: book('EXCHANGE', [[34_170_000n, 5_000n]], [[34_180_000n, 5_000n]]) },
  {
    source: dma,
    book: book(
      'LP-S1',
      [
        [34_170_000n, 2_000n],
        [34_160_000n, 3_000n],
      ],
      [
        [34_180_000n, 200n],
        [34_190_000n, 3_000n],
      ],
    ),
  },
  { source: synthetic, book: book('LP-S2', [[34_130_000n, 3_000n]], [[34_220_000n, 3_000n]]) },
]

describe('the hedgeable book', () => {
  it('merges what can be traded, cheapest first, commission counted', () => {
    const asks = hedgeLevels('buy', books)
    expect(asks.map((level) => [level.sourceId, level.px])).toEqual([
      ['LP-S1', 34_180_000n],
      ['LP-S1', 34_190_000n],
      ['LP-S2', 34_220_000n],
    ])
    const bids = hedgeLevels('sell', books)
    expect(bids.map((level) => [level.sourceId, level.px])).toEqual([
      ['LP-S1', 34_170_000n],
      ['LP-S1', 34_160_000n],
      ['LP-S2', 34_130_000n],
    ])
    // The exchange's own feed is not there: it cannot be traded.
    expect(asks.some((level) => level.sourceId === 'EXCHANGE')).toBe(false)
  })

  it('ranks a level by what it costs with commission, not by its price', () => {
    const dear = source('A', { commissionBps: 10n })
    const plain = source('B')
    const levels = hedgeLevels('buy', [
      { source: dear, book: book('A', [], [[1_000_000n, 10n]]) },
      { source: plain, book: book('B', [], [[1_000_500n, 10n]]) },
    ])
    // 1,000,000 plus 10 bps is 1,001,000: dearer than 1,000,500.
    expect(levels.map((level) => level.sourceId)).toEqual(['B', 'A'])
    const sells = hedgeLevels('sell', [
      { source: dear, book: book('A', [[1_000_500n, 10n]], []) },
      { source: plain, book: book('B', [[1_000_000n, 10n]], []) },
    ])
    // 1,000,500 less 10 bps is 999,499.5: worse than 1,000,000.
    expect(sells.map((level) => level.sourceId)).toEqual(['B', 'A'])
  })

  it('covers 350 shares with three board lots at the exchange and fifty elsewhere', () => {
    const swept = sweep(hedgeLevels('buy', books), 350n)
    expect(swept.size).toBe(350n)
    expect(swept.legs).toEqual([
      { sourceId: 'LP-S1', size: 300n, limitPx: 34_190_000n },
      { sourceId: 'LP-S2', size: 50n, limitPx: 34_220_000n },
    ])
    expect(swept.notionalPx).toBe(200n * 34_180_000n + 100n * 34_190_000n + 50n * 34_220_000n)
    // 3 bps on the two exchange levels, each rounded up.
    expect(swept.commissionPx).toBe(
      (200n * 34_180_000n * 3n + 9_999n) / 10_000n + (100n * 34_190_000n * 3n) / 10_000n,
    )
  })

  it('covers what it can and says how much that was', () => {
    const thin = [{ source: dma, book: book('LP-S1', [], [[34_180_000n, 250n]]) }]
    // 250 on offer, in board lots: 200.
    expect(sweep(hedgeLevels('buy', thin), 1_000n)).toMatchObject({
      size: 200n,
      legs: [{ sourceId: 'LP-S1', size: 200n }],
    })
    expect(sweep(hedgeLevels('buy', thin), 50n)).toMatchObject({ size: 0n, legs: [] })
    expect(sweep([], 100n)).toEqual({ size: 0n, notionalPx: 0n, commissionPx: 0n, legs: [] })
  })

  it('prices a unit against the desk: up for a buy, down for a sell', () => {
    const buy = sweep(hedgeLevels('buy', books), 300n)
    const sell = sweep(hedgeLevels('sell', books), 300n)
    expect(unitCost('buy', buy)).toBe((buy.notionalPx + buy.commissionPx + 299n) / 300n)
    expect(unitCost('sell', sell)).toBe((sell.notionalPx - sell.commissionPx) / 300n)
    expect(unitCost('buy', buy)).toBeGreaterThan(34_180_000n)
    expect(unitCost('sell', sell)).toBeLessThan(34_170_000n)
    expect(() => unitCost('buy', sweep([], 100n))).toThrow(RangeError)
  })

  it('never costs less than the best level, and never covers more than was asked', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(
            fc.bigInt({ min: 1_000_000n, max: 1_100_000n }),
            fc.bigInt({ min: 1n, max: 5_000n }),
          ),
          {
            minLength: 1,
            maxLength: 6,
          },
        ),
        fc.bigInt({ min: 1n, max: 20_000n }),
        fc.constantFrom(1n, 100n),
        (asks, size, lotSize) => {
          const provider = source('A', { lotSize, commissionBps: 3n })
          const sorted = [...asks].sort((a, b) => (a[0] < b[0] ? -1 : 1))
          const levels = hedgeLevels('buy', [{ source: provider, book: book('A', [], sorted) }])
          const swept = sweep(levels, size)
          const total = swept.legs.reduce((sum, leg) => sum + leg.size, 0n)
          if (swept.size === 0n) return total === 0n
          return (
            swept.size <= size &&
            total === swept.size &&
            swept.size % lotSize === 0n &&
            unitCost('buy', swept) >= (sorted[0]?.[0] ?? 0n)
          )
        },
      ),
    )
  })
})

describe('the middle of a book', () => {
  it('is between the best bid and the best ask, or the one side there is', () => {
    expect(midOf(book('A', [[100n, 1n]], [[104n, 1n]]))).toBe(102n)
    // At a price limit one side is empty.
    expect(midOf(book('A', [[100n, 1n]], []))).toBe(100n)
    expect(midOf(book('A', [], [[104n, 1n]]))).toBe(104n)
    expect(midOf(book('A', [], []))).toBeNull()
  })
})
