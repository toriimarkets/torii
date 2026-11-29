import { PERMIT_TYPES } from '@desk/sdk/client'
import { domainOf } from '@desk/stack/client'
import { numberToHex, recoverTypedDataAddress, type Address, type Chain, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { baseSepolia } from 'viem/chains'
import { describe, expect, it } from 'vitest'
import { Plain } from '../src/wallet/problems.ts'
import {
  configDiffers,
  LOCAL_CHAIN_ID,
  PUBLISHED,
  servedForLocalDesk,
  type SigningConfig,
} from '../src/wallet/published.ts'
import {
  walletSignMessage,
  walletSignTypedData,
  type Holds,
  type Provider,
} from '../src/wallet/signer.ts'

/*
 * Before the page asks a wallet anything it holds the open API's configuration, and the typed data it would have
 * signed, to the desk's deployment as its record publishes it. Each field that differs is refused in a sentence, and
 * the wallet is asked nothing at all: no account, no network, no signature.
 */

const ONLY_BASE_SEPOLIA: ReadonlyMap<number, Chain> = new Map<number, Chain>([
  [baseSepolia.id, baseSepolia],
])
const ELSEWHERE = 8_453
const STRANGER: Address = '0x00000000000000000000000000000000000000d2'

/** A published contract's address. */
const contract = (name: string): Address => {
  const found = PUBLISHED.contracts[name]
  if (!found) throw new Error(`the record names no ${name} contract`)
  return found
}

interface Domain {
  name?: string
  version?: string
  chainId?: number
  verifyingContract?: Address
}
/** The configuration, as a test may change any field of it. */
interface Configuration {
  chainId: number
  contracts: Record<string, Address | undefined>
  domains: Record<'settlement' | 'vault' | 'collateral', Domain>
}

/** The configuration the desk's open API gives, built from the published record. */
const published = (): Configuration => {
  const domain = (name: string, verifyingContract: Address): Domain => ({
    name,
    version: '1',
    chainId: PUBLISHED.chainId,
    verifyingContract,
  })
  return {
    chainId: PUBLISHED.chainId,
    contracts: { ...PUBLISHED.contracts },
    domains: {
      settlement: domain(PUBLISHED.name, contract('settlement')),
      vault: domain(PUBLISHED.name, contract('vault')),
      collateral: domain('Test USD Collateral', contract('collateral')),
    },
  }
}
const asSigning = (config: Configuration): SigningConfig => config as unknown as SigningConfig

/** The permit of a deposit, as the page builds it from a configuration. */
const permitOf = (config: Configuration, owner: Address) => ({
  domain: domainOf(asSigning(config) as Parameters<typeof domainOf>[0], 'collateral'),
  types: PERMIT_TYPES,
  primaryType: 'Permit' as const,
  message: {
    owner,
    spender: config.contracts.vault ?? STRANGER,
    value: 5_000_000_000n,
    nonce: 0n,
    deadline: 1_900_000_000n,
  },
})
type Permit = ReturnType<typeof permitOf>

const refusal = (code: number, message: string) => Object.assign(new Error(message), { code })

/** A wallet that says what it was asked, moves to a network it knows, and signs a permit with its own key. */
function wallet(on: number = baseSepolia.id) {
  const account = privateKeyToAccount(generatePrivateKey())
  let chainId = on
  const asked: string[] = []
  const request = async ({ method, params }: { method: string; params?: unknown }) => {
    asked.push(method)
    const list = (params ?? []) as readonly unknown[]
    switch (method) {
      case 'eth_requestAccounts':
        return [account.address]
      case 'eth_chainId':
        return numberToHex(chainId)
      case 'wallet_switchEthereumChain':
        chainId = Number((list[0] as { chainId: Hex }).chainId)
        return null
      case 'eth_signTypedData_v4': {
        const data = JSON.parse(list[1] as string) as {
          domain: Permit['domain']
          message: {
            owner: Address
            spender: Address
            value: string
            nonce: string
            deadline: string
          }
        }
        return account.signTypedData({
          domain: data.domain,
          types: PERMIT_TYPES,
          primaryType: 'Permit',
          message: {
            ...data.message,
            value: BigInt(data.message.value),
            nonce: BigInt(data.message.nonce),
            deadline: BigInt(data.message.deadline),
          },
        })
      }
      case 'personal_sign':
        return account.signMessage({ message: { raw: list[0] as Hex } })
      default:
        throw refusal(4200, `${method} is not supported`)
    }
  }
  return { account, asked, provider: { request } as unknown as Provider }
}

const holdsOf = (config: Configuration | undefined, local = false): Holds => ({
  config: config && asSigning(config),
  local,
  chains: ONLY_BASE_SEPOLIA,
})

const sentenceOf = (error: unknown): string =>
  error instanceof Plain ? error.message : `not a sentence: ${String(error)}`

/** What the page does with a configuration: a signature, or a sentence and nothing asked of the wallet. */
async function tryWith(config: Configuration | undefined, alter?: (permit: Permit) => void) {
  const { account, asked, provider } = wallet()
  const permit = permitOf(config ?? published(), account.address)
  alter?.(permit)
  const outcome = await walletSignTypedData(
    provider,
    account.address,
    permit,
    holdsOf(config),
  ).then(
    (signature) => ({ signature, refused: null }),
    (error: unknown) => ({ signature: null, refused: sentenceOf(error) }),
  )
  return { ...outcome, asked, account, permit }
}

/** The published configuration with one field changed. */
const changed = (change: (config: Configuration) => void): Configuration => {
  const config = published()
  change(config)
  return config
}

describe('the configuration the page holds to the published deployment', () => {
  it("is the published one: the wallet is asked, and signs a permit for the desk's vault on Base Sepolia", async () => {
    expect(configDiffers(asSigning(published()), false)).toBeNull()
    const { signature, refused, asked, account, permit } = await tryWith(published())
    expect(refused).toBeNull()
    expect(asked).toContain('eth_signTypedData_v4')
    if (signature === null) throw new Error('no signature')
    expect(await recoverTypedDataAddress({ ...permit, signature })).toBe(account.address)
  })

  it('has not been read yet: nothing is asked', async () => {
    const { refused, asked } = await tryWith(undefined)
    expect(refused).toBe("The desk's settings have not been read yet. Try again in a moment.")
    expect(asked).toEqual([])
  })

  const cases: readonly (readonly [string, (config: Configuration) => void, string])[] = [
    [
      'the network',
      (c) => {
        c.chainId = ELSEWHERE
      },
      'another network than Base Sepolia',
    ],
    [
      'the local chain, for a page not built for a local desk',
      (c) => {
        c.chainId = LOCAL_CHAIN_ID
      },
      'a local test network',
    ],
    ...Object.keys(PUBLISHED.contracts).map(
      (name) =>
        [
          `the ${name} contract`,
          (c: Configuration) => {
            c.contracts[name] = STRANGER
          },
          `another ${name} contract`,
        ] as const,
    ),
    [
      'a contract the record does not name',
      (c) => {
        c.contracts.helper = STRANGER
      },
      'another helper contract',
    ],
    [
      'a contract the configuration leaves out',
      (c) => {
        c.contracts.timelock = undefined
      },
      'another timelock contract',
    ],
    ...(['settlement', 'vault', 'collateral'] as const).flatMap((which) => [
      [
        `the ${which} domain's contract`,
        (c: Configuration) => {
          c.domains[which].verifyingContract = STRANGER
        },
        `${which} signatures name another contract`,
      ] as const,
      [
        `the ${which} domain's network`,
        (c: Configuration) => {
          c.domains[which].chainId = ELSEWHERE
        },
        `${which} signatures name another network`,
      ] as const,
    ]),
    ...(['settlement', 'vault'] as const).map(
      (which) =>
        [
          `the ${which} domain's name`,
          (c: Configuration) => {
            c.domains[which].name = 'Another'
          },
          `${which} signatures are under another name`,
        ] as const,
    ),
  ]
  for (const [field, change, words] of cases) {
    it(`differs in ${field}: refused in a sentence, and the wallet is asked nothing`, async () => {
      const config = changed(change)
      expect(configDiffers(asSigning(config), false)).toContain(words)
      const { signature, refused, asked } = await tryWith(config)
      expect(signature).toBeNull()
      expect(refused).toContain(words)
      expect(refused).toContain('so this page asks your wallet for nothing')
      expect(asked).toEqual([])
    })
  }

  it('holds a personal message to the configuration as well', async () => {
    const { account, asked, provider } = wallet()
    const config = changed((c) => {
      c.contracts.settlement = STRANGER
    })
    const refused = await walletSignMessage(
      provider,
      account.address,
      'take the levels back',
      holdsOf(config),
    ).then(() => null, sentenceOf)
    expect(refused).toContain('another settlement contract')
    expect(asked).toEqual([])
  })
})

describe('the typed data the page holds to the published deployment', () => {
  const typedCases: readonly (readonly [string, (permit: Permit) => void, string])[] = [
    [
      'names another network',
      (p) => {
        p.domain.chainId = ELSEWHERE
      },
      'another network than Base Sepolia',
    ],
    [
      'names no network',
      (p) => {
        p.domain.chainId = undefined
      },
      'names no network',
    ],
    // Written in any other way than as a number or a big integer, a network is left out of the hashed domain.
    ...(['84532', '0x14a34', [84_532], 84_532.5] as const).map(
      (written) =>
        [
          `names its network as ${JSON.stringify(written)}`,
          (p: Permit) => {
            ;(p.domain as { chainId?: unknown }).chainId = written
          },
          'names no network',
        ] as const,
    ),
    [
      "names a contract that is not the desk's",
      (p) => {
        p.domain.verifyingContract = STRANGER
      },
      "not one of the desk's published contracts",
    ],
    [
      'names another spender than the vault',
      (p) => {
        p.message.spender = STRANGER
      },
      "another spender than the desk's vault",
    ],
  ]
  for (const [what, alter, words] of typedCases) {
    it(`${what}: refused in a sentence, and the wallet is asked nothing`, async () => {
      const { signature, refused, asked } = await tryWith(published(), alter)
      expect(signature).toBeNull()
      expect(refused).toContain(words)
      expect(asked).toEqual([])
    })
  }
})

describe('a network written as a big integer', () => {
  it("is Base Sepolia's all the same: the wallet is asked, and signs", async () => {
    const { signature, refused } = await tryWith(published(), (p) => {
      ;(p.domain as { chainId?: unknown }).chainId = BigInt(PUBLISHED.chainId)
    })
    expect(refused).toBeNull()
    expect(signature).not.toBeNull()
  })

  it("is refused in the configuration's domains when written as text", () => {
    const config = changed((c) => {
      ;(c.domains.vault as { chainId?: unknown }).chainId = '84532'
    })
    expect(configDiffers(asSigning(config), false)).toContain(
      'vault signatures name another network',
    )
  })
})

describe('a page built for a local desk', () => {
  it('is one whose open API is at a loopback address', () => {
    expect(servedForLocalDesk('http://127.0.0.1:8787')).toBe(true)
    expect(servedForLocalDesk('http://localhost:8787')).toBe(true)
    expect(servedForLocalDesk('https://toriimarkets-engine.fly.dev')).toBe(false)
  })

  it('takes the local chain, and only there', () => {
    const local = changed((c) => {
      c.chainId = LOCAL_CHAIN_ID
    })
    expect(configDiffers(asSigning(local), true)).toBeNull()
    expect(configDiffers(asSigning(local), false)).toContain('a local test network')
    const elsewhere = changed((c) => {
      c.chainId = ELSEWHERE
    })
    expect(configDiffers(asSigning(elsewhere), true)).toContain('another network than Base Sepolia')
  })
})
