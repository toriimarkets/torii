import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { clientPrice, hedgeLimit, pastWorst, tighter } from '../src/index.ts'

describe("the client's price", () => {
  it('is the hedge cost plus the markup for a buy, on the grid, rounded up', () => {
    // 3,001 yen plus 10 basis points is 3,004.001: on a 0.1 yen grid, 3,004.1.
    expect(clientPrice(true, 30_010_000n, 1_000n, 1_000n)).toBe(30_041_000n)
    // 159.730 plus half a basis point is 159.7379865: on a 0.001 yen grid, 159.738.
    expect(clientPrice(true, 1_597_300n, 50n, 10n)).toBe(1_597_380n)
  })

  it('is the hedge cost less the markup for a sell, rounded down', () => {
    expect(clientPrice(false, 30_010_000n, 1_000n, 1_000n)).toBe(29_979_000n)
    expect(clientPrice(false, 1_597_300n, 50n, 10n)).toBe(1_597_220n)
  })

  it('is never better for the client than the hedge cost', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 10_000n, max: 1_500_000_000n }),
        fc.bigInt({ min: 0n, max: 5_000n }),
        fc.constantFrom(10n, 1_000n, 10_000n),
        (cost, markup, grid) =>
          clientPrice(true, cost, markup, grid) >= cost &&
          clientPrice(false, cost, markup, grid) <= cost &&
          clientPrice(true, cost, markup, grid) % grid === 0n,
      ),
    )
  })
})

describe('the limit of a hedge', () => {
  it("leaves room under the client's worst price for commission and the least profit", () => {
    // Worst price 3,010. Commission 3 bps, least profit 2 bps: the hedge may pay 3,008.4955 at most.
    const limit = hedgeLimit(true, 30_100_000n, 3n, 200n)
    expect(limit).toBe(30_084_955n)
    // At that limit the cost with commission, plus the least profit, is still inside the worst price.
    const cost = (limit * 10_003n) / 10_000n
    expect((cost * 1_000_200n) / 1_000_000n).toBeLessThanOrEqual(30_100_000n)
  })

  it('for a sell is above the worst price by the same room', () => {
    const limit = hedgeLimit(false, 30_100_000n, 3n, 200n)
    expect(limit).toBe(30_115_056n)
    const proceeds = (limit * 9_997n) / 10_000n
    expect((proceeds * 999_800n) / 1_000_000n).toBeGreaterThanOrEqual(30_099_999n)
  })

  it('means a fill inside it never costs the desk money', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1_000_000n, max: 1_500_000_000n }),
        fc.bigInt({ min: 0n, max: 10n }),
        fc.bigInt({ min: 1n, max: 2_000n }),
        fc.boolean(),
        (worst, commissionBps, minProfit, isBuy) => {
          const limit = hedgeLimit(isBuy, worst, commissionBps, minProfit)
          // The hedge fills at its limit, the worst case. The client is filled at the worst price.
          const cost = isBuy
            ? (limit * (10_000n + commissionBps) + 9_999n) / 10_000n
            : (limit * (10_000n - commissionBps)) / 10_000n
          return isBuy ? cost <= worst : cost >= worst
        },
      ),
    )
  })

  it('takes the tighter of two limits, and knows when a price is past the worst', () => {
    expect(tighter(true, 100n, 90n)).toBe(90n)
    expect(tighter(false, 100n, 90n)).toBe(100n)
    expect(pastWorst(true, 101n, 100n)).toBe(true)
    expect(pastWorst(true, 100n, 100n)).toBe(false)
    expect(pastWorst(false, 99n, 100n)).toBe(true)
    expect(pastWorst(false, 100n, 100n)).toBe(false)
  })
})
