import type { Clock } from './time.ts'

/** The simulated time at which stocks open, the start of each simulated day. */
export const STOCKS_OPEN_AT = '09:00'

/**
 * Whether stocks take no opening in a phase of the simulated day: from the close of the afternoon session until the
 * next morning's open. In the minute after the close nothing trades in them, and through the night they only close.
 */
export function stocksShut(phase: string): boolean {
  return phase === 'afterClose' || phase === 'night' || phase === 'lateNight'
}

/**
 * How many real minutes from `nowMs` until stocks open at the next morning session, rounded up: the next simulated
 * day begins with it. Null before simulated day 0.
 */
export function minutesToOpen(
  clock: Pick<Clock, 'epochMs' | 'daySeconds'>,
  nowMs: number,
): number | null {
  const dayMs = clock.daySeconds * 1_000
  const since = nowMs - clock.epochMs
  if (since < 0 || dayMs <= 0) return null
  const nextDayMs = clock.epochMs + (Math.floor(since / dayMs) + 1) * dayMs
  return Math.max(1, Math.ceil((nextDayMs - nowMs) / 60_000))
}
