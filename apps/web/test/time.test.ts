import { describe, expect, it } from 'vitest'
import { chartTime, instantOf } from '../src/chart-time.ts'
import { simText, simTime, until, type Clock } from '../src/time.ts'

const EPOCH = 1_794_000_000_000
/** The phases as the open API gives them for a day of half an hour. */
const clock: Clock = {
  epochMs: EPOCH,
  daySeconds: 1_800,
  phases: [
    ['morning', 'Morning session', 540, 690, 480, 'open'],
    ['lunch', 'Lunch break', 690, 750, 120, 'reduced'],
    ['afternoon', 'Afternoon session', 750, 930, 480, 'open'],
    ['afterClose', 'After close', 930, 1_020, 60, 'paused'],
    ['night', 'Night', 1_020, 1_439, 480, 'closeOnly'],
    ['lateNight', 'Late night to pre-open', 1_439, 1_980, 180, 'closeOnly'],
  ].map(([id, label, jstStartMinute, jstEndMinute, seconds, stocks]) => ({
    id,
    label,
    jstStartMinute,
    jstEndMinute,
    seconds,
    stocks,
    indexFxPauseSeconds: id === 'lateNight' ? 30 : 0,
  })) as Clock['phases'],
}

describe('the simulated time of an instant', () => {
  it('is 09:00 of day 0 at the epoch', () => {
    expect(simTime(clock, EPOCH)).toEqual({ day: 0, phase: 'morning', jst: '09:00', share: 0 })
  })

  it('runs at the speed of the phase it falls in', () => {
    // Half of the morning session's eight minutes is half of its two and a half hours.
    expect(simTime(clock, EPOCH + 240_000)).toMatchObject({ phase: 'morning', jst: '10:15' })
    // The lunch break is an hour in two minutes.
    expect(simTime(clock, EPOCH + 540_000)).toMatchObject({ phase: 'lunch', jst: '12:00' })
    // The night begins when 19 of the 30 minutes are gone.
    expect(simTime(clock, EPOCH + 1_140_000)).toMatchObject({ phase: 'night', jst: '17:00' })
  })

  it('passes midnight late at night and is still of the same simulated day', () => {
    // One minute into the last phase: a third of the nine hours from 23:59.
    expect(simTime(clock, EPOCH + 1_680_000)).toMatchObject({
      day: 0,
      phase: 'lateNight',
      jst: '02:59',
    })
  })

  it('begins the next day when the day is over', () => {
    expect(simTime(clock, EPOCH + 1_800_000)).toMatchObject({
      day: 1,
      phase: 'morning',
      jst: '09:00',
    })
    expect(simText(clock, EPOCH + 3 * 1_800_000 + 240_000)).toBe('day 3, 10:15')
  })

  it('has no time before day 0', () => {
    expect(simTime(clock, EPOCH - 1)).toBeNull()
    expect(simText(clock, EPOCH - 1)).toBe('—')
  })
})

describe('how long until a time', () => {
  it('is said in the unit that fits', () => {
    expect(until(1_000, 1_000)).toBe('now')
    expect(until(1_000, 5_000)).toBe('now')
    expect(until(51_000, 1_000)).toBe('in 50 s')
    expect(until(241_000, 1_000)).toBe('in 4 min')
    expect(until(7_201_000, 1_000)).toBe('in 2.0 h')
  })
  it('names an instant on the first millisecond of a minute by that minute, late at night too', () => {
    // Late at night 541 simulated minutes take 180 seconds: a minute is a third of a real second. The simulator begins a
    // candle on the first whole millisecond of its minute, as here: 05:00 is 301 minutes after 23:59.
    const lateNight = 1_620_000
    for (const [minutes, jst] of [
      [301, '05:00'],
      [1, '00:00'],
      [541, '09:00'],
    ] as const) {
      const into = lateNight + Math.ceil((minutes * 180_000) / 541)
      expect(simTime(clock, EPOCH + into)?.jst).toBe(jst)
      // And through the chart's time and back.
      expect(simTime(clock, instantOf(chartTime(EPOCH + into)))?.jst).toBe(jst)
    }
    // Three candles of a minute late at night begin within one real second, and keep three times on the chart.
    const starts = [302, 303, 304].map(
      (minutes) => EPOCH + lateNight + Math.ceil((minutes * 180_000) / 541),
    )
    expect(new Set(starts.map(chartTime)).size).toBe(3)
  })
})
