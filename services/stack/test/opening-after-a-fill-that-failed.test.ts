import type { RelayApi } from '@desk/relayer'
import { NotSentError } from '@desk/sdk'
import { zeroHash } from 'viem'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

/**
 * From a test of the independent review.
 *
 * The risk kernel counts a fill it has signed as on its way until the chain has it or its time
 * is up, which is about half a minute, whether or not the chain ever takes it. A fill can be
 * signed and never land: the relayer does not send it, or the chain turns it down. Judged
 * against the position with that fill in it, the account's next order did something else than
 * it does onchain: after a purchase that never landed a sale was a reduction to the kernel, the
 * chain held nothing, and the sale opened a short past every check of an opening.
 *
 * So the kernel asks both: the position as the chain has it, and as it will be with every fill
 * on its way. An order that opens against either passes as an opening. To show one check that
 * was skipped, reconciliation reports a difference in the symbol here: the kernel then signs
 * nothing that opens in it.
 *
 * When the review wrote its test the client could make its own hedged fill fail, by moving its
 * free collateral away after the hedge. Since an order is locked before its hedge it cannot,
 * and here the relayer loses the fill.
 */
const FX = 1
const STOCK = 3

describe('an order that opens, after a fill of the same account that failed', () => {
  let world: World
  let alice: DeskClient
  let bob: DeskClient
  /** Whether the relayer says it could not send the engine's next fill. */
  let refuseFill = false

  beforeAll(async () => {
    world = await startWorld({
      engineRelay: (inner: RelayApi): RelayApi => ({
        ...inner,
        submit: (request) => {
          const isFill = request.label === 'settle' || request.label === 'settleLocked'
          if (!isFill || !refuseFill) return inner.submit(request)
          refuseFill = false
          return Promise.reject(new NotSentError(request.label, 'no gas'))
        },
      }),
    })
    alice = await world.client('alice', 20_000n)
    bob = await world.client('bob', 20_000n)
    await world.goTo(world.at(1, 0.1))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  afterEach(() => {
    refuseFill = false
    world.stack.kernel.noteBreaks([])
  })

  it('is checked as an opening when the purchase before it never landed', async () => {
    const { kernel, reader } = world.stack
    // The buy: locked, hedged, signed by both keys, and then never sent.
    refuseFill = true
    const buy = await world.during(
      alice.order({ symbolId: STOCK, isBuy: true, size: 600n, slippageBps: 60n }),
      6_000,
    )
    expect(buy).toMatchObject({ status: 'rejected', reason: 'FROZEN' })
    expect((await alice.position(STOCK)).size).toBe(0n)
    // The engine gave the lock back and closed the hedge. The kernel still counts the fill it signed.
    expect((await reader.lockOf(alice.address, BigInt(STOCK))).lockHash).toBe(zeroHash)
    expect(world.hedged(STOCK)).toBe(0n)

    // Reconciliation finds a difference in the stock: nothing that opens in it is signed.
    kernel.noteBreaks([STOCK])
    const control = await world.during(
      bob.order({ symbolId: STOCK, isBuy: false, size: 600n, slippageBps: 60n }),
      2_500,
    )
    expect(control).toMatchObject({ status: 'rejected', reason: 'CLOSE_ONLY' })

    // Alice sells 600. The chain holds nothing of hers, so this opens a short.
    const sale = await world.during(
      alice.order({ symbolId: STOCK, isBuy: false, size: 600n, slippageBps: 60n }),
      6_000,
    )
    expect(sale).toMatchObject({ status: 'rejected', reason: 'CLOSE_ONLY' })
    expect((await alice.position(STOCK)).size).toBe(0n)
    expect(world.hedged(STOCK)).toBe(0n)
    // An order that may only reduce is refused as what it is: there is nothing of hers to reduce.
    await expect(
      world.during(
        alice.order({
          symbolId: STOCK,
          isBuy: false,
          size: 600n,
          slippageBps: 60n,
          reduceOnly: true,
        }),
        2_500,
      ),
    ).rejects.toThrow('a reduce-only order needs a position to reduce')
    expect(await world.booksBalance()).toBe(true)
  })

  it('and the same on the path that settles in one step', async () => {
    const { kernel } = world.stack
    await world.chain.scheduler.advanceBy(40_000)
    // A small purchase in the currency pair is filled from the desk's own book, in one transaction.
    refuseFill = true
    const buy = await world.during(alice.order({ symbolId: FX, isBuy: true, size: 1_000n }), 2_500)
    expect(buy).toMatchObject({ status: 'rejected', reason: 'FROZEN' })
    expect((await alice.position(FX)).size).toBe(0n)

    kernel.noteBreaks([FX])
    const sale = await world.during(
      alice.order({ symbolId: FX, isBuy: false, size: 1_000n }),
      2_500,
    )
    expect(sale).toMatchObject({ status: 'rejected', reason: 'CLOSE_ONLY' })
    expect((await alice.position(FX)).size).toBe(0n)
    expect(await world.booksBalance()).toBe(true)
  })

  it('takes nothing from an order in pieces: each is worked once the one before it is in a block', async () => {
    await world.chain.scheduler.advanceBy(40_000)
    // 350 shares are 300 hedged first and 50 from the desk's own book. While the first piece is on its way
    // the chain holds nothing and the kernel's book holds 300: the second waits for the block.
    const result = await world.during(
      bob.order({ symbolId: STOCK, isBuy: true, size: 350n, slippageBps: 60n }),
      6_000,
    )
    if (result.status !== 'filled') throw new Error(result.detail)
    expect(result.fills.map((fill) => fill.size)).toEqual([300n, 50n])
    expect(result.unfilled).toBe(0n)
    await world.chain.scheduler.advanceBy(2_000)
    expect((await bob.position(STOCK)).size).toBe(350n)
    // And an order that turns the position around: the half that closes, then the half that opens.
    const turned = await world.during(
      bob.order({ symbolId: STOCK, isBuy: false, size: 650n, slippageBps: 60n }),
      8_000,
    )
    if (turned.status !== 'filled') throw new Error(turned.detail)
    expect(turned.unfilled).toBe(0n)
    await world.chain.scheduler.advanceBy(2_000)
    expect((await bob.position(STOCK)).size).toBe(-300n)
    expect(await world.booksBalance()).toBe(true)
  })
})
