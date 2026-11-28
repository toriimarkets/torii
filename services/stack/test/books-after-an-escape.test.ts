import { settlementAbi } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

/**
 * A client leaves through the escape hatch: `escapeClose` takes the position off the chain
 * with nobody's signature, so the engine made no fill for it. The engine hears of the exit
 * from the chain's events and books it: the clients' book goes down, and the hedge that
 * covered the position goes to the error book and is closed.
 *
 * Found by the independent review (F-32), whose test this is. Before the fix the engine's
 * books went on showing the position, the hedge stayed at the provider with nothing behind
 * it, and an engine that started again opened nothing in any symbol, because its books
 * never balanced against the chain.
 */
const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }

describe('the books after a client has left through the hatch', () => {
  let world: World
  let alice: DeskClient
  let bob: DeskClient

  /** The client's own transaction: nobody else signs an exit through the hatch. */
  const leave = async (client: DeskClient, symbolId: number): Promise<void> => {
    const { chain } = world
    await chain.fundEth(client.address, '0.01')
    const hash = await chain.wallet(client.account).writeContract({
      address: chain.deployment.contracts.settlement,
      abi: settlementAbi,
      functionName: 'escapeClose',
      args: [BigInt(symbolId)],
      chain: chain.chain,
      account: client.account,
    })
    const receipt = await world.during(chain.public.waitForTransactionReceipt({ hash }), 2_000)
    expect(receipt.status).toBe('success')
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    alice = await world.client('alice', 5_000n)
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('agree with the chain, and the hedge is closed', async () => {
    const { stack, chain } = world
    await world.goTo(world.at(0, 0.3))
    const opened = await world.during(
      alice.order({ symbolId: FX, isBuy: true, size: 100_000n, slippageBps: 60n }),
      2_500,
    )
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    expect(world.hedged(FX)).toBe(100_000n)

    // Nobody posts a statement for two simulated days: the hatch opens.
    stack.recon.stop()
    await world.goTo(world.at(2, 0.02))
    await leave(alice, FX)
    expect((await alice.position(FX)).size).toBe(0n)

    // Reconciliation is back, and the desk has five minutes.
    stack.recon.start()
    await chain.scheduler.advanceBy(300_000)
    const onchain = await stack.reader.clientNet(BigInt(FX))
    const inBooks = stack.engine.books.of(FX).client
    expect(onchain).toBe(0n)
    expect(inBooks).toBe(onchain)
    expect(world.hedged(FX)).toBe(0n)
    expect(stack.engine.books.of(FX).own.error).toBe(0n)
    expect(stack.kernel.broken).toEqual([])
    // The client's own history shows how the position ended.
    const [last] = stack.engine.history.of(alice.address)
    expect(last?.kind).toBe('escape')
    expect(last?.size).toBe(100_000n)
    expect(last?.isBuy).toBe(false)
  }, 300_000)

  /**
   * An engine that starts opens nothing until its books balance against the chain and the
   * providers. With the exit in its books they do.
   */
  it('lets an engine that starts again open positions in another symbol', async () => {
    const { stack } = world
    stack.kill('engine')
    await world.chain.scheduler.advanceBy(2_000)
    await stack.start('engine')
    await world.chain.scheduler.advanceBy(60_000)
    // A stock, in its day session.
    await world.goTo(world.at(3, 0.1))
    bob = await world.client('bob', 5_000n)
    const opened = await world.during(
      bob.order({ symbolId: 3, isBuy: true, size: 100n, slippageBps: 60n }),
      2_500,
    )
    expect(stack.engine.recovering).toBe(false)
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
  }, 300_000)

  it('takes in, when it starts, an exit that was made while no engine ran', async () => {
    const { stack, chain } = world
    const STOCK = 3
    const held = world.hedged(STOCK)
    // No statement for two simulated days again, and the engine is away when Bob leaves.
    stack.recon.stop()
    await world.goTo(world.at(5, 0.3))
    stack.kill('engine')
    await leave(bob, STOCK)
    expect((await bob.position(STOCK)).size).toBe(0n)

    await stack.start('engine')
    await chain.scheduler.advanceBy(60_000)
    expect(stack.engine.recovering).toBe(false)
    expect(stack.engine.books.of(STOCK).client).toBe(await stack.reader.clientNet(BigInt(STOCK)))
    expect(stack.engine.history.of(bob.address)[0]?.kind).toBe('escape')
    // What covered Bob's hundred shares covers nobody, and is closed.
    expect(world.hedged(STOCK)).toBe(held - 100n)
    expect(stack.engine.books.of(STOCK).own.error).toBe(0n)
  }, 300_000)
})
