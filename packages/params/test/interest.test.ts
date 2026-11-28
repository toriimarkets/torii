import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  notionalUsd,
  ONCHAIN,
  overnightInterestUsd,
  STARTING_VALUES,
  yen,
  type OvernightRates,
} from '../src/index.ts'

const FX = yen('159.73')
const RATES: OvernightRates = { ...STARTING_VALUES.overnight, borrowBps: 0n }

describe('overnight interest', () => {
  it('charges a long the benchmark rate plus the markup, for one day of 365', () => {
    // 300 shares at 3,418 yen are 6,419.59 of notional. 2.25% a year of that is 0.3957 a day.
    const notional = notionalUsd(300n, yen(3_418), FX)
    expect(notional).toBe(6_419_583_047n)
    expect(overnightInterestUsd('long', 300n, yen(3_418), FX, RATES)).toBe(395_728n)
  })

  it('charges a short too while the markup is larger than the benchmark rate, and the borrow fee on top', () => {
    // The short would receive 0.75% less 1.50%: it pays 0.75% a year.
    expect(overnightInterestUsd('short', 300n, yen(3_418), FX, RATES)).toBe(131_910n)
    // With a borrow fee of 0.40% a year it pays 1.15%.
    expect(overnightInterestUsd('short', 300n, yen(3_418), FX, { ...RATES, borrowBps: 40n })).toBe(
      202_261n,
    )
  })

  it('pays a short when the benchmark rate is above the markup and the borrow fee', () => {
    const rates: OvernightRates = { benchmarkBps: 400n, markupBps: 150n, borrowBps: 40n }
    // It receives 2.10% a year: 0.3693 a day, rounded down in what the client gets.
    expect(overnightInterestUsd('short', 300n, yen(3_418), FX, rates)).toBe(-369_345n)
  })

  it('takes the currency pair by its dollars: one unit is one dollar', () => {
    expect(overnightInterestUsd('long', 10_000n, FX, FX, RATES)).toBe(616_439n)
  })

  it('rounds what a client pays up and what a client receives down', () => {
    const paid = overnightInterestUsd('long', 1n, yen(1), FX, RATES)
    expect(paid).toBe(1n)
    const received = overnightInterestUsd('short', 1n, yen(1), FX, {
      benchmarkBps: 400n,
      markupBps: 0n,
      borrowBps: 0n,
    })
    expect(received).toBe(0n)
  })

  it('never passes the bound of the contract with the starting rates, whatever the position', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 1_000_000n }),
        fc.bigInt({ min: yen(1), max: yen(149_999) }),
        fc.constantFrom('long' as const, 'short' as const),
        fc.bigInt({ min: 0n, max: 300n }),
        (size, markPx, side, borrowBps) => {
          const amount = overnightInterestUsd(side, size, markPx, FX, { ...RATES, borrowBps })
          const bound = (notionalUsd(size, markPx, FX) * ONCHAIN.maxInterestBps) / 10_000n
          return amount > 0n && amount <= bound + 1n
        },
      ),
    )
  })
})
