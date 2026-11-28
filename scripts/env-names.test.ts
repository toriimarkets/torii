import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const here = path.dirname(fileURLToPath(import.meta.url))
const wrapper = path.join(here, 'with-env.mjs')

/** The variable names of an environment file, in order. */
function names(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1])
    .filter((name): name is string => name !== undefined)
}

/**
 * Names that forge, cast, anvil and chisel read by themselves. They load `.env` on their own
 * when run from the repository root, and their help text prints the value of every such name.
 * These are the families Foundry 1.9 binds. The test below asks the installed tools as well.
 */
const BOUND_BY_A_TOOL =
  /^(?:ETH_|ETHERSCAN_|VERIFIER_|FOUNDRY_|DAPP_|FORGE_|CAST_|ANVIL_|CHISEL_|TEMPO_|SAFE_)|^(?:CHAIN|EXPLORER_URL|EXPLORER_API_URL)$/

/** A tool's help text for one command, asked from an empty directory with an empty environment. */
function helpOf(tool: string, command: string[], cwd: string): string | undefined {
  const result = spawnSync(tool, [...command, '--help'], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
  })
  return result.error ? undefined : result.stdout
}

/** The subcommands a help text lists. */
function commandsIn(help: string): string[] {
  const section = /^Commands:\n([\s\S]*?)\n\n/m.exec(help)?.[1] ?? ''
  return section
    .split('\n')
    .map((line) => /^ {2}([a-z0-9-]+)/.exec(line)?.[1])
    .filter((name): name is string => name !== undefined && name !== 'help')
}

/**
 * Every variable name the installed tool binds, read from its own help text two levels deep.
 * Undefined if the tool is not installed.
 */
function namesBoundBy(tool: string, cwd: string): Set<string> | undefined {
  const top = helpOf(tool, [], cwd)
  if (top === undefined) return undefined
  const bound = new Set<string>()
  const collect = (help: string) => {
    for (const match of help.matchAll(/\[env: ([A-Za-z0-9_]+)=/g)) bound.add(match[1] ?? '')
  }
  collect(top)
  for (const command of commandsIn(top)) {
    const help = helpOf(tool, [command], cwd) ?? ''
    collect(help)
    for (const sub of commandsIn(help)) collect(helpOf(tool, [command, sub], cwd) ?? '')
  }
  return bound
}

describe('.env.example', () => {
  const example = names(readFileSync(path.join(here, '..', '.env.example'), 'utf8'))

  it('carries no name that a tool reads by itself', () => {
    expect(example.length).toBeGreaterThan(20)
    expect(example.filter((name) => BOUND_BY_A_TOOL.test(name))).toEqual([])
  })

  it('knows the names it must keep out', () => {
    for (const name of [
      'ETHERSCAN_API_KEY',
      'ETH_RPC_URL',
      'ETH_FROM',
      'FOUNDRY_PROFILE',
      'VERIFIER_URL',
      'DAPP_SRC',
      'CHAIN',
      'CAST_PASSWORD',
      'EXPLORER_API_URL',
    ]) {
      expect(BOUND_BY_A_TOOL.test(name), name).toBe(true)
    }
    for (const name of [
      'EXPLORER_API_KEY',
      'BASE_SEPOLIA_RPC_URL',
      'DEPLOYER_PRIVATE_KEY',
      'SIM_EPOCH',
    ]) {
      expect(BOUND_BY_A_TOOL.test(name), name).toBe(false)
    }
  })

  it('holds the explorer key under a name of our own, and the RPC URL', () => {
    expect(example).toContain('EXPLORER_API_KEY')
    expect(example).toContain('BASE_SEPOLIA_RPC_URL')
  })

  it('names each variable once', () => {
    expect(new Set(example).size).toBe(example.length)
  })

  it('carries no name that the installed forge, cast, anvil or chisel binds', () => {
    const empty = mkdtempSync(path.join(tmpdir(), 'no-env-'))
    try {
      const forge = namesBoundBy('forge', empty)
      const cast = namesBoundBy('cast', empty)
      // The contracts' tests need Foundry, so it is there wherever this runs.
      if (!forge || !cast) throw new Error('forge and cast must be installed')
      const bound = new Set([...forge, ...cast])
      for (const tool of ['anvil', 'chisel']) {
        for (const name of namesBoundBy(tool, empty) ?? []) bound.add(name)
      }
      // The sweep found what it should: the name the key leaked under, and many more.
      expect(bound.size).toBeGreaterThan(50)
      expect(bound).toContain('ETHERSCAN_API_KEY')
      expect(bound).toContain('ETH_RPC_URL')
      expect(example.filter((name) => bound.has(name))).toEqual([])
      // And the families above cover everything this version binds.
      expect([...bound].filter((name) => !BOUND_BY_A_TOOL.test(name))).toEqual([])
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  }, 120_000)
})

describe('with-env', () => {
  let dir = ''
  let envFile = ''
  // Prints, for each name given, whether the variable is set and how long it is. Never its value.
  const probe =
    "for (const n of process.argv.slice(1)) console.log(n + '=' + (process.env[n] === undefined ? 'unset' : 'set:' + process.env[n].length))"

  function run(args: string[], extraEnv: Record<string, string> = {}) {
    const result = spawnSync('node', [wrapper, ...args], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', DESK_ENV_FILE: envFile, ...extraEnv },
    })
    return { status: result.status, output: `${result.stdout}${result.stderr}` }
  }

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'with-env-'))
    envFile = path.join(dir, '.env')
    writeFileSync(envFile, 'EXPLORER_API_KEY=made-up-explorer-key\nRELAYER_ADDRESS=0xabc\n')
  })

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('hands the values of the file to the command', () => {
    const result = run(['node', '-e', probe, 'RELAYER_ADDRESS', 'EXPLORER_API_KEY', 'NOT_THERE'])
    expect(result.status).toBe(0)
    expect(result.output).toContain('RELAYER_ADDRESS=set:5')
    expect(result.output).toContain('EXPLORER_API_KEY=set:20')
    expect(result.output).toContain('NOT_THERE=unset')
    expect(result.output).not.toContain('made-up-explorer-key')
  })

  it('gives a command no explorer key under the name Foundry reads, unless asked', () => {
    const result = run(['node', '-e', probe, 'ETHERSCAN_API_KEY'])
    expect(result.output).toContain('ETHERSCAN_API_KEY=unset')
    // Not even if the shell had exported one.
    const exported = run(['node', '-e', probe, 'ETHERSCAN_API_KEY'], {
      ETHERSCAN_API_KEY: 'from-the-shell',
    })
    expect(exported.output).toContain('ETHERSCAN_API_KEY=unset')
  })

  it('gives the verifying command the explorer key under the name Foundry reads', () => {
    const result = run(['--explorer-key', 'node', '-e', probe, 'ETHERSCAN_API_KEY'])
    expect(result.status).toBe(0)
    expect(result.output).toContain('ETHERSCAN_API_KEY=set:20')
    expect(result.output).not.toContain('made-up-explorer-key')
  })

  it('refuses a command that asks for help text, which would print what it was given', () => {
    for (const flag of ['--help', '-h']) {
      const result = run(['--explorer-key', 'forge', 'script', flag])
      expect(result.status).toBe(2)
      expect(result.output).toContain('without this wrapper')
    }
  })

  it('says so when the explorer key is asked for and not set, or there is no file', () => {
    writeFileSync(path.join(dir, 'empty.env'), 'RELAYER_ADDRESS=0xabc\n')
    const noKey = spawnSync('node', [wrapper, '--explorer-key', 'node', '-e', probe], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', DESK_ENV_FILE: path.join(dir, 'empty.env') },
    })
    expect(noKey.status).toBe(2)
    expect(noKey.stderr).toContain('EXPLORER_API_KEY is not set')

    const noFile = spawnSync('node', [wrapper, 'node', '-e', probe], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', DESK_ENV_FILE: path.join(dir, 'missing.env') },
    })
    expect(noFile.status).toBe(2)
    expect(noFile.stderr).toContain('there is no .env yet')
  })

  it('passes the exit status of the command on', () => {
    expect(run(['node', '-e', 'process.exit(7)']).status).toBe(7)
    expect(run([]).status).toBe(2)
  })
})
