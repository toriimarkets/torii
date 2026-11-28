import { PATH } from '@desk/sdk'
import { BORROW } from '@desk/sim'
import type { Px } from '@desk/params'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const TOYOTA = 3

/**
 * No borrow, no short.
 *
 * A client's short is the desk's short hedge, and a short hedge needs somebody who lends
 * the stock. The provider that fills at the exchange opens no short once a stock is down
 * 10% from its base price, as the exchange's rule says, until the next day's close. The
 * synthetic provider still does, for as long as it has stock to lend. When neither does,
 * a client's short is refused, unless it only takes off what the desk itself is short.
 */
describe('a short needs a hedge that somebody lends the stock for', () => {
  let world: World
  let bob: DeskClient
  let carol: DeskClient
  let alice: DeskClient
  let erin: DeskClient
  let frank: DeskClient
  let bots: DeskClient[]
  const position = (lpId: string): bigint => world.stack.simulator.venue.positionOf(lpId, TOYOTA)
  const short = async (client: DeskClient, size: bigint) =>
    world.during(client.order({ symbolId: TOYOTA, isBuy: false, size, slippageBps: 80n }), 2_500)

  beforeAll(async () => {
    world = await startWorld()
    const { simulator } = world.stack
    alice = await world.client('trader: alice')
    bob = await world.client('trader: bob')
    carol = await world.client('trader: carol')
    erin = await world.client('trader: erin')
    frank = await world.client('trader: frank')
    bots = []
    for (let number = 1; number <= 10; number += 1) {
      bots.push(await world.client(`bot ${number}`, 8_000n))
    }

    // Day 1: the stock is at its base price for a while, falls 12% in two minutes, and stays there.
    const base: Px = simulator.market.dayOf(TOYOTA, 0).closePx
    const down = (base * 88n) / 100n
    simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: TOYOTA,
      day: 1,
      waypoints: [
        { at: 0, px: simulator.market.dayOf(TOYOTA, 0).nextOpenPx },
        { at: 0.03, px: base },
        { at: 0.06, px: base },
        { at: 0.13, px: down - (down % 10_000n) },
      ],
      quiet: true,
    })
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('is hedged at the exchange while the stock is near its base price', async () => {
    await world.goTo(world.at(1, 0.04))
    expect(world.stack.simulator.venue.shortSaleRestricted(TOYOTA)).toBe(false)
    const result = await short(bob, 100n)
    if (result.status !== 'filled') throw new Error(result.detail)
    expect(result.fills[0]?.hedge?.venues).toEqual(['LP-S1'])
    expect(position('LP-S1')).toBe(-100n)
  })

  it('once the stock is down 10%, the exchange opens no short: the synthetic provider takes the hedge', async () => {
    await world.goTo(world.at(1, 0.2))
    expect(world.stack.simulator.venue.shortSaleRestricted(TOYOTA)).toBe(true)
    const result = await short(carol, 100n)
    if (result.status !== 'filled') throw new Error(result.detail)
    expect(result.fills[0]).toMatchObject({ path: PATH.hedgeFirst, size: 100n })
    expect(result.fills[0]?.hedge?.venues).toEqual(['LP-S2'])
    expect(position('LP-S1')).toBe(-100n)
    expect(position('LP-S2')).toBe(-100n)
  })

  it('still hedges a buy at the exchange: the rule is about short sales', async () => {
    const result = await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n }),
      2_500,
    )
    if (result.status !== 'filled') throw new Error(result.detail)
    expect(result.fills[0]?.hedge?.venues).toEqual(['LP-S1'])
    // The desk bought back the hundred it was short there.
    expect(position('LP-S1')).toBe(0n)
  })

  it('refuses a short when the synthetic provider has lent all it has', async () => {
    const lendable = BORROW['LP-S2']?.shares ?? 0n
    expect(lendable).toBe(5_000n)
    // Labelled bot accounts borrow the rest: four thousand and nine hundred shares. A short that opens on a day
    // the stock has fallen is held to one account's share against the scenario from the upper end of the
    // day's band, far above its price: at full leverage five board lots an account.
    for (const [index, bot] of bots.entries()) {
      const result = await short(bot, index < 9 ? 500n : 400n)
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    expect(position('LP-S2')).toBe(-lendable)

    const refused = await short(erin, 100n)
    expect(refused).toMatchObject({ status: 'rejected', reason: 'HEDGE_UNAVAILABLE' })
    expect((await erin.position(TOYOTA)).size).toBe(0n)
    expect(position('LP-S2')).toBe(-lendable)
    expect(position('LP-S1')).toBe(0n)
  })

  it('fills a short that only takes off what the desk itself is short, with no hedge at all', async () => {
    // In the middle of a second: at its turn the market has just moved, and the providers show it one by one.
    const now = world.chain.scheduler.now()
    await world.goTo(now - (now % 1_000) + 1_400)
    // Erin buys an odd lot. The desk takes it on its own book and is short forty shares.
    const bought = await world.during(
      erin.order({ symbolId: TOYOTA, isBuy: true, size: 40n, slippageBps: 80n }),
      2_500,
    )
    if (bought.status !== 'filled') throw new Error(bought.detail)
    expect(bought.fills[0]).toMatchObject({ path: PATH.inventoryBuffer, hedge: null })
    expect(world.stack.engine.inventory.sizeOf(TOYOTA)).toBe(-40n)

    const after = world.chain.scheduler.now()
    await world.goTo(after - (after % 1_000) + 1_400)
    const sold = await short(frank, 40n)
    if (sold.status !== 'filled') throw new Error(sold.detail)
    expect(sold.fills[0]).toMatchObject({ path: PATH.internalOffset, size: 40n, hedge: null })
    expect((await frank.position(TOYOTA)).size).toBe(-40n)
    expect(world.stack.engine.inventory.sizeOf(TOYOTA)).toBe(0n)
    // One share more than that would need a hedge, and there is none.
    const more = await short(frank, 100n)
    expect(more).toMatchObject({ status: 'rejected', reason: 'HEDGE_UNAVAILABLE' })
    expect(await world.booksBalance()).toBe(true)
  })

  it('charges the shorts what the stock costs to borrow where it was borrowed', async () => {
    await world.goTo(world.at(2, 0) + 40_000)
    const night = (await world.interest()).filter((one) => one.day === 2)
    const of = (client: DeskClient): bigint =>
      night.find((one) => one.account === client.address && one.symbolId === TOYOTA)?.amount ?? 0n
    // All that the desk is short sits with the synthetic provider, whose fee is the higher one.
    // Carol's hundred shares pay it. Frank's forty are covered by Erin's and cost the desk nothing to borrow,
    // but the fee is spread over every share the clients are short.
    expect(of(carol)).toBeGreaterThan(0n)
    expect(of(frank) * 100n).toBeGreaterThan(of(carol) * 39n)
    expect(of(frank) * 100n).toBeLessThan(of(carol) * 41n)
    // A long pays the benchmark rate and the markup, and no borrow fee.
    expect(of(alice)).toBeGreaterThan(0n)
  })
})
