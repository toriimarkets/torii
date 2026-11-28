import { ONCHAIN } from '@desk/params'
import type { Terms } from '@desk/sdk'
import { describe, expect, it } from 'vitest'
import { beyondTheBand } from '../src/api/desk-api.ts'

/** A day's band of 100 to 120 yen, rolled for today, with no limit to be widened. */
const TERMS = {
  bandDay: 4n,
  today: 4n,
  low: 1_000_000n,
  high: 1_200_000n,
  wideUp: false,
  wideDown: false,
} as unknown as Terms

/** The day ends an hour from the order's expiry. */
const EXPIRY = 1_000n
const DAY_ENDS_AT_MS = (Number(EXPIRY) + 3_600) * 1_000

describe('an order whose worst price no fill can reach', () => {
  it('is a sale above the upper limit, or a purchase below the lower one', () => {
    const sale = { isBuy: false, worstPrice: 1_200_001n, expiry: EXPIRY }
    const purchase = { isBuy: true, worstPrice: 999_999n, expiry: EXPIRY }
    expect(beyondTheBand(sale, TERMS, DAY_ENDS_AT_MS)).toBe(true)
    expect(beyondTheBand(purchase, TERMS, DAY_ENDS_AT_MS)).toBe(true)
  })

  it('is not one whose worst price a fill at the limit meets, nor one beyond the other end', () => {
    for (const order of [
      { isBuy: false, worstPrice: 1_200_000n, expiry: EXPIRY },
      { isBuy: true, worstPrice: 1_000_000n, expiry: EXPIRY },
      // A sale at any price, or a purchase at any price: what a client sends to get out.
      { isBuy: false, worstPrice: 0n, expiry: EXPIRY },
      { isBuy: true, worstPrice: 10_000_000n, expiry: EXPIRY },
    ]) {
      expect(beyondTheBand(order, TERMS, DAY_ENDS_AT_MS)).toBe(false)
    }
  })

  it('is told only while the band cannot change for it: rolled for today, and settled before the day ends', () => {
    const sale = { isBuy: false, worstPrice: 2_000_000n, expiry: EXPIRY }
    // The day's band is not set yet: the roll may set another.
    expect(beyondTheBand(sale, { ...TERMS, bandDay: 3n }, DAY_ENDS_AT_MS)).toBe(false)
    // A fill of it may settle until 30 seconds after its expiry: a day that ends before that may roll under it.
    const settledBy = (Number(EXPIRY) + ONCHAIN.maxSettleDelaySeconds) * 1_000
    expect(beyondTheBand(sale, TERMS, settledBy)).toBe(false)
    expect(beyondTheBand(sale, TERMS, settledBy + 1)).toBe(true)
  })

  it('is not told on the side of a stock whose limit is widened today, after two closes at it', () => {
    const sale = { isBuy: false, worstPrice: 2_000_000n, expiry: EXPIRY }
    const purchase = { isBuy: true, worstPrice: 500_000n, expiry: EXPIRY }
    expect(beyondTheBand(sale, { ...TERMS, wideUp: true }, DAY_ENDS_AT_MS)).toBe(false)
    expect(beyondTheBand(purchase, { ...TERMS, wideUp: true }, DAY_ENDS_AT_MS)).toBe(true)
    expect(beyondTheBand(purchase, { ...TERMS, wideDown: true }, DAY_ENDS_AT_MS)).toBe(false)
  })
})
