import { describe, expect, it } from 'vitest'
import { reachInWords } from '../src/reach.ts'

/**
 * From the independent review. The page held the price at which a position's margin is used up
 * against today's band alone. A position that the desk was about to reduce, because its margin did
 * not reach the band announced for tomorrow, read "outside the band" beside the notice that said so.
 */
describe('what a stock position reaches, in words', () => {
  const LOW = 25_000_000n
  const HIGH = 35_000_000n

  it('is outside the band where the desk finds nothing lacking', () => {
    expect(reachInWords(24_000_000n, LOW, HIGH, null)).toBe('outside the band')
    expect(reachInWords(36_000_000n, LOW, HIGH, null)).toBe('outside the band')
  })

  it("is short of tomorrow's band where the desk says so, though the price is outside today's", () => {
    expect(reachInWords(24_000_000n, LOW, HIGH, { band: 'tomorrow' })).toBe(
      "short of tomorrow's band",
    )
  })

  it("is short of today's band by the rule's rate for the yen, though the price at today's rate is outside", () => {
    expect(reachInWords(24_900_000n, LOW, HIGH, { band: 'today' })).toBe("short of today's band")
  })

  it('is inside the band, in capitals, where the price itself is: at a limit as well', () => {
    expect(reachInWords(26_000_000n, LOW, HIGH, { band: 'today' })).toBe('INSIDE the band')
    expect(reachInWords(LOW, LOW, HIGH, { band: 'today' })).toBe('INSIDE the band')
    expect(reachInWords(HIGH, LOW, HIGH, null)).toBe('INSIDE the band')
  })
})
