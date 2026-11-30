import { STARTING_VALUES, STOCKS, tickSize, type ClockConfig } from '@desk/params'
import { VirtualScheduler } from '@desk/runtime'
import { describe, expect, it } from 'vitest'
import { Simulator } from '../src/index.ts'

const EPOCH = Date.UTC(2026, 10, 22)
const clock: ClockConfig = { epochMs: EPOCH, daySeconds: 1_800 }
const DAY_MS = 1_800_000
const at = (day: number, share: number): number => EPOCH + day * DAY_MS + Math.floor(share * DAY_MS)
/** The allowance for the cost of closing a stock, in basis points of what it is worth (docs/RISK.md, section 8). */
const ALLOWANCE_BPS = Number(STARTING_VALUES.closingAllowanceBps.stock)

/** What taking every level of one side of a book costs beyond the price, in basis points of the price. */
function beyondBps(levels: readonly { px: bigint; size: bigint }[], price: bigint): number {
  const size = levels.reduce((sum, level) => sum + level.size, 0n)
  const paid = levels.reduce((sum, level) => sum + level.size * level.px, 0n)
  return (Math.abs(Number(paid) / Number(size) - Number(price)) / Number(price)) * 10_000
}

/**
 * The synthetic provider quotes a stock in three levels, one, one and a half and two and a half times its half spread
 * beyond the price, and its half spread is 12 basis points in the sessions, 25 over lunch and 40 at night. So its whole
 * depth costs 25.6 basis points beyond the price in the sessions, 51.25 over lunch and 80 at night, before the tick, and
 * up to a tick more at each level, on the grid of the level's own price: each level is put on the tick, away from the
 * price. Over lunch and at night, when only this provider quotes a stock, that is more than
 * the allowance for the cost of closing. docs/RISK.md, section 8, quotes these figures.
 */
describe("what the synthetic provider's whole depth of a stock costs beyond the price", () => {
  it.each([
    { phase: 'the morning session', share: 0.1, least: 25.6, shares: 3_000n, more: false },
    { phase: 'lunch', share: 0.3, least: 51.25, shares: 1_000n, more: true },
    { phase: 'the afternoon session', share: 0.45, least: 25.6, shares: 3_000n, more: false },
    { phase: 'the night', share: 0.8, least: 80, shares: 500n, more: true },
  ])('in $phase', ({ share, least, shares, more }) => {
    const scheduler = new VirtualScheduler(at(3, share))
    const sim = new Simulator({ seed: 'the depth of the synthetic provider', clock }, scheduler)
    for (const stock of STOCKS) {
      const book = sim.venue.bookOf('LP-S2', stock.id)
      if (!book) throw new Error(`the synthetic provider quotes no ${stock.code}`)
      const price = sim.market.priceAt(stock.id, scheduler.now())
      for (const [levels, isAsk] of [
        [book.asks, true],
        [book.bids, false],
      ] as const) {
        expect(levels.reduce((sum, level) => sum + level.size, 0n)).toBe(shares)
        const bps = beyondBps(levels, price)
        // A quote is of the price at the start of its quarter of a second: a hair either way. The grid adds a tick at
        // each level, of the price it was put on the grid from: at most the level's own for an ask, which is rounded up
        // to it, and at most the market's for a bid, which is rounded down from below the market.
        const ticks = levels.reduce(
          (sum, level) => sum + level.size * tickSize(isAsk ? level.px : price, stock.tickTable),
          0n,
        )
        const ticksBps = (Number(ticks) / Number(shares) / Number(price)) * 10_000
        expect(bps, stock.code).toBeGreaterThan(least - 0.5)
        expect(bps, stock.code).toBeLessThan(least + ticksBps + 0.5)
        expect(bps > ALLOWANCE_BPS, stock.code).toBe(more)
      }
    }
  })
})
