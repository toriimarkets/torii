import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { getAddress, isAddress, type Address } from 'viem'

/**
 * A deployment of the contracts, as the deployment script records it in
 * `contracts/deployments/<chain id>.json`. Nothing reads an address from anywhere else.
 */
export interface Deployment {
  readonly chainId: number
  /** The product name the contracts were deployed with. Clients see it when they sign. */
  readonly name: string
  /** Unix time, in seconds, at which simulated day 0 opens its morning session. */
  readonly epoch: number
  /** Real seconds one simulated day takes. */
  readonly daySeconds: number
  readonly deployedAtBlock: number
  /** The commit the contracts were built from. */
  readonly commit: string
  /**
   * One value for everything under `contracts/src` at that commit, as `scripts/contract-sources.mjs`
   * works it out. The record of the first deployment has none.
   */
  readonly sources?: string
  readonly contracts: {
    readonly timelock: Address
    readonly collateral: Address
    readonly limits: Address
    readonly vault: Address
    readonly recon: Address
    readonly settlement: Address
  }
  readonly operators: {
    readonly deployer: Address
    readonly admin: Address
    readonly riskSigner: Address
    readonly deskSigner: Address
    readonly attestor: Address
    readonly guardian: Address
    readonly faucetOperator: Address
  }
}

const CONTRACTS = ['timelock', 'collateral', 'limits', 'vault', 'recon', 'settlement'] as const
const OPERATORS = [
  'deployer',
  'admin',
  'riskSigner',
  'deskSigner',
  'attestor',
  'guardian',
  'faucetOperator',
] as const

function field(record: Record<string, unknown>, name: string): unknown {
  if (!(name in record)) throw new Error(`the deployment record has no "${name}"`)
  return record[name]
}

function whole(record: Record<string, unknown>, name: string): number {
  const value = Number(field(record, name))
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`"${name}" in the deployment record is not a whole number`)
  }
  return value
}

function addresses<Names extends string>(
  record: Record<string, unknown>,
  group: string,
  names: readonly Names[],
): Record<Names, Address> {
  const entries = field(record, group)
  if (typeof entries !== 'object' || entries === null) {
    throw new Error(`"${group}" in the deployment record is not an object`)
  }
  const out = {} as Record<Names, Address>
  for (const name of names) {
    const value = (entries as Record<string, unknown>)[name]
    if (typeof value !== 'string' || !isAddress(value)) {
      throw new Error(`"${group}.${name}" in the deployment record is not an address`)
    }
    out[name] = getAddress(value)
  }
  return out
}

/** Checks a deployment record and returns it with checksummed addresses. */
export function parseDeployment(json: unknown): Deployment {
  if (typeof json !== 'object' || json === null) {
    throw new Error('a deployment record is an object')
  }
  const record = json as Record<string, unknown>
  const name = field(record, 'name')
  const commit = field(record, 'commit')
  if (typeof name !== 'string' || typeof commit !== 'string') {
    throw new Error('"name" and "commit" in the deployment record are text')
  }
  const sources = record.sources
  if (sources !== undefined && typeof sources !== 'string') {
    throw new Error('"sources" in the deployment record is text')
  }
  return {
    chainId: whole(record, 'chainId'),
    name,
    epoch: whole(record, 'epoch'),
    daySeconds: whole(record, 'daySeconds'),
    deployedAtBlock: whole(record, 'deployedAtBlock'),
    commit,
    ...(sources === undefined ? {} : { sources }),
    contracts: addresses(record, 'contracts', CONTRACTS),
    operators: addresses(record, 'operators', OPERATORS),
  }
}

/** Where the deployment script writes its records. */
export const DEPLOYMENTS_DIR = fileURLToPath(
  new URL('../../../contracts/deployments/', import.meta.url),
)

/** Reads the record of the deployment on a chain. */
export function readDeployment(chainId: number, directory: string = DEPLOYMENTS_DIR): Deployment {
  const path = `${directory}${directory.endsWith('/') ? '' : '/'}${chainId}.json`
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(`there is no deployment record for chain ${chainId} at ${path}`, {
      cause: error,
    })
  }
  const deployment = parseDeployment(JSON.parse(text))
  if (deployment.chainId !== chainId) {
    throw new Error(`the record at ${path} is for chain ${deployment.chainId}`)
  }
  return deployment
}
