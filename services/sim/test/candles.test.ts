import { clockAt, STOCKS, USD_JPY, type ClockConfig } from '@desk/params'
import { describe, expect, it } from 'vitest'
import { CandleBook, Market, MOST_CANDLES, MOST_DAYS, type CandleInterval } from '../src/index.ts'

const EPOCH = Date.UTC(2026, 10, 22)
const clock: ClockConfig = { epochMs: EPOCH, daySeconds: 1_800 }
const DAY_MS = 1_800_000
const TOYOTA = 3
const KIOXIA = STOCKS.find((stock) => stock.code === '285A')?.id ?? 12

const market = (): Market => new Market({ seed: 'candles', clock })
/** The instant `share` of the way through a day. */
const at = (day: number, share: number): number => EPOCH + day * DAY_MS + Math.floor(share * DAY_MS)

/** The price at every step of the path inside an interval, worked out one step at a time. */
function stepsIn(source: Market, symbolId: number, startMs: number, endMs: number): bigint[] {
  const prices: bigint[] = [source.priceAt(symbolId, startMs)]
  const dayStart = EPOCH + Math.floor((startMs - EPOCH) / DAY_MS) * DAY_MS
  const stepMs = DAY_MS / source.stepsPerDay
  for (let step = Math.floor((startMs - dayStart) / stepMs) + 1; ; step += 1) {
    const instant = Math.ceil(dayStart + step * stepMs)
    if (instant >= endMs) break
    prices.push(source.priceAt(symbolId, instant))
  }
  return prices
}

describe('candles of the simulated price', () => {
  it('end at the time asked and never show a price after it', () => {
    const source = market()
    const book = new CandleBook(source, clock)
    const now = at(3, 0.4321)
    for (const interval of ['1m', '5m', '15m', '1h', '4h', '8h', '1d'] as const) {
      const { candles, asOfMs } = book.candles(TOYOTA, interval, now)
      const last = candles.at(-1)
      expect(asOfMs).toBe(now)
      expect(last?.close).toBe(source.priceAt(TOYOTA, now))
      for (const candle of candles) expect(candle.startMs).toBeLessThanOrEqual(now)
    }
  })

  it('are the open, the highest, the lowest and the last price of the path in each interval', () => {
    const source = market()
    const book = new CandleBook(source, clock)
    const now = at(2, 0.73)
    const { candles } = book.candles(USD_JPY.id, '5m', now)
    for (const candle of candles) {
      const prices = stepsIn(source, USD_JPY.id, candle.startMs, Math.min(candle.endMs, now + 1))
      expect(candle.open).toBe(prices[0])
      expect(candle.close).toBe(prices.at(-1))
      expect(candle.high).toBe(prices.reduce((a, b) => (b > a ? b : a)))
      expect(candle.low).toBe(prices.reduce((a, b) => (b < a ? b : a)))
    }
  })

  it('count simulated minutes by the simulated clock, from each morning open, and a day is one candle', () => {
    const book = new CandleBook(market(), clock)
    const days = book.candles(TOYOTA, '1d', at(5, 0.2)).candles
    expect(days.map((candle) => [candle.startMs, candle.endMs])).toEqual(
      [0, 1, 2, 3, 4, 5].map((day) => [EPOCH + day * DAY_MS, EPOCH + (day + 1) * DAY_MS]),
    )
    /** Simulated minutes after the morning open at an instant, by the clock every service and page shows. */
    const minutesAt = (ms: number): number =>
      Math.floor(clockAt(ms, clock).jstSeconds / 60) - 9 * 60
    for (const [interval, minutes] of [
      ['1m', 1],
      ['5m', 5],
      ['15m', 15],
    ] as const) {
      const candles = book.candles(TOYOTA, interval, at(2, 0.9)).candles
      for (const [index, candle] of candles.entries()) {
        // Each begins at the first moment the clock shows its minute, and ends where the next begins.
        expect(minutesAt(candle.startMs) % minutes).toBe(0)
        // The moment before belongs to the minute before: of the day before, at a morning open.
        if (candle.startMs > EPOCH) {
          expect(minutesAt(candle.startMs - 1)).toBe((minutesAt(candle.startMs) + 1_439) % 1_440)
        }
        const next = candles[index + 1]
        if (next) expect(candle.endMs).toBe(next.startMs)
      }
    }
    // The phases do not run at one speed: fifteen minutes of the morning session take longer than fifteen of the night.
    const quarter = book.candles(TOYOTA, '15m', at(3, 0.999)).candles
    const lengthAt = (share: number): number => {
      const instant = at(3, share)
      const candle = quarter.find((one) => one.startMs <= instant && instant < one.endMs)
      return candle ? candle.endMs - candle.startMs : 0
    }
    expect(lengthAt(0.1)).toBeGreaterThan(2 * lengthAt(0.75))
  })

  it('that have ended are the same whenever they are asked for, and in a market that starts again', () => {
    const one = new CandleBook(market(), clock)
    const before = one.candles(TOYOTA, '1m', at(4, 0.5)).candles
    const after = one.candles(TOYOTA, '1m', at(4, 0.6)).candles
    const again = new CandleBook(market(), clock).candles(TOYOTA, '1m', at(4, 0.6)).candles
    const ended = before.slice(0, -1)
    for (const candle of ended) {
      const later = after.find((one) => one.startMs === candle.startMs)
      if (later) expect(later).toEqual(candle)
    }
    expect(again).toEqual(after)
  })

  it('give nothing of a scripted day that is laid out but has not begun', () => {
    const plain = market()
    const scripted = market()
    const now = at(6, 0.5)
    scripted.knowUpTo(now)
    scripted.addEvent(
      {
        kind: 'scriptedDay',
        symbolId: KIOXIA,
        day: 7,
        waypoints: [{ at: 0, px: 1n }],
        quiet: true,
      },
      now,
    )
    for (const interval of ['1m', '15m', '1h', '8h', '1d'] as CandleInterval[]) {
      expect(new CandleBook(scripted, clock).candles(KIOXIA, interval, now)).toEqual(
        new CandleBook(plain, clock).candles(KIOXIA, interval, now),
      )
    }
  })

  it('are at most the most a request is answered with, and none before the simulation began', () => {
    const book = new CandleBook(market(), clock)
    expect(book.candles(TOYOTA, '1m', at(9, 0.5), 10_000).candles).toHaveLength(MOST_CANDLES)
    expect(book.candles(TOYOTA, '1d', at(9, 0.5)).candles).toHaveLength(10)
    expect(book.candles(TOYOTA, '5m', EPOCH - 1).candles).toEqual([])
  })
  it('answer sixty days at the most, for a day walks a day of the path', () => {
    const book = new CandleBook(market(), clock)
    expect(book.candles(TOYOTA, '1d', at(80, 0.5), 10_000).candles).toHaveLength(MOST_DAYS)
    expect(book.candles(TOYOTA, '1m', at(80, 0.5), 10_000).candles).toHaveLength(MOST_CANDLES)
  }, 60_000)

  it('take the running candle on from where it was, the same as worked out whole', () => {
    const one = new CandleBook(market(), clock)
    for (const interval of ['1m', '15m', '4h', '1d'] as const) {
      for (const share of [0.1, 0.1004, 0.25, 0.25, 0.5, 0.9]) {
        const now = at(6, share)
        expect(one.candles(TOYOTA, interval, now)).toEqual(
          new CandleBook(market(), clock).candles(TOYOTA, interval, now),
        )
      }
    }
  }, 60_000)

  it('work out what an answer lacks a day of the path at a time, newest first, and then answer as at once', async () => {
    const now = at(30, 0.4)
    const sliced = new CandleBook(market(), clock)
    const source = market()
    let slices = 0
    while (!sliced.workOut(TOYOTA, '1d', now, source.stepsPerDay)) slices += 1
    // Thirty ended days, one a slice: the last slice finds nothing left.
    expect(slices).toBe(29)
    expect(sliced.candles(TOYOTA, '1d', now)).toEqual(
      new CandleBook(market(), clock).candles(TOYOTA, '1d', now),
    )
    // Whoever asks while a working-out is under way waits for the same one.
    const shared = new CandleBook(market(), clock)
    let pauses = 0
    const pause = async (): Promise<void> => {
      pauses += 1
      await Promise.resolve()
    }
    const first = shared.fill(USD_JPY.id, '1d', () => now, pause)
    expect(shared.fill(USD_JPY.id, '1d', () => now, pause)).toBe(first)
    // Another symbol's working-out takes turns with it, slice by slice: a pause after each of the sixty slices.
    const other = shared.fill(TOYOTA, '1d', () => now, pause)
    await Promise.all([first, other])
    expect(pauses).toBe(60)
    expect(shared.candles(USD_JPY.id, '1d', now)).toEqual(
      new CandleBook(market(), clock).candles(USD_JPY.id, '1d', now),
    )
  }, 60_000)
  it('are worked out ahead of any request, and a request meanwhile waits behind one slice of that at the most', async () => {
    const now = at(30, 0.4)
    const warmed = new CandleBook(market(), clock)
    // Who each slice was of, in the order the slices ran: each pause comes right after its slice.
    const slices: string[] = []
    const pauseOf = (who: string) => async (): Promise<void> => {
      slices.push(who)
      await Promise.resolve()
    }
    const warming = warmed.warm([USD_JPY.id, TOYOTA], ['1h', '1d'], () => now, pauseOf('warm'))
    // A chart asks for a symbol the warm-up has not come to.
    const asked = warmed.fill(KIOXIA, '1d', () => now, pauseOf('chart'))
    const [worked] = await Promise.all([warming, asked])
    expect(worked).toBe(4)
    // The chart's first slice ran after one slice of the warm-up, and the two took turns until the chart had its own.
    expect(slices.indexOf('chart')).toBe(1)
    const chartSlices = slices.filter((who) => who === 'chart').length
    expect(chartSlices).toBe(30)
    expect(slices.slice(0, 2 * chartSlices)).toEqual(
      Array.from({ length: 2 * chartSlices }, (_, index) => (index % 2 === 0 ? 'warm' : 'chart')),
    )
    // Everything it worked out is kept: an answer of any of them walks nothing more, and is what it is worked out whole.
    for (const symbolId of [USD_JPY.id, TOYOTA]) {
      for (const interval of ['1h', '1d'] as const) {
        expect(warmed.workOut(symbolId, interval, now, 1)).toBe(true)
        expect(warmed.candles(symbolId, interval, now)).toEqual(
          new CandleBook(market(), clock).candles(symbolId, interval, now),
        )
      }
    }
    // Told to stop, it begins nothing more.
    const stopped = new CandleBook(market(), clock)
    expect(
      await stopped.warm(
        [TOYOTA],
        ['1d'],
        () => now,
        pauseOf('warm'),
        () => true,
      ),
    ).toBe(0)
    // What it did not begin is still lacking: one candle worked out, and more to come.
    expect(stopped.workOut(TOYOTA, '1d', now, 1)).toBe(false)
  }, 60_000)

  it('answer no more than sixty simulated days, whatever the interval, and the hours of a day begin at its morning open', () => {
    const book = new CandleBook(market(), clock)
    const now = at(80, 0.5)
    expect(book.candles(TOYOTA, '1h', now, 10_000).candles).toHaveLength(300)
    expect(book.candles(TOYOTA, '4h', now, 10_000).candles).toHaveLength(300)
    expect(book.candles(TOYOTA, '8h', now, 10_000).candles).toHaveLength(180)
    // Eight hours from 09:00: 09:00, 17:00 and 01:00 of each simulated day, by the simulated clock.
    const eights = book.candles(TOYOTA, '8h', at(10, 0.999)).candles.slice(-3)
    expect(eights.map((candle) => clockAt(candle.startMs, clock).jstText.slice(0, 5))).toEqual([
      '09:00',
      '17:00',
      '01:00',
    ])
  }, 60_000)
})
