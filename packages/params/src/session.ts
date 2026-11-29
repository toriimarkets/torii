/**
 * The simulated Tokyo trading day.
 *
 * One simulated day takes `daySeconds` of real time (1,800 s by default) and runs through
 * six phases. Time is compressed differently in each phase: the two sessions get most of
 * the real time, the long night very little. Every simulated day is a trading day; there
 * are no weekends or holidays.
 *
 * The functions here are pure: the same instant and the same config always give the same
 * answer, so every service, the web app and the tests agree on the phase.
 */

/** Real seconds a simulated day takes by default. The phase table below adds up to this. */
export const DEFAULT_SIM_DAY_SECONDS = 1_800

export type PhaseId = 'morning' | 'lunch' | 'afternoon' | 'afterClose' | 'night' | 'lateNight'

/**
 * What a client may do in single stocks.
 *
 *   open       opening and closing
 *   reduced    opening and closing, with smaller size and wider spreads
 *   paused     nothing
 *   closeOnly  closing only
 */
export type StockSession = 'open' | 'reduced' | 'paused' | 'closeOnly'

/** What a client may do in the index and the currency pair. */
export type IndexFxSession = 'open' | 'paused'

export interface PhaseSpec {
  readonly id: PhaseId
  readonly label: string
  /** Simulated Tokyo time at the start, in minutes after midnight. */
  readonly jstStartMinute: number
  /** Simulated Tokyo time at the end. More than 1,440 means the next calendar day. */
  readonly jstEndMinute: number
  /** Real seconds the phase takes when a simulated day takes 1,800 s. */
  readonly seconds: number
  readonly stocks: StockSession
}

export const SESSION_PHASES: readonly PhaseSpec[] = [
  {
    id: 'morning',
    label: 'Morning session',
    jstStartMinute: 9 * 60,
    jstEndMinute: 11 * 60 + 30,
    seconds: 480,
    stocks: 'open',
  },
  {
    id: 'lunch',
    label: 'Lunch break',
    jstStartMinute: 11 * 60 + 30,
    jstEndMinute: 12 * 60 + 30,
    seconds: 120,
    stocks: 'reduced',
  },
  {
    id: 'afternoon',
    label: 'Afternoon session',
    jstStartMinute: 12 * 60 + 30,
    jstEndMinute: 15 * 60 + 30,
    seconds: 480,
    stocks: 'open',
  },
  {
    id: 'afterClose',
    label: 'After close',
    jstStartMinute: 15 * 60 + 30,
    jstEndMinute: 17 * 60,
    seconds: 60,
    stocks: 'paused',
  },
  {
    id: 'night',
    label: 'Night',
    jstStartMinute: 17 * 60,
    jstEndMinute: 23 * 60 + 59,
    seconds: 480,
    stocks: 'closeOnly',
  },
  {
    id: 'lateNight',
    label: 'Late night to pre-open',
    jstStartMinute: 23 * 60 + 59,
    jstEndMinute: 24 * 60 + 9 * 60,
    seconds: 180,
    stocks: 'closeOnly',
  },
]

/**
 * The pre-close window: the last part of the afternoon session. It opens with the first
 * announcement of tomorrow's band, from which every position is checked against that band and
 * every side is counted against tomorrow's scenario. It is as long as it takes to bring a side
 * that then stands over its budget back inside before the close: the time its clients have to
 * add margin, and the time the reductions take after that. In real seconds of a default day.
 */
export const PRE_CLOSE_SECONDS = 300

/**
 * How long the clients of a side that stands over its budget have to add margin, or to reduce
 * by themselves, after the first announcement of the pre-close window. The reductions start
 * when it is over. In real seconds of a default day.
 */
export const BUDGET_CURE_SECONDS = 75

/**
 * The index and the currency pair pause once a day, inside the late-night phase.
 * In real seconds of a default day, counted from the start of that phase.
 */
export const INDEX_FX_PAUSE = { phase: 'lateNight', fromSecond: 120, seconds: 30 } as const

/**
 * The owner of a position who asked the desk to close it may close it without the desk, at the last statement's mark,
 * once a statement is attested this many simulated days after the request (`DeskForced.escapeClose`).
 */
export const HATCH_AFTER_DAYS = 2

export interface ClockConfig {
  /** Unix time in milliseconds at which simulated day 0 opens its morning session. */
  readonly epochMs: number
  /** Real seconds one simulated day takes. A whole number of at least 1. */
  readonly daySeconds: number
}

export interface ClockState {
  /** Simulated day number, starting at 0. A day starts when its morning session opens. */
  readonly day: number
  readonly phase: PhaseId
  readonly msIntoDay: number
  readonly msIntoPhase: number
  /** Real milliseconds the current phase takes. */
  readonly phaseMs: number
  /** Simulated Tokyo time in seconds after midnight. 86,400 or more means past midnight. */
  readonly jstSeconds: number
  /** Simulated Tokyo time as `HH:MM:SS`. */
  readonly jstText: string
  /** Whether the pre-close window is open. */
  readonly preClose: boolean
  readonly stocks: StockSession
  readonly indexFx: IndexFxSession
}

export interface PhaseWindow {
  readonly phase: PhaseId
  readonly label: string
  /** Unix milliseconds. The phase runs from `startMs` up to, but not including, `endMs`. */
  readonly startMs: number
  readonly endMs: number
  readonly jstStart: string
  readonly jstEnd: string
  readonly stocks: StockSession
}

export interface DaySchedule {
  readonly day: number
  readonly phases: readonly PhaseWindow[]
  /** When the pre-close window opens. It closes when the afternoon session ends. */
  readonly preCloseStartMs: number
  /** When the index and the currency pair pause and resume. */
  readonly indexFxPause: { readonly startMs: number; readonly endMs: number }
}

function validate(config: ClockConfig): number {
  if (!Number.isSafeInteger(config.epochMs)) {
    throw new RangeError('the epoch must be a whole number of milliseconds')
  }
  if (!Number.isSafeInteger(config.daySeconds) || config.daySeconds < 1) {
    throw new RangeError('a simulated day must take a whole number of seconds, at least 1')
  }
  return config.daySeconds * 1_000
}

/** Scales a length given in seconds of a default day to milliseconds of a day of `dayMs`. */
function scale(seconds: number, dayMs: number): number {
  return Math.floor((seconds * dayMs) / DEFAULT_SIM_DAY_SECONDS)
}

interface Offsets {
  readonly spec: PhaseSpec
  readonly start: number
  readonly end: number
}

/** Phase boundaries as millisecond offsets from the start of the day. The last one ends at `dayMs`. */
function phaseOffsets(dayMs: number): Offsets[] {
  let elapsedSeconds = 0
  return SESSION_PHASES.map((spec) => {
    const start = scale(elapsedSeconds, dayMs)
    elapsedSeconds += spec.seconds
    return { spec, start, end: scale(elapsedSeconds, dayMs) }
  })
}

function phaseOffsetsOf(id: PhaseId, dayMs: number): Offsets {
  const found = phaseOffsets(dayMs).find((offsets) => offsets.spec.id === id)
  if (!found) throw new Error(`unknown phase: ${id}`)
  return found
}

function preCloseStart(dayMs: number): number {
  return phaseOffsetsOf('afternoon', dayMs).end - scale(PRE_CLOSE_SECONDS, dayMs)
}

function pauseOffsets(dayMs: number): { start: number; end: number } {
  const phaseStart = phaseOffsetsOf(INDEX_FX_PAUSE.phase, dayMs).start
  return {
    start: phaseStart + scale(INDEX_FX_PAUSE.fromSecond, dayMs),
    end: phaseStart + scale(INDEX_FX_PAUSE.fromSecond + INDEX_FX_PAUSE.seconds, dayMs),
  }
}

function two(value: number): string {
  return value.toString().padStart(2, '0')
}

/** Formats seconds after midnight as `HH:MM:SS`, wrapping at 24 hours. */
export function formatJst(jstSeconds: number): string {
  const inDay = ((jstSeconds % 86_400) + 86_400) % 86_400
  return `${two(Math.floor(inDay / 3_600))}:${two(Math.floor((inDay % 3_600) / 60))}:${two(inDay % 60)}`
}

/**
 * The state of the simulated day at an instant.
 * @param nowMs Unix time in milliseconds.
 * @throws {RangeError} if the instant is before the epoch.
 */
export function clockAt(nowMs: number, config: ClockConfig): ClockState {
  const dayMs = validate(config)
  if (!Number.isSafeInteger(nowMs))
    throw new RangeError('time must be a whole number of milliseconds')
  if (nowMs < config.epochMs) throw new RangeError('the simulation has not started at that time')

  const sinceEpoch = nowMs - config.epochMs
  const day = Math.floor(sinceEpoch / dayMs)
  const msIntoDay = sinceEpoch % dayMs
  const current = phaseOffsets(dayMs).find((offsets) => msIntoDay < offsets.end)
  if (!current) throw new Error('the phase table does not cover the whole day')

  const { spec } = current
  const msIntoPhase = msIntoDay - current.start
  const phaseMs = current.end - current.start
  const jstSpanSeconds = (spec.jstEndMinute - spec.jstStartMinute) * 60
  const jstSeconds = spec.jstStartMinute * 60 + Math.floor((jstSpanSeconds * msIntoPhase) / phaseMs)
  const pause = pauseOffsets(dayMs)

  return {
    day,
    phase: spec.id,
    msIntoDay,
    msIntoPhase,
    phaseMs,
    jstSeconds,
    jstText: formatJst(jstSeconds),
    preClose: spec.id === 'afternoon' && msIntoDay >= preCloseStart(dayMs),
    stocks: spec.stocks,
    indexFx: msIntoDay >= pause.start && msIntoDay < pause.end ? 'paused' : 'open',
  }
}

/**
 * Where a moment of a simulated day lies in real time: the first millisecond after the day's start at which the
 * simulated clock shows `minutes` simulated minutes after the day's morning open at 09:00. A day has 1,440 of them, and
 * minute 1,440 is where the next day begins. The phases do not run at one speed, so equal simulated minutes are unequal
 * stretches of real time: a minute of the morning session is longer than one of the late night.
 * @throws {RangeError} for a minute that is not a whole number from 0 to 1,440.
 */
export function msIntoDayAtMinute(minutes: number, config: ClockConfig): number {
  const dayMs = validate(config)
  if (!Number.isSafeInteger(minutes) || minutes < 0 || minutes > 1_440) {
    throw new RangeError('a simulated day has 1,440 minutes')
  }
  const jstMinute = (SESSION_PHASES[0]?.jstStartMinute ?? 0) + minutes
  for (const offsets of phaseOffsets(dayMs)) {
    const { spec } = offsets
    if (jstMinute >= spec.jstEndMinute) continue
    const spanSeconds = (spec.jstEndMinute - spec.jstStartMinute) * 60
    const intoSeconds = (jstMinute - spec.jstStartMinute) * 60
    return offsets.start + Math.ceil((intoSeconds * (offsets.end - offsets.start)) / spanSeconds)
  }
  return dayMs
}

/** When simulated day `day` starts, in Unix milliseconds. */
export function dayStartMs(day: number, config: ClockConfig): number {
  const dayMs = validate(config)
  if (!Number.isSafeInteger(day) || day < 0) throw new RangeError('a day number is 0 or more')
  return config.epochMs + day * dayMs
}

/** Every phase of one simulated day in real time, with the two timed events inside it. */
export function daySchedule(day: number, config: ClockConfig): DaySchedule {
  const dayMs = validate(config)
  const start = dayStartMs(day, config)
  const pause = pauseOffsets(dayMs)
  return {
    day,
    phases: phaseOffsets(dayMs).map((offsets) => ({
      phase: offsets.spec.id,
      label: offsets.spec.label,
      startMs: start + offsets.start,
      endMs: start + offsets.end,
      jstStart: formatJst(offsets.spec.jstStartMinute * 60).slice(0, 5),
      jstEnd: formatJst(offsets.spec.jstEndMinute * 60).slice(0, 5),
      stocks: offsets.spec.stocks,
    })),
    preCloseStartMs: start + preCloseStart(dayMs),
    indexFxPause: { startMs: start + pause.start, endMs: start + pause.end },
  }
}

/**
 * The next instant after `nowMs` at which the phase, the pre-close flag or a session state
 * changes. A running clock sleeps until then.
 */
export function nextChangeMs(nowMs: number, config: ClockConfig): number {
  const { day } = clockAt(nowMs, config)
  const schedule = daySchedule(day, config)
  const candidates = [
    ...schedule.phases.map((window) => window.endMs),
    schedule.preCloseStartMs,
    schedule.indexFxPause.startMs,
    schedule.indexFxPause.endMs,
  ]
  return Math.min(...candidates.filter((candidate) => candidate > nowMs))
}
