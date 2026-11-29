// Odd answers, and the published record.
//
// The page holds the open API's configuration, and the typed data it would have signed, to the desk's published
// deployment before it asks a wallet anything (src/wallet/published.ts). Other tests change one field at a time to
// another well-formed value. This file gives the check answers of odd shapes, as an API that is not the desk's own
// might, and holds one thing: the wallet is asked nothing unless what would be signed is of Base Sepolia and of the
// published contracts.
//
//   A  configurations: a contract's address in another case (the same address: taken); a key named `__proto__`,
//      `constructor` or `toString` added; a contract that is a number, null or an object; the network as a string, as a
//      float, as an array; the domains missing; a domain's network as the string of the right number, or as another
//      number.
//   B  typed data, with the genuine configuration held: the network written as text (the right number in decimal or
//      in hexadecimal) or as an array of the right number, and as a big integer; another network, no network, no
//      contract, a contract that is not published; a spender in another case, a spender that is not the vault or not a
//      string; the local chain on a page that is not built for a local desk.
//
// A network written as text or as an array is refused: the library that asks the wallet puts `chainId` into the
// domain's type only where it is a number or a big integer, and the wallet would sign a domain that names no network.

import { PERMIT_TYPES } from '@desk/sdk/client'
import { numberToHex, recoverTypedDataAddress, type Address, type Chain, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { baseSepolia } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { PUBLISHED, type SigningConfig } from '../src/wallet/published.ts'
import {
  walletSignTypedData,
  type Holds,
  type Provider,
  type WalletTypedData,
} from '../src/wallet/signer.ts'

const CHAINS: ReadonlyMap<number, Chain> = new Map<number, Chain>([[baseSepolia.id, baseSepolia]])
const STRANGER: Address = '0x00000000000000000000000000000000000000d2'
const need = (name: string): Address => {
  const found = PUBLISHED.contracts[name]
  if (!found) throw new Error(`the record names no ${name}`)
  return found
}

/** The configuration as the desk's own API gives it, from the record. */
const genuine = (): Record<string, unknown> => ({
  chainId: PUBLISHED.chainId,
  contracts: { ...PUBLISHED.contracts },
  domains: {
    settlement: { name: PUBLISHED.name, version: '1', verifyingContract: need('settlement') },
    vault: { name: PUBLISHED.name, version: '1', verifyingContract: need('vault') },
    collateral: { name: 'A test token', version: '1', verifyingContract: need('collateral') },
  },
})

/**
 * A wallet that would sign anything it is asked, on any network, and writes down what it was asked. It signs as a wallet
 * does: by the types the request itself carries, the domain's among them, and not by types of its own.
 */
function wallet() {
  const account = privateKeyToAccount(generatePrivateKey())
  const asked: string[] = []
  /** The fields of the domain's type in the last request to sign: what the signature binds. */
  const bound: string[] = []
  let chainId: number = baseSepolia.id
  const request = async ({ method, params }: { method: string; params?: unknown }) => {
    asked.push(method)
    const list = (params ?? []) as readonly unknown[]
    switch (method) {
      case 'eth_accounts':
      case 'eth_requestAccounts':
        return [account.address]
      case 'eth_chainId':
        return numberToHex(chainId)
      case 'wallet_switchEthereumChain':
        chainId = Number((list[0] as { chainId: Hex }).chainId)
        return null
      case 'wallet_addEthereumChain':
        return null
      case 'eth_signTypedData_v4': {
        const data = JSON.parse(list[1] as string) as {
          domain: Record<string, unknown>
          types: Record<string, { name: string; type: string }[]>
          primaryType: string
          message: Record<string, unknown>
        }
        bound.length = 0
        bound.push(...(data.types.EIP712Domain ?? []).map((field) => field.name))
        return account.signTypedData({
          domain: data.domain,
          types: data.types,
          primaryType: data.primaryType,
          message: data.message,
        })
      }
      default:
        throw Object.assign(new Error(`${method} is not supported`), { code: 4200 })
    }
  }
  return { account, asked, bound, provider: { request } as unknown as Provider }
}

/** The amounts of every permit the cases sign. */
const AMOUNTS = { value: 1_000_000n, nonce: 0n, deadline: 1_900_000_000n } as const

const permit = (
  owner: Address,
  domain: Record<string, unknown>,
  spender: unknown,
): WalletTypedData => ({
  domain,
  types: PERMIT_TYPES,
  primaryType: 'Permit',
  message: { owner, spender, ...AMOUNTS },
})

const genuineDomain = () => ({
  name: 'A test token',
  version: '1',
  chainId: PUBLISHED.chainId,
  verifyingContract: need('collateral'),
})

/** Has the page sign a permit as it does, and says what came of it and what the wallet was asked. */
async function tried(config: unknown, data: (owner: Address) => WalletTypedData, local = false) {
  const { account, asked, bound, provider } = wallet()
  const holds: Holds = { config: config as SigningConfig, local, chains: CHAINS }
  const typed = data(account.address)
  const outcome = await walletSignTypedData(provider, account.address, typed, holds).then(
    (signature) => ({ signature, said: 'signed' }),
    (error: unknown) => ({
      signature: null,
      said: `${error instanceof Error ? error.name : 'thrown'}: ${error instanceof Error ? (error.message.split('\n')[0] ?? '') : String(error)}`,
    }),
  )
  return { ...outcome, asked, bound, account, typed }
}

const upper = (address: Address): Address => `0x${address.slice(2).toUpperCase()}`

/** A contract added under a key of the configuration's contracts, whatever the key. */
const added =
  (key: string) =>
  (c: Record<string, unknown>): void => {
    ;(c.contracts as Record<string, unknown>)[key] = STRANGER
  }

/** The vault's domain of a configuration. */
const vaultDomain = (c: Record<string, unknown>): Record<string, unknown> => {
  const vault = (c.domains as Record<string, Record<string, unknown> | undefined>).vault
  if (!vault) throw new Error('the configuration has no vault domain')
  return vault
}

describe('odd answers and the published record', () => {
  it('A: a configuration of an odd shape has the wallet asked nothing', async () => {
    const odd: [string, (config: Record<string, unknown>) => void, 'taken' | 'refused'][] = [
      [
        'a contract in another case',
        (c) => ((c.contracts as Record<string, unknown>).vault = upper(need('vault'))),
        'taken',
      ],
      [
        'a key named __proto__ added',
        (c) =>
          (c.contracts = JSON.parse(
            JSON.stringify(c.contracts).replace('{', `{"__proto__":"${STRANGER}",`),
          ) as unknown),
        'refused',
      ],
      ['a key named constructor added', added('constructor'), 'refused'],
      ['a key named toString added', added('toString'), 'refused'],
      [
        'a contract that is a number',
        (c) => ((c.contracts as Record<string, unknown>).vault = 1),
        'refused',
      ],
      [
        'a contract that is null',
        (c) => ((c.contracts as Record<string, unknown>).vault = null),
        'refused',
      ],
      [
        'a contract that is an object',
        (c) => ((c.contracts as Record<string, unknown>).vault = { a: 1 }),
        'refused',
      ],
      ['the network as a string', (c) => (c.chainId = String(PUBLISHED.chainId)), 'refused'],
      ['the network as a float', (c) => (c.chainId = PUBLISHED.chainId + 0.5), 'refused'],
      ['the network as an array', (c) => (c.chainId = [PUBLISHED.chainId]), 'refused'],
      ['no domains', (c) => delete c.domains, 'refused'],
      ['no contracts', (c) => delete c.contracts, 'refused'],
      // The genuine API names every network as a number: a domain that names it otherwise differs from the record.
      [
        "a domain's network as the string of the right number",
        (c) => (vaultDomain(c).chainId = String(PUBLISHED.chainId)),
        'refused',
      ],
      ["a domain's network as another number", (c) => (vaultDomain(c).chainId = 8453), 'refused'],
    ]
    for (const [what, change, expected] of odd) {
      const config = genuine()
      change(config)
      const { signature, asked } = await tried(config, (owner) =>
        permit(owner, genuineDomain(), need('vault')),
      )
      if (expected === 'refused') {
        expect(signature, what).toBeNull()
        expect(asked, what).toEqual([])
      } else {
        expect(signature, what).not.toBeNull()
      }
    }
  })

  it('B: typed data of an odd shape has the wallet asked nothing, or is of Base Sepolia and the published contracts', async () => {
    const odd: [string, (owner: Address) => WalletTypedData, 'harmless' | 'refused'][] = [
      [
        'the network as the right number in decimal, as text',
        (o) => permit(o, { ...genuineDomain(), chainId: String(PUBLISHED.chainId) }, need('vault')),
        'refused',
      ],
      [
        'the network as the right number in hexadecimal, as text',
        (o) =>
          permit(o, { ...genuineDomain(), chainId: numberToHex(PUBLISHED.chainId) }, need('vault')),
        'refused',
      ],
      [
        'the network as an array of the right number',
        (o) => permit(o, { ...genuineDomain(), chainId: [PUBLISHED.chainId] }, need('vault')),
        'refused',
      ],
      [
        'the network as a big integer',
        (o) => permit(o, { ...genuineDomain(), chainId: BigInt(PUBLISHED.chainId) }, need('vault')),
        'harmless',
      ],
      [
        'the network as another number',
        (o) => permit(o, { ...genuineDomain(), chainId: 8453 }, need('vault')),
        'refused',
      ],
      [
        'no network',
        (o) =>
          permit(
            o,
            { name: 'A test token', version: '1', verifyingContract: need('collateral') },
            need('vault'),
          ),
        'refused',
      ],
      [
        'no contract',
        (o) =>
          permit(
            o,
            { name: 'A test token', version: '1', chainId: PUBLISHED.chainId },
            need('vault'),
          ),
        'refused',
      ],
      [
        'a contract that is not published',
        (o) => permit(o, { ...genuineDomain(), verifyingContract: STRANGER }, need('vault')),
        'refused',
      ],
      [
        'the spender in another case',
        (o) => permit(o, genuineDomain(), upper(need('vault'))),
        'harmless',
      ],
      ['a spender that is not the vault', (o) => permit(o, genuineDomain(), STRANGER), 'refused'],
      [
        'a spender that is not a string',
        (o) => permit(o, genuineDomain(), [need('vault')]),
        'refused',
      ],
      [
        'the local chain, on a page not built for a local desk',
        (o) => permit(o, { ...genuineDomain(), chainId: 31_337 }, need('vault')),
        'refused',
      ],
    ]
    const wrong: string[] = []
    for (const [what, data, expected] of odd) {
      const { signature, asked, account } = await tried(genuine(), data)
      // Whether what was signed, if anything, is of Base Sepolia and the published token, to the published vault: the
      // domain with its network as a number, which is the domain the token itself holds a signature to.
      let namesTheNetwork: boolean | null = null
      if (signature !== null) {
        const signed = {
          domain: genuineDomain(),
          types: PERMIT_TYPES,
          primaryType: 'Permit' as const,
          message: { owner: account.address, spender: need('vault'), ...AMOUNTS },
        }
        const signer = await recoverTypedDataAddress({ ...signed, signature })
        namesTheNetwork = signer.toLowerCase() === account.address.toLowerCase()
      }
      if (expected === 'refused' && (signature !== null || asked.length > 0)) wrong.push(what)
      if (expected === 'harmless' && signature !== null && namesTheNetwork !== true)
        wrong.push(what)
    }
    expect(wrong, 'the wallet was asked, or signed what does not name Base Sepolia').toEqual([])
  })
})
