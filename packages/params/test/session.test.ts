import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  clockAt,
  daySchedule,
  dayStartMs,
  DEFAULT_SIM_DAY_SECONDS,
  INDEX_FX_PAUSE,
  msIntoDayAtMinute,
  nextChangeMs,
  PRE_CLOSE_SECONDS,
  SESSION_PHASES,
  type ClockConfig,
} from '../src/index.ts'

const EPOCH = Date.UTC(2026, 10, 22, 0, 0, 0)
const config: ClockConfig = { epochMs: EPOCH, daySeconds: DEFAULT_SIM_DAY_SECONDS }
const at = (seconds: number, cfg: ClockConfig = config) =>
  clockAt(cfg.epochMs + seconds * 1_000, cfg)

describe('the phase table', () => {
  it('adds up to one default day of 1,800 seconds', () => {
    expect(SESSION_PHASES.reduce((sum, phase) => sum + phase.seconds, 0)).toBe(1_800)
    expect(SESSION_PHASES.map((phase) => phase.seconds)).toEqual([480, 120, 480, 60, 480, 180])
  })

  it('runs from 09:00 to 09:00 the next day without a gap in simulated time', () => {
    expect(SESSION_PHASES[0]?.jstStartMinute).toBe(9 * 60)
    expect(SESSION_PHASES.at(-1)?.jstEndMinute).toBe(24 * 60 + 9 * 60)
    SESSION_PHASES.slice(1).forEach((phase, index) => {
      expect(phase.jstStartMinute).toBe(SESSION_PHASES[index]?.jstEndMinute)
    })
  })

  it('keeps the two timed events inside their phases', () => {
    expect(PRE_CLOSE_SECONDS).toBeLessThan(480)
    expect(INDEX_FX_PAUSE.fromSecond + INDEX_FX_PAUSE.seconds).toBeLessThanOrEqual(180)
  })
})

describe('clockAt on a default day', () => {
  it('opens day 0 at 09:00 with stocks open', () => {
    expect(at(0)).toMatchObject({
      day: 0,
      phase: 'morning',
      jstText: '09:00:00',
      preClose: false,
      stocks: 'open',
      indexFx: 'open',
    })
  })

  it('changes phase at each boundary', () => {
    const expected: [number, string, string, string][] = [
      // [real second, phase, simulated time, stock session]
      [0, 'morning', '09:00:00', 'open'],
      [479, 'morning', '11:29:41', 'open'],
      [480, 'lunch', '11:30:00', 'reduced'],
      [600, 'afternoon', '12:30:00', 'open'],
      [1_080, 'afterClose', '15:30:00', 'paused'],
      [1_140, 'night', '17:00:00', 'closeOnly'],
      [1_620, 'lateNight', '23:59:00', 'closeOnly'],
      [1_799, 'lateNight', '08:56:59', 'closeOnly'],
    ]
    for (const [second, phase, jstText, stocks] of expected) {
      expect(at(second), `second ${second}`).toMatchObject({ day: 0, phase, jstText, stocks })
    }
    expect(at(1_800)).toMatchObject({ day: 1, phase: 'morning', jstText: '09:00:00' })
    expect(clockAt(EPOCH + 479_999, config).phase).toBe('morning')
  })

  it('runs simulated time evenly inside a phase', () => {
    expect(at(240).jstText).toBe('10:15:00')
    expect(at(840).jstText).toBe('14:00:00')
    // The late-night phase crosses midnight.
    expect(at(1_620).jstSeconds).toBe(23 * 3_600 + 59 * 60)
    expect(at(1_621).jstSeconds).toBeGreaterThanOrEqual(86_400)
    expect(at(1_621).jstText).toBe('00:02:00')
  })

  it('opens the pre-close window for the last 300 seconds of the afternoon', () => {
    expect(at(779).preClose).toBe(false)
    expect(clockAt(EPOCH + 779_999, config).preClose).toBe(false)
    expect(at(780).preClose).toBe(true)
    expect(at(1_079).preClose).toBe(true)
    expect(at(1_080).preClose).toBe(false)
  })

  it('pauses the index and the currency pair for 30 seconds late at night', () => {
    expect(at(1_739).indexFx).toBe('open')
    expect(at(1_740).indexFx).toBe('paused')
    expect(at(1_769).indexFx).toBe('paused')
    expect(at(1_770).indexFx).toBe('open')
    // Stocks stay close-only through it.
    expect(at(1_750).stocks).toBe('closeOnly')
  })

  it('counts days from the epoch', () => {
    expect(at(1_800 * 41 + 5).day).toBe(41)
    expect(dayStartMs(41, config)).toBe(EPOCH + 41 * 1_800_000)
  })
})

describe('clockAt on a day of another length', () => {
  it('scales every phase in proportion', () => {
    const fast: ClockConfig = { epochMs: EPOCH, daySeconds: 18 }
    const ms = (value: number) => clockAt(EPOCH + value, fast)
    expect(ms(4_799).phase).toBe('morning')
    expect(ms(4_800).phase).toBe('lunch')
    expect(ms(6_000).phase).toBe('afternoon')
    expect(ms(7_799).preClose).toBe(false)
    expect(ms(7_800).preClose).toBe(true)
    expect(ms(10_800).phase).toBe('afterClose')
    expect(ms(11_400).phase).toBe('night')
    expect(ms(16_200).phase).toBe('lateNight')
    expect(ms(17_400).indexFx).toBe('paused')
    expect(ms(17_700).indexFx).toBe('open')
    expect(ms(18_000)).toMatchObject({ day: 1, phase: 'morning' })
  })

  it('covers the whole day for any length, with no gap and no overlap', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 200_000 }),
        fc.integer({ min: 0, max: 3 }),
        fc.double({ min: 0, max: 1, noNaN: true, maxExcluded: true }),
        (daySeconds, day, t) => {
          const cfg: ClockConfig = { epochMs: EPOCH, daySeconds }
          const schedule = daySchedule(day, cfg)
          expect(schedule.phases[0]?.startMs).toBe(dayStartMs(day, cfg))
          expect(schedule.phases.at(-1)?.endMs).toBe(dayStartMs(day + 1, cfg))
          schedule.phases.slice(1).forEach((window, index) => {
            expect(window.startMs).toBe(schedule.phases[index]?.endMs)
          })

          const nowMs = dayStartMs(day, cfg) + Math.floor(t * daySeconds * 1_000)
          const state = clockAt(nowMs, cfg)
          const window = schedule.phases.find((candidate) => candidate.phase === state.phase)
          expect(state.day).toBe(day)
          expect(window !== undefined && nowMs >= window.startMs && nowMs < window.endMs).toBe(true)
          expect(state.msIntoPhase).toBeLessThan(state.phaseMs)
        },
      ),
      { numRuns: 1_000 },
    )
  })
})

describe('clockAt input checks', () => {
  it('refuses a time before the epoch', () => {
    expect(() => clockAt(EPOCH - 1, config)).toThrow(RangeError)
  })

  it('refuses a config that is not whole and positive', () => {
    expect(() => clockAt(EPOCH, { epochMs: EPOCH, daySeconds: 0 })).toThrow(RangeError)
    expect(() => clockAt(EPOCH, { epochMs: EPOCH, daySeconds: 1.5 })).toThrow(RangeError)
    expect(() => clockAt(EPOCH, { epochMs: 0.5, daySeconds: 1_800 })).toThrow(RangeError)
    expect(() => clockAt(EPOCH + 0.5, config)).toThrow(RangeError)
    expect(() => dayStartMs(-1, config)).toThrow(RangeError)
  })
})

describe('daySchedule and nextChangeMs', () => {
  it('lists the phases of a day in real time', () => {
    const schedule = daySchedule(2, config)
    const start = EPOCH + 2 * 1_800_000
    expect(
      schedule.phases.map((window) => [window.phase, (window.startMs - start) / 1_000]),
    ).toEqual([
      ['morning', 0],
      ['lunch', 480],
      ['afternoon', 600],
      ['afterClose', 1_080],
      ['night', 1_140],
      ['lateNight', 1_620],
    ])
    expect(schedule.phases[5]).toMatchObject({ jstStart: '23:59', jstEnd: '09:00' })
    expect(schedule.preCloseStartMs).toBe(start + 780_000)
    expect(schedule.indexFxPause).toEqual({ startMs: start + 1_740_000, endMs: start + 1_770_000 })
  })

  it('walks through every change of a day, one after another', () => {
    const changes: number[] = []
    let now = EPOCH
    while (now < EPOCH + 1_800_000) {
      now = nextChangeMs(now, config)
      changes.push((now - EPOCH) / 1_000)
    }
    expect(changes).toEqual([480, 600, 780, 1_080, 1_140, 1_620, 1_740, 1_770, 1_800])
  })
})

describe('msIntoDayAtMinute', () => {
  /** Simulated minutes after the morning open that the clock shows at a millisecond of day 0. */
  const minutesAt = (ms: number, cfg: ClockConfig): number =>
    Math.floor(clockAt(cfg.epochMs + ms, cfg).jstSeconds / 60) - 9 * 60

  it('puts each simulated minute at the first millisecond the clock shows it, on days of any length', () => {
    for (const daySeconds of [DEFAULT_SIM_DAY_SECONDS, 600, 3_600]) {
      const cfg: ClockConfig = { epochMs: EPOCH, daySeconds }
      let before = -1
      for (let minute = 0; minute < 1_440; minute += 1) {
        const ms = msIntoDayAtMinute(minute, cfg)
        expect(ms).toBeGreaterThan(before)
        expect(minutesAt(ms, cfg)).toBe(minute)
        if (ms > 0) expect(minutesAt(ms - 1, cfg)).toBe(minute - 1)
        before = ms
      }
      expect(msIntoDayAtMinute(1_440, cfg)).toBe(daySeconds * 1_000)
    }
  })

  it('gives the phases their own speed: the lunch break begins eight minutes into a default day', () => {
    expect(msIntoDayAtMinute(0, config)).toBe(0)
    expect(msIntoDayAtMinute(150, config)).toBe(480_000)
    expect(msIntoDayAtMinute(8 * 60, config)).toBe(1_140_000)
  })

  it('refuses a minute outside the day', () => {
    for (const minute of [-1, 1_441, 1.5]) {
      expect(() => msIntoDayAtMinute(minute, config)).toThrow(RangeError)
    }
  })
})
