import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { referencePrice, type SourceQuote } from '../src/index.ts'

const config = { deviationBps: 30n, minSources: 3 }
const quote = (index: number, midPx: bigint, quality = 0.5): SourceQuote => ({
  sourceId: `LP-${String(index).padStart(2, '0')}`,
  sourceClass: index % 2 === 0 ? 'bank' : 'nonbank',
  midPx,
  quality,
})

describe('the reference price', () => {
  it('with ten or more sources drops the two highest and the two lowest and averages the six in the middle', () => {
    // Twelve sources. The two with the worst score stay out.
    const quotes = [
      quote(1, 1_000_100n, 0.9),
      quote(2, 1_000_200n, 0.9),
      quote(3, 1_000_300n, 0.9),
      quote(4, 1_000_400n, 0.9),
      quote(5, 1_000_500n, 0.9),
      quote(6, 1_000_600n, 0.9),
      quote(7, 1_000_700n, 0.9),
      quote(8, 1_000_800n, 0.9),
      quote(9, 1_000_900n, 0.9),
      quote(10, 1_001_000n, 0.9),
      quote(11, 1_000_050n, 0.1),
      quote(12, 1_001_050n, 0.2),
    ]
    const reference = referencePrice(quotes, config)
    expect(reference.adopted).toHaveLength(10)
    expect(reference.adopted).not.toContain('LP-11')
    expect(reference.adopted).not.toContain('LP-12')
    // 300 to 800 remain: their average is 550.
    expect(reference.px).toBe(1_000_550n)
    expect(reference.classes).toBe(2)
    expect(reference.outliers).toEqual([])
  })

  it('with seven to nine sources drops one and one', () => {
    const quotes = [1, 2, 3, 4, 5, 6, 7, 8].map((index) =>
      quote(index, 1_000_000n + BigInt(index) * 100n),
    )
    // 200 to 700 remain.
    expect(referencePrice(quotes, config).px).toBe(1_000_450n)
    expect(referencePrice(quotes.slice(0, 7), config).px).toBe(1_000_400n)
  })

  it('with three to six sources takes the median', () => {
    const mids = [1_000_100n, 1_000_900n, 1_000_300n, 1_000_200n, 1_000_250n]
    expect(
      referencePrice(
        mids.map((mid, index) => quote(index, mid)),
        config,
      ).px,
    ).toBe(1_000_250n)
    // An even number: the middle of the two in the middle.
    expect(
      referencePrice(
        mids.slice(0, 4).map((mid, index) => quote(index, mid)),
        config,
      ).px,
    ).toBe(1_000_250n)
    expect(
      referencePrice(
        mids.slice(0, 3).map((mid, index) => quote(index, mid)),
        config,
      ).px,
    ).toBe(1_000_300n)
  })

  it('has no price with fewer than three sources, unless the symbol accepts fewer', () => {
    const two = [quote(1, 1_000_000n), quote(2, 1_000_200n)]
    expect(referencePrice(two, config)).toMatchObject({ px: null, adopted: ['LP-01', 'LP-02'] })
    expect(referencePrice(two, { ...config, minSources: 1 }).px).toBe(1_000_100n)
    expect(referencePrice(two.slice(0, 1), { ...config, minSources: 1 })).toMatchObject({
      px: 1_000_000n,
      classes: 1,
    })
    expect(referencePrice([], { ...config, minSources: 1 })).toEqual({
      px: null,
      adopted: [],
      outliers: [],
      classes: 0,
    })
    expect(referencePrice(two.slice(0, 1), { ...config, minSources: 0 }).px).toBe(1_000_000n)
  })

  it('drops a source that is far from the others, counts it, and is not moved by it', () => {
    const calm = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((index) =>
      quote(index, 1_597_300n + BigInt(index) * 10n),
    )
    // One provider quotes 1.5% off.
    const off = quote(12, (1_597_300n * 10_150n) / 10_000n, 0.99)
    const withOutlier = referencePrice([...calm, off], config)
    expect(withOutlier.outliers).toEqual(['LP-12'])
    expect(withOutlier.adopted).not.toContain('LP-12')
    expect(withOutlier.px).toBe(referencePrice(calm, config).px)
  })

  it('counts a source that is exactly at the threshold as in line', () => {
    const quotes = [
      quote(1, 1_000_000n),
      quote(2, 1_000_000n),
      quote(3, 1_003_000n),
      quote(4, 1_003_001n),
    ]
    // The median is 1,001,500 and the threshold 30 bps of it: 3,004.5, cut to 3,004.
    expect(referencePrice(quotes, config).outliers).toEqual([])
    expect(referencePrice([...quotes.slice(0, 3), quote(4, 1_006_000n)], config).outliers).toEqual([
      'LP-04',
    ])
  })

  it('breaks a tie in quality by name, so that the order of arrival does not matter', () => {
    const quotes = Array.from({ length: 12 }, (_, index) =>
      quote(index + 1, 1_000_000n + BigInt(index) * 10n),
    )
    const forwards = referencePrice(quotes, config)
    const backwards = referencePrice([...quotes].reverse(), config)
    expect(backwards).toEqual(forwards)
    expect(forwards.adopted).toEqual(quotes.slice(0, 10).map((item) => item.sourceId))
  })

  it('always lies between the lowest and the highest source it adopted', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(
            fc.bigInt({ min: 990_000n, max: 1_010_000n }),
            fc.double({ min: 0, max: 1, noNaN: true }),
          ),
          {
            minLength: 1,
            maxLength: 14,
          },
        ),
        (sources) => {
          const quotes = sources.map(([mid, quality], index) => quote(index, mid, quality))
          const reference = referencePrice(quotes, { deviationBps: 30n, minSources: 1 })
          if (reference.px === null) return reference.adopted.length === 0
          const adopted = quotes
            .filter((item) => reference.adopted.includes(item.sourceId))
            .map((item) => item.midPx)
          const lowest = adopted.reduce((a, b) => (a < b ? a : b))
          const highest = adopted.reduce((a, b) => (a > b ? a : b))
          return reference.px >= lowest && reference.px <= highest && reference.adopted.length <= 10
        },
      ),
    )
  })
})
