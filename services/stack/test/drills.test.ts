import { localAccount, startVirtualChain, type VirtualChain } from '@desk/localchain'
import { memoryLogger } from '@desk/runtime'
import { InvalidRequestError } from '@desk/sdk'
import { LPS } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DeskClient, startStack, whileTimePasses, type Stack } from '../src/index.ts'

const FX = 1
const TOYOTA = 3
const SONY = 4

describe('the drills that need no price limit', () => {
  let chain: VirtualChain
  let stack: Stack
  let alice: DeskClient
  let bob: DeskClient
  const log = memoryLogger()
  const everywhere = (symbolId: number): bigint =>
    LPS.reduce((sum, lp) => sum + stack.simulator.venue.positionOf(lp.id, symbolId), 0n)

  /** Lets virtual time pass while something is under way. */
  const during = <T>(work: Promise<T>, ms = 3_000): Promise<T> =>
    whileTimePasses(chain.scheduler, work, ms)

  beforeAll(async () => {
    chain = await startVirtualChain()
    stack = await startStack(chain, chain.scheduler, { logger: log.logger })
    alice = new DeskClient(stack, localAccount('trader: alice'))
    bob = new DeskClient(stack, localAccount('trader: bob'))
    await during(Promise.all([alice.onboard(), bob.onboard()]), 4_000)
    await chain.scheduler.advanceTo(stack.clock.epochMs + 90_400)
  })

  afterAll(async () => {
    stack.stop()
    await chain.stop()
  })

  describe('a session key', () => {
    const key = localAccount('session key: alice')

    it('signs orders for the client after one signature of the wallet', async () => {
      const registered = await during(alice.startSession(key, 30_000_000_000n), 1_500)
      expect(registered.status).toBe('success')
      const result = await during(alice.order({ symbolId: TOYOTA, isBuy: true, size: 100n }), 2_500)
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
      expect((await alice.position(TOYOTA)).size).toBe(100n)
    })

    it('cannot sign an order larger than its cap', async () => {
      // 250,000 dollars of the currency pair is well over the cap of 30,000 on one order.
      await expect(
        during(alice.order({ symbolId: FX, isBuy: true, size: 250_000n }), 1_500),
      ).rejects.toThrow('larger than its session key allows')
    })

    it('is retired by a revocation it signs itself, and signs nothing after that', async () => {
      const ended = await during(alice.endSession(), 1_500)
      expect(ended.status).toBe('success')
      await expect(
        during(alice.order({ symbolId: TOYOTA, isBuy: true, size: 100n }), 1_500),
      ).rejects.toThrow(InvalidRequestError)
      expect((await alice.position(TOYOTA)).size).toBe(100n)
    })
  })

  describe('one provider quoting 1.5% off for 20 seconds', () => {
    it("does not move the desk's price, is not traded with, and nobody is reduced", async () => {
      const before = stack.engine.indicate(FX, true, 50_000n)
      const now = chain.scheduler.now()
      // The cheapest of the twelve suddenly sells far below everyone else.
      stack.simulator.addEvent({
        kind: 'lpOutlier',
        lpId: 'LP-07',
        fromMs: now,
        toMs: now + 20_000,
        offsetBps: -150,
      })
      const during20s = stack.engine.indicate(FX, true, 50_000n)
      expect(Math.abs(Number(during20s) / Number(before) - 1)).toBeLessThan(0.0002)

      const result = await during(bob.order({ symbolId: FX, isBuy: true, size: 50_000n }), 2_500)
      if (result.status !== 'filled') throw new Error(result.detail)
      expect(result.fills[0]?.hedge?.venues).not.toContain('LP-07')
      expect(stack.simulator.venue.positionOf('LP-07', FX)).toBe(0n)

      // The mark the kernel acts on did not follow the outlier either, so no position was touched.
      await chain.scheduler.advanceBy(12_000)
      expect(log.lines.filter((line) => line.event === 'forced action signed')).toEqual([])
      expect((await bob.position(FX)).size).toBe(50_000n)
    })
  })

  describe('providers rejecting half of the hedge orders for a minute', () => {
    it('means some client orders are rejected, and none is filled without its hedge', async () => {
      const now = chain.scheduler.now()
      stack.simulator.addEvent({
        kind: 'hedgeReject',
        fromMs: now,
        toMs: now + 60_000,
        rejectRate: 0.5,
      })
      const client = new DeskClient(stack, localAccount('trader: carol'))
      await during(client.onboard(), 4_000)
      let held = 0n
      let filled = 0
      let rejected = 0
      // In and out, a board lot at a time: each order needs a hedge of its own, to open or to close.
      for (let attempt = 0; attempt < 14; attempt += 1) {
        const isBuy = held === 0n
        const result = await during(
          client.order({ symbolId: SONY, isBuy, size: 100n, slippageBps: 80n, reduceOnly: !isBuy }),
          2_500,
        )
        if (result.status === 'filled') {
          filled += 1
          held += isBuy ? 100n : -100n
        } else if (result.reason === 'CLOSE_ONLY') {
          // Not the drill's doing: the price moved an eighth of the day's limit, and for a moment nothing
          // opens in the stock while its sides are counted again.
          expect(isBuy).toBe(true)
          expect(result.detail).toContain('It is being counted again.')
        } else {
          rejected += 1
          expect(result.reason).toBe('HEDGE_UNAVAILABLE')
        }
        // After every order, filled or not: what the client holds is what the desk holds against it.
        expect((await client.position(SONY)).size).toBe(held)
        expect(everywhere(SONY)).toBe(held)
        expect(stack.engine.books.balances(SONY, held, held)).toBe(true)
      }
      // With one retry each, about a quarter fail. The seed decides how many: at least one, not all.
      expect(rejected).toBeGreaterThan(0)
      expect(filled).toBeGreaterThan(0)
      expect(stack.engine.books.ownTotal(SONY)).toBe(0n)
      await chain.scheduler.advanceBy(40_000)
    })
  })

  describe('a pending withdrawal', () => {
    it('counts as collateral that is not there: no order can be opened on it', async () => {
      const client = new DeskClient(stack, localAccount('trader: dave'))
      await during(client.onboard(), 4_000)
      const requested = await during(client.requestWithdraw(3_800_000_000n), 1_500)
      expect(requested.status).toBe('success')
      // 1,200 are left to trade on. 300 shares need about 1,430 of margin.
      const result = await during(
        client.order({ symbolId: TOYOTA, isBuy: true, size: 300n }),
        2_500,
      )
      expect(result).toMatchObject({ status: 'rejected', reason: 'MARGIN_INSUFFICIENT' })
      // A small order in the currency pair fits what is left: it posts the least margin a position carries.
      const small = await during(client.order({ symbolId: FX, isBuy: true, size: 2_000n }), 2_500)
      expect(small.status).toBe('filled')
      expect((await client.position(FX)).margin).toBe(1_000_000_000n)

      // After the delay anyone may have the withdrawal paid. The margin of the open position stays behind.
      await chain.scheduler.advanceBy(60_000)
      const paid = await during(client.executeWithdraw(), 1_500)
      expect(paid.status).toBe('success')
      expect(await stack.reader.balanceOf(client.address)).toBe(3_800_000_000n)
      expect((await client.position(FX)).size).toBe(2_000n)
      expect(await stack.reader.locked(client.address)).toBeGreaterThan(0n)
    })
  })
})
