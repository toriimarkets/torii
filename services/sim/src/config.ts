import { DEFAULT_SIM_DAY_SECONDS, type ClockConfig } from '@desk/params'

export interface SimConfig {
  readonly clock: ClockConfig
  /** Everything random in the simulator derives from this text. */
  readonly seed: string
}

const WITH_ZONE = /(?:Z|[+-]\d{2}:\d{2})$/

/**
 * Parses the instant at which simulated day 0 opens. The text must carry its time zone,
 * so the same setting means the same instant on every machine.
 */
export function parseEpoch(text: string): number {
  const epochMs = WITH_ZONE.test(text) ? Date.parse(text) : Number.NaN
  if (!Number.isSafeInteger(epochMs)) {
    throw new Error(
      `SIM_EPOCH must be an ISO time with a zone, for example 2026-11-22T00:00:00Z. Got "${text}".`,
    )
  }
  return epochMs
}

export function parseDaySeconds(text: string | undefined): number {
  if (text === undefined || text === '') return DEFAULT_SIM_DAY_SECONDS
  const seconds = Number(text)
  if (!Number.isSafeInteger(seconds) || seconds < 1) {
    throw new Error(`SIM_DAY_SECONDS must be a whole number of seconds, at least 1. Got "${text}".`)
  }
  return seconds
}

/** Reads the simulator's settings: `SIM_EPOCH`, `SIM_DAY_SECONDS` and `SIM_SEED`. */
export function readSimConfig(env: Record<string, string | undefined>): SimConfig {
  const epoch = env.SIM_EPOCH
  if (epoch === undefined || epoch === '') {
    throw new Error('SIM_EPOCH is not set. It is the instant at which simulated day 0 opens.')
  }
  const seed = env.SIM_SEED
  return {
    clock: { epochMs: parseEpoch(epoch), daySeconds: parseDaySeconds(env.SIM_DAY_SECONDS) },
    seed: seed === undefined || seed === '' ? 'desk' : seed,
  }
}
