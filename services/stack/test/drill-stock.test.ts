import { DEMO, STOCKS } from '@desk/params'
import { calendarFor, type Volatility } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const DRILL = DEMO.drillStockId
const TOYOTA = 3
const SIZE = 100n
/** A market in which no price moves by itself, so that what a test sees is what the test did. */
const STILL: Volatility = {
  stockSessionBps: 0,
  stockNightBps: 0,
  indexBps: 0,
  fxBps: 0,
  stockMarketShare: 0.5,
}
const TOLD =
  "This stock is set aside for the desk's drills: a limit lock is played in it once a day, and only the desk's own labelled bots open positions in it."

/**
 * The stock that is set aside for the limit lock.
 *
 * From a finding of the independent review. A lock is two days at a limit and a gap beyond it.
 * Two accounts that hold the same size long and short in a stock that locks need to know
 * nothing of when: the short is taken over and loses its margin and no more, the long gains the
 * whole move, and the desk pays the difference. The review played it with four accounts and
 * 24,000 of faucet-sized collateral: 5,062.75 gained, 5,201.40 of bad debt booked. The budget of
 * a stock's side bounds what one lock costs, and the calendar plays a lock every real day.
 *
 * So the calendar plays its lock in one stock, and in that stock only the desk's own labelled
 * bots open positions. The risk kernel holds the rule: no contract knows a bot from a client.
 */
describe('the stock that is set aside for the limit lock', () => {
  let world: World
  let long: DeskClient
  let short: DeskClient
  let bot: DeskClient

  const order = (client: DeskClient, symbolId: number, isBuy: boolean, reduceOnly = false) =>
    world.during(client.order({ symbolId, isBuy, size: SIZE, slippageBps: 60n, reduceOnly }), 5_000)

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    long = await world.client('straddle: the long side', 1_000n)
    short = await world.client('straddle: the short side', 1_000n)
    bot = await world.client('bot 1')
    await world.goTo(world.at(0, 0.05))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('is where the calendar plays every lock, and no other stock', () => {
    const locked = new Set<number>()
    for (let day = 0; day < 48 * 20; day += 1) {
      for (const drill of calendarFor('any seed', day)) {
        if (drill.name === 'limit-lock') locked.add(drill.params?.symbolId ?? -1)
      }
    }
    expect([...locked]).toEqual([DRILL])
    expect(STOCKS.some((stock) => stock.id === DRILL)).toBe(true)
  })

  it('takes neither side of a straddle from accounts that are not the desk’s bots', async () => {
    for (const [client, isBuy] of [
      [long, true],
      [short, false],
    ] as const) {
      const refused = await order(client, DRILL, isBuy)
      expect(refused).toMatchObject({ status: 'rejected', reason: 'CLOSE_ONLY', detail: TOLD })
      expect((await client.position(DRILL)).size).toBe(0n)
    }
    // Nothing was locked or hedged for them.
    expect(world.hedged(DRILL)).toBe(0n)
  })

  it('says so to every visitor, and leaves the other stocks as they are', async () => {
    const { symbols } = await apiOf(world.stack).symbols()
    expect(symbols.find((one) => one.id === DRILL)?.opening).toEqual({ open: false, why: TOLD })
    expect(symbols.find((one) => one.id === TOYOTA)?.opening).toEqual({ open: true, why: null })
    // The same straddle in a stock that no drill locks is taken: it costs its spread and gains nothing.
    expect((await order(long, TOYOTA, true)).status).toBe('filled')
    expect((await order(short, TOYOTA, false)).status).toBe('filled')
  })

  it('takes the positions of the desk’s own labelled bots, which are counted in no usage number', async () => {
    const opened = await order(bot, DRILL, true)
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    await world.chain.scheduler.advanceBy(2_000)
    expect((await bot.position(DRILL)).size).toBe(SIZE)
    // And lets it close like any position.
    const closed = await order(bot, DRILL, false, true)
    expect(closed.status, closed.status === 'rejected' ? closed.detail : '').toBe('filled')
    await world.chain.scheduler.advanceBy(2_000)
    expect((await bot.position(DRILL)).size).toBe(0n)
    expect(await world.booksBalance()).toBe(true)
  })
})
