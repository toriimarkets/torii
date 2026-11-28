import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

// Runs the real script against an env file in a temporary directory.
// It needs Foundry's `cast`; without it the tests are skipped.
//
// The keys made here are thrown away with the directory. Even so, every check on a key
// compares a yes or no, so that a failing test cannot print one.

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'generate-keys.sh')
const hasCast = spawnSync('cast', ['--version'], { stdio: 'ignore' }).status === 0
const sandbox = mkdtempSync(path.join(tmpdir(), 'keys-'))
const A_KEY = /0x[0-9a-fA-F]{64}/
const ROLES = ['DEPLOYER', 'RISK_SIGNER', 'DESK_SIGNER', 'RELAYER', 'ATTESTOR', 'GUARDIAN', 'ADMIN']

let fileCount = 0
function newEnvFile(content?: string): string {
  fileCount += 1
  const file = path.join(sandbox, `env-${fileCount}`)
  if (content !== undefined) writeFileSync(file, content)
  return file
}

function generate(envFile: string, extra: Record<string, string> = {}, flags: string[] = []) {
  const result = spawnSync('bash', [...flags, script], {
    env: { PATH: process.env.PATH ?? '', ENV_FILE: envFile, BOT_COUNT: '2', ...extra },
    encoding: 'utf8',
  })
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

function readVars(envFile: string): Map<string, string> {
  const vars = new Map<string, string>()
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const at = line.indexOf('=')
    if (at > 0 && !line.startsWith('#')) vars.set(line.slice(0, at), line.slice(at + 1))
  }
  return vars
}

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

describe.skipIf(!hasCast)('generate-keys.sh', () => {
  it('writes a key and an address for every role and prints no key', () => {
    const envFile = newEnvFile()
    const { status, output } = generate(envFile)
    expect(status).toBe(0)
    expect(A_KEY.test(output)).toBe(false)

    const vars = readVars(envFile)
    for (const role of [...ROLES, 'BOT_1', 'BOT_2']) {
      const address = vars.get(`${role}_ADDRESS`) ?? ''
      expect(/^0x[0-9a-f]{64}$/.test(vars.get(`${role}_PRIVATE_KEY`) ?? ''), role).toBe(true)
      expect(address, role).toMatch(/^0x[0-9a-fA-F]{40}$/)
      expect(output).toContain(address)
    }
    // BOT_COUNT is 2 here, so the third bot's slot from the example file stays empty.
    expect(vars.get('BOT_3_PRIVATE_KEY') ?? '').toBe('')
    const keys = [...vars].filter(([name]) => name.endsWith('_PRIVATE_KEY')).map(([, key]) => key)
    const made = keys.filter((key) => key !== '')
    expect(made.length).toBe(ROLES.length + 2)
    expect(new Set(made).size).toBe(made.length)
  })

  it('writes a token for every service that calls another one and prints none', () => {
    const envFile = newEnvFile()
    const { status, output } = generate(envFile)
    expect(status).toBe(0)
    const vars = readVars(envFile)
    const tokens = ['ENGINE', 'KERNEL', 'RECON', 'OPERATOR'].map(
      (who) => vars.get(`${who}_TOKEN`) ?? '',
    )
    for (const token of tokens) {
      expect(token).toMatch(/^[0-9a-f]{64}$/)
      expect(output).not.toContain(token)
    }
    expect(new Set(tokens).size).toBe(4)
    // A second run keeps them.
    generate(envFile)
    expect(
      ['ENGINE', 'KERNEL', 'RECON', 'OPERATOR'].map((who) => readVars(envFile).get(`${who}_TOKEN`)),
    ).toEqual(tokens)
  })

  it('replaces the seed of the example file with a random one, keeps any other, and prints none', () => {
    const envFile = newEnvFile('SIM_SEED=desk\n')
    const first = generate(envFile)
    expect(first.status).toBe(0)
    const seed = readVars(envFile).get('SIM_SEED') ?? ''
    expect(seed).toMatch(/^[0-9a-f]{64}$/)
    expect(first.output).not.toContain(seed)
    // A market keeps its seed for as long as its deployment lives.
    generate(envFile)
    expect(readVars(envFile).get('SIM_SEED')).toBe(seed)

    const own = newEnvFile('SIM_SEED=the operator chose this one\n')
    generate(own)
    expect(readVars(own).get('SIM_SEED')).toBe('the operator chose this one')
    // A file without the line gets one.
    const none = newEnvFile('GEO_BLOCK=false\n')
    generate(none)
    expect(readVars(none).get('SIM_SEED') ?? '').toMatch(/^[0-9a-f]{64}$/)
  })

  it('makes the env file readable by its owner only', () => {
    const envFile = newEnvFile()
    generate(envFile)
    expect(statSync(envFile).mode & 0o777).toBe(0o600)
  })

  it('keeps the keys that are already there', () => {
    const envFile = newEnvFile()
    generate(envFile)
    const before = readFileSync(envFile, 'utf8')
    const second = generate(envFile)
    expect(second.status).toBe(0)
    expect(readFileSync(envFile, 'utf8') === before).toBe(true)
    expect(second.output).toContain('kept')
    expect(second.output).not.toContain('new')
    expect(A_KEY.test(second.output)).toBe(false)
  })

  it('fills the empty slots of an existing file in place and leaves the rest alone', () => {
    const envFile = newEnvFile(
      [
        '# settings',
        'GEO_BLOCK=false',
        'DEPLOYER_ADDRESS=',
        'DEPLOYER_PRIVATE_KEY=',
        'LAST=1',
      ].join('\n') + '\n',
    )
    expect(generate(envFile).status).toBe(0)
    const lines = readFileSync(envFile, 'utf8').split('\n')
    expect(lines[0]).toBe('# settings')
    expect(lines[1]).toBe('GEO_BLOCK=false')
    expect(lines[2]).toMatch(/^DEPLOYER_ADDRESS=0x[0-9a-fA-F]{40}$/)
    expect(/^DEPLOYER_PRIVATE_KEY=0x[0-9a-f]{64}$/.test(lines[3] ?? '')).toBe(true)
    expect(lines[4]).toBe('LAST=1')
  })

  it('refuses to run with command tracing on', () => {
    const envFile = newEnvFile()
    const { status, output } = generate(envFile, {}, ['-x'])
    expect(status).toBe(1)
    expect(output).toContain('refusing to run with command tracing')
    expect(A_KEY.test(output)).toBe(false)
  })
})
