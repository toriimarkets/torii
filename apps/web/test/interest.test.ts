import { describe, expect, it } from 'vitest'
import { typedUsd } from '../src/format.ts'
import { interestOf } from '../src/interest.ts'

const TOYOTA = 3
const fill = (isBuy: boolean, size: string, symbolId = TOYOTA) =>
  ({ kind: 'fill', symbolId, isBuy, size, amount: '0' }) as const
/** A night's interest: `paid` says whether the client paid it. */
const night = (paid: boolean, amount: string, symbolId = TOYOTA) =>
  ({ kind: 'interest', symbolId, isBuy: paid, size: '0', amount }) as const

describe("a position's overnight interest", () => {
  it('is nothing for a position opened today', () => {
    expect(interestOf([fill(true, '100')], TOYOTA, 100n)).toEqual({ paid: 0n, whole: true })
  })

  it('adds up the nights since the position began, newest first', () => {
    const history = [night(true, '120000'), night(true, '110000'), fill(true, '100')]
    expect(interestOf(history, TOYOTA, 100n)).toEqual({ paid: 230_000n, whole: true })
  })

  it('leaves out the nights of an earlier position in the same symbol', () => {
    const history = [
      night(true, '120000'),
      fill(true, '100'),
      // The earlier position: bought, held a night, sold.
      fill(false, '200'),
      night(true, '900000'),
      fill(true, '200'),
    ]
    expect(interestOf(history, TOYOTA, 100n)).toEqual({ paid: 120_000n, whole: true })
  })

  it('follows a position that was added to and reduced', () => {
    const history = [
      night(true, '50000'),
      fill(false, '100'),
      night(true, '90000'),
      fill(true, '200'),
      night(true, '40000'),
      fill(true, '100'),
    ]
    expect(interestOf(history, TOYOTA, 200n)).toEqual({ paid: 180_000n, whole: true })
  })

  it('is negative where a short position received on balance, and leaves other symbols out', () => {
    const history = [night(false, '70000'), night(true, '999', 4), fill(false, '100')]
    expect(interestOf(history, TOYOTA, -100n)).toEqual({ paid: -70_000n, whole: true })
  })

  it('says so where the history does not reach back to the opening', () => {
    expect(interestOf([night(true, '120000')], TOYOTA, 100n)).toEqual({
      paid: 120_000n,
      whole: false,
    })
  })
})

describe('an amount as it is typed', () => {
  it('is read to the cent without a float', () => {
    expect(typedUsd('500')).toBe(500_000_000n)
    expect(typedUsd('250.5')).toBe(250_500_000n)
    expect(typedUsd('250.50')).toBe(250_500_000n)
    expect(typedUsd('0.07')).toBe(70_000n)
    expect(typedUsd('999999999.99')).toBe(999_999_999_990_000n)
    expect(typedUsd('0')).toBe(0n)
  })

  it('is not an amount with more than two decimals, a sign, a comma or nothing', () => {
    for (const text of ['', '.', '1.', '.5', '1.234', '-1', '1,000', '1e3', ' 1', '1234567890']) {
      expect(typedUsd(text)).toBeNull()
    }
  })
})
