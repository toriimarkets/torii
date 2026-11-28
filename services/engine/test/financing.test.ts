import { describe, expect, it } from 'vitest'
import { borrowBpsOf } from '../src/index.ts'

/**
 * What a client's short is charged for borrowing.
 *
 * From a finding of the independent review. The desk spread what it paid for borrowing over the
 * shares its clients were short. Once it had borrowed more than that, for a takeover book or for a
 * short of its own, a client was charged more than any provider asks: with a provider at 150 basis
 * points from 103% of the clients' shorts on, with one at 40 from four times. The risk kernel signs
 * no more than the dearest provider's fee, so it refused the day's batch, the engine tried again
 * every half minute, and no interest of that batch or of those after it was charged.
 */
describe('the borrow fee a short is charged', () => {
  const at = (size: bigint, feeBps: bigint) => ({ size, feeBps })

  it('is what the desk pays, spread over the shares its clients are short', () => {
    // Clients are short 1,000 and the desk has borrowed all of them at 150.
    expect(borrowBpsOf([at(-1_000n, 150n)], 1_000n)).toBe(150n)
    // 600 of them are covered by other clients' longs: 400 borrowed, and the cost is shared by all shorts.
    expect(borrowBpsOf([at(-400n, 150n)], 1_000n)).toBe(60n)
    // Two providers at different fees, and a long hedge that borrows nothing.
    expect(borrowBpsOf([at(-300n, 150n), at(-100n, 40n), at(500n, 150n)], 1_000n)).toBe(49n)
    expect(borrowBpsOf([at(700n, 150n)], 1_000n)).toBe(0n)
    expect(borrowBpsOf([], 0n)).toBe(0n)
  })

  it('is no more than borrowing a share costs, when the desk has borrowed more than its clients are short', () => {
    // 103% of the clients' shorts at 150: the three shares on top are the desk's own to pay for.
    expect(borrowBpsOf([at(-1_030n, 150n)], 1_000n)).toBe(150n)
    // Four times the clients' shorts at 40: a client pays 40, not 160.
    expect(borrowBpsOf([at(-4_000n, 40n)], 1_000n)).toBe(40n)
    // Never above the dearest provider, whatever the desk holds for itself.
    for (const own of [0n, 1n, 500n, 5_000n, 1_000_000n]) {
      const fee = borrowBpsOf([at(-(700n + own), 150n), at(-300n, 40n)], 1_000n)
      expect(fee).toBeLessThanOrEqual(150n)
      expect(fee).toBeGreaterThanOrEqual(40n)
    }
  })
})
