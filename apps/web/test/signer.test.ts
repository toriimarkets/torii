import {
  createWalletClient,
  custom,
  numberToHex,
  recoverTypedDataAddress,
  type Address,
  type Hex,
  type TypedDataDefinition,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { baseSepolia, mainnet } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { Plain, plainProblem, problemOf, splitProblem } from '../src/wallet/problems.ts'
import { BASE_SEPOLIA } from '../src/wallet/published.ts'
import {
  connectionStale,
  walletSigner,
  withConnectionRenewed,
  type Provider,
} from '../src/wallet/signer.ts'

const CHAINS = new Map([[baseSepolia.id, baseSepolia]])

/** Typed data as the desk's are: a domain that names its network, and a whole number in the message. */
const typedFor = (trader: Address) =>
  ({
    domain: {
      name: 'Test',
      version: '1',
      chainId: baseSepolia.id,
      verifyingContract: '0x00000000000000000000000000000000000000a1',
    },
    types: {
      Session: [
        { name: 'trader', type: 'address' },
        { name: 'validUntil', type: 'uint256' },
      ],
    },
    primaryType: 'Session',
    message: { trader, validUntil: 1_800_000_000n },
  }) as const satisfies TypedDataDefinition

const refusal = (code: number, message: string) => Object.assign(new Error(message), { code })

/**
 * A wallet that checks what MetaMask's app checks before it signs typed data: the account must be one the page has
 * been given in this life of the page (`permitted`, which `eth_requestAccounts` gives), and the network the domain
 * names must be the wallet's. After a reload inside the app the page can still see the account and not have it.
 */
function phoneWallet(options: {
  readonly chainId: number
  readonly knows: readonly number[]
  readonly permitted: boolean
  readonly gives?: 'own' | 'none'
}) {
  const account = privateKeyToAccount(generatePrivateKey())
  const known = new Set(options.knows)
  let chainId = options.chainId
  let permitted = options.permitted
  const asked: string[] = []
  const request = async ({ method, params }: { method: string; params?: unknown }) => {
    asked.push(method)
    const list = (params ?? []) as readonly unknown[]
    switch (method) {
      case 'eth_accounts':
        return [account.address]
      case 'eth_requestAccounts':
        if (options.gives === 'none') return []
        permitted = true
        return [account.address]
      case 'eth_chainId':
        return numberToHex(chainId)
      case 'wallet_switchEthereumChain': {
        const id = Number((list[0] as { chainId: Hex }).chainId)
        if (!known.has(id)) throw refusal(4902, `Unrecognized chain ID "${numberToHex(id)}".`)
        chainId = id
        return null
      }
      case 'wallet_addEthereumChain':
        known.add(Number((list[0] as { chainId: Hex }).chainId))
        return null
      case 'eth_signTypedData_v4': {
        const [address, json] = list as [string, string]
        if (!permitted || address.toLowerCase() !== account.address.toLowerCase()) {
          throw refusal(-32602, 'Invalid parameters: must provide an Ethereum address.')
        }
        const data = JSON.parse(json) as {
          domain: { chainId: number }
          message: { trader: Address; validUntil: string }
        }
        if (data.domain.chainId !== chainId) {
          throw refusal(
            -32602,
            `Provided chainId "${String(data.domain.chainId)}" must match the active chainId "${String(chainId)}"`,
          )
        }
        return account.signTypedData(typedFor(data.message.trader))
      }
      default:
        throw refusal(4200, `${method} is not supported`)
    }
  }
  return { account, asked, provider: { request } as unknown as Provider }
}

describe("a signature of the wallet's", () => {
  it("is refused as the owner's iPhone refused it when the page signs for the account it remembers", async () => {
    const { account, provider } = phoneWallet({
      chainId: 84_532,
      knows: [84_532],
      permitted: false,
    })
    // The way the page signed before: the account it remembered, taken for the wallet's word.
    const remembered = createWalletClient({ account: account.address, transport: custom(provider) })
    const failed = await remembered.signTypedData(typedFor(account.address)).then(
      () => null,
      (error: unknown) => error,
    )
    expect(failed).toBeInstanceOf(Error)
    expect((failed as Error).message).toContain('must provide an Ethereum address')
    // And the visitor is told a sentence, not those words.
    expect(plainProblem(failed)).toBe(
      'The wallet could not sign for this page. Connect the wallet again, then try again.',
    )
  })

  it('asks the wallet for its account right before it signs, and names it', async () => {
    const { account, asked, provider } = phoneWallet({
      chainId: 84_532,
      knows: [84_532],
      permitted: false,
    })
    const signer = await walletSigner(provider, account.address, baseSepolia.id, CHAINS)
    const signature = await signer.signTypedData(typedFor(account.address))
    expect(await recoverTypedDataAddress({ ...typedFor(account.address), signature })).toBe(
      account.address,
    )
    expect(asked.indexOf('eth_requestAccounts')).toBeLessThan(asked.indexOf('eth_signTypedData_v4'))
  })

  it('puts the wallet on the network the signature names, and adds it where the wallet does not know it', async () => {
    const { account, asked, provider } = phoneWallet({
      chainId: mainnet.id,
      knows: [mainnet.id],
      permitted: true,
    })
    const signer = await walletSigner(provider, account.address, baseSepolia.id, CHAINS)
    const signature = await signer.signTypedData(typedFor(account.address))
    expect(await recoverTypedDataAddress({ ...typedFor(account.address), signature })).toBe(
      account.address,
    )
    expect(asked).toEqual(
      expect.arrayContaining(['wallet_switchEthereumChain', 'wallet_addEthereumChain']),
    )
  })

  it('is never made for another account than the page shows, nor without an account', async () => {
    const { provider } = phoneWallet({ chainId: 84_532, knows: [84_532], permitted: true })
    const shown = privateKeyToAccount(generatePrivateKey()).address
    const other = await walletSigner(provider, shown, baseSepolia.id, CHAINS).then(
      () => null,
      (error: unknown) => error,
    )
    expect(other).toBeInstanceOf(Plain)
    expect((other as Plain).message).toContain(shown.slice(0, 6))
    const empty = phoneWallet({ chainId: 84_532, knows: [84_532], permitted: false, gives: 'none' })
    const none = await walletSigner(empty.provider, empty.account.address, 84_532, CHAINS).then(
      () => null,
      (error: unknown) => error,
    )
    expect(plainProblem(none)).toBe(
      'The wallet gave this page no account. Connect the wallet again, then try again.',
    )
  })
})

/**
 * A wallet as MetaMask's app behaves on a phone: it gives a page its account network by network, answers a request to
 * move to a network before it has moved, says so a moment later by its `chainChanged` event, and can keep a connection
 * that no longer gives the page its account until the page asks for the permission again.
 */
function phoneApp(options: {
  readonly on: number
  readonly knows: readonly number[]
  readonly stale?: 'once' | 'always'
}) {
  const account = privateKeyToAccount(generatePrivateKey())
  const known = new Set(options.knows)
  const given = new Set<number>([options.on])
  let chainId = options.on
  let stale = options.stale !== undefined
  const asked: string[] = []
  const listeners = new Set<(value: string) => void>()
  const added: { chainName?: string }[] = []
  const moveLater = (id: number): void => {
    setTimeout(() => {
      chainId = id
      asked.push(`chainChanged ${String(id)}`)
      for (const listener of listeners) listener(numberToHex(id))
    }, 300)
  }
  const request = async ({ method, params }: { method: string; params?: unknown }) => {
    asked.push(method)
    const list = (params ?? []) as readonly unknown[]
    switch (method) {
      case 'eth_requestAccounts':
        given.add(chainId)
        return [account.address]
      case 'eth_accounts':
        return given.has(chainId) ? [account.address] : []
      case 'eth_chainId':
        return numberToHex(chainId)
      case 'wallet_requestPermissions':
        if (options.stale === 'once') stale = false
        given.add(chainId)
        return [{ parentCapability: 'eth_accounts' }]
      case 'wallet_switchEthereumChain': {
        const id = Number((list[0] as { chainId: Hex }).chainId)
        if (!known.has(id)) throw refusal(4902, `Unrecognized chain ID "${numberToHex(id)}".`)
        moveLater(id)
        return null
      }
      case 'wallet_addEthereumChain': {
        const chain = list[0] as { chainId: Hex; chainName?: string }
        added.push(chain)
        known.add(Number(chain.chainId))
        moveLater(Number(chain.chainId))
        return null
      }
      case 'eth_signTypedData_v4': {
        const [address, json] = list as [string, string]
        const data = JSON.parse(json) as {
          domain: { chainId: number }
          message: { trader: Address }
        }
        if (
          stale ||
          !given.has(chainId) ||
          address.toLowerCase() !== account.address.toLowerCase()
        ) {
          throw refusal(-32602, 'Invalid parameters: must provide an Ethereum address.')
        }
        if (data.domain.chainId !== chainId) {
          throw refusal(
            -32602,
            `Provided chainId "${String(data.domain.chainId)}" must match the active chainId "${String(chainId)}"`,
          )
        }
        return account.signTypedData(typedFor(data.message.trader))
      }
      default:
        throw refusal(4200, `${method} is not supported`)
    }
  }
  const on = (event: string, listener: (value: string) => void): void => {
    if (event === 'chainChanged') listeners.add(listener)
  }
  const removeListener = (event: string, listener: (value: string) => void): void => {
    if (event === 'chainChanged') listeners.delete(listener)
  }
  return {
    account,
    asked,
    added,
    provider: { request, on, removeListener } as unknown as Provider,
  }
}

const PAGE_CHAINS = new Map([[BASE_SEPOLIA.id, BASE_SEPOLIA]])

describe('a signature on a phone wallet', () => {
  it('adds Base Sepolia under the name the list of chains gives it, waits until the wallet has moved, and asks for the account there', async () => {
    const { account, asked, added, provider } = phoneApp({ on: mainnet.id, knows: [mainnet.id] })
    const signer = await walletSigner(provider, account.address, baseSepolia.id, PAGE_CHAINS)
    const signature = await signer.signTypedData(typedFor(account.address))
    expect(await recoverTypedDataAddress({ ...typedFor(account.address), signature })).toBe(
      account.address,
    )
    expect(added.map((one) => one.chainName)).toEqual(['Base Sepolia Testnet'])
    // The wallet had moved before the page asked for the account on the new network, and for the signature.
    const moved = asked.indexOf(`chainChanged ${String(baseSepolia.id)}`)
    expect(moved).toBeGreaterThan(-1)
    expect(asked.lastIndexOf('eth_requestAccounts')).toBeGreaterThan(moved)
    expect(asked.indexOf('eth_signTypedData_v4')).toBeGreaterThan(moved)
  })

  it('renews a stale connection once, and signs', async () => {
    const { account, asked, provider } = phoneApp({
      on: baseSepolia.id,
      knows: [baseSepolia.id],
      stale: 'once',
    })
    const signature = await withConnectionRenewed(provider, async () => {
      const signer = await walletSigner(provider, account.address, baseSepolia.id, PAGE_CHAINS)
      return signer.signTypedData(typedFor(account.address))
    })
    expect(await recoverTypedDataAddress({ ...typedFor(account.address), signature })).toBe(
      account.address,
    )
    const signs = asked.filter((one) => one === 'eth_signTypedData_v4')
    expect(signs).toHaveLength(2)
    expect(asked.indexOf('wallet_requestPermissions')).toBeLessThan(
      asked.lastIndexOf('eth_signTypedData_v4'),
    )
  })

  it('asks no more than twice of a wallet that keeps refusing, and shows its words under the sentence', async () => {
    const { account, asked, provider } = phoneApp({
      on: baseSepolia.id,
      knows: [baseSepolia.id],
      stale: 'always',
    })
    const failed = await withConnectionRenewed(provider, async () => {
      const signer = await walletSigner(provider, account.address, baseSepolia.id, PAGE_CHAINS)
      return signer.signTypedData(typedFor(account.address))
    }).then(
      () => null,
      (error: unknown) => error,
    )
    expect(connectionStale(failed)).toBe(true)
    expect(asked.filter((one) => one === 'eth_signTypedData_v4')).toHaveLength(2)
    const { sentence, details } = splitProblem(problemOf(failed))
    expect(sentence).toBe(
      'The wallet could not sign for this page. Connect the wallet again, then try again.',
    )
    expect(details).toBe('code -32602: Invalid parameters: must provide an Ethereum address.')
  })
})
