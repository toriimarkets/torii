import { band, STOCKS, yen } from '@desk/params'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startWorld, type World } from './world.ts'

/**
 * On an ex-dividend day the exchange takes the dividend off the close to get the base, and
 * the band of that day rests on the lower base. The margin rule tests every position against
 * the band announced for tomorrow, so on the eve each announcement has to be of that band:
 * the ones before the close as well as the one after it. A band announced from the close
 * alone would let a long through whose margin is used up inside the band of the next day.
 */
const TOYOTA = 3
const SYMBOL = BigInt(TOYOTA)
const TICKS = STOCKS[0]?.tickTable ?? 'narrow'
const DIVIDEND = yen(80)

describe('the eve of an ex-dividend day', () => {
  let world: World

  beforeAll(async () => {
    // A stock that stands still: its provisional close and its official close are its base.
    world = await startWorld({
      volatility: { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 },
    })
    world.stack.simulator.addEvent({
      kind: 'exDividend',
      symbolId: TOYOTA,
      day: 1,
      amountPx: DIVIDEND,
    })
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('announces the band of the next day in every announcement, before the close and after', async () => {
    const { reader, simulator } = world.stack
    const base = simulator.market.dayOf(TOYOTA, 0).basePx
    const withoutIt = band(base, TICKS)
    // The close an announcement starts from is the mark of its moment, which is within a yen of the base here.
    const lowest = band(base - yen(1) - DIVIDEND, TICKS)
    const highest = band(base + yen(1) - DIVIDEND, TICKS)
    const isOfTheNextDay = (low: bigint, high: bigint): void => {
      expect(low).toBeGreaterThanOrEqual(lowest.lowPx)
      expect(low).toBeLessThanOrEqual(highest.lowPx)
      expect(high).toBeGreaterThanOrEqual(lowest.highPx)
      expect(high).toBeLessThanOrEqual(highest.highPx)
      // And not the band of the close alone, which lies the dividend higher.
      expect(withoutIt.lowPx - low).toBeGreaterThan(yen(70))
    }

    // Inside the last 90 seconds of the session: the first announcement is out.
    await world.goTo(world.at(0, 0.56))
    const before = await reader.terms(SYMBOL)
    isOfTheNextDay(before.nextLow, before.nextHigh)

    // After the close, from the official close.
    await world.goTo(world.at(0, 0.7))
    const after = await reader.terms(SYMBOL)
    isOfTheNextDay(after.nextLow, after.nextHigh)

    // The next day has exactly the band that was announced after the close.
    await world.goTo(world.at(1, 0.05))
    const rolled = await reader.terms(SYMBOL)
    expect(rolled.bandDay).toBe(1n)
    expect([rolled.low, rolled.high]).toEqual([after.nextLow, after.nextHigh])
  })
})
