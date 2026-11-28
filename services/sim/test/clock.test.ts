import { describe, expect, it } from 'vitest'
import type { ClockConfig, ClockState } from '@desk/params'
import { createSimClock, type Timers } from '../src/index.ts'

const EPOCH = Date.UTC(2026, 10, 22)
const config: ClockConfig = { epochMs: EPOCH, daySeconds: 1_800 }

/** Timers driven by the test: time moves only when `advanceTo` is called. */
function manualTimers(startMs: number) {
  let now = startMs
  let pending: { at: number; callback: () => void } | null = null
  const timers: Timers = {
    now: () => now,
    setTimeout: (callback, delayMs) => {
      pending = { at: now + delayMs, callback }
      return pending
    },
    clearTimeout: () => {
      pending = null
    },
  }
  return {
    timers,
    hasPending: (): boolean => pending !== null,
    advanceTo: (targetMs: number): void => {
      for (let due = pending; due !== null && due.at <= targetMs; due = pending) {
        pending = null
        now = due.at
        due.callback()
      }
      now = targetMs
    },
  }
}

const summary = (state: ClockState): string =>
  [state.phase, state.stocks, state.indexFx, state.preClose ? 'pre-close' : ''].join(' ').trim()

describe('createSimClock', () => {
  it('reports the state at the current time', () => {
    const { timers, advanceTo } = manualTimers(EPOCH)
    const clock = createSimClock(config, timers)
    expect(clock.state()).toMatchObject({ day: 0, phase: 'morning' })
    advanceTo(EPOCH + 700_000)
    expect(clock.state()).toMatchObject({ day: 0, phase: 'afternoon', jstText: '13:07:30' })
  })

  it('tells a subscriber about every change of one day, in order', () => {
    const { timers, advanceTo } = manualTimers(EPOCH + 1)
    const seen: string[] = []
    createSimClock(config, timers).subscribe((state) => seen.push(summary(state)))
    advanceTo(EPOCH + 1_800_000)
    expect(seen).toEqual([
      'lunch reduced open',
      'afternoon open open',
      'afternoon open open pre-close',
      'afterClose paused open',
      'night closeOnly open',
      'lateNight closeOnly open',
      'lateNight closeOnly paused',
      'lateNight closeOnly open',
      'morning open open',
    ])
  })

  it('stops when the last subscriber leaves', () => {
    const { timers, advanceTo, hasPending } = manualTimers(EPOCH)
    const seen: string[] = []
    const clock = createSimClock(config, timers)
    const stop = clock.subscribe((state) => seen.push(state.phase))
    advanceTo(EPOCH + 480_000)
    stop()
    expect(hasPending()).toBe(false)
    advanceTo(EPOCH + 1_800_000)
    expect(seen).toEqual(['lunch'])
  })

  it('waits for the epoch, in steps if the wait is long', () => {
    const { timers, advanceTo } = manualTimers(EPOCH - 3 * 3_600_000)
    const seen: number[] = []
    const clock = createSimClock(config, timers)
    expect(() => clock.state()).toThrow(RangeError)
    clock.subscribe((state) => seen.push(state.day))
    advanceTo(EPOCH - 1)
    expect(seen).toEqual([])
    advanceTo(EPOCH)
    expect(seen).toEqual([0])
  })
})
