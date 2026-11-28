import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { fitForLog } from '@desk/runtime'
import { parseDeployment, type Deployment } from '@desk/sdk'

/**
 * A command of the operator's that fails on something nobody handled says so in one line, with
 * no web address beyond its host. What Node prints by itself is the whole error, and a request
 * to the node that failed carries the node's address, with the provider's key in its path:
 * that must not reach a terminal, a recording of one or a conversation.
 */
const endInOneLine = (error: unknown): void => {
  console.error(fitForLog(error instanceof Error ? error.message : String(error)))
  process.exit(1)
}
process.on('uncaughtException', endInOneLine)
process.on('unhandledRejection', endInOneLine)

/**
 * What the operator's commands read from the environment, which `scripts/with-env.mjs` fills
 * from `.env`. A command names what is missing and prints the value of nothing.
 */
export function need(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === '') {
    console.error(`${name} is not set in .env.`)
    process.exit(2)
  }
  return value
}

/** The record of the deployment the desk runs on: the file `DESK_DEPLOYMENT` names, or the one of Base Sepolia in the repository. */
export function deployment(): Deployment {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
  const file = process.env.DESK_DEPLOYMENT ?? path.join(root, 'contracts/deployments/84532.json')
  return parseDeployment(JSON.parse(readFileSync(file, 'utf8')) as unknown)
}

/** Where a transaction can be looked at. On a local chain there is no such place. */
export function explorerLink(chainId: number, hash: string): string {
  return chainId === 84_532 ? `https://sepolia.basescan.org/tx/${hash}` : hash
}

/** The value after a flag such as `--symbol 5`, if the flag is there. */
export function flag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}
