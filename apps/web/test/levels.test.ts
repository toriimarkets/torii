import { describe, expect, it } from 'vitest'
import { levelPrice, typedLevel } from '../src/format.ts'

describe('a take profit or a stop loss', () => {
  it('is shown with separators and its kind decimals, also where they are zero', () => {
    expect(levelPrice(33_920_000n, 'stock')).toBe('3,392.0')
    expect(levelPrice('33925000', 'stock')).toBe('3,392.5')
    expect(levelPrice(1_597_500n, 'fx')).toBe('159.750')
    expect(levelPrice(587_700_000n, 'index')).toBe('58,770')
    expect(levelPrice(null, 'stock')).toBe('—')
  })

  it('is read as typed, with or without separators, to no more decimals than its kind is shown with', () => {
    expect(typedLevel('3,392.0', 'stock')).toBe(33_920_000n)
    expect(typedLevel('3392', 'stock')).toBe(33_920_000n)
    expect(typedLevel(' 3392.5 ', 'stock')).toBe(33_925_000n)
    expect(typedLevel('159.75', 'fx')).toBe(1_597_500n)
    expect(typedLevel('58,770', 'index')).toBe(587_700_000n)
    // What is not a price of its kind is no price.
    for (const [text, kind] of [
      ['3392.05', 'stock'],
      ['58770.5', 'index'],
      ['33,92.0', 'stock'],
      ['3,3920', 'stock'],
      ['', 'stock'],
      ['abc', 'fx'],
    ] as const) {
      expect(typedLevel(text, kind), text).toBeNull()
    }
    // What it reads, it shows as it reads it.
    expect(levelPrice(typedLevel('3392', 'stock'), 'stock')).toBe('3,392.0')
  })
})
