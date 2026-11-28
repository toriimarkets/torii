import { clockAt, nextChangeMs, type ClockConfig, type ClockState } from '@desk/params'

/** The timer functions the clock needs. Tests pass their own. */
export interface Timers {
  readonly now: () => number
  readonly setTimeout: (callback: () => void, delayMs: number) => unknown
  readonly clearTimeout: (handle: unknown) => void
}

const systemTimers: Timers = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => {
    clearTimeout(handle as NodeJS.Timeout)
  },
}

/** Timers cannot sleep longer than about 24 days, so a long wait is taken in steps. */
const LONGEST_SLEEP_MS = 3_600_000

export type ClockListener = (state: ClockState) => void

export interface SimClock {
  readonly config: ClockConfig
  /**
   * The state of the simulated day right now.
   * @throws {RangeError} before the epoch.
   */
  readonly state: () => ClockState
  /**
   * Calls `listener` at every change of phase, of the pre-close flag or of a session state.
   * @returns A function that stops the calls.
   */
  readonly subscribe: (listener: ClockListener) => () => void
}

/**
 * A running clock for the simulated day. It holds no state of its own: what it reports is
 * a pure function of the current time, so a restart changes nothing.
 */
export function createSimClock(config: ClockConfig, timers: Timers = systemTimers): SimClock {
  const listeners = new Set<ClockListener>()
  let handle: unknown
  let wakeAt = 0

  const schedule = (): void => {
    const now = timers.now()
    wakeAt = now < config.epochMs ? config.epochMs : nextChangeMs(now, config)
    handle = timers.setTimeout(wake, Math.min(wakeAt - now, LONGEST_SLEEP_MS))
  }

  const wake = (): void => {
    const now = timers.now()
    if (now >= wakeAt) {
      const state = clockAt(now, config)
      for (const listener of [...listeners]) listener(state)
    }
    if (listeners.size > 0) schedule()
  }

  return {
    config,
    state: () => clockAt(timers.now(), config),
    subscribe: (listener) => {
      listeners.add(listener)
      if (listeners.size === 1) schedule()
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) timers.clearTimeout(handle)
      }
    },
  }
}
