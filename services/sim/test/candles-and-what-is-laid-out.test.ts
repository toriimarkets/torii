// "Nothing of a later price, or of a drill that is laid out, is shown" (docs/API.md). This file asks the candle book
// of two markets with one seed, one of them with events laid out for later, and holds every answer before an event
// begins to be the same in both: every symbol, every interval, the candles and the day's base.
//
//   A  nothing laid out.
//   B  laid out at an instant t0 of day 2, as the simulator does it (`knowUpTo`, then `addEvent`):
//        a scripted day for a stock tomorrow, with a first price far from today's and a wandering path;
//        a quiet scripted day for another stock the day after tomorrow, pinned at one price;
//        a quiet scripted day for the currency pair tomorrow, with a gap at the turn;
//        an ex-dividend day for a stock tomorrow;
//        a halt of a stock from five minutes after t0;
//   C  as B, and a fast market from ten minutes after t0.
//
// Asked: at t0, a second later, just before the halt, just before the fast market, in the last second of the day,
// and through the whole next day for the stock whose script is the day after.
// Also: a book that was asked all along and kept its ended candles answers as a book made new after the events.

import { INSTRUMENTS, STOCKS, USD_JPY, type ClockConfig } from '@desk/params'
import { describe, expect, it } from 'vitest'
import { CandleBook, Market, type CandleInterval, type MarketEvent } from '../src/index.ts'

const EPOCH = Date.UTC(2026, 10, 22)
const clock: ClockConfig = { epochMs: EPOCH, daySeconds: 1_800 }
const DAY_MS = 1_800_000
const INTERVALS: readonly CandleInterval[] = ['1m', '5m', '15m', '1h', '4h', '8h', '1d']
const at = (day: number, share: number): number => EPOCH + day * DAY_MS + Math.floor(share * DAY_MS)
const T0 = at(2, 0.21)
const [first, second, third, fourth] = STOCKS

function laidOut(source: Market, withFastMarket: boolean): MarketEvent[] {
  if (!first || !second || !third || !fourth) throw new Error('four stocks are needed')
  const far = (px: bigint, bps: bigint): bigint => (px * (10_000n + bps)) / 10_000n
  const today = (symbolId: number) => source.dayOf(symbolId, 2)
  const events: MarketEvent[] = [
    {
      kind: 'scriptedDay',
      symbolId: first.id,
      day: 3,
      waypoints: [
        { at: 0, px: far(today(first.id).basePx, 900n) },
        { at: 0.3, px: far(today(first.id).basePx, -900n) },
      ],
      quiet: false,
    },
    {
      kind: 'scriptedDay',
      symbolId: second.id,
      day: 4,
      waypoints: [{ at: 0, px: far(today(second.id).basePx, 3_000n) }],
      quiet: true,
    },
    {
      kind: 'scriptedDay',
      symbolId: USD_JPY.id,
      day: 3,
      waypoints: [
        { at: 0, px: far(today(USD_JPY.id).basePx, 700n) },
        { at: 0.5, px: far(today(USD_JPY.id).basePx, -500n) },
      ],
      quiet: true,
    },
    { kind: 'exDividend', symbolId: third.id, day: 3, amountPx: today(third.id).basePx / 20n },
    { kind: 'halt', symbolId: fourth.id, fromMs: T0 + 300_000, toMs: T0 + 600_000 },
  ]
  if (withFastMarket) {
    events.push({ kind: 'fastMarket', fromMs: T0 + 600_000, toMs: T0 + 900_000, factor: 6 })
  }
  return events
}

/** A market that has shown prices up to t0 and then has the events laid out, as a simulator adds them. */
function marketWith(withEvents: boolean, withFastMarket: boolean): Market {
  const source = new Market({ seed: 'what is laid out', clock })
  source.knowUpTo(T0)
  if (withEvents) {
    for (const event of laidOut(source, withFastMarket)) {
      source.knowUpTo(T0)
      source.addEvent(event, T0)
    }
  }
  return source
}

const answers = (book: CandleBook, nowMs: number, symbols = INSTRUMENTS.map((one) => one.id)) =>
  symbols.flatMap((symbolId) =>
    INTERVALS.map((interval) => book.candles(symbolId, interval, nowMs)),
  )

describe('candles, and what is laid out for later', () => {
  it('are the same before an event begins, whatever is laid out', () => {
    const plain = new CandleBook(marketWith(false, false), clock)
    const laid = new CandleBook(marketWith(true, false), clock)
    const fast = new CandleBook(marketWith(true, true), clock)
    let compared = 0
    const same = (other: CandleBook, nowMs: number, symbols?: number[]): void => {
      const mine = answers(plain, nowMs, symbols)
      const theirs = answers(other, nowMs, symbols)
      expect(theirs).toEqual(mine)
      compared += mine.reduce((sum, one) => sum + one.candles.length, 0)
    }
    // Up to the instant before the fast market, with everything laid out.
    for (const nowMs of [T0, T0 + 1_000, T0 + 299_999, T0 + 599_999]) same(fast, nowMs)
    // Without the fast market, through the rest of the day, the halt's time included: a halt moves no price.
    for (const nowMs of [T0 + 600_000, T0 + 900_001, at(2, 0.6), at(2, 0.9), at(3, 0) - 1])
      same(laid, nowMs)
    // The day before the script that lies two days ahead, for its stock: every hundredth of that day.
    for (let hundredth = 0; hundredth < 100; hundredth += 1) {
      same(laid, at(3, hundredth / 100) + 999, second ? [second.id] : [])
    }
    // And the scripted days do differ once they have begun: the events were taken.
    expect(answers(laid, at(3, 0.1), first ? [first.id] : [])).not.toEqual(
      answers(plain, at(3, 0.1), first ? [first.id] : []),
    )
    expect(answers(fast, T0 + 700_000)).not.toEqual(answers(plain, T0 + 700_000))
    expect(compared).toBeGreaterThan(0)
  }, 60_000)

  it('are the same from a book that kept its ended candles and from one made new after the events', () => {
    const source = marketWith(false, false)
    const old = new CandleBook(source, clock)
    // Asked all along, so that it keeps candles that ended before anything was laid out. A book is asked for the
    // present only, and the present does not go back: it is never asked for an earlier instant again.
    answers(old, T0 - 60_000)
    for (const event of laidOut(source, true)) {
      source.knowUpTo(T0)
      source.addEvent(event, T0)
    }
    const fresh = new CandleBook(marketWith(true, true), clock)
    let compared = 0
    for (const nowMs of [T0, T0 + 599_999, T0 + 700_000, T0 + 900_001, at(3, 0.4), at(4, 0.4)]) {
      const mine = answers(old, nowMs)
      expect(answers(fresh, nowMs)).toEqual(mine)
      compared += mine.reduce((sum, one) => sum + one.candles.length, 0)
    }
    expect(compared).toBeGreaterThan(0)
  }, 60_000)
})
