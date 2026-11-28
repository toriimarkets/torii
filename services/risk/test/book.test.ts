import { describe, expect, it } from 'vitest'
import { applyFill, EMPTY_BOOK, opens, type BookChange } from '../src/index.ts'

const buy = (size: bigint, price: bigint, margin = 0n): BookChange => ({
  isBuy: true,
  size,
  price,
  margin,
  notional: margin * 4n,
  usage: margin / 2n,
  second: margin,
})
const sell = (size: bigint, price: bigint): BookChange => ({
  isBuy: false,
  size,
  price,
  margin: 0n,
  notional: 0n,
  usage: 0n,
})

describe('a position as the kernel reasons about it', () => {
  it('opens on a fill of its own side and reduces on one of the other', () => {
    expect(opens(EMPTY_BOOK, true)).toBe(true)
    expect(opens(EMPTY_BOOK, false)).toBe(true)
    const long = applyFill(EMPTY_BOOK, buy(100n, 34_180_000n, 400n))
    expect(opens(long, true)).toBe(true)
    expect(opens(long, false)).toBe(false)
  })

  it('averages its entry against itself when it grows: up for a long, down for a short', () => {
    const long = applyFill(
      applyFill(EMPTY_BOOK, buy(100n, 34_180_000n, 400n)),
      buy(200n, 34_190_001n, 800n),
    )
    // (100 x 3,418 + 200 x 3,419.0001) / 300 is 3,418.6667333..., rounded up.
    expect(long).toEqual({
      size: 300n,
      entryPx: 34_186_668n,
      margin: 1_200n,
      notional: 4_800n,
      usage: 600n,
      second: 1_200n,
    })
    const short = applyFill(applyFill(EMPTY_BOOK, { ...sell(100n, 34_180_000n), margin: 400n }), {
      ...sell(200n, 34_190_001n),
      margin: 800n,
    })
    expect(short.size).toBe(-300n)
    expect(short.entryPx).toBe(34_186_667n)
  })

  it('releases margin, notional and usage in proportion when it shrinks', () => {
    const long = applyFill(EMPTY_BOOK, buy(300n, 34_180_000n, 1_201n))
    const after = applyFill(long, sell(100n, 34_000_000n))
    // A third goes, rounded down, as in the contract. The entry price stays.
    expect(after).toEqual({
      size: 200n,
      entryPx: 34_180_000n,
      margin: 1_201n - 400n,
      notional: 4_804n - 1_601n,
      usage: 600n - 200n,
      second: 1_201n - 400n,
    })
    expect(applyFill(after, sell(200n, 34_000_000n))).toBe(EMPTY_BOOK)
  })

  it('never goes through zero', () => {
    const long = applyFill(EMPTY_BOOK, buy(100n, 34_180_000n, 400n))
    expect(() => applyFill(long, sell(101n, 34_180_000n))).toThrow('through zero')
  })
})
