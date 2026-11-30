import { clockAt, STOCKS, tickSize, type ClockConfig } from '@desk/params'
import { describe, expect, it } from 'vitest'
import { Exchange, lpOf, LpQuotes, Market } from '../src/index.ts'

const EPOCH = Date.UTC(2026, 10, 22)
const clock: ClockConfig = { epochMs: EPOCH, daySeconds: 1_800 }
const DAY_MS = 1_800_000
const DAYS = 400
/** What the parameters make the whole depth cost beyond the price, before the tick, in basis points, by phase. */
const FIGURE: Record<string, number> = {
  morning: 25.6,
  lunch: 51.25,
  afternoon: 25.6,
  night: 80,
  lateNight: 80,
}
/** The shares of the whole depth, by phase. */
const WHOLE: Record<string, bigint> = {
  morning: 3_000n,
  lunch: 1_000n,
  afternoon: 3_000n,
  night: 500n,
  lateNight: 500n,
}
const SEEDS = ['the depth of the synthetic provider', 'another market', 'a third market']

/**
 * Each level of the synthetic provider is put on the tick of its own price, away from the price, so the grid adds up to
 * a tick at each level, of that level's price. What a tick is of a price depends on the price: on the stocks' table it
 * is about three basis points where they start, and five for a level just above 1,000 or 10,000 yen, which can be
 * the third level of a stock whose price is below. So the whole depth costs no more beyond the figure of the
 * parameters than the ticks of its levels, wherever prices go: here over 400 days of three markets, at one instant of
 * each phase of every third day. docs/RISK.md, section 8, says so.
 *
 * From a test of the independent review, which found the sentence before this one, "up to three more", untrue where
 * the prices go: the most beyond the figure was 4.96 basis points, in a stock at 10,005 yen.
 */
describe("what the tick adds to the cost of the synthetic provider's depth, as prices move", () => {
  it('is no more than a tick at each level, of its own price', () => {
    let looked = 0
    for (const seed of SEEDS) {
      const market = new Market({ seed, clock })
      const quotes = new LpQuotes(market, new Exchange(market))
      const lp = lpOf('LP-S2')
      for (let day = 0; day < DAYS; day += 3) {
        for (const share of [0.1, 0.3, 0.45, 0.8]) {
          const nowMs = EPOCH + day * DAY_MS + Math.floor(share * DAY_MS)
          market.knowUpTo(nowMs)
          const { phase } = clockAt(nowMs, clock)
          for (const stock of STOCKS) {
            const book = quotes.bookOf(lp, stock, nowMs)
            if (book === null) continue
            const px = market.priceAt(stock.id, nowMs)
            for (const [levels, isAsk] of [
              [book.asks, true],
              [book.bids, false],
            ] as const) {
              const size = levels.reduce((sum, level) => sum + level.size, 0n)
              // Only a side that shows its whole depth: at a limit some levels are dropped.
              if (size !== WHOLE[phase]) continue
              looked += 1
              const paid = levels.reduce((sum, level) => sum + level.size * level.px, 0n)
              const bps = (Math.abs(Number(paid) / Number(size) - Number(px)) / Number(px)) * 10_000
              const beyond = bps - (FIGURE[phase] ?? 0)
              // A tick at each level, of the price it was put on the grid from: at most the level's own for an ask, which
              // is rounded up to it, and at most the market's for a bid, which is rounded down from below the market.
              const ticks = levels.reduce(
                (sum, level) => sum + level.size * tickSize(isAsk ? level.px : px, stock.tickTable),
                0n,
              )
              const ticksBps = (Number(ticks) / Number(size) / Number(px)) * 10_000
              // A quote is of the price at the start of its quarter of a second: a hair either way.
              expect(beyond, `${stock.code} on day ${String(day)}`).toBeGreaterThan(-0.5)
              expect(beyond, `${stock.code} on day ${String(day)}`).toBeLessThan(ticksBps + 0.5)
            }
          }
        }
      }
    }
    expect(looked).toBeGreaterThan(30_000)
  }, 600_000)
})
