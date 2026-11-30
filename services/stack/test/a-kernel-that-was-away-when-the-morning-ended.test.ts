// A kernel that was away when the morning ended.
//
// A kernel that starts again outside a session holds each stock as the last look of the session that ended found it,
// where the kernel before it ran until that session ended and wrote that look down. It does not hold a look from
// earlier in the session: that is of a price the stock may have left, and nobody looked since.
//
// A stock walks from its base to 90% of its upper limit through the morning of day 1 (a straight line from the open to
// 0.2 of the day) and stays there over lunch. The kernel is killed at 0.17 of the day, while the stock has used about
// three quarters of its limit, under the 80% from which nothing opens, and started over lunch, at 0.275. An account
// that holds nothing in the stock then sells one lot short, or buys one, three times in a minute. In the control the
// kernel runs on and refuses each order, NEAR_LIMIT, as the stock stands at 90%.
//
// What the kernel that ran on refuses over lunch, the one that starts again refuses as well: until it has looked at the
// stock in a session it cannot know that the stock is not near its limit.
//
// From a finding of the independent review, whose replay this is.

import { floorToTick, STOCKS, upperLimit } from '@desk/params'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }

describe.each([
  { who: 'killed at 0.17 of the day', killAt: 0.17, side: 'sells one lot short', isBuy: false },
  { who: 'killed at 0.17 of the day', killAt: 0.17, side: 'buys one lot', isBuy: true },
  { who: 'that runs on', killAt: null, side: 'sells one lot short', isBuy: false },
])('a kernel $who, and an account that $side over lunch', ({ killAt, isBuy }) => {
  const stock = STOCKS[1]
  let world: World
  let alice: DeskClient

  beforeAll(async () => {
    if (!stock) throw new Error('no stock')
    world = await startWorld({ volatility: STILL })
    alice = await world.client('client: alice', 6_000n)
    const base = world.stack.simulator.market.dayOf(stock.id, 0).basePx
    const high = upperLimit(base, stock.tickTable)
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: stock.id,
      day: 1,
      waypoints: [
        { at: 0, px: base },
        { at: 0.2, px: floorToTick(base + ((high - base) * 9n) / 10n, stock.tickTable) },
      ],
      quiet: true,
    })
  }, 300_000)

  afterAll(async () => {
    await world.stop()
  })

  it('opens nothing over lunch in a stock that stands at 90% of its limit', async () => {
    if (!stock) throw new Error('no stock')
    if (killAt !== null) {
      await world.goTo(world.at(1, killAt))
      world.stack.kill('kernel')
    }
    await world.goTo(world.at(1, 0.275))
    if (killAt !== null) await world.stack.start('kernel')
    for (const waitMs of [3_000, 12_000, 30_000]) {
      await world.chain.scheduler.advanceBy(waitMs)
      const result = await world.during(
        alice.order({ symbolId: stock.id, isBuy, size: 100n, slippageBps: 100n }),
        2_500,
      )
      if (result.status === 'filled') break
    }
    expect(
      (await alice.position(stock.id)).size,
      'a position was opened over lunch in a stock at 90% of its limit',
    ).toBe(0n)
  }, 600_000)
})
