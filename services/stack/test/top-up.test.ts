import { localAccount } from '@desk/localchain'
import { STOCKS, tickSize, type Px } from '@desk/params'
import { hashMarginAdd } from '@desk/sdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const TOYOTA = 3
const SYMBOL = BigInt(TOYOTA)
const USD = 1_000_000n
const TICKS = STOCKS[0]?.tickTable ?? 'narrow'
const onTick = (px: Px): Px => px - (px % tickSize(px, TICKS))

/**
 * A margin top-up before the close.
 *
 * A position at full leverage reaches the far end of today's band and no further. On a day
 * the stock falls, tomorrow's band lies lower, and before the close the desk takes off what
 * a long cannot carry there. The open API says of each position what its margin lacks and
 * what to add. A client who adds it keeps the position whole.
 */
describe('a margin top-up before the close', () => {
  let world: World
  let api: DeskApi
  let alice: DeskClient
  let bob: DeskClient
  /** The close of the stock's day session on day 1. */
  let close: number

  const positionOf = async (client: DeskClient) => {
    const view = await api.account(client.address)
    const position = view.positions.find((one) => one.symbolId === TOYOTA)
    if (!position) throw new Error('no position in the stock')
    return { view, position }
  }

  beforeAll(async () => {
    world = await startWorld()
    api = apiOf(world.stack)
    const { market } = world.stack.simulator
    alice = await world.client('trader: alice')
    bob = await world.client('trader: bob')
    close = world.at(1, 0.6)
    // Day 1 opens where the night left the price, is back at the close of day 0 soon after, and
    // falls 4% in a straight line through the day session. That is a fifth of the limit: no
    // check comes early.
    const base = market.dayOf(TOYOTA, 0).closePx
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: TOYOTA,
      day: 1,
      waypoints: [
        { at: 0, px: market.dayOf(TOYOTA, 0).nextOpenPx },
        { at: 0.02, px: base },
        { at: 0.5, px: onTick((base * 96n) / 100n) },
      ],
      quiet: true,
    })
  }, 60_000)

  afterAll(async () => {
    await world.stop()
  })

  it("lacks nothing at full leverage while tomorrow's band is not announced", async () => {
    await world.goTo(world.at(1, 0.03))
    for (const client of [alice, bob]) {
      const result = await world.during(
        client.order({ symbolId: TOYOTA, isBuy: true, size: 100n }),
        2_500,
      )
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    await world.chain.scheduler.advanceBy(2_000)
    const { position } = await positionOf(alice)
    expect(position).toMatchObject({ size: 100n, marginShort: 0n, shortOf: null, topUp: 0n })
    // The index has no such rule, whatever its margin.
    expect((await world.stack.reader.terms(SYMBOL)).nextHigh).toBe(0n)
  })

  it("says what is lacking once tomorrow's band is announced, and what to add", async () => {
    // The band is announced a minute and a half before the close, from the price then.
    await world.goTo(close - 75_000)
    const terms = await world.stack.reader.terms(SYMBOL)
    expect(terms.nextLow).toBeGreaterThan(0n)
    expect(terms.nextLow).toBeLessThan(terms.low)
    // Nothing was taken off yet: that comes a quarter of a minute before the close.
    expect(await world.forced()).toEqual([])

    const { position } = await positionOf(alice)
    expect(position.marginShort).toBeGreaterThan(0n)
    expect(position.marginShort).toBe(await world.shortOf(alice, TOYOTA, 'next'))
    expect(position.shortOf).toEqual({ band: 'tomorrow', limit: terms.nextLow })
    // What to add is more than what is lacking, by room for the band to move once more, in whole tens.
    expect(position.topUp).toBeGreaterThan(position.marginShort)
    expect(position.topUp).toBeLessThan(position.marginShort + 60n * USD)
    expect(position.topUp % (10n * USD)).toBe(0n)
  })

  it('keeps whole the position whose owner adds it, and takes off the other', async () => {
    const { position, view } = await positionOf(alice)
    expect(view.available).toBeGreaterThan(position.topUp)
    // Alice adds it through the open API. Her wallet signs, and the relayer sends.
    const request = {
      trader: alice.address,
      symbolId: SYMBOL,
      amount: position.topUp,
      nonce: 7n,
      deadline: BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + 600),
    }
    const signature = await localAccount('trader: alice').sign({
      hash: hashMarginAdd(api.config().domains.settlement, request),
    })
    const added = await world.during(
      api.addMargin(JSON.parse(toJson({ request, signature }))),
      1_500,
    )
    expect(added.status).toBe('success')

    const after = await positionOf(alice)
    expect(after.position.margin).toBe(position.margin + position.topUp)
    expect(after.position).toMatchObject({ marginShort: 0n, shortOf: null, topUp: 0n })
    expect(after.view.free).toBe(view.free - position.topUp)
    // Bob did nothing, and is still short.
    expect((await positionOf(bob)).position.marginShort).toBeGreaterThan(0n)

    // Past the close: the desk took off part of Bob's position and none of Alice's.
    await world.goTo(close + 5_000)
    const reduced = await world.forced()
    expect(reduced.filter((one) => one.account === alice.address)).toEqual([])
    expect(reduced.filter((one) => one.account === bob.address).length).toBeGreaterThan(0)
    expect((await alice.position(TOYOTA)).size).toBe(100n)
    expect((await bob.position(TOYOTA)).size).toBeLessThan(100n)
    expect((await bob.position(TOYOTA)).size).toBeGreaterThan(0n)
    // Both reach tomorrow's band now, each in its own way, and nothing is owed.
    expect(await world.shortOf(alice, TOYOTA, 'next')).toBeLessThanOrEqual(0n)
    expect(await world.shortOf(bob, TOYOTA, 'next')).toBeLessThanOrEqual(0n)
    expect(await world.badDebts()).toEqual([])
  })
})
