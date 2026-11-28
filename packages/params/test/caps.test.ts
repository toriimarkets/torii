import { describe, expect, it } from 'vitest'
import {
  budgetsUsd,
  capAtFullLeverage,
  INSTRUMENTS,
  percentBand,
  STARTING_VALUES,
  USD_JPY,
  USD_UNITS,
  type Instrument,
} from '../src/index.ts'

const BUDGET = budgetsUsd().singleSymbolUsd * USD_UNITS
const FX = USD_JPY.seedPx
const FX_FLOOR = percentBand(FX, USD_JPY.bandBps).lowPx

function capOf(instrument: Instrument, closingBps: bigint) {
  return capAtFullLeverage(
    instrument,
    instrument.seedPx,
    instrument.kind === 'fx' ? instrument.seedPx : FX,
    FX_FLOOR,
    BUDGET,
    closingBps,
  )
}

/**
 * The caps that docs/RISK.md lists under "Caps on the live path": units by the count of the
 * contracts, units by the count of the risk kernel, and the notional of the latter in whole
 * dollars. If one changes, the document changes with it.
 */
const TABLE: readonly (readonly [string, bigint, bigint, bigint])[] = [
  ['USDJPY', 1_000_000n, 983_600n, 983_600n],
  ['JP225', 1_474n, 1_459n, 593_721n],
  ['7203', 5_600n, 5_500n, 117_692n],
  ['6758', 3_900n, 3_800n, 103_559n],
  ['8306', 5_600n, 5_500n, 119_655n],
  ['8316', 5_600n, 5_500n, 112_768n],
  ['8411', 1_600n, 1_600n, 80_336n],
  ['9984', 5_600n, 5_500n, 122_134n],
  ['6501', 3_900n, 3_800n, 118_047n],
  ['7011', 5_600n, 5_500n, 100_562n],
  ['7974', 1_300n, 1_200n, 65_909n],
  ['285A', 1_200n, 1_200n, 68_298n],
]

describe('caps at full leverage on the live path, at the seed prices', () => {
  it('covers every instrument', () => {
    expect(TABLE.map(([code]) => code)).toEqual(INSTRUMENTS.map((instrument) => instrument.code))
  })

  it.each(TABLE)(
    '%s: %d units at the scenario price alone and %d with the allowance for closing',
    (code, byContracts, byKernel, notionalUsd) => {
      const instrument = INSTRUMENTS.find((one) => one.code === code)
      if (!instrument) throw new Error(`no instrument ${code}`)
      const contracts = capOf(instrument, 0n)
      const kernel = capOf(instrument, STARTING_VALUES.closingAllowanceBps[instrument.kind])
      expect(contracts.units).toBe(byContracts)
      expect(kernel.units).toBe(byKernel)
      expect((kernel.notional + USD_UNITS / 2n) / USD_UNITS).toBe(notionalUsd)
      // Whole lots that fit, and one more that does not.
      expect(kernel.lots * kernel.perLot).toBeLessThanOrEqual(BUDGET)
      expect((kernel.lots + 1n) * kernel.perLot).toBeGreaterThan(BUDGET)
    },
  )

  it('never raises a cap, and raises what a lot counts by 1% to 2%', () => {
    for (const instrument of INSTRUMENTS) {
      const contracts = capOf(instrument, 0n)
      const kernel = capOf(instrument, STARTING_VALUES.closingAllowanceBps[instrument.kind])
      expect(kernel.units).toBeLessThanOrEqual(contracts.units)
      const more = Number(((kernel.perLot - contracts.perLot) * 100_000n) / contracts.perLot)
      expect(more).toBeGreaterThanOrEqual(1_000)
      expect(more).toBeLessThan(2_000)
    }
  })
})
