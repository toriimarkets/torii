import {
  band,
  isOnTick,
  JAPAN_225,
  lockPath,
  percentBand,
  scenarioPrices,
  STOCKS,
  upperLimit,
  USD_JPY,
  yen,
  type ClockConfig,
} from '@desk/params'
import { describe, expect, it } from 'vitest'
import { instrumentOf, Market } from '../src/index.ts'

const EPOCH = Date.UTC(2026, 10, 22)
const clock: ClockConfig = { epochMs: EPOCH, daySeconds: 1_800 }
const DAY_MS = 1_800_000
const TOYOTA = 3

const market = (seed = 'desk'): Market => new Market({ seed, clock })
/** The instant `share` of the way through a day. */
const at = (day: number, share: number): number => EPOCH + day * DAY_MS + Math.floor(share * DAY_MS)

describe('the simulated market', () => {
  it('shows the same prices to everyone with the same seed', () => {
    const one = market()
    const two = market()
    for (const instrument of [USD_JPY, JAPAN_225, ...STOCKS]) {
      for (const instant of [at(0, 0), at(0, 0.31), at(1, 0.77), at(4, 0.5)]) {
        expect(one.priceAt(instrument.id, instant)).toBe(two.priceAt(instrument.id, instant))
      }
    }
    expect(market('another seed').priceAt(TOYOTA, at(2, 0.4))).not.toBe(
      one.priceAt(TOYOTA, at(2, 0.4)),
    )
  })

  it('shows the same price after a restart in the middle of a day', () => {
    const running = market()
    // The running market has seen every day so far. The restarted one starts cold on day 7.
    for (let day = 0; day < 7; day += 1) running.priceAt(TOYOTA, at(day, 0.5))
    const restarted = market()
    expect(restarted.priceAt(TOYOTA, at(7, 0.42))).toBe(running.priceAt(TOYOTA, at(7, 0.42)))
    expect(restarted.dayOf(TOYOTA, 7)).toEqual(running.dayOf(TOYOTA, 7))
  })

  it('starts every symbol at its seed price', () => {
    const m = market()
    for (const instrument of [USD_JPY, JAPAN_225, ...STOCKS]) {
      expect(m.priceAt(instrument.id, EPOCH)).toBe(instrument.seedPx)
      expect(m.dayOf(instrument.id, 0).basePx).toBe(instrument.seedPx)
    }
    expect(() => m.priceAt(TOYOTA, EPOCH - 1)).toThrow(RangeError)
    expect(() => m.priceAt(99, EPOCH)).toThrow(RangeError)
  })

  it('keeps a stock on the tick grid and inside the band of its day', () => {
    const m = market()
    for (const stock of STOCKS) {
      for (let day = 0; day < 3; day += 1) {
        const { band: dayBand, basePx } = m.dayOf(stock.id, day)
        expect(dayBand).toEqual(band(basePx, stock.tickTable))
        for (let step = 0; step < 1_800; step += 7) {
          const px = m.priceAt(stock.id, at(day, step / 1_800))
          expect(isOnTick(px, stock.tickTable), `${stock.code} at step ${step}`).toBe(true)
          expect(px >= dayBand.lowPx && px <= dayBand.highPx).toBe(true)
        }
      }
    }
  })

  it('locks no stock at a limit by itself: none in 900 stock days, and none comes halfway', () => {
    // F-33 of the independent review. Whoever holds both sides of a stock collects on a lock: the losing side
    // is taken over at the limit, and the winning side keeps its profit. In this simulator only a drill locks
    // a stock, and that is what the answer to the finding rests on. This test holds it: thirty simulated days
    // of ten stocks under three seeds, every second of each, and no price reaches a limit. A change that makes
    // limits common in an ordinary market fails here, and then the straddle needs another answer.
    let nearest = 0
    let days = 0
    for (const seed of [
      'measure-seed-one-0001',
      'measure-seed-two-0002',
      'measure-seed-three-03',
    ]) {
      const m = market(seed)
      for (let day = 0; day < 30; day += 1) {
        for (const stock of STOCKS) {
          const { band: dayBand, basePx, lockedAllDay } = m.dayOf(stock.id, day)
          expect(lockedAllDay, `${stock.code} on day ${day}`).toBeNull()
          days += 1
          for (let step = 0; step < 1_800; step += 1) {
            const px = m.priceAt(stock.id, at(day, step / 1_800))
            const share =
              px >= basePx
                ? Number(px - basePx) / Number(dayBand.highPx - basePx)
                : Number(basePx - px) / Number(basePx - dayBand.lowPx)
            if (share > nearest) nearest = share
          }
        }
      }
    }
    expect(days).toBe(900)
    // The nearest any of them came to a limit: 44.4% of the way from its base.
    expect(nearest).toBeGreaterThan(0.44)
    expect(nearest).toBeLessThan(0.45)
    // A million and a half prices: a few seconds here, and more on a small machine.
  }, 120_000)

  it('keeps the index on a 5 yen grid and the currency pair on a 0.001 yen grid', () => {
    const m = market()
    for (let step = 0; step < 1_800; step += 11) {
      expect(m.priceAt(JAPAN_225.id, at(1, step / 1_800)) % yen(5)).toBe(0n)
      expect(m.priceAt(USD_JPY.id, at(1, step / 1_800)) % 10n).toBe(0n)
    }
  })

  it('passes through the anchors of each day, and one day starts where the last one ended', () => {
    const m = market()
    for (const id of [USD_JPY.id, JAPAN_225.id, TOYOTA, 12]) {
      for (let day = 0; day < 4; day += 1) {
        const today = m.dayOf(id, day)
        const tomorrow = m.dayOf(id, day + 1)
        expect(m.priceAt(id, at(day, 0))).toBe(today.openPx)
        expect(tomorrow.openPx).toBe(today.nextOpenPx)
        if (instrumentOf(id).kind === 'stock') {
          expect(m.priceAt(id, at(day, 0.6))).toBe(today.closePx)
          // Tomorrow's band rests on today's close.
          expect(tomorrow.basePx).toBe(today.closePx)
        } else {
          expect(tomorrow.basePx).toBe(today.nextOpenPx)
          expect(today.closePx).toBe(today.nextOpenPx)
        }
      }
    }
  })

  it('holds a stock still over lunch and after the close, while the index moves on', () => {
    const m = market()
    const lunch = new Set<bigint>()
    const afterClose = new Set<bigint>()
    const indexAtLunch = new Set<bigint>()
    for (let second = 480; second < 600; second += 1) {
      lunch.add(m.priceAt(TOYOTA, EPOCH + second * 1_000))
      indexAtLunch.add(m.priceAt(JAPAN_225.id, EPOCH + second * 1_000))
    }
    for (let second = 1_080; second < 1_140; second += 1) {
      afterClose.add(m.priceAt(TOYOTA, EPOCH + second * 1_000))
    }
    expect(lunch.size).toBe(1)
    expect(afterClose.size).toBe(1)
    expect([...afterClose][0]).toBe(m.dayOf(TOYOTA, 0).closePx)
    expect(indexAtLunch.size).toBeGreaterThan(5)
  })

  it('moves a stock about 2% from close to close, the index about 1.2% and the currency pair about 0.6%', () => {
    const m = market()
    const spread = (id: number, of: 'closePx' | 'nextOpenPx'): number => {
      const returns: number[] = []
      for (let day = 1; day < 400; day += 1) {
        const before = Number(m.dayOf(id, day - 1)[of])
        returns.push(Number(m.dayOf(id, day)[of]) / before - 1)
      }
      const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length
      return Math.sqrt(
        returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / returns.length,
      )
    }
    expect(spread(TOYOTA, 'closePx')).toBeGreaterThan(0.016)
    expect(spread(TOYOTA, 'closePx')).toBeLessThan(0.024)
    expect(spread(JAPAN_225.id, 'nextOpenPx')).toBeGreaterThan(0.009)
    expect(spread(JAPAN_225.id, 'nextOpenPx')).toBeLessThan(0.015)
    expect(spread(USD_JPY.id, 'nextOpenPx')).toBeGreaterThan(0.004)
    expect(spread(USD_JPY.id, 'nextOpenPx')).toBeLessThan(0.008)
  })

  it('moves stocks together with the index more often than not', () => {
    const m = market()
    let together = 0
    const days = 300
    for (let day = 0; day < days; day += 1) {
      const index = m.dayOf(JAPAN_225.id, day)
      const stock = m.dayOf(TOYOTA, day)
      const indexUp = index.nextOpenPx > index.openPx
      const stockUp = stock.closePx > stock.openPx
      if (indexUp === stockUp) together += 1
    }
    expect(together / days).toBeGreaterThan(0.58)
  })

  it('moves inside a day about as much as the day moves', () => {
    const m = market()
    // The largest step of a session is far smaller than the day's move would be in one jump.
    let largest = 0
    for (let step = 1; step < 480; step += 1) {
      const before = Number(m.priceAt(TOYOTA, at(0, (step - 1) / 1_800)))
      const after = Number(m.priceAt(TOYOTA, at(0, step / 1_800)))
      largest = Math.max(largest, Math.abs(after / before - 1))
    }
    expect(largest).toBeGreaterThan(0)
    expect(largest).toBeLessThan(0.004)
  })
})

describe('a scripted limit lock', () => {
  const toyota = instrumentOf(TOYOTA)
  if (toyota.kind !== 'stock') throw new Error('not a stock')
  const table = toyota.tickTable

  /** Two days locked at the upper limit, then an open one and a half limits higher. */
  function locked(): { m: Market; firstDay: number; path: ReturnType<typeof lockPath> } {
    const m = market()
    const firstDay = 2
    const base = m.dayOf(TOYOTA, firstDay).basePx
    const path = lockPath(base, table, 'tick')
    const now = at(1, 0.9)
    m.addEvent(
      {
        kind: 'scriptedDay',
        symbolId: TOYOTA,
        day: firstDay,
        waypoints: [{ at: 0, px: path.up1Px }],
        quiet: true,
      },
      now,
    )
    m.addEvent(
      {
        kind: 'scriptedDay',
        symbolId: TOYOTA,
        day: firstDay + 1,
        waypoints: [{ at: 0, px: path.up2Px }],
        quiet: true,
      },
      now,
    )
    const gap = scenarioPrices(base, table, 'tick').single.up
    m.addEvent(
      {
        kind: 'scriptedDay',
        symbolId: TOYOTA,
        day: firstDay + 2,
        waypoints: [{ at: 0, px: gap }],
        quiet: false,
      },
      now,
    )
    return { m, firstDay, path }
  }

  it('pins the stock at the limit for two whole days, with nobody selling', () => {
    const { m, firstDay, path } = locked()
    for (const [day, limit] of [
      [firstDay, path.up1Px],
      [firstDay + 1, path.up2Px],
    ] as const) {
      expect(m.dayOf(TOYOTA, day)).toMatchObject({
        openPx: limit,
        closePx: limit,
        lockedAllDay: 'up',
      })
      for (const share of [0, 0.2, 0.59, 0.6, 0.8, 0.99]) {
        expect(m.priceAt(TOYOTA, at(day, share))).toBe(limit)
        expect(m.lockAt(TOYOTA, at(day, share))).toBe('up')
      }
    }
    // The second day's band rests on the first day's limit price.
    expect(m.dayOf(TOYOTA, firstDay + 1).basePx).toBe(path.up1Px)
    expect(m.dayOf(TOYOTA, firstDay).expandedSide).toBeNull()
    expect(m.dayOf(TOYOTA, firstDay + 1).expandedSide).toBeNull()
  })

  it('opens the third day with a gap, inside a limit four times as wide on that side', () => {
    const { m, firstDay, path } = locked()
    const third = m.dayOf(TOYOTA, firstDay + 2)
    expect(third.expandedSide).toBe('up')
    expect(third.band).toEqual(band(path.up2Px, table, 'up'))
    expect(third.openPx).toBeGreaterThan(upperLimit(path.up2Px, table))
    expect(third.lockedAllDay).toBeNull()
    expect(m.lockAt(TOYOTA, at(firstDay + 2, 0))).toBeNull()
    // Once it has traded away from the limit, the normal limit is back the day after.
    expect(m.dayOf(TOYOTA, firstDay + 3).expandedSide).toBeNull()
  })

  it('leaves the days before it and the other symbols as they were', () => {
    const { m, firstDay } = locked()
    const plain = market()
    for (const share of [0, 0.3, 0.7]) {
      expect(m.priceAt(TOYOTA, at(firstDay - 1, share))).toBe(
        plain.priceAt(TOYOTA, at(firstDay - 1, share)),
      )
      expect(m.priceAt(4, at(firstDay, share))).toBe(plain.priceAt(4, at(firstDay, share)))
    }
  })

  it('cannot rewrite a day that has begun', () => {
    const m = market()
    const event = {
      kind: 'scriptedDay',
      symbolId: TOYOTA,
      day: 2,
      waypoints: [{ at: 0, px: yen(3_500) }],
      quiet: true,
    } as const
    expect(() => {
      m.addEvent(event, at(2, 0))
    }).toThrow('in the future')
    expect(() => {
      m.addEvent({ ...event, waypoints: [] }, at(0, 0))
    }).toThrow('in order')
    expect(() => {
      m.addEvent(
        {
          ...event,
          waypoints: [
            { at: 0.5, px: yen(3_500) },
            { at: 0.2, px: yen(3_500) },
          ],
        },
        at(0, 0),
      )
    }).toThrow('in order')
  })

  it('walks a stock down to its limit on a day that trades', () => {
    const m = market()
    const low = m.dayOf(TOYOTA, 0).band.lowPx
    const day1 = m.dayOf(TOYOTA, 1)
    m.addEvent(
      {
        kind: 'scriptedDay',
        symbolId: TOYOTA,
        day: 1,
        waypoints: [
          { at: 0.3, px: day1.band.lowPx },
          { at: 0.6, px: day1.band.lowPx },
        ],
        quiet: false,
      },
      at(0, 0.5),
    )
    const scripted = m.dayOf(TOYOTA, 1)
    expect(scripted.closePx).toBe(scripted.band.lowPx)
    // It traded on the way down, so this is no day of a lock.
    expect(scripted.lockedAllDay).toBeNull()
    expect(m.priceAt(TOYOTA, at(1, 0.3))).toBe(scripted.band.lowPx)
    expect(m.lockAt(TOYOTA, at(1, 0.3))).toBe('down')
    expect(m.priceAt(TOYOTA, at(1, 0.1))).toBeGreaterThan(scripted.band.lowPx)
    expect(low).toBeLessThan(scripted.band.lowPx + yen(1_000))
  })
})

describe('a fast market', () => {
  it('swings wider inside its window and changes nothing outside it', () => {
    const calm = market()
    const fast = market()
    const from = at(0, 0.1)
    const to = at(0, 0.1) + 120_000
    fast.addEvent({ kind: 'fastMarket', fromMs: from, toMs: to, factor: 4 }, at(0, 0.05))

    let differs = 0
    let widest = { calm: 0, fast: 0 }
    const start = Number(calm.priceAt(JAPAN_225.id, from))
    for (let ms = from; ms < to; ms += 1_000) {
      const a = Number(calm.priceAt(JAPAN_225.id, ms))
      const b = Number(fast.priceAt(JAPAN_225.id, ms))
      if (a !== b) differs += 1
      widest = {
        calm: Math.max(widest.calm, Math.abs(a - start)),
        fast: Math.max(widest.fast, Math.abs(b - start)),
      }
    }
    expect(differs).toBeGreaterThan(60)
    expect(widest.fast).toBeGreaterThan(widest.calm)

    for (const instant of [at(0, 0.05), from - 1_000, to + 1_000, at(0, 0.6), at(1, 0.2)]) {
      expect(fast.priceAt(JAPAN_225.id, instant)).toBe(calm.priceAt(JAPAN_225.id, instant))
      expect(fast.priceAt(TOYOTA, instant)).toBe(calm.priceAt(TOYOTA, instant))
    }
    expect(fast.dayOf(TOYOTA, 0)).toEqual(calm.dayOf(TOYOTA, 0))
  })

  it('cannot start in the past', () => {
    const m = market()
    expect(() => {
      m.addEvent(
        { kind: 'fastMarket', fromMs: at(0, 0.1), toMs: at(0, 0.2), factor: 4 },
        at(0, 0.15),
      )
    }).toThrow(RangeError)
  })
})

describe('a halt', () => {
  it('hides nothing of the price path: it is the books that go', () => {
    const calm = market()
    const halted = market()
    halted.addEvent(
      { kind: 'halt', symbolId: TOYOTA, fromMs: at(0, 0.1), toMs: at(0, 0.15) },
      at(0, 0.05),
    )
    expect(halted.haltedAt(TOYOTA, at(0, 0.1) - 1)).toBe(false)
    expect(halted.haltedAt(TOYOTA, at(0, 0.1))).toBe(true)
    expect(halted.haltedAt(TOYOTA, at(0, 0.15) - 1)).toBe(true)
    expect(halted.haltedAt(TOYOTA, at(0, 0.15))).toBe(false)
    expect(halted.haltedAt(4, at(0, 0.12))).toBe(false)
    for (const share of [0.05, 0.12, 0.2, 0.7]) {
      expect(halted.priceAt(TOYOTA, at(0, share))).toBe(calm.priceAt(TOYOTA, at(0, share)))
    }
  })

  it('is for stocks, and cannot start in the past', () => {
    const m = market()
    expect(() => {
      m.addEvent(
        { kind: 'halt', symbolId: USD_JPY.id, fromMs: at(0, 0.1), toMs: at(0, 0.2) },
        at(0, 0),
      )
    }).toThrow('stocks only')
    expect(() => {
      m.addEvent(
        { kind: 'halt', symbolId: TOYOTA, fromMs: at(0, 0.1), toMs: at(0, 0.2) },
        at(0, 0.15),
      )
    }).toThrow(RangeError)
    expect(() => {
      m.addEvent({ kind: 'halt', symbolId: TOYOTA, fromMs: at(0, 0.2), toMs: at(0, 0.2) }, at(0, 0))
    }).toThrow(RangeError)
  })
})

describe('an ex-dividend day', () => {
  it('takes the amount off the base price, and the band of the day rests on what is left', () => {
    const plain = market()
    const m = market()
    const close = plain.dayOf(TOYOTA, 1).closePx
    m.addEvent({ kind: 'exDividend', symbolId: TOYOTA, day: 2, amountPx: yen(80) }, at(0, 0.5))
    expect(m.exDividendOf(TOYOTA, 2)).toBe(yen(80))
    expect(m.exDividendOf(TOYOTA, 1)).toBe(0n)
    expect(m.exDividendOf(4, 2)).toBe(0n)

    // The days before are as they were.
    expect(m.dayOf(TOYOTA, 1).closePx).toBe(close)
    const day2 = m.dayOf(TOYOTA, 2)
    expect(day2.basePx).toBe(close - yen(80))
    expect(day2.band).toEqual(band(close - yen(80), 'narrow'))
    // And the day after rests on the close of the ex-dividend day, with nothing taken off.
    expect(m.dayOf(TOYOTA, 3).basePx).toBe(day2.closePx)
    for (let step = 0; step < 1_800; step += 13) {
      const px = m.priceAt(TOYOTA, at(2, step / 1_800))
      expect(px >= day2.band.lowPx && px <= day2.band.highPx).toBe(true)
    }
  })

  it('is for a stock, on a day that has not begun', () => {
    const m = market()
    const event = { kind: 'exDividend', symbolId: TOYOTA, day: 2, amountPx: yen(80) } as const
    expect(() => {
      m.addEvent({ ...event, symbolId: JAPAN_225.id }, at(0, 0))
    }).toThrow('only a stock')
    expect(() => {
      m.addEvent(event, at(2, 0))
    }).toThrow(RangeError)
    expect(() => {
      m.addEvent({ ...event, amountPx: 0n }, at(0, 0))
    }).toThrow(RangeError)
  })
})

describe('a script for the index or the currency pair', () => {
  it('holds the price still and moves it in one step: a gap', () => {
    const m = market()
    const open = m.dayOf(JAPAN_225.id, 1).openPx
    const gapped = (open * 115n) / 100n
    m.addEvent(
      {
        kind: 'scriptedDay',
        symbolId: JAPAN_225.id,
        day: 1,
        waypoints: [
          { at: 0.3, px: open },
          { at: 0.3 + 1 / 1_800, px: gapped },
        ],
        quiet: true,
      },
      at(0, 0.5),
    )
    const day = m.dayOf(JAPAN_225.id, 1)
    // The day opens where the one before left the price: the script did not touch that.
    expect(day.openPx).toBe(open)
    expect(m.priceAt(JAPAN_225.id, at(1, 0.1))).toBe(open)
    expect(m.priceAt(JAPAN_225.id, at(1, 0.3))).toBe(open)
    const after = m.priceAt(JAPAN_225.id, at(1, 0.3) + 1_000)
    expect(after % yen(5)).toBe(0n)
    expect(Number(after) / Number(open)).toBeCloseTo(1.15, 3)
    // It stays there, and the next day starts from it.
    expect(m.priceAt(JAPAN_225.id, at(1, 0.9))).toBe(after)
    expect(day.nextOpenPx).toBe(after)
    expect(m.dayOf(JAPAN_225.id, 2).openPx).toBe(after)
  })

  it('goes no further than the band of the day', () => {
    const m = market()
    const open = m.dayOf(USD_JPY.id, 1).openPx
    m.addEvent(
      {
        kind: 'scriptedDay',
        symbolId: USD_JPY.id,
        day: 1,
        waypoints: [
          { at: 0.5, px: open },
          { at: 0.5 + 1 / 1_800, px: open * 2n },
        ],
        quiet: true,
      },
      at(0, 0.5),
    )
    const { band: dayBand } = m.dayOf(USD_JPY.id, 1)
    expect(dayBand).toEqual(percentBand(open, USD_JPY.bandBps))
    // The highest price of the grid that is inside the band.
    expect(m.priceAt(USD_JPY.id, at(1, 0.6))).toBe(dayBand.highPx - (dayBand.highPx % 10n))
  })

  it('must be quiet: neither has a session to wander in', () => {
    const m = market()
    expect(() => {
      m.addEvent(
        {
          kind: 'scriptedDay',
          symbolId: JAPAN_225.id,
          day: 1,
          waypoints: [{ at: 0.3, px: yen(60_000) }],
          quiet: false,
        },
        at(0, 0),
      )
    }).toThrow('quiet script only')
  })
})

describe('a start price', () => {
  it('replaces the seed of the symbols it names, and of no other', () => {
    const plain = market()
    const m = new Market({ seed: 'desk', clock, startPx: { [TOYOTA]: yen(7_751) } })
    expect(m.priceAt(TOYOTA, EPOCH)).toBe(yen(7_751))
    expect(m.dayOf(TOYOTA, 0).basePx).toBe(yen(7_751))
    expect(m.dayOf(TOYOTA, 0).band).toEqual(band(yen(7_751), 'narrow'))
    expect(m.priceAt(4, at(0, 0.4))).toBe(plain.priceAt(4, at(0, 0.4)))
    expect(m.priceAt(USD_JPY.id, at(0, 0.4))).toBe(plain.priceAt(USD_JPY.id, at(0, 0.4)))
  })
})
