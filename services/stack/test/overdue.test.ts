import { band, STOCKS, tickSize, type Px } from '@desk/params'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { deskStatus, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const TOYOTA = 3
const TICKS = STOCKS[0]?.tickTable ?? 'narrow'

/**
 * The risk kernel decides which positions must be reduced, and the engine carries that out.
 * An engine that has stopped is caught by the kernel's watch. This is the other case: an
 * engine that still answers and does not do what was decided. The kernel finds the same
 * action due at every look, and after a minute it says so, where the operator hears of it.
 */
describe('a forced reduction that the engine does not carry out', () => {
  let world: World
  let alice: DeskClient
  /** The share of the day at which the price has used `used` of the limit, on the way down. */
  const whenUsed = (used: number): number => 0.02 + 0.2 * used
  /** What the engine really does with a forced reduction. */
  let carryOut: World['stack']['engine']['forceReduce']
  const undone = async (): Promise<string[]> =>
    (await deskStatus(world.stack)).alarms.filter((alarm) => alarm.includes('is not done'))

  beforeAll(async () => {
    world = await startWorld()
    const { market } = world.stack.simulator
    alice = await world.client('trader: alice')
    // Day 1 falls in a straight line through the morning, as in G1, but stops after three quarters of
    // the way to the lower limit and rests there: the stock still trades, so a reduction can be done.
    const base = market.dayOf(TOYOTA, 0).closePx
    const low: Px = band(base, TICKS).lowPx
    const rest = base - ((base - low) * 76n) / 100n
    const resting: Px = rest - (rest % tickSize(rest, TICKS))
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: TOYOTA,
      day: 1,
      waypoints: [
        { at: 0, px: market.dayOf(TOYOTA, 0).nextOpenPx },
        { at: whenUsed(0), px: base },
        { at: whenUsed(0.76), px: resting },
        { at: 0.5, px: resting },
      ],
      quiet: true,
    })
    await world.goTo(world.at(1, whenUsed(0)) - 12_000)
    const result = await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 300n }),
      2_500,
    )
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
  }, 60_000)

  afterAll(async () => {
    await world.stop()
  })

  it('is not reported while nothing is due', async () => {
    await world.goTo(world.at(1, whenUsed(0.6)))
    expect(world.stack.kernel.liquidator.overdue()).toEqual([])
    expect(await undone()).toEqual([])
  })

  it('is reported after a minute, by the kernel and in the status the operator is alerted from', async () => {
    const { engine, kernel } = world.stack
    carryOut = engine.forceReduce.bind(engine)
    engine.forceReduce = () => Promise.reject(new Error('the engine does not act'))

    // Past 70% of the limit the long no longer reaches tomorrow's band: a reduction is due.
    await world.goTo(world.at(1, whenUsed(0.74)))
    expect((await alice.position(TOYOTA)).size).toBe(300n)
    // Half a minute later it is still only due.
    await world.goTo(world.at(1, whenUsed(0.74)) + 30_000)
    expect(kernel.liquidator.overdue()).toEqual([])
    expect(await undone()).toEqual([])

    await world.goTo(world.at(1, whenUsed(0.74)) + 75_000)
    const overdue = kernel.liquidator.overdue()
    expect(overdue.map(({ kind, symbolId }) => ({ kind, symbolId }))).toEqual([
      { kind: 'reduce', symbolId: TOYOTA },
    ])
    expect((await kernel.view()).overdue).toEqual(overdue)
    expect(await undone()).toEqual([
      'A forced reduction in Toyota Motor has been due for more than a minute and is not done: the engine has not carried out what the risk kernel decided.',
    ])
    expect((await alice.position(TOYOTA)).size).toBe(300n)
    expect(await world.forced()).toEqual([])
  })

  it('is over once the engine does what was decided', async () => {
    world.stack.engine.forceReduce = carryOut
    await world.goTo(world.at(1, whenUsed(0.74)) + 95_000)
    expect((await alice.position(TOYOTA)).size).toBeLessThan(300n)
    expect(world.stack.kernel.liquidator.overdue()).toEqual([])
    expect(await undone()).toEqual([])
    expect(await world.shortOf(alice, TOYOTA, 'next')).toBeLessThanOrEqual(0n)
    expect(await world.badDebts()).toEqual([])
    expect(await world.booksBalance()).toBe(true)
  })
})
