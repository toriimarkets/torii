import { deploymentParams } from '@desk/params'
import { collateralAbi, limitsAbi, reconAbi, settlementAbi, vaultAbi } from '@desk/sdk'
import { parseEther } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { localAccount, startVirtualChain, type VirtualChain } from '../src/index.ts'

const EPOCH = 1_795_305_600

describe('a local chain in virtual time', () => {
  let chain: VirtualChain

  beforeAll(async () => {
    chain = await startVirtualChain({ epoch: EPOCH })
  })

  afterAll(async () => {
    await chain.stop()
  })

  it('has the system deployed with the parameters of the testnet', async () => {
    const params = deploymentParams()
    const { contracts, operators } = chain.deployment
    const read = chain.public.readContract.bind(chain.public)

    expect(await read({ address: contracts.limits, abi: limitsAbi, functionName: 'EPOCH' })).toBe(
      BigInt(EPOCH),
    )
    expect(
      await read({ address: contracts.limits, abi: limitsAbi, functionName: 'symbolCount' }),
    ).toBe(12n)
    expect(
      await read({ address: contracts.limits, abi: limitsAbi, functionName: 'riskSigner' }),
    ).toBe(operators.riskSigner)
    expect(await read({ address: contracts.limits, abi: limitsAbi, functionName: 'capital' })).toBe(
      params.capital,
    )
    expect(
      await read({ address: contracts.vault, abi: vaultAbi, functionName: 'deskCapital' }),
    ).toBe(params.capital)
    expect(
      await read({ address: contracts.vault, abi: vaultAbi, functionName: 'insuranceFund' }),
    ).toBe(params.insuranceSeed)
    expect(
      await read({ address: contracts.settlement, abi: settlementAbi, functionName: 'VAULT' }),
    ).toBe(contracts.vault)
    expect(
      await read({ address: contracts.recon, abi: reconAbi, functionName: 'SETTLEMENT' }),
    ).toBe(contracts.settlement)
    // The treasury reserve stays with the deployer.
    expect(
      await read({
        address: contracts.collateral,
        abi: collateralAbi,
        functionName: 'balanceOf',
        args: [operators.deployer],
      }),
    ).toBe(params.treasurySupply - params.capital - params.insuranceSeed)
  })

  it('starts a few seconds into simulated day 0, at a whole second', async () => {
    const now = chain.scheduler.now()
    expect(now % 1_000).toBe(0)
    expect(now / 1_000 - EPOCH).toBeGreaterThan(0)
    expect(now / 1_000 - EPOCH).toBeLessThan(30)
    expect(
      await chain.public.readContract({
        address: chain.deployment.contracts.limits,
        abi: limitsAbi,
        functionName: 'currentDay',
      }),
    ).toBe(0n)
  })

  it('produces one block for each second of virtual time, stamped with that second', async () => {
    const before = await chain.public.getBlock()
    const start = chain.scheduler.now()
    await chain.scheduler.advanceBy(5_000)
    const after = await chain.public.getBlock()
    expect(after.number - before.number).toBe(5n)
    expect(after.timestamp).toBe(BigInt((start + 5_000) / 1_000))
    // And none while time stands still.
    await chain.scheduler.settle()
    expect((await chain.public.getBlock()).number).toBe(after.number)
  })

  it('takes a transaction into the block of the next second', async () => {
    const alice = localAccount('trader: alice')
    await chain.fundEth(alice.address, '1')
    await chain.scheduler.advanceBy(300)
    const hash = await chain.wallet(alice).sendTransaction({
      account: alice,
      chain: chain.chain,
      to: localAccount('trader: bob').address,
      value: parseEther('0.25'),
    })
    expect(await chain.public.getTransactionReceipt({ hash }).catch(() => null)).toBeNull()
    await chain.scheduler.advanceBy(700)
    const receipt = await chain.public.getTransactionReceipt({ hash })
    const block = await chain.public.getBlock({ blockNumber: receipt.blockNumber })
    expect(receipt.status).toBe('success')
    expect(block.timestamp).toBe(BigInt(chain.scheduler.now() / 1_000))
  })

  it('moves through a simulated day in moments', async () => {
    const daySeconds = chain.deployment.daySeconds
    const startOfDay1 = (EPOCH + daySeconds) * 1_000
    await chain.scheduler.advanceTo(startOfDay1)
    expect(
      await chain.public.readContract({
        address: chain.deployment.contracts.limits,
        abi: limitsAbi,
        functionName: 'currentDay',
      }),
    ).toBe(1n)
  }, 60_000)
})
