import { DEFAULT_VOLATILITY } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, deskStatus, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const TOYOTA = 3
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }

/**
 * The places on a side of a stock.
 *
 * A side is counted position by position, and one count must fit one transaction, so a side
 * holds a fixed number of positions: 700 on a deployment, five here. A new position takes a
 * place, adding to a position takes none, and a position that is closed gives its place back.
 * The operator is told when a side is nearly full.
 */
describe('the places on a side of a stock', () => {
  let world: World
  let clients: DeskClient[]

  const buy = (client: DeskClient, size = 100n) =>
    world.during(client.order({ symbolId: TOYOTA, isBuy: true, size, slippageBps: 60n }), 2_500)
  const places = async () =>
    (await apiOf(world.stack).risk()).symbols.find((one) => one.symbolId === TOYOTA)?.places
  const alarms = async () =>
    (await deskStatus(world.stack)).alarms.filter((alarm) => alarm.includes('positions a side'))

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL, sidePositions: 5n })
    clients = []
    for (let index = 0; index < 7; index += 1) {
      clients.push(await world.client(`trader: ${index + 1}`))
    }
    await world.goTo(world.at(0, 0.1))
  }, 180_000)

  afterAll(async () => {
    await world.stop()
  })

  it('says how many positions stand on each side, and nothing while there is room', async () => {
    for (const client of clients.slice(0, 3)) {
      const result = await buy(client)
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    await world.chain.scheduler.advanceBy(6_000)
    expect(await places()).toEqual({ long: 3, short: 0, most: 5 })
    expect(await alarms()).toEqual([])
  })

  it('tells the operator when a side holds four fifths of its places', async () => {
    const fourth = clients[3]
    if (!fourth) throw new Error('no fourth client')
    expect((await buy(fourth)).status).toBe('filled')
    await world.chain.scheduler.advanceBy(6_000)
    expect(await places()).toEqual({ long: 4, short: 0, most: 5 })
    expect(await alarms()).toEqual([
      'The long side of Toyota Motor holds 4 of the 5 positions a side takes: past the last nothing new opens on it.',
    ])
  })

  it('takes a position for the last place, and then no new one', async () => {
    const [fifth, sixth] = clients.slice(4)
    if (!fifth || !sixth) throw new Error('no fifth and sixth client')
    expect((await buy(fifth)).status).toBe('filled')
    const refused = await buy(sixth)
    expect(refused).toMatchObject({ status: 'rejected', reason: 'SIDE_FULL' })
    expect(refused.status === 'rejected' && refused.detail).toContain(
      'Every place on this side of the stock is taken: 5 of 5.',
    )
    await world.chain.scheduler.advanceBy(6_000)
    expect(await alarms()).toEqual([
      'The long side of Toyota Motor holds all 5 positions a side takes: nothing new opens on it until one is closed.',
    ])
  })

  it('adding to a position takes no place, and the other side has places of its own', async () => {
    const [first, , , , , sixth] = clients
    if (!first || !sixth) throw new Error('no first and sixth client')
    expect((await buy(first)).status).toBe('filled')
    expect((await first.position(TOYOTA)).size).toBe(200n)
    const short = await world.during(
      sixth.order({ symbolId: TOYOTA, isBuy: false, size: 100n, slippageBps: 60n }),
      2_500,
    )
    expect(short.status, short.status === 'rejected' ? short.detail : '').toBe('filled')
    await world.chain.scheduler.advanceBy(6_000)
    expect(await places()).toEqual({ long: 5, short: 1, most: 5 })
  })

  it('a position that is closed gives its place back', async () => {
    const [, second, , , , , seventh] = clients
    if (!second || !seventh) throw new Error('no second and seventh client')
    expect((await buy(seventh)).status).toBe('rejected')
    const closed = await world.during(
      second.order({
        symbolId: TOYOTA,
        isBuy: false,
        size: 100n,
        slippageBps: 60n,
        reduceOnly: true,
      }),
      2_500,
    )
    expect(closed.status, closed.status === 'rejected' ? closed.detail : '').toBe('filled')
    const result = await buy(seventh)
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    await world.chain.scheduler.advanceBy(6_000)
    expect(await places()).toEqual({ long: 5, short: 1, most: 5 })
    expect(await world.booksBalance()).toBe(true)
  })
})
