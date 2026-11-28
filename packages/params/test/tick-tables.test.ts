import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  ceilToTick,
  floorToTick,
  isOnTick,
  OutOfTableError,
  TICK_TABLE_SETS,
  tickSize,
  tickTableSetOn,
  yen,
  type TickTableId,
} from '../src/index.ts'

const tables: TickTableId[] = ['narrow', 'standard']

describe('tickSize', () => {
  it('includes the upper bound of each row', () => {
    const narrow: [string, string, string][] = [
      // [price, tick at that price, tick one step above it]
      ['1000', '0.1', '0.5'],
      ['3000', '0.5', '1'],
      ['10000', '1', '5'],
      ['30000', '5', '10'],
      ['100000', '10', '50'],
      ['300000', '50', '100'],
    ]
    const standard: [string, string, string][] = [
      ['3000', '1', '5'],
      ['5000', '5', '10'],
      ['30000', '10', '50'],
      ['50000', '50', '100'],
      ['300000', '100', '500'],
    ]
    for (const [table, rows] of [['narrow', narrow] as const, ['standard', standard] as const]) {
      for (const [price, at, above] of rows) {
        expect(tickSize(yen(price), table), `${table} at ${price}`).toBe(yen(at))
        expect(tickSize(yen(price) + 1n, table), `${table} above ${price}`).toBe(yen(above))
      }
    }
  })

  it('has grids that join: each bound is a multiple of the ticks on both sides of it', () => {
    for (const set of TICK_TABLE_SETS) {
      for (const table of tables) {
        const tiers = set.tables[table]
        tiers.forEach((tier, index) => {
          if (tier.upToYen === null) return
          const boundPx = yen(tier.upToYen)
          const nextTick = tiers[index + 1]?.tickYen
          expect(boundPx % yen(tier.tickYen)).toBe(0n)
          if (nextTick !== undefined) expect(boundPx % yen(nextTick)).toBe(0n)
        })
        expect(tiers.at(-1)?.upToYen).toBeNull()
      }
    }
  })

  it('rejects a price that is not positive', () => {
    expect(() => tickSize(0n, 'narrow')).toThrow(OutOfTableError)
    expect(() => tickSize(-5n, 'standard')).toThrow(OutOfTableError)
  })
})

describe('rounding to the tick', () => {
  it('rounds the published examples', () => {
    expect(ceilToTick(yen(10_751), 'narrow')).toBe(yen(10_755))
    expect(floorToTick(yen(10_751), 'narrow')).toBe(yen(10_750))
    expect(ceilToTick(yen('3148.5'), 'narrow')).toBe(yen(3_149))
    expect(ceilToTick(yen(7_485), 'standard')).toBe(yen(7_490))
    expect(ceilToTick(yen(6_575), 'standard')).toBe(yen(6_580))
  })

  it('leaves a price on the grid alone', () => {
    expect(ceilToTick(yen('2920.5'), 'narrow')).toBe(yen('2920.5'))
    expect(floorToTick(yen('2920.5'), 'narrow')).toBe(yen('2920.5'))
    expect(isOnTick(yen('2920.5'), 'narrow')).toBe(true)
    expect(isOnTick(yen('2920.5'), 'standard')).toBe(false)
  })

  it('brackets every price with two grid prices at most one tick apart', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: yen(400_000) }),
        fc.constantFrom(...tables),
        (pricePx, table) => {
          const low = floorToTick(pricePx, table)
          const high = ceilToTick(pricePx, table)
          expect(low <= pricePx && pricePx <= high).toBe(true)
          expect(isOnTick(high, table)).toBe(true)
          expect(low === 0n || isOnTick(low, table)).toBe(true)
          expect(high - low === 0n || high - low === tickSize(pricePx, table)).toBe(true)
          expect(ceilToTick(high, table)).toBe(high)
        },
      ),
      { numRuns: 2_000 },
    )
  })
})

describe('tickTableSetOn', () => {
  it('finds the tables in force during the build', () => {
    expect(tickTableSetOn('2026-11-14').replacedOn).toBe('2027-03-01')
    expect(tickTableSetOn('2027-02-28')).toBe(tickTableSetOn('2026-12-05'))
  })

  it('refuses a day no transcribed table covers', () => {
    expect(() => tickTableSetOn('2027-03-01')).toThrow(RangeError)
    expect(() => tickTableSetOn('2026-11-13')).toThrow(RangeError)
  })
})
