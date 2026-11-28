import { localAccount, startVirtualChain, type VirtualChain } from '@desk/localchain'
import { hedgeLevels, sweep, unitCost } from '@desk/marketdata'
import { STARTING_VALUES } from '@desk/params'
import { memoryLogger } from '@desk/runtime'
import { PATH } from '@desk/sdk'
import { instrumentOf, LPS } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DeskClient, startStack, whileTimePasses, type Stack } from '../src/index.ts'
import { NO_LEAST_MARGIN } from './world.ts'

const FX = 1
const TOYOTA = 3
const SONY = 4
const HITACHI = 9

describe('the four paths an order can take', () => {
  let chain: VirtualChain
  let stack: Stack
  let alice: DeskClient
  let bob: DeskClient
  const log = memoryLogger()
  const at = (day: number, share: number): number =>
    stack.clock.epochMs + Math.floor((day + share) * stack.clock.daySeconds * 1_000)
  const hedgeAt = (lpIds: readonly string[], symbolId: number): bigint =>
    lpIds.reduce((sum, lpId) => sum + stack.simulator.venue.positionOf(lpId, symbolId), 0n)
  const everywhere = (symbolId: number): bigint =>
    hedgeAt(
      LPS.map((lp) => lp.id),
      symbolId,
    )

  /** Lets virtual time pass while something is under way. */
  const during = <T>(work: Promise<T>, ms = 3_000): Promise<T> =>
    whileTimePasses(chain.scheduler, work, ms)

  beforeAll(async () => {
    chain = await startVirtualChain(NO_LEAST_MARGIN)
    stack = await startStack(chain, chain.scheduler, { logger: log.logger })
    alice = new DeskClient(stack, localAccount('trader: alice'))
    bob = new DeskClient(stack, localAccount('trader: bob'))
    await during(Promise.all([alice.onboard(), bob.onboard()]), 4_000)
    // In the middle of a second: at its turn the market has just moved, and the providers show it one by one.
    await chain.scheduler.advanceTo(at(0, 0.05) + 400)
  })

  afterAll(async () => {
    stack.stop()
    await chain.stop()
  })

  it("3, the inventory buffer: a small order in the currency pair is filled on the desk's own book", async () => {
    const result = await during(alice.order({ symbolId: FX, isBuy: true, size: 2_000n }), 1_500)
    if (result.status !== 'filled') throw new Error(result.detail)
    expect(result.fills).toHaveLength(1)
    expect(result.fills[0]).toMatchObject({ path: PATH.inventoryBuffer, size: 2_000n, hedge: null })
    expect((await alice.position(FX)).size).toBe(2_000n)
    // Nothing was hedged: the desk is short what the client bought.
    expect(everywhere(FX)).toBe(0n)
    expect(stack.engine.inventory.sizeOf(FX)).toBe(-2_000n)
    expect(stack.engine.books.of(FX).own.inventory).toBe(-2_000n)
    expect(stack.engine.books.balances(FX, 2_000n, 0n)).toBe(true)
  })

  it('hedges what it holds for itself once that has been held for 30 s', async () => {
    await chain.scheduler.advanceBy(STARTING_VALUES.stockHedgeLongestWaitMs + 2_000)
    expect(stack.engine.inventory.sizeOf(FX)).toBe(0n)
    expect(everywhere(FX)).toBe(2_000n)
    expect(stack.engine.books.balances(FX, 2_000n, 2_000n)).toBe(true)
  })

  it("2, the firm quote: a larger order takes one provider's firm price", async () => {
    const result = await during(alice.order({ symbolId: FX, isBuy: true, size: 50_000n }), 1_500)
    if (result.status !== 'filled') throw new Error(result.detail)
    const [fill] = result.fills
    expect(fill).toMatchObject({ path: PATH.firmQuote, size: 50_000n })
    expect(fill?.hedge?.venues).toHaveLength(1)
    const venue = fill?.hedge?.venues[0] ?? ''
    expect(LPS.find((lp) => lp.id === venue)?.firm).toBe(true)
    // The desk keeps its markup of half a basis point over the firm price.
    expect(fill?.price).toBeGreaterThan(fill?.hedge?.avgPx ?? 0n)
    expect(Number(fill?.price) / Number(fill?.hedge?.avgPx) - 1).toBeLessThan(0.0001)
    expect(everywhere(FX)).toBe(52_000n)
  })

  it('4 and 3 together: 350 shares are 300 hedge-first and 50 through the buffer', async () => {
    const result = await during(alice.order({ symbolId: TOYOTA, isBuy: true, size: 350n }), 2_000)
    if (result.status !== 'filled') throw new Error(result.detail)
    expect(result.fills.map((fill) => [fill.path, fill.size])).toEqual([
      [PATH.hedgeFirst, 300n],
      [PATH.inventoryBuffer, 50n],
    ])
    expect((await alice.position(TOYOTA)).size).toBe(350n)
    expect(hedgeAt(['LP-S1'], TOYOTA)).toBe(300n)
    expect(stack.engine.inventory.sizeOf(TOYOTA)).toBe(-50n)
    expect(stack.engine.books.balances(TOYOTA, 350n, 300n)).toBe(true)
  })

  it('1, the internal offset: a later opposite order takes what the desk holds off its book', async () => {
    const bought = await during(alice.order({ symbolId: SONY, isBuy: true, size: 20n }), 1_500)
    if (bought.status !== 'filled') throw new Error(bought.detail)
    expect(bought.fills[0]).toMatchObject({ path: PATH.inventoryBuffer, size: 20n })
    expect(stack.engine.inventory.sizeOf(SONY)).toBe(-20n)

    const sold = await during(bob.order({ symbolId: SONY, isBuy: false, size: 20n }), 1_500)
    if (sold.status !== 'filled') throw new Error(sold.detail)
    expect(sold.fills[0]).toMatchObject({ path: PATH.internalOffset, size: 20n, hedge: null })
    expect(stack.engine.inventory.sizeOf(SONY)).toBe(0n)
    // Two clients, two positions, and not one order to a provider.
    expect((await alice.position(SONY)).size).toBe(20n)
    expect((await bob.position(SONY)).size).toBe(-20n)
    expect(everywhere(SONY)).toBe(0n)
    expect(stack.engine.books.balances(SONY, 0n, 0n)).toBe(true)
    // The seller got less than the buyer paid: the desk kept the spread between them.
    expect(sold.fills[0]?.price).toBeLessThan(bought.fills[0]?.price ?? 0n)
  })

  it('hedges a board lot when the buffer holds more than half of one', async () => {
    const first = await during(alice.order({ symbolId: HITACHI, isBuy: true, size: 30n }), 1_500)
    const second = await during(bob.order({ symbolId: HITACHI, isBuy: true, size: 30n }), 1_500)
    expect(first.status).toBe('filled')
    expect(second.status).toBe('filled')
    await chain.scheduler.advanceBy(2_000)
    // Short 60 was more than half a lot: one lot bought, and the desk is long 40.
    expect(hedgeAt(['LP-S1'], HITACHI)).toBe(100n)
    expect(stack.engine.inventory.sizeOf(HITACHI)).toBe(40n)
    expect(stack.engine.books.balances(HITACHI, 60n, 100n)).toBe(true)
  })

  it('never fills on its own book at a price better than the hedge cost of that moment', () => {
    for (const entry of stack.engine.books.journal) {
      if (entry.kind !== 'clientInternal' || entry.clientPx === undefined) continue
      // The price the client got against the middle of the market at that time: always on the desk's side of it.
      const mid = Number(stack.simulator.market.priceAt(entry.symbolId, entry.timeMs))
      const edge = (Number(entry.clientPx) - mid) * (entry.client > 0n ? 1 : -1)
      expect(edge).toBeGreaterThan(0)
    }
  })

  it('fills at the price after the fixed delay, and goes hedge-first if the price moved in it', async () => {
    // Find a second at whose turn the currency pair moves by more than a basis point.
    const { market } = stack.simulator
    let turn = Math.ceil(chain.scheduler.now() / 1_000) * 1_000 + 5_000
    for (; ; turn += 1_000) {
      const before = Number(market.priceAt(FX, turn - 1))
      const after = Number(market.priceAt(FX, turn))
      if (Math.abs(after / before - 1) > 0.0001) break
    }
    // An order 20 ms before the turn sees one price and is filled 50 ms later, after it.
    await chain.scheduler.advanceTo(turn - 20)
    const seen = stack.engine.indicate(FX, true, 2_000n)
    const moved = await during(
      bob.order({ symbolId: FX, isBuy: true, size: 2_000n, slippageBps: 50n }),
      1_500,
    )
    if (moved.status !== 'filled') throw new Error(moved.detail)
    expect(moved.fills[0]?.path).toBe(PATH.hedgeFirst)
    expect(moved.fills[0]?.price).not.toBe(seen)

    // An order in the middle of a second is filled at the price that still holds 50 ms later.
    await chain.scheduler.advanceTo(turn + 2_300)
    const quiet = await during(bob.order({ symbolId: FX, isBuy: true, size: 2_000n }), 1_500)
    if (quiet.status !== 'filled') throw new Error(quiet.detail)
    expect(quiet.fills[0]?.path).toBe(PATH.inventoryBuffer)
  })

  it('takes the instant paths from an account that keeps beating the desk', async () => {
    for (let fill = 0; fill < 8; fill += 1) stack.engine.scores.record(bob.address, 9)
    const result = await during(bob.order({ symbolId: FX, isBuy: true, size: 2_000n }), 1_500)
    if (result.status !== 'filled') throw new Error(result.detail)
    expect(result.fills[0]?.path).toBe(PATH.firmQuote)
    // Alice's order of the same size still goes through the buffer.
    const other = await during(
      alice.order({ symbolId: FX, isBuy: false, size: 1_000n, reduceOnly: true }),
      1_500,
    )
    if (other.status !== 'filled') throw new Error(other.detail)
    expect([PATH.inventoryBuffer, PATH.internalOffset]).toContain(other.fills[0]?.path)
  })

  it("shuts the buffer for the day once hedging its own book has cost more than the day's budget", async () => {
    const day = Math.floor(
      (chain.scheduler.now() - stack.clock.epochMs) / (stack.clock.daySeconds * 1_000),
    )
    const { incomeUsd, slippageUsd, budgetUsd } = stack.engine.slippage.figures(day)
    expect(incomeUsd).toBeGreaterThan(0n)
    expect(stack.engine.slippage.intact(day)).toBe(true)
    // One loss on the desk's own book that takes the day past its budget.
    stack.engine.slippage.addResult(day, -(budgetUsd - slippageUsd + 1n))
    expect(stack.engine.slippage.intact(day)).toBe(false)
    const result = await during(alice.order({ symbolId: FX, isBuy: true, size: 2_000n }), 1_500)
    if (result.status !== 'filled') throw new Error(result.detail)
    expect(result.fills[0]?.path).toBe(PATH.firmQuote)
    const odd = await during(alice.order({ symbolId: TOYOTA, isBuy: true, size: 30n }), 1_500)
    if (odd.status !== 'filled') throw new Error(odd.detail)
    // The odd shares are hedged too, at the provider that takes any size.
    expect(odd.fills[0]).toMatchObject({ path: PATH.hedgeFirst, size: 30n })
    expect(odd.fills[0]?.hedge?.venues).toEqual(['LP-S2'])
  })

  it('quotes no client a price better than what hedging would cost', () => {
    const view = stack.engine
    for (const [symbolId, size] of [
      [FX, 10_000n],
      [TOYOTA, 300n],
      [SONY, 50n],
    ] as const) {
      // Read the providers through a view of the test's own.
      const books = stack.simulator.quotes
      const levels = (isBuy: boolean) =>
        hedgeLevels(
          isBuy ? 'buy' : 'sell',
          LPS.flatMap((lp) => {
            const book = books.bookOf(lp, instrumentOf(symbolId), chain.scheduler.now())
            return book
              ? [
                  {
                    source: {
                      id: lp.id,
                      sourceClass: lp.sourceClass,
                      tradable: true,
                      commissionBps: lp.commissionBps,
                      lotSize: lp.lotSize,
                      firm: lp.firm,
                      latencyMs: lp.latencyMs,
                    },
                    book: { ...book, sourceId: lp.id },
                  },
                ]
              : []
          }),
        )
      const ask = view.indicate(symbolId, true, size)
      const bid = view.indicate(symbolId, false, size)
      if (ask === null || bid === null) continue
      expect(ask).toBeGreaterThanOrEqual(unitCost('buy', sweep(levels(true), size)))
      expect(bid).toBeLessThanOrEqual(unitCost('sell', sweep(levels(false), size)))
      expect(ask).toBeGreaterThan(bid)
    }
  })
})

/**
 * An order against a position closes it first and opens the rest the other way: two fills,
 * and never one that takes a position through zero. Each fill is tried against the latest
 * block before it is sent, so the second must not go out while the first is still on its
 * way: it would look larger than the position, the contracts would refuse it, and its
 * hedge would have to be undone.
 */
describe('an order that turns a position around', () => {
  let chain: VirtualChain
  let stack: Stack
  let alice: DeskClient
  const log = memoryLogger()
  const during = <T>(work: Promise<T>, ms = 3_000): Promise<T> =>
    whileTimePasses(chain.scheduler, work, ms)
  const wentWrong = (): string[] =>
    log.lines
      .filter(
        (line) =>
          line.event === 'the contracts would refuse a fill' ||
          line.event === 'a hedge went to the error book' ||
          line.event === 'a settlement reverted after its fill was reported',
      )
      .map((line) => line.event)

  beforeAll(async () => {
    chain = await startVirtualChain(NO_LEAST_MARGIN)
    stack = await startStack(chain, chain.scheduler, { logger: log.logger })
    alice = new DeskClient(stack, localAccount('trader: alice'))
    await during(alice.onboard(), 4_000)
    const start = stack.clock.epochMs + 60_400
    if (chain.scheduler.now() < start) await chain.scheduler.advanceTo(start)
  })

  afterAll(async () => {
    stack.stop()
    await chain.stop()
  })

  it('settles both halves when the half that opens is larger than the position it closes', async () => {
    const bought = await during(alice.order({ symbolId: 1, isBuy: true, size: 1_000n }))
    expect(bought.status).toBe('filled')
    expect((await alice.position(1)).size).toBe(1_000n)

    // Sell 21,000 against a long of 1,000: close 1,000, then open a short of 20,000.
    const sold = await during(
      alice.order({ symbolId: 1, isBuy: false, size: 21_000n, slippageBps: 80n }),
      4_000,
    )
    if (sold.status !== 'filled') throw new Error(sold.detail)
    expect(sold.fills.map((fill) => [fill.size, fill.opening])).toEqual([
      [1_000n, false],
      [20_000n, true],
    ])
    expect(sold.unfilled).toBe(0n)
    await chain.scheduler.advanceBy(3_000)
    expect((await alice.position(1)).size).toBe(-20_000n)
    expect(wentWrong()).toEqual([])
    // The two fills are in different blocks: the second went out once the first was in.
    const blocks = await Promise.all(
      sold.fills.map(
        async (fill) =>
          (await chain.public.getTransactionReceipt({ hash: fill.txHash })).blockNumber,
      ),
    )
    expect(blocks[1]).toBeGreaterThan(blocks[0] ?? 0n)
  })

  it('takes two orders of one account in one symbol one after the other, though they came together', async () => {
    // Buy 30,000 against a short of 20,000 and, in the same moment, sell 4,000.
    const [first, second] = await during(
      Promise.all([
        alice.order({ symbolId: 1, isBuy: true, size: 30_000n, slippageBps: 80n }),
        alice.order({ symbolId: 1, isBuy: false, size: 4_000n, slippageBps: 80n }),
      ]),
      6_000,
    )
    expect(first.status).toBe('filled')
    // The second waited for the first. It was filled against what the first left, or it ran out of time
    // in the queue and said so: an order is valid for four seconds.
    if (second.status === 'rejected') expect(second.reason).toBe('RATE_LIMIT')
    await chain.scheduler.advanceBy(3_000)
    expect((await alice.position(1)).size).toBe(second.status === 'filled' ? 6_000n : 10_000n)
    expect(wentWrong()).toEqual([])
    for (const instrument of [1]) {
      const clientNet = await stack.reader.clientNet(BigInt(instrument))
      const hedged = LPS.reduce(
        (sum, lp) => sum + stack.simulator.venue.positionOf(lp.id, instrument),
        0n,
      )
      expect(stack.engine.books.balances(instrument, clientNet, hedged)).toBe(true)
    }
  })
})
