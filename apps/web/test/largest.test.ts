import { describe, expect, it } from 'vitest'
import { largestSize, noPriceLine } from '../src/largest.ts'
import type { SymbolView, Wire } from '../src/types.ts'

/** A stock with the largest sizes given, as the open API sends them. */
function stock(
  buy: { size: string; by: 'hedge' | 'sizes' } | null,
  sell: { size: string; by: 'hedge' | 'sizes' } | null,
  stress = 0,
): Wire<SymbolView> {
  return { kind: 'stock', stress, largest: { buy, sell } } as unknown as Wire<SymbolView>
}

describe('where a size has no price', () => {
  it('says the largest size the desk quotes now, and when, without saying what holds it', () => {
    const night = stock({ size: '500', by: 'hedge' }, { size: '500', by: 'hedge' })
    expect(noPriceLine(night, 'night', 'both')).toBe('Up to 500 shares at night.')
    expect(noPriceLine(night, 'lunch', 'buy')).toBe('Up to 500 shares over lunch.')
    expect(largestSize(night, true)).toBe(500n)
    // On both sides, the smaller of the two.
    const lopsided = stock({ size: '1000', by: 'hedge' }, { size: '400', by: 'hedge' })
    expect(noPriceLine(lopsided, 'morning', 'both')).toBe('Up to 400 shares now.')
  })

  it('says so when the desk holds the size itself, on an alert or not, and when a side has no price at all', () => {
    expect(noPriceLine(stock({ size: '500', by: 'sizes' }, null, 1), 'morning', 'buy')).toBe(
      'Up to 500 shares for now: the desk quotes its smaller sizes only.',
    )
    expect(noPriceLine(stock({ size: '2000', by: 'sizes' }, null), 'morning', 'buy')).toBe(
      'Up to 2,000 shares: the largest size the desk quotes.',
    )
    expect(noPriceLine(stock({ size: '2000', by: 'sizes' }, null), 'morning', 'sell')).toBe(
      'No price to sell right now.',
    )
    expect(largestSize(stock(null, null), false)).toBeNull()
  })
})
