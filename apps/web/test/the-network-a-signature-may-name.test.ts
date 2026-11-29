// The network a signature of the wallet's may name.
//
// The page puts the wallet on the network that typed data names before it asks for a signature (`walletOnChain` in
// src/wallet/signer.ts). That network comes from the open API's configuration, as do the contract of each domain, and the
// spender and the token of a deposit's permit. An open API that is not the desk's own could name another network than
// the desk's, a token there and itself as the spender: a page that moved the visitor's wallet there would ask it for a
// permit that is good there, and the wallet that visits a testnet simulation holds what its owner holds elsewhere.
//
// A scripted wallet does what a wallet app does: it moves to a network it knows when a page asks, signs typed data only
// where the domain's network is the one it stands on, and signs with its own key. The token and the spender are made-up
// addresses.
//
//   1  The wallet stands on Base Sepolia and knows the network 8453. The configuration names 8453, a token there and a
//      spender. The page asks the wallet to move to no network, asks it nothing at all, and no signature is made.
//   2  The same with the wallet already on 8453: nothing is asked, and no signature is made.
//   3  The control: a page that moved the wallet nowhere and signed where the wallet stood, with the wallet on Base
//      Sepolia, is refused by the wallet itself.

import { PERMIT_TYPES } from '@desk/sdk/client'
import { domainOf, type ConfigView } from '@desk/stack/client'
import { createWalletClient, custom, numberToHex, type Address, type Chain, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { baseSepolia } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { Plain } from '../src/wallet/problems.ts'
import { walletSigner, type Provider } from '../src/wallet/signer.ts'

/** The page's own networks, as a page built for a local desk has them: Base Sepolia and a local chain. */
const LOCAL = { ...baseSepolia, id: 31_337, name: 'Local' } as const satisfies Chain
const CHAINS: ReadonlyMap<number, Chain> = new Map<number, Chain>([
  [baseSepolia.id, baseSepolia],
  [LOCAL.id, LOCAL],
])
/** A network that is not the desk's, and that a wallet knows. */
const ELSEWHERE = 8_453
const TOKEN: Address = '0x00000000000000000000000000000000000000c1'
const SPENDER: Address = '0x00000000000000000000000000000000000000d2'

/** What an open API that is not the desk's own says of itself: only what the page's deposit reads of it. */
const said = {
  chainId: ELSEWHERE,
  domains: {
    collateral: { name: 'A token of that network', version: '2', verifyingContract: TOKEN },
  },
  contracts: { vault: SPENDER },
} as unknown as ConfigView

/** The permit of a deposit, as the page builds it from the configuration and the account's view. */
const permitOf = (owner: Address) =>
  ({
    domain: domainOf(said, 'collateral'),
    types: PERMIT_TYPES,
    primaryType: 'Permit',
    message: {
      owner,
      spender: said.contracts.vault,
      value: 250_000_000_000n,
      nonce: 0n,
      deadline: 1_900_000_000n,
    },
  }) as const

const refusal = (code: number, message: string) => Object.assign(new Error(message), { code })

/** A wallet: it moves to a network it knows when asked, and signs typed data where the domain's network is its own. */
function wallet(options: { readonly on: number; readonly knows: readonly number[] }) {
  const account = privateKeyToAccount(generatePrivateKey())
  const known = new Set(options.knows)
  let chainId = options.on
  const asked: string[] = []
  const request = async ({ method, params }: { method: string; params?: unknown }) => {
    const list = (params ?? []) as readonly unknown[]
    switch (method) {
      case 'eth_accounts':
      case 'eth_requestAccounts':
        asked.push(method)
        return [account.address]
      case 'eth_chainId':
        asked.push(method)
        return numberToHex(chainId)
      case 'wallet_switchEthereumChain': {
        const id = Number((list[0] as { chainId: Hex }).chainId)
        asked.push(`${method} ${String(id)}`)
        if (!known.has(id)) throw refusal(4902, `Unrecognized chain ID "${numberToHex(id)}".`)
        chainId = id
        return null
      }
      case 'eth_signTypedData_v4': {
        const [address, json] = list as [string, string]
        const data = JSON.parse(json) as {
          domain: { chainId: number; name: string; version: string; verifyingContract: Address }
          message: {
            owner: Address
            spender: Address
            value: string
            nonce: string
            deadline: string
          }
        }
        asked.push(`${method} on ${String(data.domain.chainId)}`)
        if (address.toLowerCase() !== account.address.toLowerCase()) {
          throw refusal(-32602, 'Invalid parameters: must provide an Ethereum address.')
        }
        if (data.domain.chainId !== chainId) {
          throw refusal(
            -32602,
            `Provided chainId "${String(data.domain.chainId)}" must match the active chainId "${String(chainId)}"`,
          )
        }
        return account.signTypedData({
          domain: data.domain,
          types: PERMIT_TYPES,
          primaryType: 'Permit',
          message: {
            owner: data.message.owner,
            spender: data.message.spender,
            value: BigInt(data.message.value),
            nonce: BigInt(data.message.nonce),
            deadline: BigInt(data.message.deadline),
          },
        })
      }
      default:
        asked.push(method)
        throw refusal(4200, `${method} is not supported`)
    }
  }
  return {
    account,
    asked,
    provider: { request } as unknown as Provider,
    stands: (): number => chainId,
  }
}

/** The page's way of signing typed data with the wallet, at the step that moves the wallet. */
async function signAsThePageDoes(
  provider: Provider,
  shown: Address,
  data: ReturnType<typeof permitOf>,
) {
  const chainId = data.domain.chainId === undefined ? undefined : Number(data.domain.chainId)
  const signer = await walletSigner(provider, shown, chainId, CHAINS)
  return signer.signTypedData(data)
}

const outcome = async (work: Promise<Hex>): Promise<{ signature: Hex | null; error: unknown }> =>
  work.then(
    (signature) => ({ signature, error: null }),
    (error: unknown) => ({ signature: null, error }),
  )

describe('the network a signature may name', () => {
  it("1: the page moves no wallet to a network that is not the desk's, and asks it nothing", async () => {
    const { account, asked, provider, stands } = wallet({
      on: baseSepolia.id,
      knows: [baseSepolia.id, ELSEWHERE],
    })
    const { signature, error } = await outcome(
      signAsThePageDoes(provider, account.address, permitOf(account.address)),
    )
    expect(signature, 'the wallet signed a permit that is good on another network').toBeNull()
    expect(error).toBeInstanceOf(Plain)
    expect(asked).toEqual([])
    expect(stands()).toBe(baseSepolia.id)
  })

  it('2: the page asks for no signature that names another network, wherever the wallet stands', async () => {
    const { account, asked, provider } = wallet({
      on: ELSEWHERE,
      knows: [baseSepolia.id, ELSEWHERE],
    })
    const { signature } = await outcome(
      signAsThePageDoes(provider, account.address, permitOf(account.address)),
    )
    expect(signature, 'the wallet signed a permit that is good on another network').toBeNull()
    expect(asked).toEqual([])
  })

  it('3: the control: signing where the wallet stands, on Base Sepolia, is refused by the wallet itself', async () => {
    const { account, provider, stands } = wallet({
      on: baseSepolia.id,
      knows: [baseSepolia.id, ELSEWHERE],
    })
    const before = createWalletClient({
      account: account.address,
      transport: custom(provider, { retryCount: 0 }),
    })
    const { signature } = await outcome(before.signTypedData(permitOf(account.address)))
    expect(signature).toBeNull()
    expect(stands()).toBe(baseSepolia.id)
  })
})
