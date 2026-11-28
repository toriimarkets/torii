import { describe, expect, it } from 'vitest'
import { parseDaySeconds, parseEpoch, readSimConfig } from '../src/index.ts'

describe('readSimConfig', () => {
  it('reads the three settings', () => {
    expect(
      readSimConfig({
        SIM_EPOCH: '2026-11-22T09:00:00+09:00',
        SIM_DAY_SECONDS: '600',
        SIM_SEED: 's1',
      }),
    ).toEqual({ clock: { epochMs: Date.UTC(2026, 10, 22), daySeconds: 600 }, seed: 's1' })
  })

  it('falls back to a day of 1,800 seconds and a fixed seed', () => {
    expect(readSimConfig({ SIM_EPOCH: '2026-11-22T00:00:00Z', SIM_DAY_SECONDS: '' })).toEqual({
      clock: { epochMs: Date.UTC(2026, 10, 22), daySeconds: 1_800 },
      seed: 'desk',
    })
  })

  it('needs the epoch', () => {
    expect(() => readSimConfig({})).toThrow('SIM_EPOCH is not set')
  })
})

describe('parseEpoch', () => {
  it('refuses a time without a zone, which would mean something else on another machine', () => {
    expect(() => parseEpoch('2026-11-22T00:00:00')).toThrow('ISO time with a zone')
    expect(() => parseEpoch('2026-11-22')).toThrow('ISO time with a zone')
    expect(() => parseEpoch('next tuesday Z')).toThrow('ISO time with a zone')
  })
})

describe('parseDaySeconds', () => {
  it('refuses anything but a whole positive number', () => {
    for (const text of ['0', '-5', '1.5', 'fast', '1e999']) {
      expect(() => parseDaySeconds(text), text).toThrow('whole number of seconds')
    }
    expect(parseDaySeconds('30')).toBe(30)
  })
})
