import { describe, expect, it } from 'vitest'
import { randomStream } from '../src/index.ts'

describe('randomStream', () => {
  it('gives the same number for the same address, in any order', () => {
    const forward = randomStream('seed', 'price:7203', 3)
    const backward = randomStream('seed', 'price:7203', 3)
    const a = [0, 1, 2, 3, 4, 5, 100].map((index) => forward.uniform(index))
    const b = [100, 5, 4, 3, 2, 1, 0].map((index) => backward.uniform(index)).reverse()
    expect(a).toEqual(b)
    expect(forward.normal(7)).toBe(backward.normal(7))
  })

  it('gives other numbers for another seed, stream or day', () => {
    const base = randomStream('seed', 'price:7203', 3).uniform(0)
    expect(randomStream('seed2', 'price:7203', 3).uniform(0)).not.toBe(base)
    expect(randomStream('seed', 'price:6758', 3).uniform(0)).not.toBe(base)
    expect(randomStream('seed', 'price:7203', 4).uniform(0)).not.toBe(base)
  })

  it('never changes: these values are fixed for good', () => {
    const stream = randomStream('desk', 'check', 0)
    expect([0, 1, 4].map((index) => stream.uniform(index))).toMatchInlineSnapshot(`
      [
        0.0651395317933352,
        0.1735190986095979,
        0.6995055949438245,
      ]
    `)
    expect(stream.normal(0)).toMatchInlineSnapshot(`-2.0838650614843393`)
  })

  it('spreads uniform numbers evenly over [0, 1)', () => {
    const stream = randomStream('desk', 'uniform-check', 1)
    const values = Array.from({ length: 20_000 }, (_, index) => stream.uniform(index))
    expect(values.every((value) => value >= 0 && value < 1)).toBe(true)
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length
    expect(Math.abs(mean - 0.5)).toBeLessThan(0.01)
    const lowTenth = values.filter((value) => value < 0.1).length / values.length
    expect(Math.abs(lowTenth - 0.1)).toBeLessThan(0.01)
  })

  it('gives normal numbers with mean 0 and variance 1, inside -6 to 6', () => {
    const stream = randomStream('desk', 'normal-check', 1)
    const values = Array.from({ length: 20_000 }, (_, index) => stream.normal(index))
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length
    const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length
    expect(Math.abs(mean)).toBeLessThan(0.03)
    expect(Math.abs(variance - 1)).toBeLessThan(0.05)
    expect(values.every((value) => value > -6 && value < 6)).toBe(true)
  })

  it('keeps normal numbers independent of the uniform ones', () => {
    const stream = randomStream('desk', 'pair-check', 2)
    const rebuilt =
      Array.from({ length: 12 }, (_, index) => stream.uniform(index)).reduce((a, b) => a + b, 0) - 6
    expect(stream.normal(0)).not.toBe(rebuilt)
  })

  it('refuses a bad address', () => {
    expect(() => randomStream('a\nb', 's', 0)).toThrow(RangeError)
    expect(() => randomStream('a', 's', -1)).toThrow(RangeError)
    expect(() => randomStream('a', 's', 0).uniform(-1)).toThrow(RangeError)
    expect(() => randomStream('a', 's', 0).normal(0.5)).toThrow(RangeError)
  })
})
