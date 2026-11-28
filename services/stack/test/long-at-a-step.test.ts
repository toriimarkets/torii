import { lowestLongScenario, scenarioFrom, yen } from '@desk/params'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const TOYOTA = 3
const SYMBOL = BigInt(TOYOTA)
const STILL = {
  ...DEFAULT_VOLATILITY,
  fxBps: 0,
  indexBps: 0,
  stockSessionBps: 0,
  stockNightBps: 0,
}
/** When on day 1 the stock falls to 3,600, inside its band, in one second. */
const FALL_AT = 0.2

/**
 * F-39 of the fourth pass, in the kernel's form: the reviewer's
 * `test_ALongNearAStepOfTheLimitsStaysWithinTheShareThroughTheDay` played through the risk kernel.
 *
 * Long and short share one scenario move, the larger of the two, and it steps up where the exchange's
 * limits step. So for a long the scenario from the band's lower end is not the worst a count of the day
 * can meet: the stock closed at 4,118, the day's band runs from 3,418 to 4,818, and the scenario price is
 * 968 from its lower end and 700 from 3,600, where the move steps up. A long of 12,000 shares bought at
 * 4,118 with 76.7% of its value as margin uses nothing at entry and nothing against the lower end, and
 * the contract takes it; after the step to 3,600 it uses 19,757.89 against one account's share of 12,000.
 * The kernel holds a long to the share against the lowest scenario price that a base inside the band
 * gives, so it signs no such long, and what it does sign stays inside the share through the day.
 */
describe('a long near a step of the limits', () => {
  let world: World
  let large: DeskClient

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL, basePx: { [TOYOTA]: yen(4118) } })
    // Day 0 closes where it opens. On day 1 the stock trades there until it falls to 3,600.
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: TOYOTA,
      day: 1,
      waypoints: [
        { at: 0, px: yen(4118) },
        { at: FALL_AT, px: yen(4118) },
        { at: FALL_AT + 1 / 1_800, px: yen(3600) },
      ],
      quiet: true,
    })
    large = await world.client('large', 295_000n)
  }, 240_000)

  afterAll(async () => {
    await world.stop()
  })

  it('has the band of the review on the day of entry, with a step of the limits inside it', async () => {
    await world.goTo(world.at(1, 0.05))
    const terms = await world.stack.reader.terms(SYMBOL)
    expect({ low: terms.low, high: terms.high }).toEqual({ low: yen(3418), high: yen(4818) })
    expect(scenarioFrom(terms.low, 'narrow', 'long').singlePx).toBe(yen(968))
    expect(scenarioFrom(yen(3600), 'narrow', 'long').singlePx).toBe(yen(700))
    expect(
      lowestLongScenario({ lowPx: terms.low, highPx: terms.high }, 'narrow').singlePx,
    ).toBeLessThan(yen(700))
  })

  it('signs no more of the long than fits the share at the lowest scenario price of the day', async () => {
    // The three orders of the review's test, one after the other.
    const refused: string[] = []
    for (let order = 0; order < 3; order += 1) {
      const result = await world.during(
        large.order({ symbolId: TOYOTA, isBuy: true, size: 4_000n, marginBps: 7_670n }),
        2_500,
      )
      if (result.status === 'rejected') refused.push(result.reason)
    }
    // What is refused is refused for one account's share of the budget.
    expect(refused.length).toBeGreaterThan(0)
    expect(refused.every((reason) => reason === 'BUDGET_FULL')).toBe(true)
    const held = (await large.position(TOYOTA)).size
    expect(held).toBeGreaterThan(0n)
    // The contract alone takes all 12,000.
    expect(held).toBeLessThan(12_000n)
    // Nothing of the budget at entry: margin reaches the scenario price of the count.
    expect((await large.position(TOYOTA)).usage).toBe(0n)
  })

  it('leaves the long inside one account’s share once the day has counted it from 3,600', async () => {
    const { reader } = world.stack
    await world.goTo(world.at(1, FALL_AT) + 90_000)
    const terms = await reader.terms(SYMBOL)
    // The kernel has stepped the count to the price of the moment, and the position is counted from there.
    // That price is its mark, a mid of a bid and an ask, which can lie between two prices of the grid: from
    // half a yen under 3,600 the scenario price is 699, under the 700 of the grid, and inside what the
    // kernel held the long against.
    expect(terms.countLow).toBeLessThanOrEqual(yen(700))
    expect(terms.countLow).toBeGreaterThanOrEqual(
      lowestLongScenario({ lowPx: terms.low, highPx: terms.high }, 'narrow').singlePx,
    )
    const position = await reader.position(large.address, SYMBOL)
    expect(BigInt(position.countNumber)).toBe(terms.countNumber)
    console.log(
      `counted from ${String(terms.countBase)} to ${String(terms.countLow)} | held ${String(position.size)} shares | uses ${String(position.usage)} of one account's share of ${String(terms.accountBudget)}`,
    )
    expect(position.usage).toBeGreaterThan(0n)
    expect(position.usage, "one account uses more than one account's share").toBeLessThanOrEqual(
      terms.accountBudget,
    )
  })
})
