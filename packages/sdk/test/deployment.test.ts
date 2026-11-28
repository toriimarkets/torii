import { describe, expect, it } from 'vitest'
import {
  assertTestnet,
  domainsOf,
  NotATestnetError,
  parseDeployment,
  readDeployment,
  testnetChain,
} from '../src/index.ts'

const record = {
  chainId: 84532,
  name: 'Desk',
  epoch: 1794715200,
  daySeconds: 1800,
  deployedAtBlock: 58966809,
  commit: '8edc3ea',
  contracts: {
    timelock: '0x90f3e08b2e4267eab246859dfabf0a26c85151d9',
    collateral: '0xce45a98e37b78992b307f7e7ddc886b0dc3487d1',
    limits: '0xe975efaefc308cfab38d012001d7307604988999',
    vault: '0x716c9ab8f5eaacc3e0cd1c9eb89c9a0968fc0c9c',
    recon: '0x4d7fe9b05cd96288e2be2cb56715fd088c3bbc8a',
    settlement: '0x515ca8a5fd66c92b22bcc09d7f0972b9cfcbc817',
  },
  operators: {
    deployer: '0x32d70e4be70c522fa14ff5375d04744dea11e5e5',
    admin: '0x418ef6ca5bb9967c83ed4297a9c95bfe974095eb',
    riskSigner: '0x3ed97b0bb8bef6f67c590f22193a0501462d8cd0',
    deskSigner: '0xf153c4c3a42f1cbfda39021766c4bedee0c93d31',
    attestor: '0x74f6de5bc8d1972b9775843ce0167e41db856026',
    guardian: '0xf07865a317c6d57ae39a2eb7332289adc41653c6',
    faucetOperator: '0xe2da32e78dc2f1fb41ef087961d220b59cd3b01a',
  },
}

describe('a deployment record', () => {
  it('is read with checksummed addresses', () => {
    const deployment = parseDeployment(record)
    expect(deployment.contracts.settlement).toBe('0x515CA8a5fD66c92b22bcc09D7F0972b9cFCbC817')
    expect(deployment.operators.faucetOperator).toBe('0xE2da32e78DC2F1FB41Ef087961d220B59Cd3B01a')
    expect(deployment.daySeconds).toBe(1800)
  })

  it('names the sources it was built from, if the script that deployed wrote them down', () => {
    // The record of the first deployment names none.
    expect(parseDeployment(record).sources).toBeUndefined()
    const named = parseDeployment({ ...record, sources: `sha256:${'ab'.repeat(32)}` })
    expect(named.sources).toBe(`sha256:${'ab'.repeat(32)}`)
    expect(() => parseDeployment({ ...record, sources: 7 })).toThrow('"sources"')
  })

  it('is refused when a field is missing or wrong', () => {
    expect(() => parseDeployment(null)).toThrow('is an object')
    expect(() => parseDeployment({ ...record, epoch: 'soon' })).toThrow('"epoch"')
    expect(() => parseDeployment({ ...record, name: 7 })).toThrow('are text')
    expect(() =>
      parseDeployment({ ...record, contracts: { ...record.contracts, vault: '0x12' } }),
    ).toThrow('"contracts.vault"')
    const withoutOperators = Object.fromEntries(
      Object.entries(record).filter(([name]) => name !== 'operators'),
    )
    expect(() => parseDeployment(withoutOperators)).toThrow('no "operators"')
    expect(() => parseDeployment({ ...record, operators: 'nobody' })).toThrow('not an object')
  })

  it('of Base Sepolia is in the repository and names the chain it is for', () => {
    const deployment = readDeployment(84_532)
    expect(deployment.chainId).toBe(84_532)
    expect(deployment.daySeconds).toBe(1800)
    expect(() => readDeployment(1)).toThrow('no deployment record for chain 1')
  })

  it('gives each signing contract its own domain', () => {
    const domains = domainsOf(parseDeployment(record))
    expect(domains.settlement).toEqual({
      name: 'Desk',
      version: '1',
      chainId: 84532,
      verifyingContract: '0x515CA8a5fD66c92b22bcc09D7F0972b9cFCbC817',
    })
    expect(domains.vault.verifyingContract).toBe('0x716C9aB8F5EaACc3e0cd1c9Eb89c9a0968FC0C9c')
    expect(domains.collateral.name).toBe('Test USD Collateral')
  })
})

describe('the chains this build runs on', () => {
  it('are Base Sepolia and a local chain, and nothing else', () => {
    expect(() => {
      assertTestnet(84_532)
      assertTestnet(31_337)
    }).not.toThrow()
    for (const chainId of [1, 8453, 10, 11155111]) {
      expect(() => {
        assertTestnet(chainId)
      }).toThrow(NotATestnetError)
    }
  })

  it('point at the node they are given', () => {
    expect(testnetChain(84_532, 'http://node.test').rpcUrls.default.http).toEqual([
      'http://node.test',
    ])
    expect(testnetChain(31_337, 'http://127.0.0.1:8545').id).toBe(31_337)
    expect(() => testnetChain(8453, 'http://node.test')).toThrow(NotATestnetError)
  })
})
