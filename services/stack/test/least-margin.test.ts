import { deploymentParams, USD_JPY } from '@desk/params'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const TOYOTA = 3
const SONY = 4
const LEAST = deploymentParams().minPositionMargin
const USD = 1_000_000n
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }

/**
 * The least margin a position carries: 1,000 in every symbol, on a desk as it is deployed.
 *
 * A side of a stock holds a fixed number of positions, so that one count of it fits one
 * transaction. A place must therefore cost something, or one grant of the faucet fills a
 * side with positions of a few dollars and nobody else opens there. After a client's own
 * fill a position carries at least this margin, whatever its size.
 */
describe('the least margin a position carries', () => {
  let world: World
  let alice: DeskClient
  let bob: DeskClient

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL, leastMargin: LEAST })
    alice = await world.client('trader: alice')
    bob = await world.client('trader: bob')
    await world.goTo(world.at(0, 0.1))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('is 1,000, and the desk says so with every symbol', async () => {
    expect(LEAST).toBe(1_000n * USD)
    expect((await world.stack.reader.terms(BigInt(TOYOTA))).minMargin).toBe(LEAST)
    expect((await world.stack.reader.terms(BigInt(USD_JPY.id))).minMargin).toBe(LEAST)
  })

  it('a small order that opens a position posts it, which is more than the margin rule asks', async () => {
    // A hundred shares at full leverage would carry about 480.
    const result = await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 60n }),
      2_500,
    )
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    const position = await alice.position(TOYOTA)
    expect(position.margin).toBe(LEAST)
  })

  it('an order names a rate, and the fill posts what is missing of the least margin', async () => {
    // A hundred shares of the stock are worth about 2,750 dollars: a quarter of that is less than 700.
    const result = await world.during(
      bob.order({ symbolId: SONY, isBuy: true, size: 100n, slippageBps: 60n, marginBps: 2_500n }),
      2_500,
    )
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    // Not a dollar more than the least margin, at whatever price the fill came.
    expect((await bob.position(SONY)).margin).toBe(LEAST)
  })

  it('is posted once: an order that adds to the position posts what the margin rule asks of it', async () => {
    const before = await alice.position(TOYOTA)
    const result = await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 60n }),
      2_500,
    )
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    const after = await alice.position(TOYOTA)
    expect(after.size).toBe(200n)
    // A hundred more shares at full leverage carry about 480, and that is what the order posts: the least
    // margin is the position's, and the position has it.
    expect(after.margin - before.margin).toBeGreaterThan(400n * USD)
    expect(after.margin - before.margin).toBeLessThan(520n * USD)
  })

  it('a partial close that would leave less is refused, and closing all of it is not', async () => {
    const half = await world.during(
      alice.order({
        symbolId: TOYOTA,
        isBuy: false,
        size: 100n,
        slippageBps: 60n,
        reduceOnly: true,
      }),
      2_500,
    )
    expect(half).toMatchObject({ status: 'rejected', reason: 'MARGIN_INSUFFICIENT' })
    expect(half.status === 'rejected' && half.detail).toContain('Close more of it, or all of it')
    expect((await alice.position(TOYOTA)).size).toBe(200n)
    // Half of about 1,500 is less than 1,000. Selling fifty leaves three quarters, which is more.
    const some = await world.during(
      alice.order({
        symbolId: TOYOTA,
        isBuy: false,
        size: 50n,
        slippageBps: 60n,
        reduceOnly: true,
      }),
      2_500,
    )
    expect(some.status, some.status === 'rejected' ? some.detail : '').toBe('filled')

    const all = await world.during(
      alice.order({
        symbolId: TOYOTA,
        isBuy: false,
        size: 150n,
        slippageBps: 60n,
        reduceOnly: true,
      }),
      2_500,
    )
    expect(all.status, all.status === 'rejected' ? all.detail : '').toBe('filled')
    expect((await alice.position(TOYOTA)).size).toBe(0n)
    expect(await world.booksBalance()).toBe(true)
  })

  it('holds in the currency pair as in a stock', async () => {
    // Five thousand dollars at 4% would carry 200.
    const result = await world.during(
      alice.order({ symbolId: USD_JPY.id, isBuy: true, size: 5_000n }),
      2_500,
    )
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    expect((await alice.position(USD_JPY.id)).margin).toBe(LEAST)
  })
})
