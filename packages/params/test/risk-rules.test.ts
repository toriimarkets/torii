import { describe, expect, it } from 'vitest'

function fail(message: string): never {
  throw new Error(message)
}
import {
  addLosses,
  inventoryCapUnits,
  JAPAN_225,
  leastMarginThatFits,
  leverageX100,
  NO_LOSS,
  notionalUsd,
  ownRateLosses,
  ownStockLosses,
  rateLosses,
  shareDown,
  shareUp,
  stockClosingAllowanceUsd,
  stockLosses,
  stockScenarios,
  STOCKS,
  toUsdUp,
  USD_JPY,
  yen,
  type StockInstrument,
} from '../src/index.ts'

const toyota: StockInstrument = STOCKS[0] ?? fail('no stock')
const FX = yen('159.73')
const scenarios = stockScenarios(yen(3_418), toyota)
/** The margin of 100 shares at full leverage: 22.27% of 2,139.861016. */
const MARGIN = 476_547_049n

describe('the scenarios of a stock', () => {
  it('are three pairs of prices around the base', () => {
    // Two limits of 700 are 4,818 and 2,218. One and a half more, on the side with the larger move, is 2,450.
    expect(scenarios.single).toEqual({ lowPx: yen(968), highPx: yen(5_868) })
    expect(scenarios.sameDirection).toEqual({ lowPx: yen(2_218), highPx: yen(4_818) })
    // Four limits of 700 above 4,818, and four of 500 below 2,218.
    expect(scenarios.disaster).toEqual({ lowPx: yen(218), highPx: yen(7_618) })
  })
})

describe('what a position would cost the desk', () => {
  it('is the loss to each scenario price on the losing side, less the margin', () => {
    const short = stockLosses('short', 100n, yen(3_418), MARGIN, scenarios, FX, 0n)
    expect(short.single).toBe(1_057_291_304n)
    expect(short.sameDirection).toBe(toUsdUp(100n * yen(1_400), FX) - MARGIN)
    expect(short.disaster).toBe(toUsdUp(100n * yen(4_200), FX) - MARGIN)

    const long = stockLosses('long', 100n, yen(3_418), MARGIN, scenarios, FX, 0n)
    expect(long.single).toBe(short.single)
    expect(long.sameDirection).toBe(toUsdUp(100n * yen(1_200), FX) - MARGIN)
    expect(long.disaster).toBe(toUsdUp(100n * yen(3_200), FX) - MARGIN)
  })

  it('is nothing in a scenario the margin covers', () => {
    const wellMargined = stockLosses('long', 100n, yen(3_418), 1_000_000_000n, scenarios, FX, 0n)
    // 1,200 yen a share to the same-direction price is 751.27: less than 1,000 of margin.
    expect(wellMargined.sameDirection).toBe(0n)
    expect(wellMargined.single).toBeGreaterThan(0n)
  })

  it('for the index and the currency pair is the scenario move less maintenance, on the notional', () => {
    const notional = 4_069_367_057n
    expect(rateLosses(notional, 1_600n, 600n, 0n)).toEqual({
      single: 406_936_706n,
      sameDirection: 406_936_706n,
      disaster: 0n,
    })
    expect(rateLosses(notional, 600n, 600n, 0n)).toEqual(NO_LOSS)
  })

  it('includes the cost of closing a stock position: a share of its notional at the scenario price', () => {
    const bare = stockLosses('short', 100n, yen(3_418), MARGIN, scenarios, FX, 0n)
    const short = stockLosses('short', 100n, yen(3_418), MARGIN, scenarios, FX, 50n)
    // 100 shares at the scenario price of 5,868 yen are 3,673.70 dollars. Half a per cent of that is 18.37.
    expect(stockClosingAllowanceUsd(100n, scenarios.single.highPx, FX, 50n)).toBe(18_368_497n)
    expect(short.single - bare.single).toBe(18_368_497n)
    // Each scenario has its own price, so each has its own allowance: 4,818 and 7,618 yen for a short.
    expect(short.sameDirection - bare.sameDirection).toBe(
      shareUp(notionalUsd(100n, yen(4_818), FX), 50n),
    )
    expect(short.disaster - bare.disaster).toBe(shareUp(notionalUsd(100n, yen(7_618), FX), 50n))
  })

  it('counts the same for a long as for a short in the single-symbol scenario: the caps stay equal', () => {
    const bare = stockLosses('long', 100n, yen(3_418), MARGIN, scenarios, FX, 0n)
    const long = stockLosses('long', 100n, yen(3_418), MARGIN, scenarios, FX, 50n)
    const short = stockLosses('short', 100n, yen(3_418), MARGIN, scenarios, FX, 50n)
    // One move for both sides, and one allowance for both: at the upper scenario price, the larger.
    expect(long.single - bare.single).toBe(18_368_497n)
    expect(long.single).toBe(short.single)
    // In the other two scenarios a long is closed where it loses, at the low price: 2,218 and 218 yen.
    expect(long.sameDirection - bare.sameDirection).toBe(
      shareUp(notionalUsd(100n, yen(2_218), FX), 50n),
    )
    expect(long.disaster - bare.disaster).toBe(shareUp(notionalUsd(100n, yen(218), FX), 50n))
  })

  it('takes the cost of closing out of the margin first: a position that covers both costs the desk nothing', () => {
    // 1,200 yen a share to the same-direction price is 751.27, and closing there costs 6.95.
    const covered = stockLosses('long', 100n, yen(3_418), 758_300_000n, scenarios, FX, 50n)
    expect(covered.sameDirection).toBe(0n)
    const short = stockLosses('long', 100n, yen(3_418), 758_000_000n, scenarios, FX, 50n)
    expect(short.sameDirection).toBeGreaterThan(0n)
    expect(short.sameDirection).toBeLessThan(300_000n)
  })

  it('includes the cost of closing in the index and the currency pair: a tenth of a per cent of the notional', () => {
    const notional = 4_069_367_057n
    // 16% less 6% of maintenance, and 0.1% for closing: 10.1% of the notional.
    expect(rateLosses(notional, 1_600n, 600n, 10n)).toEqual({
      single: 411_006_073n,
      sameDirection: 411_006_073n,
      disaster: 0n,
    })
    // A scenario that maintenance covers costs the closing alone.
    expect(rateLosses(notional, 600n, 600n, 10n).single).toBe(shareUp(notional, 10n))
  })

  it("counts a position of the desk's own in full", () => {
    // Fifty shares short with nothing behind them, carried at 3,418.
    const own = ownStockLosses(-50n, yen(3_418), scenarios, FX, 0n)
    expect(own.single).toBe(toUsdUp(50n * yen(2_450), FX))
    expect(own.disaster).toBe(toUsdUp(50n * yen(4_200), FX))
    expect(ownStockLosses(50n, yen(3_418), scenarios, FX, 0n).sameDirection).toBe(
      toUsdUp(50n * yen(1_200), FX),
    )
    expect(ownStockLosses(0n, yen(3_418), scenarios, FX, 50n)).toBe(NO_LOSS)
    // With the allowance: nothing stands behind the position, so all of it is the desk's.
    expect(ownStockLosses(-50n, yen(3_418), scenarios, FX, 50n).single).toBe(
      toUsdUp(50n * yen(2_450), FX) + shareUp(notionalUsd(50n, yen(5_868), FX), 50n),
    )

    // Ten units of the index long, with a scenario move of 16%.
    const notional = notionalUsd(10n, yen(65_000), FX)
    expect(ownRateLosses(10n, yen(65_000), FX, 1_600n, 0n).single).toBe(
      (notional * 1_600n + 9_999n) / 10_000n,
    )
    expect(ownRateLosses(10n, yen(65_000), FX, 1_600n, 10n).single).toBe(
      (notional * 1_610n + 9_999n) / 10_000n,
    )
    expect(ownRateLosses(-10n, yen(65_000), FX, 1_600n, 10n).disaster).toBe(0n)
    expect(ownRateLosses(0n, yen(65_000), FX, 1_600n, 10n)).toBe(NO_LOSS)
  })

  it('adds up', () => {
    const one = { single: 1n, sameDirection: 2n, disaster: 3n }
    expect(addLosses(one, one)).toEqual({ single: 2n, sameDirection: 4n, disaster: 6n })
  })
})

describe('leverage that still fits', () => {
  const plenty = { single: 10n ** 12n, sameDirection: 10n ** 12n, disaster: 10n ** 12n }
  const fits = (left: typeof plenty, closingBps = 0n): bigint | null =>
    leastMarginThatFits('short', 100n, yen(3_418), scenarios, FX, MARGIN, left, closingBps)

  it('is full leverage while the budgets have room', () => {
    expect(fits(plenty)).toBe(MARGIN)
  })

  it('falls as a budget fills: the margin must cover what the budget cannot', () => {
    // 300 left of the single-symbol budget. The scenario loss of 1,533.838353 less 300 must be margin.
    const margin = fits({ ...plenty, single: 300_000_000n })
    expect(margin).toBe(1_533_838_353n - 300_000_000n)
    expect(leverageX100(2_139_861_016n, margin ?? 0n)).toBe(173n)
    // With nothing left the margin covers the whole scenario: no budget is used.
    expect(fits({ ...plenty, single: 0n })).toBe(1_533_838_353n)
    // The tightest budget decides.
    expect(fits({ single: 300_000_000n, sameDirection: 0n, disaster: 10n ** 12n })).toBe(
      1_533_838_353n - 300_000_000n,
    )
    expect(fits({ single: 10n ** 12n, sameDirection: 10n ** 12n, disaster: 0n })).toBe(
      toUsdUp(100n * yen(4_200), FX),
    )
  })

  it('asks for the cost of closing as margin too', () => {
    // The same 300 left, and 18.368497 for closing at the scenario price.
    expect(fits({ ...plenty, single: 300_000_000n }, 50n)).toBe(
      1_533_838_353n + 18_368_497n - 300_000_000n,
    )
    // The margin it names is the one with which the position uses exactly what is left.
    const margin = fits({ ...plenty, single: 300_000_000n }, 50n) ?? 0n
    expect(stockLosses('short', 100n, yen(3_418), margin, scenarios, FX, 50n).single).toBe(
      300_000_000n,
    )
  })

  it('is none when a budget is already over', () => {
    expect(fits({ ...plenty, disaster: -1n })).toBeNull()
  })

  it('is shown as a number with two decimals, rounded down', () => {
    expect(leverageX100(2_139_861_016n, MARGIN)).toBe(449n)
    expect(leverageX100(1_000n, 0n)).toBe(0n)
  })
})

describe('what the desk may hold unhedged', () => {
  it('in a stock is one board lot or a million yen, whichever is smaller', () => {
    expect(inventoryCapUnits(toyota, yen(3_418), FX)).toBe(100n)
    expect(inventoryCapUnits(toyota, yen(10_000), FX)).toBe(100n)
    expect(inventoryCapUnits(toyota, yen(12_000), FX)).toBe(83n)
    expect(inventoryCapUnits(toyota, 0n, FX)).toBe(0n)
  })

  it('in the index and the currency pair is a hundred thousand dollars of notional', () => {
    expect(inventoryCapUnits(USD_JPY, FX, FX)).toBe(100_000n)
    // 100,000 dollars at 159.73 are 15,973,000 yen: 245 units at a level of 65,000.
    expect(inventoryCapUnits(JAPAN_225, yen(65_000), FX)).toBe(245n)
  })

  it('takes a share of an amount, rounded down', () => {
    expect(shareDown(60_000_000_001n, 2_000n)).toBe(12_000_000_000n)
  })
})
