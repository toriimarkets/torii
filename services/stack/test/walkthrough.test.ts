import { passesByItself, TRY_AGAIN } from '@desk/sdk'
import { describe, expect, it } from 'vitest'

/**
 * A client that needs an order filled sends it again after a refusal that passes by itself, and
 * not after one that lasts. `CLOSE_ONLY` is both: all night, and the second in which the
 * positions of a stock are counted against a new scenario. The desk's words tell them apart.
 *
 * The walk-through sent an order again after three reasons and took every `CLOSE_ONLY` for one
 * that lasts. On a slow machine an order of its demo path met a count, was refused once and
 * stayed unfilled, and the steps after it told a story that had not happened.
 */
describe('a refusal that passes by itself', () => {
  it('is one for a price that moved, a hedge that no provider filled, and a second with too much in it', () => {
    for (const reason of ['PRICE_MOVED', 'HEDGE_UNAVAILABLE', 'RATE_LIMIT'] as const) {
      expect(passesByItself({ reason, detail: 'Whatever it says.' })).toBe(true)
    }
  })

  it('is one that says so: a stock whose positions are being counted', () => {
    expect(
      passesByItself({
        reason: 'CLOSE_ONLY',
        detail: `The price has moved since this side of the stock was last counted. It is being counted again. ${TRY_AGAIN}`,
      }),
    ).toBe(true)
    expect(
      passesByItself({
        reason: 'CLOSE_ONLY',
        detail: `The positions of this stock are being counted against its new scenario. ${TRY_AGAIN}`,
      }),
    ).toBe(true)
  })

  it('is not one that lasts: the night, a frozen symbol, a budget that is full', () => {
    expect(
      passesByItself({ reason: 'CLOSE_ONLY', detail: 'Stocks open in the day session only.' }),
    ).toBe(false)
    expect(passesByItself({ reason: 'FROZEN', detail: 'The desk is paused.' })).toBe(false)
    expect(
      passesByItself({ reason: 'BUDGET_FULL', detail: 'The budget of this side is used up.' }),
    ).toBe(false)
    expect(
      passesByItself({
        reason: 'MARGIN_INSUFFICIENT',
        detail: 'There is not enough free collateral.',
      }),
    ).toBe(false)
  })
})
