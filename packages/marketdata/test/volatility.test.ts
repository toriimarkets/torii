import { describe, expect, it } from 'vitest'
import { sqrtFloor, VolGauge } from '../src/index.ts'

/** A price that moves by `centiBps` hundredths of a basis point every second, up and down in turn. */
function zigzag(gauge: VolGauge, seconds: number, centiBps: bigint, startMs = 0): void {
  const base = 100_000_000n
  for (let second = 0; second <= seconds; second += 1) {
    const px = second % 2 === 0 ? base : base + (base * centiBps) / 1_000_000n
    gauge.sample(startMs + second * 1_000, px)
  }
}

const config = { windowMs: 60_000, usualCentiBpsPerSecond: 500n, minSamples: 10 }

describe('the square root of a whole number', () => {
  it('is the largest whole number whose square fits', () => {
    for (const [value, root] of [
      [0n, 0n],
      [1n, 1n],
      [3n, 1n],
      [4n, 2n],
      [99n, 9n],
      [100n, 10n],
      [10n ** 30n, 10n ** 15n],
      [10n ** 30n - 1n, 10n ** 15n - 1n],
    ] as const) {
      expect(sqrtFloor(value)).toBe(root)
    }
    expect(() => sqrtFloor(-1n)).toThrow(RangeError)
  })
})

describe('the volatility gauge', () => {
  it('reads 100 for a price that moves as much as usual, and 400 for one that moves four times as much', () => {
    const usual = new VolGauge(config)
    zigzag(usual, 60, 500n)
    expect(Number(usual.ratioPct(60_000))).toBeGreaterThan(98)
    expect(Number(usual.ratioPct(60_000))).toBeLessThanOrEqual(100)

    const fast = new VolGauge(config)
    zigzag(fast, 60, 2_000n)
    expect(Number(fast.ratioPct(60_000))).toBeGreaterThan(395)
    expect(Number(fast.ratioPct(60_000))).toBeLessThanOrEqual(400)
  })

  it('reads zero for a price that stands still, and while it has too little to go by', () => {
    const still = new VolGauge(config)
    zigzag(still, 60, 0n)
    expect(still.ratioPct(60_000)).toBe(0n)

    const young = new VolGauge(config)
    zigzag(young, 5, 2_000n)
    expect(young.ratioPct(5_000)).toBe(0n)
    expect(new VolGauge(config).ratioPct(0)).toBe(0n)
  })

  it('forgets what is older than its window', () => {
    const gauge = new VolGauge(config)
    zigzag(gauge, 60, 2_000n)
    // Two quiet minutes follow.
    zigzag(gauge, 120, 500n, 61_000)
    const ratio = Number(gauge.ratioPct(181_000))
    expect(ratio).toBeGreaterThan(98)
    expect(ratio).toBeLessThanOrEqual(100)
  })

  it('takes the move across a stretch with no price as one move', () => {
    const gauge = new VolGauge(config)
    zigzag(gauge, 30, 500n)
    for (let second = 31; second < 60; second += 1) gauge.sample(second * 1_000, null)
    // The price comes back 10% lower.
    gauge.sample(60_000, 90_000_000n)
    for (let second = 61; second <= 75; second += 1) gauge.sample(second * 1_000, 90_000_000n)
    expect(Number(gauge.ratioPct(75_000))).toBeGreaterThan(1_000)
  })

  it('ignores a look that is not later than the last one', () => {
    const gauge = new VolGauge(config)
    zigzag(gauge, 60, 500n)
    const before = gauge.ratioPct(60_000)
    gauge.sample(60_000, 1n)
    gauge.sample(30_000, 1n)
    expect(gauge.ratioPct(60_000)).toBe(before)
  })
})
