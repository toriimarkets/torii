import { JAPAN_225, STOCKS, type ClockConfig } from '@desk/params'
import { describe, expect, it } from 'vitest'
import { DEFAULT_VOLATILITY, Market } from '../src/market.ts'

const CLOCK: ClockConfig = { epochMs: 1_700_000_000_000, daySeconds: 1_800 }
const DAY_MS = CLOCK.daySeconds * 1_000
const DAYS = 300
/** A day in 180 steps: the shares of the day are those of a day in 1,800, at a tenth of the work. */
const STEPS = 180
const SEEDS = ['a-seed-of-the-test-only', '5f1c0a77d1b94e0c8c2a6e3a9b1d4f60']
/** Shares of the simulated day: the middle of the morning session, and the stock market's close. */
const MID_MORNING = 0.15
const CLOSE = 0.6

/** How two series move together: 1 if one says the other, 0 if it says nothing of it. */
function correlation(pairs: readonly (readonly [number, number])[]): number {
  let sumXY = 0
  let sumXX = 0
  let sumYY = 0
  for (const [x, y] of pairs) {
    sumXY += x * y
    sumXX += x * x
    sumYY += y * y
  }
  return sumXY / Math.sqrt(sumXX * sumYY)
}

/** What anybody can see of one day at a share of it, and what comes after. Returns are shares of the price. */
function look(market: Market, day: number, share: number) {
  const at = (symbolId: number, when: number): number =>
    Number(market.priceAt(symbolId, CLOCK.epochMs + day * DAY_MS + Math.floor(when * DAY_MS)))
  const index = market.dayOf(JAPAN_225.id, day)
  const indexNow = at(JAPAN_225.id, share)
  const stocks = STOCKS.map((stock) => {
    const open = Number(market.dayOf(stock.id, day).openPx)
    const now = at(stock.id, share)
    return {
      soFar: now / open - 1,
      toTheClose: Number(market.dayOf(stock.id, day).closePx) / now - 1,
    }
  })
  return {
    stocksSoFar: stocks.reduce((sum, stock) => sum + stock.soFar, 0) / stocks.length,
    stocks,
    indexSoFar: indexNow / Number(index.openPx) - 1,
    indexToTheClose: at(JAPAN_225.id, CLOSE) / indexNow - 1,
    indexToTheEnd: Number(index.nextOpenPx) / indexNow - 1,
  }
}

/**
 * Nothing that is public says where a price goes next.
 *
 * From a finding of the independent review. One number a day decided where Japan 225 ended the
 * simulated day and was half of every stock's move to its close, which comes twelve minutes
 * earlier. So at the stock market's close the ten stocks' returns said where the index would be
 * when the day ended: the review measured a forecast that moved with the outcome at 0.74 to
 * 0.78, and a rule that was right on nine days in ten. A client's gain on such a trade is paid
 * out of desk capital.
 *
 * The whole market's number now moves every stock and the index at the same steps, and what
 * the index does after the close comes from a stream of its own.
 */
describe.each(SEEDS)('what public prices say of prices to come, on the seed %s', (seed) => {
  const market = new Market({ seed, clock: CLOCK, stepsPerDay: STEPS })
  const sigmaIndex = DEFAULT_VOLATILITY.indexBps / 10_000
  const sigmaStock = DEFAULT_VOLATILITY.stockSessionBps / 10_000
  const atTheClose = Array.from({ length: DAYS }, (_unused, day) => look(market, day, CLOSE))
  const midMorning = Array.from({ length: DAYS }, (_unused, day) => look(market, day, MID_MORNING))

  it('the ten closes do not say where the index ends the day', () => {
    // The review's forecast of what the index still does, from the stocks' day and the index's own so far.
    const forecast = (one: (typeof atTheClose)[number]): number =>
      (1.143 * one.stocksSoFar) / sigmaStock - (0.571 * one.indexSoFar) / sigmaIndex
    const moved = correlation(atTheClose.map((one) => [forecast(one), one.indexToTheEnd]))
    // Without a link the figure of 300 days is within 0.06 of nothing, two times in three.
    expect(Math.abs(moved)).toBeLessThan(0.2)

    // The review's rule: buy the index at the close if the forecast is up by a quarter of a day's move,
    // sell it if it is down by as much.
    const traded = atTheClose.filter((one) => Math.abs(forecast(one)) > 0.25)
    const right = traded.filter((one) => forecast(one) > 0 === one.indexToTheEnd > 0)
    expect(traded.length).toBeGreaterThan(DAYS / 4)
    expect(right.length / traded.length).toBeGreaterThan(0.4)
    expect(right.length / traded.length).toBeLessThan(0.6)
  })

  it('the stocks of the morning do not say what the index does until the close, nor the index what a stock does', () => {
    const stocksThenIndex = correlation(
      midMorning.map((one) => [one.stocksSoFar, one.indexToTheClose]),
    )
    expect(Math.abs(stocksThenIndex)).toBeLessThan(0.2)
    const indexThenStocks = correlation(
      midMorning.flatMap((one) =>
        one.stocks.map((stock) => [one.indexSoFar, stock.toTheClose] as const),
      ),
    )
    expect(Math.abs(indexThenStocks)).toBeLessThan(0.1)
    // Nor do nine stocks say what the tenth does next.
    const othersThenOne = correlation(
      midMorning.flatMap((one) =>
        one.stocks.map(
          (stock) =>
            [
              (one.stocksSoFar * one.stocks.length - stock.soFar) / (one.stocks.length - 1),
              stock.toTheClose,
            ] as const,
        ),
      ),
    )
    expect(Math.abs(othersThenOne)).toBeLessThan(0.1)
  })

  it('the index and the stocks still move together while both trade', () => {
    // What they do in the same stretch of time is linked, as before: the whole market moves both.
    const together = correlation(
      atTheClose.map((one, day) => [
        one.stocksSoFar - (midMorning[day]?.stocksSoFar ?? 0),
        (1 + one.indexSoFar) / (1 + (midMorning[day]?.indexSoFar ?? 0)) - 1,
      ]),
    )
    expect(together).toBeGreaterThan(0.5)
  })
})
