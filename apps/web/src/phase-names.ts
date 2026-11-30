/** The phases of the simulated day, as the open API names them, in a client's words. */
export const PHASE_NAMES: Readonly<Record<string, string>> = {
  morning: 'Morning session',
  lunch: 'Lunch break',
  afternoon: 'Afternoon session',
  afterClose: 'After close',
  night: 'Night',
  lateNight: 'Late night to pre-open',
}

/** A phase's name, or the open API's own word for one this page does not know. */
export function phaseName(phase: string): string {
  return PHASE_NAMES[phase] ?? phase
}
