import { defineChain, type Chain } from 'viem'
import { baseSepolia } from 'viem/chains'

/** The two chains this build runs on. */
export const BASE_SEPOLIA_CHAIN_ID = 84_532
export const LOCAL_CHAIN_ID = 31_337

export class NotATestnetError extends Error {
  constructor(chainId: number) {
    super(`chain ${chainId} is not a testnet this build runs on`)
    this.name = 'NotATestnetError'
  }
}

/**
 * Refuses every chain but Base Sepolia and a local one. Whatever sends a transaction
 * calls this first, as the deployment scripts do onchain.
 */
export function assertTestnet(chainId: number): void {
  if (chainId !== BASE_SEPOLIA_CHAIN_ID && chainId !== LOCAL_CHAIN_ID) {
    throw new NotATestnetError(chainId)
  }
}

/**
 * Where a chain has the contract that makes several reads in one call. Base Sepolia has it
 * at this address, as chains of its kind do, and a local chain is given a stand-in there.
 * The services read through it so that what one decision needs is one request to a node.
 */
export const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11'

/**
 * The endpoint of a chain that everybody may use, where it has one: free, rate limited and best
 * effort. The services read events from it, which it serves for blocks of any age, and fall back
 * to it for reads that the node of the provider's plan does not answer.
 */
export const PUBLIC_RPC_URLS: Readonly<Record<number, string>> = {
  [BASE_SEPOLIA_CHAIN_ID]: 'https://sepolia.base.org',
}

/** How long a chain takes for a block, in milliseconds: 200 on Base Sepolia, a second on a local chain. */
export function blockTimeMs(chainId: number): number {
  return chainId === BASE_SEPOLIA_CHAIN_ID ? 200 : 1_000
}

/** The chain definition for a testnet, pointed at the given node. */
export function testnetChain(chainId: number, rpcUrl: string): Chain {
  assertTestnet(chainId)
  if (chainId === BASE_SEPOLIA_CHAIN_ID) {
    return { ...baseSepolia, rpcUrls: { default: { http: [rpcUrl] } } }
  }
  return defineChain({
    id: LOCAL_CHAIN_ID,
    name: 'Local chain',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
    contracts: { multicall3: { address: MULTICALL3_ADDRESS } },
  })
}
