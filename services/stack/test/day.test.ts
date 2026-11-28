import type { OrderResult } from '@desk/engine'
import { localAccount, startVirtualChain, type VirtualChain } from '@desk/localchain'
import { daySchedule } from '@desk/params'
import { memoryLogger } from '@desk/runtime'
import { passesByItself } from '@desk/sdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DeskClient, startStack, whileTimePasses, type Stack } from '../src/index.ts'
import { NO_LEAST_MARGIN } from './world.ts'

const TOYOTA = 3
const INDEX = 2
const FX = 1

describe('a simulated day and the one after', () => {
  let chain: VirtualChain
  let stack: Stack
  let alice: DeskClient
  const log = memoryLogger()
  /** The instant `share` of the way through a day. */
  const at = (day: number, share: number): number =>
    stack.clock.epochMs + Math.floor((day + share) * stack.clock.daySeconds * 1_000)

  /** Lets virtual time pass while something is under way. */
  const during = <T>(work: Promise<T>, ms = 3_000): Promise<T> =>
    whileTimePasses(chain.scheduler, work, ms)

  beforeAll(async () => {
    chain = await startVirtualChain(NO_LEAST_MARGIN)
    stack = await startStack(chain, chain.scheduler, { logger: log.logger })
    alice = new DeskClient(stack, localAccount('trader: alice'))
    await during(alice.onboard())
  })

  afterAll(async () => {
    stack.stop()
    await chain.stop()
  })

  it('opens stocks in the day session, with the index and the currency pair beside them', async () => {
    await chain.scheduler.advanceTo(at(0, 0.05))
    for (const [symbolId, size] of [
      [TOYOTA, 100n],
      [INDEX, 2n],
      [FX, 2_000n],
    ] as const) {
      const result = await during(alice.order({ symbolId, isBuy: true, size }))
      expect(
        result.status,
        JSON.stringify(result, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v)),
      ).toBe('filled')
    }
    expect((await alice.position(TOYOTA)).size).toBe(100n)
    expect((await alice.position(INDEX)).size).toBe(2n)
    expect((await alice.position(FX)).size).toBe(2_000n)
  })

  it("announces tomorrow's band before the close", async () => {
    await chain.scheduler.advanceTo(at(0, 0.6) - 2_000)
    const announcements = log.lines.filter((line) => line.event === 'next band announced')
    expect(announcements.length).toBeGreaterThanOrEqual(2)
    const terms = await stack.reader.terms(BigInt(TOYOTA))
    expect(terms.nextHigh).toBeGreaterThan(0n)
    expect(terms.nextLow).toBeLessThan(terms.nextHigh)
  })

  it('at night opens no stock position, and still closes one', async () => {
    await chain.scheduler.advanceTo(at(0, 0.75))
    const opening = await during(alice.order({ symbolId: TOYOTA, isBuy: true, size: 50n }))
    expect(opening).toMatchObject({ status: 'rejected', reason: 'CLOSE_ONLY' })

    const closing = await during(
      alice.order({
        symbolId: TOYOTA,
        isBuy: false,
        size: 40n,
        reduceOnly: true,
        slippageBps: 100n,
      }),
    )
    expect(closing.status).toBe('filled')
    expect((await alice.position(TOYOTA)).size).toBe(60n)

    // Nobody quotes a stock in the minute after the close, and only one provider at night. The positions
    // are carried at their last marks all the same: the desk's capital has not moved onchain.
    expect(await stack.reader.capital()).toBe(2_000_000_000_000n)
    expect(
      log.lines.filter((line) => line.event === 'capital lowered onchain after a loss'),
    ).toEqual([])

    // The index trades through the night.
    const index = await during(alice.order({ symbolId: INDEX, isBuy: true, size: 1n }))
    expect(index.status).toBe('filled')
  })

  it('rolls the day and posts the statement when the next day starts, and only then opens again', async () => {
    await chain.scheduler.advanceTo(at(1, 0) + 500)
    // The day has turned and neither the bands nor the statement are in yet.
    const early = await during(alice.order({ symbolId: INDEX, isBuy: true, size: 1n }), 300)
    expect(early).toMatchObject({ status: 'rejected', reason: 'CLOSE_ONLY' })

    await chain.scheduler.advanceTo(at(1, 0) + 8_000)
    expect(stack.kernel.day.rolledDay).toBe(1)
    expect(await stack.reader.lastAttestedDay()).toBe(0n)
    expect(await stack.reader.upToDate()).toBe(true)
    const terms = await stack.reader.terms(BigInt(TOYOTA))
    expect(terms.bandDay).toBe(1n)
    // The new band rests on the exchange's official close of the day before.
    const close = stack.simulator.market.dayOf(TOYOTA, 0).closePx
    expect((await stack.reader.symbol(BigInt(TOYOTA))).day.base).toBe(close)
    expect(stack.simulator.market.dayOf(TOYOTA, 1).band).toEqual({
      lowPx: terms.low,
      highPx: terms.high,
    })

    const later = await during(alice.order({ symbolId: TOYOTA, isBuy: true, size: 40n }))
    expect(later.status).toBe('filled')
    expect((await alice.position(TOYOTA)).size).toBe(100n)
  })

  it('states the book as it is: what clients hold, what the desk holds against it, and capital', () => {
    const report = stack.recon.reportOf(0)
    if (!report) throw new Error('no statement')
    const toyota = report.symbols[TOYOTA - 1]
    // When the statement went out Alice held 60 shares, hedged in full.
    expect(toyota).toMatchObject({ clientNet: 60n, hedgeNet: 60n, deskInventory: 0n })
    expect(report.symbols[INDEX - 1]).toMatchObject({
      clientNet: 3n,
      hedgeNet: 3n,
      deskInventory: 0n,
    })
    // Capital is two million and the little the desk has earned since, give or take the marks.
    const drift = report.capital.total - 2_000_000_000_000n
    expect(drift > -50_000_000n && drift < 50_000_000n).toBe(true)
    expect(report.capital.inVault).toBeGreaterThan(2_000_000_000_000n - 5_000_000n)
  })
})

/**
 * Before tomorrow's band is announced the risk kernel locks no opening whose lock would still stand
 * when the count of the stock's sides starts. That passes by itself, and the refusal says so: the
 * walk-through's budget drill met it in a rehearsal of a deployment, took it for one that lasts, and
 * filled nothing.
 */
describe('an opening just before a count starts', () => {
  let chain: VirtualChain
  let stack: Stack
  let bob: DeskClient
  const during = <T>(work: Promise<T>, ms = 3_000): Promise<T> =>
    whileTimePasses(chain.scheduler, work, ms)

  beforeAll(async () => {
    chain = await startVirtualChain(NO_LEAST_MARGIN)
    stack = await startStack(chain, chain.scheduler)
    bob = new DeskClient(stack, localAccount('trader: bob'))
    await during(bob.onboard())
  })

  afterAll(async () => {
    stack.stop()
    await chain.stop()
  })

  it('is refused in words that say it passes by itself, and is filled when it is sent again', async () => {
    const { preCloseStartMs } = daySchedule(0, stack.clock)
    // Less than a lock's twenty seconds before the first announcement, which starts a count.
    await chain.scheduler.advanceTo(preCloseStartMs - 10_000)
    const buy = (): Promise<OrderResult> =>
      during(bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n }))
    const refused = await buy()
    if (refused.status !== 'rejected') throw new Error('the opening was filled before the count')
    expect(refused.reason).toBe('CLOSE_ONLY')
    expect(refused.detail).toContain("Tomorrow's band is about to be announced")
    expect(passesByItself(refused)).toBe(true)

    // Sent again while the refusals pass by themselves, as a client does, it is filled once the count is done.
    let result: OrderResult = refused
    for (
      let attempt = 0;
      attempt < 60 && result.status === 'rejected' && passesByItself(result);
      attempt += 1
    ) {
      await chain.scheduler.advanceTo(chain.scheduler.now() + 1_000)
      result = await buy()
    }
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    expect((await bob.position(TOYOTA)).size).toBe(100n)
  })
})
