import { spawnSync } from 'node:child_process'
import {
  appName,
  checkPrefix,
  hostPlan,
  hostSettings,
  HostSettingsError,
  secretLines,
} from '../process/host.ts'
import { checkApi } from '../process/host-check.ts'
import { PROCESSES, type ProcessName } from '../process/settings.ts'
import { deployment, flag, need } from './setup.ts'

/**
 * `pnpm host`: what the operator does for the desk on its host, from the machine that holds `.env`.
 *
 *   pnpm host names                          the names of the five applications
 *   pnpm host plan [--org <organisation>]    every command that brings the desk up. Runs none
 *   pnpm host secrets --dry-run              which settings each application would be told
 *   pnpm host secrets [--only engine,kernel] tells each application its settings
 *   pnpm host check                          asks the desk at DESK_API_URL what can be asked from outside
 *
 * `secrets` is the one step that must not be done by hand: it reads the values from `.env`
 * and hands them to the host's own tool on its standard input. No value is on a command
 * line, in this command's output or in the environment of the host's tool. Whatever that
 * tool prints is shown only after every value has been struck from it.
 *
 * Everything else on the host is the host's own tool, used as `docs/OPERATIONS.md` says.
 */
const [command, ...args] = process.argv.slice(2)
/** The host's tool. A test names another one. */
const cli = process.env.DESK_HOST_CLI ?? 'fly'

function fail(problems: readonly string[]): never {
  for (const problem of problems) console.error(problem)
  process.exit(2)
}

function selected(): ProcessName[] {
  const only = flag(args, '--only')
  if (only === undefined) return [...PROCESSES]
  const names = only.split(',').map((one) => one.trim())
  const unknown = names.filter((one) => !(PROCESSES as readonly string[]).includes(one))
  if (unknown.length > 0) {
    fail([`--only takes ${PROCESSES.join(', ')}: there is no service "${unknown[0] ?? ''}"`])
  }
  return PROCESSES.filter((service) => names.includes(service))
}

if (command === 'names') {
  let prefix: string
  try {
    prefix = checkPrefix(need('HOST_APP_PREFIX'))
  } catch (error) {
    fail(error instanceof HostSettingsError ? error.problems : [String(error)])
  }
  for (const service of PROCESSES) console.log(`${service.padEnd(10)} ${appName(prefix, service)}`)
} else if (command === 'plan') {
  let prefix: string
  try {
    prefix = checkPrefix(need('HOST_APP_PREFIX'))
  } catch (error) {
    fail(error instanceof HostSettingsError ? error.problems : [String(error)])
  }
  // The image is named after the commit it is built from.
  const commit = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' })
  const label = flag(args, '--label') ?? (commit.status === 0 ? commit.stdout.trim() : 'manual')
  console.log(hostPlan(prefix, flag(args, '--org') ?? 'personal', label))
} else if (command === 'secrets') {
  const dryRun = args.includes('--dry-run')
  let told: ReturnType<typeof hostSettings>
  try {
    told = hostSettings(process.env, deployment())
  } catch (error) {
    if (!(error instanceof HostSettingsError)) throw error
    console.error('Nothing was sent. In .env:')
    fail(error.problems.map((problem) => `  ${problem}`))
  }
  const prefix = need('HOST_APP_PREFIX')
  // Every value this command handles: none of them may appear in what it prints.
  const values = [...new Set(PROCESSES.flatMap((service) => Object.values(told[service])))].filter(
    (value) => value.length >= 8,
  )
  const struck = (text: string): string =>
    values.reduce((rest, value) => rest.split(value).join('[a value]'), text)

  let failed = false
  for (const service of selected()) {
    const app = appName(prefix, service)
    const names = Object.keys(told[service])
    console.log(`${app}: ${names.join(', ')}`)
    if (dryRun) continue
    let lines: string
    try {
      lines = secretLines(told[service])
    } catch (error) {
      if (!(error instanceof HostSettingsError)) throw error
      console.error('  Nothing was sent to it. In .env:')
      fail(error.problems.map((problem) => `    ${problem}`))
    }
    const result = spawnSync(cli, ['secrets', 'import', '--app', app, '--stage'], {
      input: lines,
      // The host's tool finds its own sign-in under HOME. It is given nothing of `.env`.
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
      encoding: 'utf8',
    })
    if (result.error) {
      console.error(`  could not run ${cli}: ${result.error.message}`)
      process.exit(1)
    }
    const said = struck(`${result.stdout}${result.stderr}`).trim()
    if (said !== '') console.log(said.replace(/^/gm, '  '))
    if (result.status !== 0) {
      console.error(`  ${cli} ended with code ${String(result.status)}: ${app} was not told.`)
      failed = true
    }
  }
  if (dryRun) {
    console.log('\nNothing was sent: --dry-run only names what each application would be told.')
  } else if (failed) {
    process.exit(1)
  } else {
    console.log(
      '\nThe settings are staged. An application takes them in at its next deployment, or at once with:',
    )
    for (const service of selected()) {
      console.log(`  ${cli} secrets deploy --app ${appName(prefix, service)}`)
    }
  }
} else if (command === 'check') {
  const checks = await checkApi(need('DESK_API_URL'))
  for (const check of checks) {
    console.log(`${check.ok ? 'ok  ' : 'NOT '} ${check.what}: ${check.detail}`)
  }
  process.exit(checks.every((check) => check.ok) ? 0 : 1)
} else {
  console.error(
    'usage: pnpm host names | pnpm host plan [--org <organisation>] | pnpm host secrets [--dry-run] [--only <services>] | pnpm host check',
  )
  process.exit(2)
}
