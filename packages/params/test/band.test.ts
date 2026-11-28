import { describe, expect, it } from 'vitest'
import {
  band,
  dailyLimit,
  isOnTick,
  lowerLimit,
  OutOfTableError,
  percentBand,
  tickSize,
  upperLimit,
  yen,
  type TickTableId,
} from '../src/index.ts'
import { gridBases } from './grid.ts'

const tables: TickTableId[] = ['narrow', 'standard']

describe('upperLimit', () => {
  it('rounds up to the next tick, as the published limit prices show', () => {
    // Two expanded limits (four times 700) on the standard table, tick 10 yen.
    expect(upperLimit(yen(4_685), 'standard', 4n)).toBe(yen(7_490))
    expect(upperLimit(yen(3_775), 'standard', 4n)).toBe(yen(6_580))
    // Two normal limits on the narrow table: tick 5 yen above 10,000, 1 yen above 3,000.
    expect(upperLimit(yen(9_251), 'narrow')).toBe(yen(10_755))
    expect(upperLimit(yen('2648.5'), 'narrow')).toBe(yen(3_149))
  })
})

describe('band', () => {
  it('gives the bands of four seed prices', () => {
    expect(band(yen(3_418), 'narrow')).toEqual({ lowPx: yen(2_718), highPx: yen(4_118) })
    expect(band(yen('2920.5'), 'narrow')).toEqual({ lowPx: yen('2420.5'), highPx: yen(3_421) })
    expect(band(yen(8_773), 'narrow')).toEqual({ lowPx: yen(7_273), highPx: yen(10_275) })
    expect(band(yen(9_091), 'narrow')).toEqual({ lowPx: yen(7_591), highPx: yen(10_595) })
  })

  it('expands one side to four times the limit and leaves the other alone', () => {
    const base = yen(4_685)
    expect(band(base, 'standard', 'up')).toEqual({ lowPx: yen(3_985), highPx: yen(7_490) })
    // The normal upper limit, 5,385, is between two 10 yen ticks.
    expect(band(base, 'standard', 'down')).toEqual({ lowPx: yen(1_885), highPx: yen(5_390) })
  })

  it('never puts the lower limit below 1 yen', () => {
    expect(band(yen(20), 'narrow')).toEqual({ lowPx: yen(1), highPx: yen(50) })
    expect(band(yen(1), 'standard')).toEqual({ lowPx: yen(1), highPx: yen(31) })
    expect(lowerLimit(yen(100), 'narrow', 4n)).toBe(yen(1))
  })

  it('rounds both ends away from a base that is off the grid', () => {
    // 2,920.5 is not a price on the standard table.
    expect(band(yen('2920.5'), 'standard')).toEqual({ lowPx: yen(2_420), highPx: yen(3_425) })
  })

  it('rejects a base under 1 yen, and has a band for every base above', () => {
    expect(() => band(yen(1) - 1n, 'narrow')).toThrow(OutOfTableError)
    // Above the 150,000 yen at which the table once stopped: 40,000 either way, on a tick of 50.
    expect(band(yen(150_000), 'narrow')).toEqual({ lowPx: yen(110_000), highPx: yen(190_000) })
    expect(band(yen(60_000_000), 'standard')).toEqual({
      lowPx: yen(50_000_000),
      highPx: yen(70_000_000),
    })
  })

  it('holds its rules for every base on the grid, on both tables', () => {
    for (const table of tables) {
      const bases = gridBases(table)
      expect(bases.length).toBeGreaterThan(table === 'narrow' ? 30_000 : 7_000)
      for (const basePx of bases) {
        const limitPx = dailyLimit(basePx)
        const { lowPx, highPx } = band(basePx, table)
        const where = `${table} base ${basePx}`

        // The lower limit lands on the grid by itself: no rounding was needed.
        const rawLow = basePx - limitPx
        expect(lowPx, where).toBe(rawLow < yen(1) ? yen(1) : rawLow)
        expect(isOnTick(lowPx, table), where).toBe(true)

        // The upper limit is the first grid price at or above base plus limit.
        const rawHigh = basePx + limitPx
        expect(isOnTick(highPx, table), where).toBe(true)
        expect(highPx >= rawHigh && highPx - rawHigh < tickSize(highPx, table), where).toBe(true)
      }
    }
  })
})

describe('percentBand', () => {
  it('gives the bands of the index and the currency pair', () => {
    expect(percentBand(yen(65_000), 1_600n)).toEqual({ lowPx: yen(54_600), highPx: yen(75_400) })
    expect(percentBand(yen('159.73'), 800n)).toEqual({
      lowPx: yen('146.9516'),
      highPx: yen('172.5084'),
    })
  })

  it('rounds both ends away from the base', () => {
    expect(percentBand(12_345n, 800n)).toEqual({ lowPx: 11_357n, highPx: 13_333n })
  })

  it('rejects a base that is not positive and a width of 100% or more', () => {
    expect(() => percentBand(0n, 800n)).toThrow(RangeError)
    expect(() => percentBand(yen(100), 10_000n)).toThrow(RangeError)
  })
})
