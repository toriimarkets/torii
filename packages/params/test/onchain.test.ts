import { describe, expect, it } from 'vitest'
import {
  band,
  clockAt,
  deploymentParams,
  inDaySession,
  INSTRUMENTS,
  JAPAN_225,
  OutOfTableError,
  onchainSymbols,
  percentBandOf,
  scenarioPrices,
  scenarioRange,
  singleSymbolMoveBps,
  STOCKS,
  SYMBOL_KIND,
  USD_JPY,
  USD_UNITS,
  yen,
} from '../src/index.ts'
import { gridBases } from './grid.ts'

describe('the symbols as the contracts list them', () => {
  const symbols = onchainSymbols()

  it('numbers them from 1 in the order of the instrument list', () => {
    expect(symbols.map((symbol) => symbol.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    expect(symbols.map((symbol) => symbol.code)).toEqual(INSTRUMENTS.map((item) => item.code))
    expect(symbols[0]?.code).toBe('USDJPY')
    expect(symbols[1]?.code).toBe('JP225')
  })

  it('gives the currency pair and the index their margin, band and scenario rates', () => {
    expect(symbols[0]).toMatchObject({
      kind: SYMBOL_KIND.percent,
      imBps: 400n,
      bandBps: 800n,
      scenarioBps: 800n,
      mmBps: 200n,
      budgetBps: 300n,
      basePx: yen('159.73'),
    })
    expect(symbols[1]).toMatchObject({
      kind: SYMBOL_KIND.percent,
      imBps: 1_200n,
      bandBps: 1_600n,
      scenarioBps: 1_600n,
      mmBps: 600n,
      budgetBps: 300n,
      basePx: yen(65_000),
    })
  })

  it('leaves a stock its rates to derive from the base price each day', () => {
    for (const symbol of symbols.slice(2)) {
      expect(symbol).toMatchObject({
        kind: SYMBOL_KIND.stock,
        tickTable: 0,
        imBps: 0n,
        bandBps: 0n,
        scenarioBps: 0n,
        mmBps: 0n,
        budgetBps: 300n,
      })
    }
    expect(symbols[2]?.basePx).toBe(yen(3_418))
  })
})

describe('the deployment parameters', () => {
  const params = deploymentParams()

  it('carries the decided budget and the demo values in collateral units', () => {
    expect(params.capital).toBe(2_000_000n * USD_UNITS)
    expect(params.insuranceSeed).toBe(60_000n * USD_UNITS)
    expect(params.faucetAmount).toBe(5_000n * USD_UNITS)
    expect(params.maxAccountShareBps).toBe(2_000n)
    expect(params.withdrawDelaySeconds).toBe(60)
    expect(params.heartbeatTimeoutSeconds).toBe(3_600)
    expect(params.daySeconds).toBe(1_800)
  })

  it('mints what the desk accounts need and the stated reserve, and no more', () => {
    expect(params.treasurySupply).toBe(params.capital + params.insuranceSeed + 940_000n * USD_UNITS)
  })

  it('keeps the withdrawal delay longer than an order and its settlement together', () => {
    expect(params.withdrawDelaySeconds).toBeGreaterThan(
      params.maxSettleDelaySeconds + params.orderValiditySeconds,
    )
  })
})

describe('the scenario prices the contracts use', () => {
  it('are the base plus and minus the upward move for the ten seeds', () => {
    for (const stock of STOCKS) {
      const prices = scenarioPrices(stock.seedPx, stock.tickTable, 'tick').single
      const upPx = prices.up - stock.seedPx
      expect(scenarioRange(stock.seedPx, stock.tickTable), stock.code).toEqual({
        lowPx: stock.seedPx > upPx ? stock.seedPx - upPx : 0n,
        highPx: prices.up,
      })
    }
    expect(scenarioRange(yen(3_418), 'narrow')).toEqual({ lowPx: yen(968), highPx: yen(5_868) })
  })

  it('floor the lower price at zero when the move is larger than the base', () => {
    // 100 yen: 150, then 200, then 120 more. The move of 220 is more than the base.
    expect(scenarioRange(yen(100), 'narrow')).toEqual({ lowPx: 0n, highPx: yen(320) })
  })

  it('use the upward move on every price of both grids: it is never the smaller of the two', () => {
    for (const table of ['narrow', 'standard'] as const) {
      let checked = 0
      for (const basePx of gridBases(table)) {
        let moves
        try {
          moves = singleSymbolMoveBps(basePx, table)
        } catch (error) {
          if (!(error instanceof OutOfTableError)) throw error
          continue
        }
        checked += 1
        if (moves.down > moves.up)
          throw new Error(`down exceeds up at ${String(basePx)} (${table})`)
      }
      expect(checked).toBeGreaterThan(6_000)
    }
  })
})

/**
 * Budgets are in collateral at the fill's FX rate. A long's scenario loss is in yen, and
 * if the yen strengthens to the FX floor it costs more dollars: the down move divided by
 * (1 - FX band). The long side is charged the larger up move instead of its own down
 * move. As long as the line below holds, that charge covers the stressed loss.
 */
describe('the long side stays inside its budget at the FX floor', () => {
  const BPS = 10_000n
  const holds = (basePx: bigint, table: 'narrow' | 'standard'): boolean => {
    const prices = scenarioPrices(basePx, table, 'tick').single
    const upPx = prices.up - basePx
    const downPx = basePx - prices.down
    // down / (1 - band) <= up, without division
    return downPx * BPS <= upPx * (BPS - USD_JPY.bandBps)
  }

  it('for every listed stock: down move / (1 - FX band) <= up move', () => {
    for (const stock of STOCKS) {
      expect(holds(stock.seedPx, stock.tickTable), stock.code).toBe(true)
    }
  })

  it('and for every price of both grids, so a day roll cannot break it', () => {
    for (const table of ['narrow', 'standard'] as const) {
      let checked = 0
      for (const basePx of gridBases(table)) {
        try {
          if (!holds(basePx, table))
            throw new Error(`the line breaks at ${String(basePx)} (${table})`)
        } catch (error) {
          if (!(error instanceof OutOfTableError)) throw error
          continue
        }
        checked += 1
      }
      expect(checked).toBeGreaterThan(6_000)
    }
  })

  /**
   * A long opened above the base has further to fall than the line assumes: the scenario
   * takes it from its entry, not from the base. The worst entry is the upper limit price.
   */
  const holdsAtTheUpperLimit = (basePx: bigint, table: 'narrow' | 'standard'): boolean => {
    const prices = scenarioPrices(basePx, table, 'tick').single
    const abovePx = band(basePx, table).highPx - basePx
    const upPx = abovePx + (prices.up - basePx)
    const downPx = abovePx + (basePx - prices.down)
    return downPx * BPS <= upPx * (BPS - USD_JPY.bandBps)
  }

  it('for every listed stock it also holds for a long opened at the upper limit', () => {
    for (const stock of STOCKS) {
      expect(holdsAtTheUpperLimit(stock.seedPx, stock.tickTable), stock.code).toBe(true)
    }
  })

  it('which only a base from 360 to under 420 yen would break', () => {
    for (const table of ['narrow', 'standard'] as const) {
      let broken = 0
      for (const basePx of gridBases(table)) {
        let held: boolean
        try {
          held = holdsAtTheUpperLimit(basePx, table)
        } catch (error) {
          if (!(error instanceof OutOfTableError)) throw error
          continue
        }
        if (held) continue
        broken += 1
        if (basePx < yen(360) || basePx >= yen(420))
          throw new Error(`the line breaks at ${String(basePx)} (${table})`)
      }
      expect(broken).toBeGreaterThan(0)
    }
  })
})

describe('the day session as the contracts compute it', () => {
  it('agrees with the phase table at every second of days of several lengths', () => {
    for (const daySeconds of [1_800, 30, 7, 1_801, 86_400]) {
      const config = { epochMs: 1_000_000, daySeconds }
      const step = daySeconds > 5_000 ? 37 : 1
      for (let second = 0; second < 2 * daySeconds; second += step) {
        const nowMs = config.epochMs + second * 1_000
        const state = clockAt(nowMs, config)
        const open = state.stocks === 'open' || state.stocks === 'reduced'
        expect(
          inDaySession(nowMs, config),
          `${String(daySeconds)} s day, second ${String(second)}`,
        ).toBe(open)
      }
    }
  })

  it('is the first 1,080 seconds of a default day', () => {
    const config = { epochMs: 0, daySeconds: 1_800 }
    expect(inDaySession(0, config)).toBe(true)
    expect(inDaySession(1_079_999, config)).toBe(true)
    expect(inDaySession(1_080_000, config)).toBe(false)
    expect(inDaySession(1_799_999, config)).toBe(false)
    expect(inDaySession(1_800_000, config)).toBe(true)
  })
})

describe('percent bands', () => {
  it('gives the currency pair plus and minus 8% and the index 16%, rounded outward', () => {
    expect(percentBandOf(USD_JPY, USD_JPY.seedPx)).toEqual({
      lowPx: 1_469_516n,
      highPx: 1_725_084n,
    })
    expect(percentBandOf(JAPAN_225, JAPAN_225.seedPx)).toEqual({
      lowPx: yen(54_600),
      highPx: yen(75_400),
    })
  })

  it('refuses a stock', () => {
    for (const stock of STOCKS.slice(0, 1)) {
      expect(() => percentBandOf(stock, yen(3_418))).toThrow(RangeError)
    }
  })
})
