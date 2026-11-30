// A takeover book, and the night after its lock.
//
// The risk kernel adds 50 basis points to every scenario loss for the cost of closing. The whole depth of the stocks'
// synthetic provider, the only one that quotes a stock at night, costs more than that beyond the price. This file plays
// that night on the set-up of G2, with a kernel that runs on: in the night after the lock it buys nothing back, because
// it holds what the session's last look found, a locked stock, and by day the book is bought back inside the allowance.
//
//   day 0  a stock's cap is filled on the short side, as in G2;
//   day 1  the stock sits at its upper limit: nobody is taken over;
//   day 2  it sits at the next upper limit through the session: every short is taken over at the limit. In the night
//          the price comes 150 basis points off the limit and stays there, and the synthetic provider shows its three
//          levels, all inside the band;
//   day 3  the stock opens where day 2 closed, at that limit, and trades.
//
// What it holds:
//   1  in the night of day 2 the kernel holds the stock at stress level 3 and the takeover book is not touched;
//   2  on day 3 the book is bought back by day, and what that costs beyond the price is inside the allowance;
//   3  no share is bought back above the upper end of its day's band;
//   4  the bad debt and the buyback together are inside what the kernel held against the budget on day 0.
//
// What a kernel does that is killed and started in that night is in a-kernel-that-starts-again-between-sessions.test.ts.
// From a replay of the independent review.

import { lockPath, STOCKS, toUsdUp, type Px } from '@desk/params'
import { DEFAULT_VOLATILITY, instrumentOf, lpOf } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const TOYOTA = 3
const SYMBOL = BigInt(TOYOTA)
const TICKS = STOCKS[0]?.tickTable ?? 'narrow'
/** How far under the limit the price comes in the night, in basis points. */
const OFF_BPS = 150n

const sum = (amounts: readonly bigint[]): bigint => amounts.reduce((total, one) => total + one, 0n)

describe('a takeover book and the night after its lock', () => {
  let world: World
  let bots: DeskClient[]
  let limit2: Px

  beforeAll(async () => {
    world = await startWorld({
      volatility: { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 },
    })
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
    // Day 2: at the limit through the session and into the night, then off it and still.
    simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: TOYOTA,
      day: 2,
      waypoints: [
        { at: 0, px: limit2 },
        { at: 0.7, px: limit2 },
        { at: 0.72, px: (limit2 * (10_000n - OFF_BPS)) / 10_000n },
      ],
      quiet: true,
    })
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('is left alone in that night, and bought back by day inside the allowance', async () => {
    await world.goTo(world.at(0, 0.05))
    const budget = (await world.stack.reader.terms(SYMBOL)).budget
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
    const view = await world.stack.kernel.budgets()
    const foreseen = view.figures.bySymbol.get(TOYOTA)?.up.single ?? 0n
    expect(foreseen).toBeLessThanOrEqual(budget)

    // Day 2, the session: every short is taken over at the limit.
    await world.goTo(world.at(2, 0.05))
    expect(await world.takeovers()).toBe(10)
    const taken = (await world.stack.reader.takeoverBook(SYMBOL, false)).size

    // The night: the price is off the limit, and the synthetic provider shows its levels.
    await world.goTo(world.at(2, 0.74))
    const nowMs = world.chain.scheduler.now()
    const bandHigh2 = (await world.stack.reader.terms(SYMBOL)).high
    const asks =
      world.stack.simulator.quotes.bookOf(lpOf('LP-S2'), instrumentOf(TOYOTA), nowMs)?.asks ?? []
    const stress = world.stack.kernel.stressOf(TOYOTA)
    await world.goTo(world.at(2, 0.98))
    const inTheNight = await world.takeoverCloses()
    const leftAfterTheNight = (await world.stack.reader.takeoverBook(SYMBOL, false)).size

    // Day 3: the stock opens where day 2 closed and trades.
    await world.goTo(world.at(3, 0.2))
    const bandHigh3 = (await world.stack.reader.terms(SYMBOL)).high
    const dayPx = world.stack.simulator.market.priceAt(TOYOTA, world.chain.scheduler.now())
    const closes = await world.takeoverCloses()
    const bought = sum(closes.map((close) => close.size))
    const average =
      bought === 0n ? 0n : sum(closes.map((close) => close.size * close.price)) / bought
    const byDayBps = bought === 0n ? 0 : (Number(average - dayPx) / Number(dayPx)) * 10_000
    const aboveTheLimit = sum(
      closes.map((close) =>
        close.price > limit2 ? toUsdUp(close.size * (close.price - limit2), close.fxRate) : 0n,
      ),
    )
    const badDebt = sum((await world.badDebts()).map((debt) => debt.amount))
    // The set-up: the levels were there to buy at, inside the band.
    expect(asks.length).toBeGreaterThan(0)
    expect(asks.every((level) => level.px <= bandHigh2)).toBe(true)
    // 1: the night after the lock, nothing is bought back.
    expect(stress).toBe(3)
    expect(inTheNight).toHaveLength(0)
    expect(leftAfterTheNight).toBe(taken)
    // 2: by day the whole book is bought back inside the allowance.
    expect(bought).toBe(taken)
    expect(byDayBps).toBeLessThan(50)
    // 3: nothing above the upper end of its day's band.
    for (const close of closes) expect(close.price <= bandHigh3).toBe(true)
    // 4: inside what the kernel held on day 0.
    expect(badDebt + aboveTheLimit).toBeLessThan(foreseen)
  }, 600_000)
})
