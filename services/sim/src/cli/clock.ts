/**
 * Prints the timeline of a simulated day and the state right now.
 *
 *   pnpm sim:clock                      uses SIM_EPOCH and SIM_DAY_SECONDS
 *   pnpm sim:clock --epoch now          a dry run that starts day 0 this second
 *   pnpm sim:clock --day 3              the timeline of day 3
 *   pnpm sim:clock --follow             then prints each change as it happens
 */
import { parseArgs } from 'node:util'
import {
  clockAt,
  daySchedule,
  SESSION_PHASES,
  type ClockConfig,
  type ClockState,
} from '@desk/params'
import { createSimClock } from '../clock.ts'
import { parseDaySeconds, parseEpoch } from '../config.ts'

const { values } = parseArgs({
  options: {
    epoch: { type: 'string' },
    'day-seconds': { type: 'string' },
    day: { type: 'string' },
    follow: { type: 'boolean', default: false },
  },
})

const utc = (ms: number): string => new Date(ms).toISOString().slice(11, 19)

function describe(state: ClockState): string {
  const label = SESSION_PHASES.find((phase) => phase.id === state.phase)?.label ?? state.phase
  const parts = [
    `day ${state.day}`,
    label,
    `${state.jstText} JST`,
    `stocks ${state.stocks}`,
    `index and FX ${state.indexFx}`,
  ]
  if (state.preClose) parts.push('pre-close window open')
  return parts.join(' | ')
}

function printSchedule(day: number, config: ClockConfig): void {
  const schedule = daySchedule(day, config)
  console.log(`Simulated day ${day}. One day takes ${config.daySeconds} s of real time.`)
  console.log(`Day 0 opens at ${new Date(config.epochMs).toISOString()}.`)
  console.log('')
  console.log('  real time (UTC)        simulated JST    phase                     stocks')
  for (const window of schedule.phases) {
    const real = `${utc(window.startMs)} to ${utc(window.endMs)}`
    const jst = `${window.jstStart} to ${window.jstEnd}`
    console.log(
      `  ${real.padEnd(21)}  ${jst.padEnd(15)}  ${window.label.padEnd(24)}  ${window.stocks}`,
    )
  }
  console.log('')
  console.log(`  pre-close window opens  ${utc(schedule.preCloseStartMs)}`)
  const pause = schedule.indexFxPause
  console.log(`  index and FX pause      ${utc(pause.startMs)} to ${utc(pause.endMs)}`)
}

function main(): void {
  const epochText = values.epoch ?? process.env.SIM_EPOCH
  if (epochText === undefined || epochText === '') {
    throw new Error('Set SIM_EPOCH, or pass --epoch <ISO time> or --epoch now.')
  }
  const config: ClockConfig = {
    epochMs: epochText === 'now' ? Math.floor(Date.now() / 1_000) * 1_000 : parseEpoch(epochText),
    daySeconds: parseDaySeconds(values['day-seconds'] ?? process.env.SIM_DAY_SECONDS),
  }

  const now = Date.now()
  const started = now >= config.epochMs
  const day =
    values.day === undefined ? (started ? clockAt(now, config).day : 0) : Number(values.day)
  printSchedule(day, config)
  console.log('')
  console.log(
    started ? `now: ${describe(clockAt(now, config))}` : 'now: the simulation has not started',
  )

  if (values.follow) {
    createSimClock(config).subscribe((state) => {
      console.log(`${utc(Date.now())}  ${describe(state)}`)
    })
  }
}

try {
  main()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
