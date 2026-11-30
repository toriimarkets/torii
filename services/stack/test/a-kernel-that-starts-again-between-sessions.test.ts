// A kernel that starts again between the sessions.
//
// The risk kernel looks at each stock against its limit every five seconds while the exchange trades, and holds what
// the last look found: level 2 from 80% of the limit ("Nothing new is opened"), level 3 while the stock is locked.
// Outside the two sessions it does not look, so over lunch and through the night it holds what the session's last look
// found. It writes that down, and a kernel that is killed and started outside a session holds it again, while it is the
// same day: what the kernel before it refused, it refuses, and what was taken over in a stock locked at the end of a
// session waits for the next one, as it would have.
//
//   L  A stock stands at 90% of its upper limit through the morning of day 1, from the open or walking there, and
//      stays there over lunch. An account that holds nothing in it buys one board lot, or sells one short: in the
//      morning, over lunch, and over lunch again once the kernel has been killed and started. A second stock, away
//      from its limit, is the control.
//   T  A stock's cap is filled on the short side on day 0, the stock is locked on day 1 and day 2, and every short is
//      taken over at the limit of day 2. The stock stays locked into the night, or into lunch, and then comes 1.5% off
//      the limit. There the kernel is killed and started: it buys nothing back before the next session.
//
// From a finding of the independent review, whose replay this is.

import { floorToTick, lockPath, STOCKS, upperLimit, type Px } from '@desk/params'
import { DEFAULT_VOLATILITY, instrumentOf, lpOf } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }
const sum = (amounts: readonly bigint[]): bigint => amounts.reduce((total, one) => total + one, 0n)

describe.each([
  { side: 'buys', isBuy: true, way: 'from the open', walk: false },
  { side: 'sells short', isBuy: false, way: 'from the open', walk: false },
  { side: 'buys', isBuy: true, way: 'walking there through the morning', walk: true },
  { side: 'sells short', isBuy: false, way: 'walking there through the morning', walk: true },
])(
  'L: a kernel that starts again over lunch, and an account that $side a stock at 90% of its limit $way',
  ({ isBuy, walk }) => {
    const NEAR = STOCKS[1]
    const CONTROL = STOCKS[2]
    let world: World
    let alice: DeskClient
    let bob: DeskClient

    const order = async (client: DeskClient, symbolId: number): Promise<string> => {
      const result = await world.during(
        client.order({ symbolId, isBuy, size: 100n, slippageBps: 100n }),
        2_500,
      )
      return result.status === 'rejected' ? `refused: ${result.reason}` : result.status
    }

    beforeAll(async () => {
      if (!NEAR || !CONTROL) throw new Error('no stocks')
      world = await startWorld({ volatility: STILL })
      alice = await world.client('client: alice', 6_000n)
      bob = await world.client('client: bob', 6_000n)
      // Day 1 begins where day 0 closed: with nothing moving, at day 0's base. A scripted day must lie in the future.
      const base = world.stack.simulator.market.dayOf(NEAR.id, 0).basePx
      const high = upperLimit(base, NEAR.tickTable)
      const near: Px = floorToTick(base + ((high - base) * 9n) / 10n, NEAR.tickTable)
      world.stack.simulator.addEvent({
        kind: 'scriptedDay',
        symbolId: NEAR.id,
        day: 1,
        // Walking there, the kernel counts the sides of the stock again on the way, from the price of the moment.
        waypoints: walk
          ? [
              { at: 0, px: base },
              { at: 0.2, px: near },
            ]
          : [{ at: 0, px: near }],
        quiet: true,
      })
    }, 300_000)

    afterAll(async () => {
      await world.stop()
    })

    it('refuses after the restart what it refused before it', async () => {
      if (!NEAR || !CONTROL) throw new Error('no stocks')
      // The morning: the kernel has looked, and the stock has used nine tenths of its limit.
      await world.goTo(world.at(1, walk ? 0.24 : 0.15))
      const morning = await order(alice, NEAR.id)
      const morningControl = await order(bob, CONTROL.id)
      // Lunch, 0.2667 to 0.3333 of the day: the exchange does not trade.
      await world.goTo(world.at(1, 0.275))
      const lunch = await order(alice, NEAR.id)
      world.stack.kill('kernel')
      await world.stack.start('kernel')
      const after: string[] = []
      for (const waitMs of [3_000, 12_000, 30_000, 30_000]) {
        await world.chain.scheduler.advanceBy(waitMs)
        after.push(await order(alice, NEAR.id))
        if (after.at(-1) === 'filled') break
      }
      // The afternoon: the first look.
      await world.goTo(world.at(1, 0.345))
      const afternoon = await order(alice, NEAR.id)
      // The set-up: the kernel that ran on refuses, in the morning and over lunch, and the control trades.
      expect(morning).toBe('refused: NEAR_LIMIT')
      expect(lunch).toBe('refused: NEAR_LIMIT')
      expect(morningControl).toBe('filled')
      expect(afternoon).toBe('refused: NEAR_LIMIT')
      // What it refused before it stopped, it refuses when it starts again.
      expect(
        after,
        'a position was opened over lunch in a stock at 90% of its limit',
      ).not.toContain('filled')
      expect((await alice.position(NEAR.id)).size).toBe(0n)
    }, 600_000)
  },
)

describe.each([
  // Until when the stock sits at its limit, from when it is off it, when the kernel is killed, and how long the rest
  // is watched, in parts of day 2.
  { when: 'the night', at: { locked: 0.7, off: 0.72, kill: 0.74, until: 0.88 } },
  { when: 'lunch', at: { locked: 0.27, off: 0.275, kill: 0.285, until: 0.33 } },
])('T: a kernel that starts again in $when after a lock, and the takeover book', ({ at }) => {
  const TOYOTA = 3
  const SYMBOL = BigInt(TOYOTA)
  const TICKS = STOCKS[0]?.tickTable ?? 'narrow'
  let world: World
  let bots: DeskClient[]
  let limit2: Px

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    const { simulator } = world.stack
    bots = []
    for (let number = 1; number <= 10; number += 1) {
      bots.push(await world.client(`bot ${String(number)}`, 6_000n))
    }
    const base = simulator.market.dayOf(TOYOTA, 0).basePx
    const path = lockPath(base, TICKS, 'tick')
    limit2 = path.up2Px
    simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: TOYOTA,
      day: 1,
      waypoints: [{ at: 0, px: path.up1Px }],
      quiet: true,
    })
    simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: TOYOTA,
      day: 2,
      waypoints: [
        { at: 0, px: limit2 },
        { at: at.locked, px: limit2 },
        { at: at.off, px: (limit2 * 9_850n) / 10_000n },
      ],
      quiet: true,
    })
  }, 300_000)

  afterAll(async () => {
    await world.stop()
  })

  it('buys nothing back that the kernel before it left for the next session', async () => {
    await world.goTo(world.at(0, 0.05))
    for (const bot of bots.slice(0, 9)) {
      const result = await world.during(
        bot.order({ symbolId: TOYOTA, isBuy: false, size: 600n, slippageBps: 60n }),
        2_500,
      )
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    const last = bots[9]
    if (!last) throw new Error('no tenth account')
    for (let lots = 0; lots < 10; lots += 1) {
      const result = await world.during(
        last.order({ symbolId: TOYOTA, isBuy: false, size: 100n, slippageBps: 60n }),
        2_500,
      )
      if (result.status !== 'filled') break
    }
    await world.goTo(world.at(2, 0.05))
    expect(await world.takeovers()).toBe(10)
    const taken = (await world.stack.reader.takeoverBook(SYMBOL, false)).size

    // The price is off the limit, and the kernel that ran through the session holds the stock locked.
    await world.goTo(world.at(2, at.kill))
    const nowMs = world.chain.scheduler.now()
    const asks =
      world.stack.simulator.quotes.bookOf(lpOf('LP-S2'), instrumentOf(TOYOTA), nowMs)?.asks ?? []
    const before = await world.takeoverCloses()
    const levelBefore = world.stack.kernel.stressOf(TOYOTA)
    world.stack.kill('kernel')
    await world.stack.start('kernel')
    await world.chain.scheduler.advanceBy(10_000)
    const levelAfter = world.stack.kernel.stressOf(TOYOTA)
    await world.goTo(world.at(2, at.until))
    const meanwhile = (await world.takeoverCloses()).slice(before.length)
    const left = (await world.stack.reader.takeoverBook(SYMBOL, false)).size
    const bandHigh = (await world.stack.reader.terms(SYMBOL)).high
    // The set-up: a book stood, the provider showed its levels, and the kernel before held the stock locked.
    expect(taken).toBeGreaterThan(0n)
    expect(asks.length).toBeGreaterThan(0)
    expect(levelBefore).toBe(3)
    // The kernel that started again holds it as the one before it did.
    expect(levelAfter).toBe(3)
    // Nothing above the band, whoever buys.
    for (const close of meanwhile) expect(close.price <= bandHigh).toBe(true)
    // As the kernel before it: nothing before the next session.
    expect(sum(meanwhile.map((close) => close.size))).toBe(0n)
    expect(left).toBe(taken)
  }, 900_000)
})
