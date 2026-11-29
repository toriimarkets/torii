// What one answer of the candle book costs the simulator, which works it out on its one thread while the engine and
// the risk kernel ask it for the feed twice a second. A candle walks the path of the time it covers, a step at a time,
// and candles that have ended are kept, so the first answer of a book that has kept nothing walks the most: a
// simulator that starts again has kept nothing.
//
// On a market four hundred simulated days old, for the currency pair, the index and a stock, at every interval: the
// first answer walks no more than sixty days of the path, whatever the interval, and the next answer, a second later,
// no more than one candle again. Counted, not timed: the price of each step walked is looked up once, and so is the
// open of each candle.

import { INSTRUMENTS, type ClockConfig } from '@desk/params'
import { describe, expect, it } from 'vitest'
import {
  CANDLE_INTERVALS,
  CandleBook,
  Market,
  MOST_DAYS,
  mostCandlesOf,
  type CandleInterval,
} from '../src/index.ts'

const EPOCH = Date.UTC(2026, 10, 22)
const clock: ClockConfig = { epochMs: EPOCH, daySeconds: 1_800 }
/** A market older than the desk's needs: a live one is three hundred simulated days old in five days. */
const DAY = 400
const NOW = EPOCH + DAY * 1_800_000 + 700_000

describe('what a first answer costs the simulator', () => {
  it('is sixty days of the path at the most, whatever the interval, and the next answer one candle', () => {
    const market = new Market({ seed: 'what a first answer costs', clock })
    market.knowUpTo(NOW)
    // Every price the book looks up, counted.
    let looked = 0
    const priceAt = market.priceAt.bind(market)
    market.priceAt = (symbolId: number, nowMs: number) => {
      looked += 1
      return priceAt(symbolId, nowMs)
    }
    const book = new CandleBook(market, clock)
    const intervals = Object.keys(CANDLE_INTERVALS) as CandleInterval[]
    for (const kind of ['fx', 'index', 'stock'] as const) {
      const instrument = INSTRUMENTS.find((one) => one.kind === kind)
      if (!instrument) throw new Error(`no ${kind} is listed`)
      for (const interval of intervals) {
        looked = 0
        const first = book.candles(instrument.id, interval, NOW)
        expect(first.candles, `${kind} ${interval}`).toHaveLength(mostCandlesOf(interval))
        expect(looked, `${kind} ${interval}`).toBeLessThanOrEqual(
          MOST_DAYS * market.stepsPerDay + first.candles.length,
        )
        looked = 0
        const next = book.candles(instrument.id, interval, NOW + 1_000)
        expect(looked, `${kind} ${interval}, a second later`).toBeLessThanOrEqual(
          market.stepsPerDay + 2,
        )
        // What had ended is answered again as it was.
        const before = new Map(first.candles.map((candle) => [candle.startMs, candle]))
        for (const candle of next.candles) {
          const was = before.get(candle.startMs)
          if (was !== undefined && candle.endMs <= NOW) expect(candle).toEqual(was)
        }
      }
    }
  }, 60_000)
})
