import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeRecord } from '@desk/runtime'
import { readDeployment, type Deployment } from '@desk/sdk'
import { credentialHash, tokenHash } from '@desk/wire'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { afterAll, describe, expect, it } from 'vitest'
import {
  API_PORT,
  appName,
  checkPrefix,
  HOST_REGION,
  HOST_VOLUME,
  hostPlan,
  hostSettings,
  HostSettingsError,
  INSIDE_PORT,
  insideUrl,
  NEVER_ON_A_HOST,
  secretLines,
  START_ORDER,
  WITH_VOLUME,
} from '../src/process/host.ts'
import { PROCESSES } from '../src/process/settings.ts'
import { startSimulator } from '../src/process/simulator.ts'

// What a host is told comes from the operator's `.env`. These tests hold three lines: a
// service is told its own secrets and nobody else's, what stays on the operator's machine
// stays there, and nothing this code says about a setting is ever its value.

const key = {
  relayer: generatePrivateKey(),
  riskSigner: generatePrivateKey(),
  deskSigner: generatePrivateKey(),
  attestor: generatePrivateKey(),
  admin: generatePrivateKey(),
  guardian: generatePrivateKey(),
  deployer: generatePrivateKey(),
}
const addressOf = (name: keyof typeof key): `0x${string}` => privateKeyToAccount(key[name]).address

/** The record of a deployment whose operators are the keys above. */
const deployment: Deployment = {
  ...readDeployment(84_532),
  operators: {
    deployer: addressOf('deployer'),
    admin: addressOf('admin'),
    riskSigner: addressOf('riskSigner'),
    deskSigner: addressOf('deskSigner'),
    attestor: addressOf('attestor'),
    guardian: addressOf('guardian'),
    faucetOperator: addressOf('relayer'),
  },
}

/** A whole `.env`, as `pnpm keys:generate` and the operator leave it. */
const env: Record<string, string> = {
  HOST_APP_PREFIX: 'desk-test',
  BASE_SEPOLIA_RPC_URL: 'https://node.example/v2/a-key-of-the-node',
  DESK_LOG_RANGE: '200',
  SIM_SEED: 'a-seed-nobody-else-has',
  RELAYER_PRIVATE_KEY: key.relayer,
  RISK_SIGNER_PRIVATE_KEY: key.riskSigner,
  DESK_SIGNER_PRIVATE_KEY: key.deskSigner,
  ATTESTOR_PRIVATE_KEY: key.attestor,
  ADMIN_PRIVATE_KEY: key.admin,
  GUARDIAN_PRIVATE_KEY: key.guardian,
  DEPLOYER_PRIVATE_KEY: key.deployer,
  ENGINE_TOKEN: 'token-of-the-engine',
  KERNEL_TOKEN: 'token-of-the-kernel',
  RECON_TOKEN: 'token-of-reconciliation',
  OPERATOR_TOKEN: 'token-of-the-operator',
  EXPLORER_API_KEY: 'key-of-the-explorer',
  ALERT_WEBHOOK_URL: 'https://chat.example/hooks/a-secret-address',
  BOT_1_ADDRESS: '0x00000000000000000000000000000000000000b1',
  BOT_1_PRIVATE_KEY: generatePrivateKey(),
  BOT_2_ADDRESS: '0x00000000000000000000000000000000000000b2',
  BOT_2_PRIVATE_KEY: generatePrivateKey(),
}

const without = (...names: string[]): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !names.includes(name)))

/** The secrets of the `.env` above: what must appear in no message. */
const SECRETS = Object.entries(env)
  .filter(([name]) => /KEY|TOKEN|RPC_URL|WEBHOOK|SEED/.test(name))
  .map(([, value]) => value)

function refusal(from: Record<string, string>, record: Deployment = deployment): HostSettingsError {
  try {
    hostSettings(from, record)
  } catch (error) {
    if (error instanceof HostSettingsError) return error
    throw error
  }
  throw new Error('the settings were accepted')
}

describe('what a host is told', () => {
  const told = hostSettings(env, deployment)

  it('names each application by the prefix, and reaches it on the private network', () => {
    expect(PROCESSES.map((service) => appName('desk-test', service))).toEqual([
      'desk-test-sim',
      'desk-test-relayer',
      'desk-test-kernel',
      'desk-test-engine',
      'desk-test-recon',
    ])
    expect(insideUrl('desk-test', 'kernel')).toBe('http://desk-test-kernel.internal:8081')
    expect(told.engine.KERNEL_URL).toBe('http://desk-test-kernel.internal:8081')
    expect(told.recon.DESK_API_URL).toBe('http://desk-test-engine.internal:8080')
  })

  it('tells each service these settings and no others', () => {
    const names = Object.fromEntries(
      PROCESSES.map((service) => [service, Object.keys(told[service]).sort()]),
    )
    expect(names).toEqual({
      simulator: ['SIM_SEED', 'TOKEN_HASHES'],
      relayer: ['DESK_LOG_RANGE', 'DESK_RPC_URL', 'RELAYER_PRIVATE_KEY', 'TOKEN_HASHES'],
      // The kernel is told who the desk's own bots are: only they open positions in the stock set aside for
      // the limit lock, and the kernel is who holds that rule.
      kernel: [
        'BOT_1_ADDRESS',
        'BOT_2_ADDRESS',
        'DESK_LOG_RANGE',
        'DESK_RPC_URL',
        'ENGINE_URL',
        'KERNEL_TOKEN',
        'RISK_SIGNER_PRIVATE_KEY',
        'SIMULATOR_URL',
        'TOKEN_HASHES',
      ],
      engine: [
        'ALERT_WEBHOOK_URL',
        'BOT_1_ADDRESS',
        'BOT_2_ADDRESS',
        'DESK_LOG_RANGE',
        'DESK_RPC_URL',
        'DESK_SIGNER_PRIVATE_KEY',
        'ENGINE_TOKEN',
        'KERNEL_URL',
        'RECON_URL',
        'RELAYER_ADDRESS',
        'RELAYER_URL',
        'SIMULATOR_URL',
        'TOKEN_HASHES',
      ],
      recon: [
        'ALERT_WEBHOOK_URL',
        'ATTESTOR_PRIVATE_KEY',
        'DESK_API_URL',
        'DESK_LOG_RANGE',
        'DESK_RPC_URL',
        'ENGINE_URL',
        'KERNEL_URL',
        'RECON_TOKEN',
        'RELAYER_ADDRESS',
        'SIMULATOR_URL',
        'TOKEN_HASHES',
      ],
    })
  })

  it('gives a service its own key and its own token, and no other', () => {
    const owns: Record<string, string[]> = {
      simulator: [],
      relayer: [key.relayer],
      kernel: [key.riskSigner, env.KERNEL_TOKEN ?? ''],
      engine: [key.deskSigner, env.ENGINE_TOKEN ?? ''],
      recon: [key.attestor, env.RECON_TOKEN ?? ''],
    }
    const everyKeyAndToken = Object.values(owns).flat()
    for (const service of PROCESSES) {
      const values = Object.values(told[service])
      for (const secret of everyKeyAndToken) {
        expect(values.includes(secret), service).toBe(owns[service]?.includes(secret))
      }
    }
  })

  it("sends no host what stays on the operator's machine", () => {
    const everything = PROCESSES.flatMap((service) => Object.values(told[service])).join('\n')
    for (const name of NEVER_ON_A_HOST) {
      expect(everything.includes(env[name] ?? 'unset'), name).toBe(false)
    }
    for (const bot of [env.BOT_1_PRIVATE_KEY, env.BOT_2_PRIVATE_KEY]) {
      expect(everything.includes(bot ?? 'unset')).toBe(false)
    }
    // Of the operator the simulator learns the hash of what the operator presents to it, so that it knows
    // the operator. That is neither the token nor its hash, and no other service is told the same value.
    const operator = env.OPERATOR_TOKEN ?? ''
    expect(told.simulator.TOKEN_HASHES).toContain(
      `operator:${credentialHash(operator, 'simulator')}`,
    )
    expect(everything.includes(tokenHash(operator))).toBe(false)
    const lists = PROCESSES.map((service) => told[service].TOKEN_HASHES)
    expect(new Set(lists).size).toBe(PROCESSES.length)
  })

  it("tells the engine the relayer's address from the deployment record", () => {
    expect(told.engine.RELAYER_ADDRESS).toBe(addressOf('relayer'))
  })

  it("tells reconciliation the relayer's address too: a fill on its way counts only in a transaction from it", () => {
    expect(told.recon.RELAYER_ADDRESS).toBe(addressOf('relayer'))
  })
})

describe('what is refused before anything reaches a host', () => {
  it('refuses a stretch of blocks that is no whole number, and tells none when .env names none', () => {
    for (const range of ['0', '-5', '100.5', '1e3', 'many']) {
      expect(refusal({ ...env, DESK_LOG_RANGE: range }).problems).toEqual([
        'DESK_LOG_RANGE is not a whole number of blocks',
      ])
    }
    const told = hostSettings(without('DESK_LOG_RANGE'), deployment)
    for (const service of PROCESSES) expect(told[service].DESK_LOG_RANGE).toBeUndefined()
    expect(hostSettings(env, deployment).kernel.DESK_LOG_RANGE).toBe('200')
  })

  it('tells the node of the events only when .env names one, and refuses one that is not https, without repeating it', () => {
    const told = hostSettings(env, deployment)
    for (const service of PROCESSES) expect(told[service].DESK_EVENTS_RPC_URL).toBeUndefined()
    const events = 'https://events.example/v2/a-key-of-the-events'
    const named = hostSettings({ ...env, DESK_EVENTS_RPC_URL: events }, deployment)
    for (const service of ['relayer', 'kernel', 'engine', 'recon'] as const) {
      expect(named[service].DESK_EVENTS_RPC_URL).toBe(events)
    }
    expect(named.simulator.DESK_EVENTS_RPC_URL).toBeUndefined()
    const error = refusal({ ...env, DESK_EVENTS_RPC_URL: 'http://events.example/a-key' })
    expect(error.problems).toEqual(['DESK_EVENTS_RPC_URL does not begin with https://'])
    expect(error.message.includes('a-key')).toBe(false)
  })

  it("refuses an alert's address that no alert could be sent to, by name and without repeating it", () => {
    const bot = 'https://api.telegram.org/bot123456789:AAFake-Token_x/sendMessage'
    const error = refusal({ ...env, ALERT_WEBHOOK_URL: bot })
    expect(error.problems).toEqual([
      "ALERT_WEBHOOK_URL cannot be used: the alert's address names no chat: its query must carry chat_id",
    ])
    expect(error.message.includes('AAFake')).toBe(false)
    expect(refusal({ ...env, ALERT_WEBHOOK_URL: 'zq7kx9' }).problems).toEqual([
      "ALERT_WEBHOOK_URL cannot be used: the alert's address is not a web address",
    ])
  })

  it('names everything that is missing at once, and the value of nothing', () => {
    const error = refusal(without('KERNEL_TOKEN', 'ATTESTOR_PRIVATE_KEY', 'ALERT_WEBHOOK_URL'))
    expect(error.problems).toEqual([
      'ATTESTOR_PRIVATE_KEY is not set',
      'KERNEL_TOKEN is not set',
      'ALERT_WEBHOOK_URL is not set',
    ])
    for (const secret of SECRETS) expect(error.message.includes(secret)).toBe(false)
  })

  it('refuses a key that is not the one the contracts know, and says only its name', () => {
    const other = generatePrivateKey()
    const error = refusal({ ...env, RISK_SIGNER_PRIVATE_KEY: other })
    expect(error.problems).toEqual([
      `RISK_SIGNER_PRIVATE_KEY is not the key of ${addressOf('riskSigner')}, which the deployment record names as riskSigner`,
    ])
    expect(error.message.includes(other)).toBe(false)
  })

  it('refuses what is not a key at all, without repeating it', () => {
    const error = refusal({ ...env, RELAYER_PRIVATE_KEY: 'not-a-key-but-still-private' })
    expect(error.problems).toEqual(['RELAYER_PRIVATE_KEY is not a key'])
    expect(error.message.includes('still-private')).toBe(false)
  })

  it('refuses the seed of the example file, and one that could be guessed', () => {
    expect(refusal({ ...env, SIM_SEED: 'desk' }).problems[0]).toMatch(/^SIM_SEED is the seed of/)
    expect(refusal({ ...env, SIM_SEED: 'short seed' }).problems[0]).toMatch(/^SIM_SEED is shorter/)
  })

  it('the simulator itself does not start on the public testnet with such a seed', async () => {
    // Whatever handed the settings over: the process looks at its own seed before it shows a market.
    const dir = mkdtempSync(path.join(tmpdir(), 'desk-seed-'))
    try {
      const onTestnet = {
        DESK_DEPLOYMENT: fileURLToPath(
          new URL('../../../contracts/deployments/84532.json', import.meta.url),
        ),
        DESK_DATA_DIR: dir,
      }
      await expect(startSimulator({ ...onTestnet, SIM_SEED: 'desk' })).rejects.toThrow(
        'The simulator does not start on the public testnet. SIM_SEED is the seed of the example file',
      )
      const guessed = startSimulator({ ...onTestnet, SIM_SEED: 'short seed' })
      await expect(guessed).rejects.toThrow('SIM_SEED is shorter than 16 characters')
      await expect(guessed).rejects.not.toThrow('short seed')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses a node that is not reached over TLS, without repeating its address', () => {
    const error = refusal({ ...env, BASE_SEPOLIA_RPC_URL: 'http://node.example/a-key' })
    expect(error.problems).toEqual(['BASE_SEPOLIA_RPC_URL does not begin with https://'])
    expect(error.message.includes('node.example')).toBe(false)
  })

  it('refuses a prefix a host would not take as a name', () => {
    for (const bad of ['', 'ab', 'Desk', '9desk', 'desk_', 'desk-', 'a'.repeat(40)]) {
      expect(() => checkPrefix(bad), bad).toThrow(HostSettingsError)
    }
    expect(checkPrefix('jp-desk-01')).toBe('jp-desk-01')
  })
})

describe("the lines a host's tool reads", () => {
  it('are NAME=value, one a line', () => {
    expect(secretLines({ A: '1', B: 'https://x.example/?a=b&c=d' })).toBe(
      'A=1\nB=https://x.example/?a=b&c=d\n',
    )
  })

  it("take the address of a chat service's bot as it is written: a token with a colon in its path, a chat in its query", () => {
    const bot =
      'https://api.telegram.org/bot123456789:AAFake-Token_x/sendMessage?chat_id=-1001234567890'
    expect(secretLines({ ALERT_WEBHOOK_URL: bot })).toBe(`ALERT_WEBHOOK_URL=${bot}\n`)
  })

  it('refuses a value the tool might read as something else, by name and without repeating it', () => {
    const bad = [
      'zq7\nkx9',
      'zq7 kx9',
      '"zq7kx9"',
      "zq7'kx9",
      'zq7#kx9',
      'zq7$kx9',
      'zq7\\kx9',
      '`zq7kx9`',
      '',
    ]
    for (const value of bad) {
      let message = ''
      try {
        secretLines({ ALERT_WEBHOOK_URL: value, OTHER: 'fine' })
      } catch (error) {
        message = (error as Error).message
      }
      expect(message, value).toMatch(/^ALERT_WEBHOOK_URL is empty or has a space/)
      expect(message.includes('zq7'), value).toBe(false)
    }
  })

  it('takes every value that the settings of a host are made of', () => {
    const told = hostSettings(env, deployment)
    for (const service of PROCESSES) {
      expect(() => secretLines(told[service]), service).not.toThrow()
    }
  })
})

describe('the plan of a first deployment', () => {
  const plan = hostPlan('desk-test', 'personal', 'abc1234')
  const lines = plan.split('\n')
  const starting = (text: string): string[] => lines.filter((line) => line.startsWith(text))

  it('creates five applications, and a volume for each of them', () => {
    expect(starting('fly apps create ')).toEqual(
      PROCESSES.map((service) => `fly apps create ${appName('desk-test', service)} --org personal`),
    )
    expect(starting('fly volumes create ')).toEqual(
      WITH_VOLUME.map(
        (service) =>
          `fly volumes create ${HOST_VOLUME} --app ${appName('desk-test', service)} --region ${HOST_REGION} --size 1 --yes`,
      ),
    )
    expect([...WITH_VOLUME].sort()).toEqual([...PROCESSES].sort())
  })

  it('builds one image and starts every application from it, the market first and the kernel last', () => {
    const image = 'registry.fly.io/desk-test-engine:abc1234'
    expect(starting('fly deploy ').slice(0, 1)).toEqual([
      'fly deploy --config deploy/fly/engine.toml --app desk-test-engine --build-only --push --image-label abc1234',
    ])
    const starts = starting('fly deploy ').slice(1)
    expect(starts.map((line) => / --app (\S+)/.exec(line)?.[1])).toEqual(
      START_ORDER.map((service) => appName('desk-test', service)),
    )
    expect(START_ORDER[0]).toBe('simulator')
    expect(START_ORDER.at(-1)).toBe('kernel')
    expect([...START_ORDER].sort()).toEqual([...PROCESSES].sort())
    for (const line of starts) {
      expect(line).toContain(` --image ${image} --ha=false`)
      // No deployment is given an address on the internet by itself, the engine's neither.
      expect(line.endsWith(' --no-public-ips'), line).toBe(true)
    }
  })

  it('gives the open API one shared IPv4 address right after the engine starts, and no IPv6 address', () => {
    const starts = starting('fly deploy ').slice(1)
    const engine = lines.indexOf(
      starts.find((line) => line.includes('--app desk-test-engine ')) ?? '',
    )
    expect(lines[engine + 1]).toBe('fly ips allocate-v4 --shared --app desk-test-engine')
    expect(starting('fly ips allocate')).toEqual([
      'fly ips allocate-v4 --shared --app desk-test-engine',
    ])
    // No IPv6 address is allocated. The plan names it only as what the evening does if the open API is not
    // served at its fly.dev name with the shared IPv4 address alone (the owner's decision of 21 November).
    expect(starting('fly ips allocate-v6')).toEqual([])
    expect(plan).toContain(
      '#      fly ips allocate-v6 --app desk-test-engine   and the check again.',
    )
    // The look lists what each of the five was given: nothing for the four inside, and that for the engine.
    expect(starting('fly ips list ')).toEqual(
      PROCESSES.map((service) => `fly ips list --app ${appName('desk-test', service)}`),
    )
  })

  it('sends the settings before anything starts, and holds none of them', () => {
    expect(lines.indexOf('pnpm host secrets')).toBeLessThan(
      lines.indexOf(starting('fly deploy ')[1] ?? ''),
    )
    for (const secret of SECRETS) expect(plan).not.toContain(secret)
  })
})

describe('the file of each application', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
  const fileOf = (service: string): string =>
    readFileSync(path.join(root, 'deploy/fly', `${service}.toml`), 'utf8')

  it('runs the entry point of its service, in the region of the plan, and names no application', () => {
    for (const service of PROCESSES) {
      const text = fileOf(service)
      const entry = `services/stack/src/process/${service}.ts`
      expect(text, service).toContain(`  app = "node ${entry}"`)
      expect(existsSync(path.join(root, entry)), entry).toBe(true)
      expect(text, service).toContain(`primary_region = "${HOST_REGION}"`)
      expect(text, service).toContain('policy = "always"')
      // The name is given with --app: a line `app = ...` at the left margin would fix one.
      expect(/^app\s*=/m.test(text), service).toBe(false)
    }
  })

  it('lets the internet reach the open API and nothing else', () => {
    for (const service of PROCESSES) {
      const text = fileOf(service)
      const open = text.includes('[http_service]') || text.includes('[[services]]')
      expect(open, service).toBe(service === 'engine')
      if (service === 'engine') {
        expect(text).toContain(`internal_port = ${API_PORT}`)
        // The host's tool refuses a service that names no process while the file names one.
        expect(text).toContain('processes = ["app"]')
        expect(text).toContain('auto_stop_machines = "off"')
        expect(text).toContain('auto_start_machines = false')
      } else {
        expect(text, service).toContain(`port = ${INSIDE_PORT}`)
      }
    }
  })

  it('has a volume where the service writes something down, and only there', () => {
    for (const service of PROCESSES) {
      const text = fileOf(service)
      expect(text.includes('[mounts]'), service).toBe(WITH_VOLUME.includes(service))
      if (WITH_VOLUME.includes(service)) {
        expect(text, service).toContain(`source = "${HOST_VOLUME}"`)
        expect(text, service).toContain('destination = "/data"')
      }
    }
  })
})

describe('pnpm host secrets', () => {
  // The real command, with a tool in the host's place that is as careless as a tool can be:
  // it prints everything it was given.
  const sandbox = mkdtempSync(path.join(tmpdir(), 'host-'))
  const tool = path.join(sandbox, 'careless-tool')
  writeFileSync(
    tool,
    [
      '#!/usr/bin/env node',
      "const fs = require('node:fs')",
      "const path = require('node:path')",
      "const input = fs.readFileSync(0, 'utf8')",
      'const call = { args: process.argv.slice(2), env: Object.keys(process.env).sort(), input }',
      "fs.appendFileSync(path.join(process.env.HOME, 'calls.jsonl'), JSON.stringify(call) + '\\n')",
      "console.log('Setting secrets: ' + input)",
      "if (process.argv.includes('desk-test-kernel')) { console.error('no such app: ' + input); process.exit(1) }",
    ].join('\n'),
  )
  chmodSync(tool, 0o755)
  const record = path.join(sandbox, 'deployment.json')
  writeFileSync(record, encodeRecord(deployment))
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/tools/host.ts')
  const run = (args: string[], from: Record<string, string> = env) =>
    spawnSync(process.execPath, [script, ...args], {
      env: {
        ...from,
        PATH: process.env.PATH ?? '',
        HOME: sandbox,
        DESK_HOST_CLI: tool,
        DESK_DEPLOYMENT: record,
      },
      encoding: 'utf8',
    })
  const calls = (): { args: string[]; env: string[]; input: string }[] =>
    readFileSync(path.join(sandbox, 'calls.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { args: string[]; env: string[]; input: string })

  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true })
  })

  it('only names what each application would be told, with --dry-run', () => {
    const result = run(['secrets', '--dry-run'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('desk-test-engine: ')
    expect(result.stdout).toContain('DESK_SIGNER_PRIVATE_KEY')
    expect(result.stdout).toContain('Nothing was sent')
    for (const secret of SECRETS) expect(`${result.stdout}${result.stderr}`).not.toContain(secret)
  })

  it('hands the values over on standard input, and prints none even when the tool does', () => {
    const result = run(['secrets', '--only', 'engine,relayer'])
    expect(result.status).toBe(0)
    const output = `${result.stdout}${result.stderr}`
    for (const secret of SECRETS) expect(output).not.toContain(secret)
    expect(output).toContain('[a value]')

    const made = calls()
    expect(made.map((call) => call.args)).toEqual([
      ['secrets', 'import', '--app', 'desk-test-relayer', '--stage'],
      ['secrets', 'import', '--app', 'desk-test-engine', '--stage'],
    ])
    // The tool is given its own sign-in and nothing of `.env`.
    for (const call of made) expect(call.env.filter((name) => name in env)).toEqual([])
    expect(made[0]?.input).toContain(`RELAYER_PRIVATE_KEY=${key.relayer}\n`)
    expect(made[1]?.input).toContain(`DESK_SIGNER_PRIVATE_KEY=${key.deskSigner}\n`)
    expect(made[1]?.input).not.toContain(key.relayer)
  })

  it('says which application was not told when the tool fails, and still prints no value', () => {
    const result = run(['secrets', '--only', 'kernel'])
    expect(result.status).toBe(1)
    const output = `${result.stdout}${result.stderr}`
    expect(output).toContain('desk-test-kernel was not told')
    for (const secret of SECRETS) expect(output).not.toContain(secret)
  })

  it('sends nothing while something is missing', () => {
    const before = calls().length
    const result = run(['secrets'], without('RECON_TOKEN'))
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('RECON_TOKEN is not set')
    expect(calls().length).toBe(before)
  })

  it('prints the plan without running anything', () => {
    const before = calls().length
    const result = run(['plan', '--label', 'abc1234'])
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe(hostPlan('desk-test', 'personal', 'abc1234'))
    expect(calls().length).toBe(before)
  })

  it('names the five applications', () => {
    const result = run(['names'])
    expect(result.status).toBe(0)
    expect(result.stdout.trim().split('\n')).toEqual([
      'simulator  desk-test-sim',
      'relayer    desk-test-relayer',
      'kernel     desk-test-kernel',
      'engine     desk-test-engine',
      'recon      desk-test-recon',
    ])
  })
})
