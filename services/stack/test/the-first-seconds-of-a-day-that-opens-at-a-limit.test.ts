// The first seconds of a day that opens at a limit.
//
// A kernel that runs on begins each day with every stock held as quiet, and learns how a stock stands at the day's
// first look. A day can open at a limit. Nothing opens in such a stock between the morning's open and the first look
// that finds it there: an order is refused in turn because the band of the day is not set, because the side is to be
// counted again, because the first look found the stock near its limit, and because the stock is frozen.
//
// A stock opens day 1 at its upper limit and sits there, with nobody on the other side. Accounts that hold nothing in
// it each send one order when the morning has run for a set time: at the open itself and 250 ms, 500 ms, 1, 1.5, 2, 3,
// 4, 6 and 12 seconds after it. They sell one lot short, or buy one.
//
// From a test of the independent review, which pins what no other test holds.

import { lockPath, STOCKS } from '@desk/params'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }
const AFTER_MS = [0, 250, 500, 1_000, 1_500, 2_000, 3_000, 4_000, 6_000, 12_000]

describe.each([
  { side: 'sells one lot short', isBuy: false },
  { side: 'buys one lot', isBuy: true },
])('the first seconds of a day that opens at a limit, where each account $side', ({ isBuy }) => {
  const stock = STOCKS[1]
  let world: World
  const clients: DeskClient[] = []

  beforeAll(async () => {
    if (!stock) throw new Error('no stock')
    world = await startWorld({ volatility: STILL })
    for (let number = 0; number < AFTER_MS.length; number += 1) {
      clients.push(await world.client(`client ${String(number)}`, 6_000n))
    }
    const base = world.stack.simulator.market.dayOf(stock.id, 0).basePx
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: stock.id,
      day: 1,
      waypoints: [{ at: 0, px: lockPath(base, stock.tickTable, 'tick').up1Px }],
      quiet: true,
    })
  }, 300_000)

  afterAll(async () => {
    await world.stop()
  })

  it('opens nothing in the stock', async () => {
    if (!stock) throw new Error('no stock')
    const open = world.at(1, 0)
    await world.goTo(open - 200)
    const sent: Promise<string>[] = []
    let at = -200
    for (const [index, afterMs] of AFTER_MS.entries()) {
      await world.chain.scheduler.advanceBy(afterMs - at)
      at = afterMs
      const client = clients[index]
      if (!client) throw new Error('no client')
      sent.push(
        client.order({ symbolId: stock.id, isBuy, size: 100n, slippageBps: 100n }).then(
          (result) => result.status,
          (error: unknown) => `error: ${error instanceof Error ? error.message : String(error)}`,
        ),
      )
    }
    await world.chain.scheduler.advanceBy(20_000)
    const answers = await Promise.all(sent)
    const positions: bigint[] = []
    for (const client of clients) positions.push((await client.position(stock.id)).size)
    expect(
      answers.filter((answer) => answer === 'filled'),
      'an order opened a position in a stock at its limit',
    ).toEqual([])
    expect(positions.every((size) => size === 0n)).toBe(true)
  }, 600_000)
})
