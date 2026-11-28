#!/usr/bin/env node
// @ts-check
/**
 * Runs a command with the values of the repository's `.env` in its environment:
 *
 *   node scripts/with-env.mjs forge script script/Deploy.s.sol --broadcast
 *   node scripts/with-env.mjs --explorer-key forge script script/Deploy.s.sol --resume --broadcast --verify
 *
 * The values reach the command and nothing else. This script prints none of them.
 *
 * What keeps the secrets in `.env` from being printed is their names, not this script: no
 * name in `.env` is one that a tool reads by itself, so a bare `forge` or `cast` run from
 * the repository root finds nothing to show. The block explorer's key is `EXPLORER_API_KEY`
 * for that reason. The one command that verifies contracts gets it under the name Foundry
 * expects, with `--explorer-key`, and every other command gets no such variable at all.
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

/** The name Foundry reads the explorer key from. It must never be a name in `.env`. */
const FOUNDRY_EXPLORER_KEY = 'ETHERSCAN_API_KEY'
/** The name the key has in `.env`. */
const OUR_EXPLORER_KEY = 'EXPLORER_API_KEY'

const defaultEnvFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.env')
const envFile = process.env.DESK_ENV_FILE ?? defaultEnvFile

const argv = process.argv.slice(2)
const withExplorerKey = argv[0] === '--explorer-key'
const [command, ...args] = withExplorerKey ? argv.slice(1) : argv

if (!command) {
  console.error('usage: node scripts/with-env.mjs [--explorer-key] <command> [arguments]')
  process.exit(2)
}
if (args.some((arg) => arg === '--help' || arg === '-h' || arg === 'help')) {
  // Help text prints the environment a tool binds. With --explorer-key that would be the key.
  console.error('with-env: ask for help without this wrapper.')
  process.exit(2)
}
if (!existsSync(envFile)) {
  console.error('with-env: there is no .env yet. Run "pnpm keys:generate" first.')
  process.exit(2)
}

process.loadEnvFile(envFile)
/** @type {NodeJS.ProcessEnv} */
const env = { ...process.env }
// Whatever the shell exported, a command gets the explorer key only when it was asked for.
Reflect.deleteProperty(env, FOUNDRY_EXPLORER_KEY)
if (withExplorerKey) {
  const key = env[OUR_EXPLORER_KEY]
  if (!key) {
    console.error(`with-env: ${OUR_EXPLORER_KEY} is not set in .env.`)
    process.exit(2)
  }
  env[FOUNDRY_EXPLORER_KEY] = key
}

const result = spawnSync(command, args, { stdio: 'inherit', env })
if (result.error) {
  console.error(`with-env: could not run ${command}: ${result.error.message}`)
  process.exit(1)
}
process.exit(result.status ?? 1)
