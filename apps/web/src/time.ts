import type { ConfigView } from './types.ts'

/**
 * The simulated day, worked out from a time and what the desk says of its clock.
 *
 * A simulated Tokyo trading day takes half an hour of real time, and its phases do not run
 * at one speed: the morning session is two and a half simulated hours in eight minutes,
 * the night seven in eight. So a time of the simulated day is found through the phase it
 * falls in.
 */
/** What the desk says of its clock: when day 0 began, how long a day takes, and its phases in order. */
export type Clock = Pick<ConfigView, 'epochMs' | 'daySeconds' | 'phases'>

export interface SimTime {
  readonly day: number
  /** The phase's id, as the open API names it. */
  readonly phase: string
  /** Simulated Tokyo time, as `HH:MM`. */
  readonly jst: string
  /** How far into the simulated day, from 0 to 1, in real time. */
  readonly share: number
}

export function simTime(config: Clock, timeMs: number): SimTime | null {
  const dayMs = config.daySeconds * 1_000
  const since = timeMs - config.epochMs
  if (since < 0 || dayMs <= 0) return null
  const day = Math.floor(since / dayMs)
  const into = since - day * dayMs
  let startMs = 0
  for (const phase of config.phases) {
    const lengthMs = phase.seconds * 1_000
    if (into < startMs + lengthMs || phase === config.phases.at(-1)) {
      // In whole numbers, so that an instant on a minute's first millisecond is named by that minute and not the one
      // before: late at night a simulated minute lasts a third of a real second.
      const intoPhase = Math.min(lengthMs, Math.max(0, Math.round(into - startMs)))
      const span = phase.jstEndMinute - phase.jstStartMinute
      const minute = (phase.jstStartMinute + Math.floor((intoPhase * span) / lengthMs)) % 1_440
      const two = (value: number): string => String(value).padStart(2, '0')
      return {
        day,
        phase: phase.id,
        jst: `${two(Math.floor(minute / 60))}:${two(minute % 60)}`,
        share: into / dayMs,
      }
    }
    startMs += lengthMs
  }
  return null
}

/** "day 3, 10:42" for a line of a table. A time before simulated day 0 is a dash. */
export function simText(config: Clock, timeMs: number): string {
  const at = simTime(config, timeMs)
  return at ? `day ${at.day}, ${at.jst}` : '—'
}

/** A time of the visitor's own clock, as `HH:MM:SS`. */
export function wallClock(timeMs: number): string {
  const date = new Date(timeMs)
  const two = (value: number): string => String(value).padStart(2, '0')
  return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`
}

/** How long from now until a time, in words: "in 4 min", "in 50 s", "now". */
export function until(timeMs: number, nowMs: number): string {
  const seconds = Math.round((timeMs - nowMs) / 1_000)
  if (seconds <= 0) return 'now'
  if (seconds < 90) return `in ${seconds} s`
  if (seconds < 5_400) return `in ${Math.round(seconds / 60)} min`
  return `in ${(seconds / 3_600).toFixed(1)} h`
}
