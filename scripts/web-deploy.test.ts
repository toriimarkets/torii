import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { BLOCKED, onRequest } from '../apps/web/geo/_middleware.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const script = path.join(here, 'web-deploy.mjs')
const dist = path.resolve(here, '../apps/web/dist')

describe('the switch that keeps some countries off the site', () => {
  const site = new Response('the site')
  const from = (country?: unknown) =>
    onRequest({
      request: Object.assign(new Request('https://site.example/'), {
        cf: country === undefined ? undefined : { country },
      }),
      next: () => site,
    })

  it('answers a visitor from a listed country with a notice, and no page of the site', async () => {
    expect(BLOCKED).toEqual(['US'])
    const answer = await from('US')
    expect(answer.status).toBe(451)
    expect(answer.headers.get('cache-control')).toBe('no-store')
    const text = await answer.text()
    expect(text).toContain('This testnet simulation is not shown in your region.')
    expect(text).toContain('Not an offer of any financial product or service.')
    expect((await from('us')).status).toBe(451)
  })

  it('passes everybody else on, and a request whose country is not known', async () => {
    expect(await from('JP')).toBe(site)
    expect(await from('GB')).toBe(site)
    expect(await from()).toBe(site)
    expect(await from(840)).toBe(site)
  })
})

describe('pnpm web:deploy', () => {
  // The real command and the real build, with a tool in the static host's place that writes down
  // how it was run and what it found where it was run.
  const sandbox = mkdtempSync(path.join(tmpdir(), 'web-deploy-'))
  const tool = path.join(sandbox, 'host-tool')
  writeFileSync(
    tool,
    [
      '#!/usr/bin/env node',
      "const fs = require('node:fs')",
      "const path = require('node:path')",
      "const file = path.join(process.cwd(), 'functions/_middleware.js')",
      'const call = {',
      '  args: process.argv.slice(2),',
      '  env: Object.keys(process.env).sort(),',
      "  middleware: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null,",
      '}',
      // Next to the tool itself: it is told nothing of where the test keeps its things.
      "fs.appendFileSync(path.join(__dirname, 'calls.jsonl'), JSON.stringify(call) + '\\n')",
    ].join('\n'),
  )
  chmodSync(tool, 0o755)
  const settings = {
    WEB_PROJECT_NAME: 'desk-test',
    WEB_API_URL: 'https://api.example.test',
    GEO_BLOCK: 'false',
    // What must never reach the build or the host's tool.
    DEPLOYER_PRIVATE_KEY: `0x${'ab'.repeat(32)}`,
    OPERATOR_TOKEN: 'token-of-the-operator',
  }
  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync(process.execPath, [script, ...args], {
      env: {
        ...settings,
        ...env,
        PATH: process.env.PATH ?? '',
        // The real one: the build runs pnpm, which keeps itself under it.
        HOME: process.env.HOME ?? '',
        DESK_WEB_CLI: tool,
      },
      encoding: 'utf8',
    })
  const calls = (): { args: string[]; env: string[]; middleware: string | null }[] =>
    existsSync(path.join(sandbox, 'calls.jsonl'))
      ? readFileSync(path.join(sandbox, 'calls.jsonl'), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as ReturnType<typeof calls>[number])
      : []

  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true })
  })

  it('says what it would do with --dry-run, and does none of it', () => {
    const result = run(['--dry-run'])
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain(
      'VITE_API_URL=https://api.example.test pnpm --filter @desk/web build',
    )
    expect(result.stdout).toContain(`pages deploy ${dist} --project-name desk-test --branch main`)
    expect(result.stdout).toContain('GEO_BLOCK is off')
    expect(calls()).toEqual([])
  })

  it('builds the page for the open API it was told of, and uploads files only', () => {
    const result = run([])
    expect(result.status, result.stderr).toBe(0)
    // The built page may ask that API and nobody else: without a project of WalletConnect's, not its relay either.
    const page = readFileSync(path.join(dist, 'index.html'), 'utf8')
    expect(page).toContain('connect-src https://api.example.test wss://api.example.test;')
    expect(page).not.toContain('127.0.0.1')
    expect(page).not.toContain('walletconnect')
    expect(page).not.toContain('frame-src')
    expect(existsSync(path.join(dist, '_headers'))).toBe(true)
    // No source map while the repository is private: a map would publish the sources of the page.
    const assets = readdirSync(path.join(dist, 'assets'))
    expect(assets.filter((name) => name.endsWith('.map'))).toEqual([])
    for (const name of assets.filter((one) => one.endsWith('.js'))) {
      expect(readFileSync(path.join(dist, 'assets', name), 'utf8')).not.toContain(
        'sourceMappingURL',
      )
    }

    const [call] = calls()
    expect(call?.args).toEqual([
      'pages',
      'deploy',
      dist,
      '--project-name',
      'desk-test',
      '--branch',
      'main',
    ])
    expect(call?.middleware).toBeNull()
    // The host's tool is given its own sign-in and nothing of `.env`.
    expect(call?.env.filter((name) => name in settings)).toEqual([])
  }, 120_000)

  it('uploads the switch with the countries it was told of when GEO_BLOCK is true', () => {
    const before = calls().length
    const result = run([], { GEO_BLOCK: 'true', GEO_BLOCK_COUNTRIES: 'us, jp' })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('visitors from US, JP are shown a notice')
    const call = calls()[before]
    expect(call?.middleware).toContain('export const BLOCKED = ["US","JP"]')
    expect(call?.middleware).toContain('export function onRequest(context)')
  }, 120_000)

  it('offers WalletConnect with the project it was told of, and lets the page ask its relay and frame its verify service alone', () => {
    const project = '0123456789abcdef0123456789abcdef'
    const dry = run(['--dry-run'], { WALLETCONNECT_PROJECT_ID: project })
    expect(dry.status, dry.stderr).toBe(0)
    expect(dry.stdout).toContain('WalletConnect is offered')
    // The setting is named, and its value is not written out.
    expect(dry.stdout).toContain('VITE_WALLETCONNECT_PROJECT_ID=<WALLETCONNECT_PROJECT_ID>')
    expect(dry.stdout).not.toContain(project)

    const result = run([], { WALLETCONNECT_PROJECT_ID: project })
    expect(result.status, result.stderr).toBe(0)
    const page = readFileSync(path.join(dist, 'index.html'), 'utf8')
    expect(page).toContain(
      'connect-src https://api.example.test wss://api.example.test wss://relay.walletconnect.org;',
    )
    // One source of frames, WalletConnect's verify service, and no other.
    expect(page).toContain('frame-src https://verify.walletconnect.org;')
    expect(page.match(/frame-src [^;"]*/g)).toEqual(['frame-src https://verify.walletconnect.org'])
    // The project ships in the page.
    const scripts = readdirSync(path.join(dist, 'assets'))
      .filter((name) => name.endsWith('.js'))
      .map((name) => readFileSync(path.join(dist, 'assets', name), 'utf8'))
    expect(scripts.some((text) => text.includes(project))).toBe(true)
  }, 120_000)

  it('stops before anything is built when a setting is missing or wrong, and names it', () => {
    const before = calls().length
    const nameless = run([], { WEB_PROJECT_NAME: '' })
    expect(nameless.status).toBe(2)
    expect(nameless.stderr).toContain('WEB_PROJECT_NAME is not set in .env.')
    const countries = run([], { GEO_BLOCK: 'true', GEO_BLOCK_COUNTRIES: 'USA' })
    expect(countries.status).toBe(2)
    expect(countries.stderr).toContain('GEO_BLOCK_COUNTRIES is two-letter country codes')
    const plain = run([], { WEB_API_URL: 'http://api.example.test' })
    expect(plain.status).toBe(2)
    expect(plain.stderr).toContain('WEB_API_URL is not set to an https address')
    const project = run([], { WALLETCONNECT_PROJECT_ID: 'not-a-project' })
    expect(project.status).toBe(2)
    expect(project.stderr).toContain('WALLETCONNECT_PROJECT_ID is the 32 hexadecimal digits')
    expect(calls().length).toBe(before)
  })
})
