#!/usr/bin/env node
// @ts-check
/**
 * Builds the web app and uploads it to the static host:
 *
 *   pnpm web:deploy --dry-run     says what it would do
 *   pnpm web:deploy
 *
 * It reads five settings of `.env`, which `scripts/with-env.mjs` hands it:
 *
 *   WEB_PROJECT_NAME          the project on the static host
 *   WEB_API_URL               where the open API is, for the built page and its content policy.
 *                             Without it: https://<HOST_APP_PREFIX>-engine.fly.dev
 *   WALLETCONNECT_PROJECT_ID  the project of WalletConnect's that a wallet on another device or in
 *                             another app connects through. It ships in the page. Without it the page
 *                             offers no WalletConnect, and its content policy names no relay
 *   GEO_BLOCK                 true uploads the function that keeps the listed countries off the site
 *   GEO_BLOCK_COUNTRIES       two-letter codes, with commas. Without it: US
 *
 * The host's tool finds a `functions` directory where it is run. So the upload runs in a
 * directory made for it, which holds that function when GEO_BLOCK is true and nothing when it
 * is not. The host's tool is given its own sign-in and nothing of `.env`.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dryRun = process.argv.includes('--dry-run')
const cli = process.env.DESK_WEB_CLI ?? 'wrangler'

/** @param {string} message @returns {never} */
function stop(message) {
  console.error(`web-deploy: ${message}`)
  process.exit(2)
}

const project = process.env.WEB_PROJECT_NAME
if (project === undefined || project === '') stop('WEB_PROJECT_NAME is not set in .env.')
if (!/^[a-z0-9][a-z0-9-]{0,56}[a-z0-9]$/.test(project)) {
  stop('WEB_PROJECT_NAME is lower-case letters, digits and hyphens.')
}
/** A setting of `.env`, where an empty line counts as not set. @param {string} name */
const setting = (name) => {
  const value = process.env[name]
  return value === undefined || value === '' ? undefined : value
}
const prefix = setting('HOST_APP_PREFIX')
const apiUrl = setting('WEB_API_URL') ?? (prefix ? `https://${prefix}-engine.fly.dev` : '')
if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/.test(apiUrl)) {
  stop(
    'WEB_API_URL is not set to an https address, and there is no HOST_APP_PREFIX to make one from.',
  )
}
const walletConnect = setting('WALLETCONNECT_PROJECT_ID')
if (walletConnect !== undefined && !/^[0-9a-f]{32}$/.test(walletConnect)) {
  stop('WALLETCONNECT_PROJECT_ID is the 32 hexadecimal digits of a project of WalletConnect’s.')
}
const geoBlock = process.env.GEO_BLOCK === 'true'
const countries = (setting('GEO_BLOCK_COUNTRIES') ?? 'US')
  .split(',')
  .map((one) => one.trim().toUpperCase())
  .filter((one) => one !== '')
if (geoBlock && (countries.length === 0 || countries.some((one) => !/^[A-Z]{2}$/.test(one)))) {
  stop('GEO_BLOCK_COUNTRIES is two-letter country codes with commas between them, such as US,JP.')
}

console.log(`The site is built for the open API at ${apiUrl}.`)
console.log(
  walletConnect
    ? 'WalletConnect is offered, with the project in WALLETCONNECT_PROJECT_ID.'
    : 'WALLETCONNECT_PROJECT_ID is not set: the page offers no WalletConnect.',
)
console.log(
  geoBlock
    ? `GEO_BLOCK is on: visitors from ${countries.join(', ')} are shown a notice in place of the site. Every request to the site is then counted by the host.`
    : 'GEO_BLOCK is off: the site is files, and nobody is kept from it.',
)
const dist = path.join(root, 'apps/web/dist')
const upload = [cli, 'pages', 'deploy', dist, '--project-name', project, '--branch', 'main']
if (dryRun) {
  console.log('\n--dry-run. It would run:')
  console.log(
    `  VITE_API_URL=${apiUrl}${walletConnect ? ' VITE_WALLETCONNECT_PROJECT_ID=<WALLETCONNECT_PROJECT_ID>' : ''} pnpm --filter @desk/web build`,
  )
  console.log(`  ${upload.join(' ')}`)
  process.exit(0)
}

// The build is given where the API is and WalletConnect's project, and nothing else of `.env`.
const build = spawnSync('pnpm', ['--filter', '@desk/web', 'build'], {
  cwd: root,
  stdio: 'inherit',
  env: {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    VITE_API_URL: apiUrl,
    ...(walletConnect ? { VITE_WALLETCONNECT_PROJECT_ID: walletConnect } : {}),
  },
})
if (build.status !== 0) stop('the build failed. Nothing was uploaded.')
if (!existsSync(path.join(dist, 'index.html'))) stop('the build left no index.html.')

const work = mkdtempSync(path.join(tmpdir(), 'desk-web-'))
try {
  if (geoBlock) {
    const source = readFileSync(path.join(root, 'apps/web/geo/_middleware.js'), 'utf8')
    const line = "export const BLOCKED = ['US']"
    if (!source.includes(line))
      stop('apps/web/geo/_middleware.js no longer has the line this script rewrites.')
    mkdirSync(path.join(work, 'functions'))
    writeFileSync(
      path.join(work, 'functions/_middleware.js'),
      source.replace(line, `export const BLOCKED = ${JSON.stringify(countries)}`),
    )
  }
  const [command, ...args] = upload
  const sent = spawnSync(command ?? cli, args, {
    cwd: work,
    stdio: 'inherit',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
  })
  if (sent.error) stop(`could not run ${cli}: ${sent.error.message}`)
  process.exitCode = sent.status ?? 1
} finally {
  rmSync(work, { recursive: true, force: true })
}
