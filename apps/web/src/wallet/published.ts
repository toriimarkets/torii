import type { Address, Chain, TypedDataDomain } from 'viem'
import { baseSepolia } from 'viem/chains'
// Only what the checks read: the build takes these fields of the record and leaves the rest out.
import { chainId, contracts, name } from '../../../../contracts/deployments/84532.json'
import type { ConfigView } from '../types.ts'

/**
 * What the page holds the open API to before it asks a wallet anything.
 *
 * The page signs nothing of its own: the network, the contracts and the names of every signature come from the open
 * API's configuration. An API that is not the desk's own, at its host or at its address, could name another network,
 * a token there and itself as the spender, and the genuine page would ask the visitor's wallet for a permit that is good
 * there. So the page carries the desk's deployment as its record publishes it (contracts/deployments/84532.json), and
 * asks no wallet anything while the configuration or the typed data differs from it. The contracts cannot be upgraded:
 * the addresses the record names are what the chain holds. The keys that sign for the desk are not held to the record:
 * the timelock may give a role a new key.
 */

/**
 * Base Sepolia, as a wallet that does not know it is asked to add it: under the name the public list of chains gives
 * chain 84532, which MetaMask holds a network's name to before it adds it.
 */
export const BASE_SEPOLIA: Chain = { ...baseSepolia, name: 'Base Sepolia Testnet' }

/** The local chain of a desk run on one's own machine, whose contracts no record publishes. */
export const LOCAL_CHAIN_ID = 31_337

/** The desk's deployment on Base Sepolia, as its record publishes it. */
export const PUBLISHED: {
  readonly chainId: number
  readonly name: string
  readonly contracts: Readonly<Record<string, Address>>
} = { chainId, name, contracts: contracts as Record<string, Address> }

/** The end of every refusal: what the page did, and what the visitor can do. */
const ASKS_NOTHING = 'so this page asks your wallet for nothing. Load the page again later.'

/** A network as a signature's domain may name it: a whole number, or a big integer; anything else names none. */
function networkOf(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value
  if (typeof value === 'bigint' && value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value)
  return undefined
}

/** Whether two addresses are one: neither missing, and the same whatever their case. */
const same = (one: string | undefined, other: string | undefined): boolean =>
  one !== undefined && one.toLowerCase() === other?.toLowerCase()

/** Whether the page was built for a desk on one's own machine: its open API is at a loopback address. */
export function servedForLocalDesk(apiUrl: string): boolean {
  const { hostname } = new URL(apiUrl)
  return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(hostname)
}

/** The parts of the configuration a signature takes. */
export type SigningConfig = Pick<ConfigView, 'chainId' | 'contracts' | 'domains'>

/**
 * Why the open API's configuration is not the published deployment's, as a sentence for the visitor, or null where it
 * is. Its network must be Base Sepolia, or the local chain where the page is built for a local desk. On Base Sepolia
 * every contract it names must be the published one, and none may be missing or added, and the domain of each signature
 * must name its published contract, Base Sepolia, and for the desk's own contracts the published name.
 */
export function configDiffers(config: SigningConfig, local: boolean): string | null {
  if (config.chainId === LOCAL_CHAIN_ID) {
    return local
      ? null
      : `The desk names a local test network, and this page is not built for a local desk, ${ASKS_NOTHING}`
  }
  if (config.chainId !== PUBLISHED.chainId) {
    return `The desk names another network than Base Sepolia, ${ASKS_NOTHING}`
  }
  const named = config.contracts as Readonly<Record<string, string | undefined>>
  const names = [...new Set([...Object.keys(PUBLISHED.contracts), ...Object.keys(named)])].sort()
  for (const name of names) {
    if (!same(named[name], PUBLISHED.contracts[name])) {
      return `The desk names another ${name} contract than the published one, ${ASKS_NOTHING}`
    }
  }
  for (const which of ['settlement', 'vault', 'collateral'] as const) {
    const domain = config.domains[which]
    if (!same(domain.verifyingContract, PUBLISHED.contracts[which])) {
      return `The desk's ${which} signatures name another contract than the published one, ${ASKS_NOTHING}`
    }
    if (domain.chainId !== undefined && networkOf(domain.chainId) !== PUBLISHED.chainId) {
      return `The desk's ${which} signatures name another network than Base Sepolia, ${ASKS_NOTHING}`
    }
  }
  for (const which of ['settlement', 'vault'] as const) {
    if (config.domains[which].name !== PUBLISHED.name) {
      return `The desk's ${which} signatures are under another name than the published one, ${ASKS_NOTHING}`
    }
  }
  return null
}

/** Typed data, as much of it as the page holds to the record. */
export interface SignedData {
  readonly domain: TypedDataDomain
  readonly message: Readonly<Record<string, unknown>>
}

/**
 * Why typed data is not for the published deployment, as a sentence for the visitor, or null where it is: it must name
 * Base Sepolia (or the local chain, for a page built for a local desk), one of the published contracts, and, where it
 * names a spender, the desk's vault.
 */
export function typedDataDiffers(data: SignedData, local: boolean): string | null {
  // A network written in any other way than as a number or a big integer is left out of the signature's domain by the
  // library that hashes it: the wallet would sign a domain that binds no network.
  const network = networkOf(data.domain.chainId)
  if (network === undefined) return `A signature names no network, ${ASKS_NOTHING}`
  if (network === LOCAL_CHAIN_ID) {
    return local ? null : `A signature names a local test network, ${ASKS_NOTHING}`
  }
  if (network !== PUBLISHED.chainId) {
    return `A signature names another network than Base Sepolia, ${ASKS_NOTHING}`
  }
  const addresses = Object.values(PUBLISHED.contracts)
  if (!addresses.some((one) => same(one, data.domain.verifyingContract))) {
    return `A signature names a contract that is not one of the desk's published contracts, ${ASKS_NOTHING}`
  }
  const spender = data.message.spender
  if (
    spender !== undefined &&
    !(typeof spender === 'string' && same(spender, PUBLISHED.contracts.vault))
  ) {
    return `A permit names another spender than the desk's vault, ${ASKS_NOTHING}`
  }
  return null
}
