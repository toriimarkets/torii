import { startVirtualChain, localAccount, type VirtualChain } from '@desk/localchain'
import { memoryLogger } from '@desk/runtime'
import { PATH } from '@desk/sdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DeskClient, startStack, whileTimePasses, type Stack } from '../src/index.ts'
import { NO_LEAST_MARGIN } from './world.ts'

const TOYOTA = 3

describe('a first order, end to end', () => {
  let chain: VirtualChain
  let stack: Stack
  let alice: DeskClient
  const log = memoryLogger()

  /** Lets virtual time pass while something is under way. */
  const during = <T>(work: Promise<T>, ms = 3_000): Promise<T> =>
    whileTimePasses(chain.scheduler, work, ms)

  beforeAll(async () => {
    chain = await startVirtualChain(NO_LEAST_MARGIN)
    stack = await startStack(chain, chain.scheduler, { logger: log.logger })
    alice = new DeskClient(stack, localAccount('trader: alice'))
  })

  afterAll(async () => {
    stack.stop()
    await chain.stop()
  })

  it('gives a client test collateral and takes the deposit, with no gas from the client', async () => {
    const { faucet, deposit } = await during(alice.onboard())
    expect(faucet.status).toBe('success')
    expect(deposit.status).toBe('success')
    expect(await alice.free()).toBe(5_000_000_000n)
    expect(await chain.public.getBalance({ address: alice.address })).toBe(0n)
  })

  it('fills 300 shares hedge-first: the hedge, then the client, then the chain', async () => {
    const result = await during(alice.order({ symbolId: TOYOTA, isBuy: true, size: 300n }))
    if (result.status !== 'filled') throw new Error(`rejected: ${result.reason} ${result.detail}`)
    expect(result.unfilled).toBe(0n)
    const [fill] = result.fills
    if (!fill?.hedge) throw new Error('no hedge')
    expect(fill).toMatchObject({ size: 300n, path: PATH.hedgeFirst, opening: true })
    expect(fill.hedge).toMatchObject({ size: 300n, venues: ['LP-S1'] })
    // The client pays more than the hedge cost, by about the markup of 10 basis points.
    expect(fill.price).toBeGreaterThan(fill.hedge.avgPx)
    expect(Number(fill.price) / Number(fill.hedge.avgPx) - 1).toBeLessThan(0.002)

    // The chain has the position, and the margin is locked.
    const position = await alice.position(TOYOTA)
    expect(position.size).toBe(300n)
    expect(position.entryPrice).toBe(fill.price)
    expect(await stack.reader.locked(alice.address)).toBe(position.margin)
    expect(await stack.reader.clientNet(BigInt(TOYOTA))).toBe(300n)
    const receipt = await chain.public.getTransactionReceipt({ hash: fill.txHash })
    expect(receipt.status).toBe('success')

    // The provider has the hedge, and the books balance against both.
    expect(stack.simulator.venue.positionOf('LP-S1', TOYOTA)).toBe(300n)
    expect(stack.engine.books.balances(TOYOTA, 300n, 300n)).toBe(true)
    expect(stack.engine.books.ownTotal(TOYOTA)).toBe(0n)
  })

  it('closes the position the same way, and the client keeps what is left', async () => {
    const before = await alice.free()
    const result = await during(
      alice.order({ symbolId: TOYOTA, isBuy: false, size: 300n, reduceOnly: true }),
    )
    if (result.status !== 'filled') throw new Error(`rejected: ${result.reason} ${result.detail}`)
    expect(result.fills[0]).toMatchObject({ size: 300n, opening: false, path: PATH.hedgeFirst })
    expect((await alice.position(TOYOTA)).size).toBe(0n)
    expect(await stack.reader.locked(alice.address)).toBe(0n)
    expect(stack.simulator.venue.positionOf('LP-S1', TOYOTA)).toBe(0n)
    expect(stack.engine.books.balances(TOYOTA, 0n, 0n)).toBe(true)
    // In and out within seconds costs the spread: a little less than came in.
    const after = await alice.free()
    expect(after).toBeGreaterThan(before)
    expect(after).toBeLessThan(5_000_000_000n)
    expect(5_000_000_000n - after).toBeLessThan(40_000_000n)
  })
})
