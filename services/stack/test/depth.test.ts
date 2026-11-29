import { DEFAULT_VOLATILITY } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, type DeskApi } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

/*
 * A stock's synthetic provider quotes three levels, each wider than the last, as the index's and the currency pair's
 * providers do: so where it hedges a stock, over lunch and at night when the exchange is closed, the desk's price for a
 * larger size is wider. By day the exchange's book is deep, and a larger size is no cheaper. Above what its providers
 * can hedge the desk quotes no price, and it says the largest size it quotes on each side, and what holds it.
 */

const TOYOTA = 3
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, indexBps: 0, stockSessionBps: 0, stockNightBps: 0 }

describe("the depth of a stock's providers", () => {
  let world: World
  let api: DeskApi

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    api = apiOf(world.stack)
  }, 300_000)

  afterAll(async () => {
    await world.stop()
  })

  /** The desk's quotes of Toyota Motor now, by size. */
  const bySize = async () => {
    const { quotes } = await api.quotes({ symbolId: TOYOTA })
    return new Map(quotes.map(({ quote }) => [quote.size, quote]))
  }
  const largestOf = async () => {
    const toyota = (await api.symbols()).symbols.find((one) => one.id === TOYOTA)
    if (!toyota) throw new Error('Toyota Motor is listed')
    return toyota.largest
  }

  it('prices no larger size cheaper by day, and quotes up to its largest size', async () => {
    await world.goTo(world.at(1, 0.1))
    const quotes = await bySize()
    const [small, middle, large] = [100n, 500n, 2_000n].map((size) => quotes.get(size))
    if (!small || !middle || !large) throw new Error('the desk quotes 100, 500 and 2,000 shares')
    expect(middle.ask).toBeGreaterThanOrEqual(small.ask)
    expect(large.ask).toBeGreaterThanOrEqual(middle.ask)
    expect(middle.bid).toBeLessThanOrEqual(small.bid)
    expect(large.bid).toBeLessThanOrEqual(middle.bid)
    expect(await largestOf()).toEqual({
      buy: { size: 2_000n, by: 'sizes' },
      sell: { size: 2_000n, by: 'sizes' },
    })
  }, 300_000)

  it('over lunch prices a larger size wider, as the levels widen, up to what they hold', async () => {
    await world.goTo(world.at(1, 0.3))
    const quotes = await bySize()
    const [small, middle, large] = [100n, 500n, 2_000n].map((size) => quotes.get(size))
    if (!small || !middle || !large) throw new Error('the desk quotes 100, 500 and 2,000 shares')
    expect(middle.ask).toBeGreaterThan(small.ask)
    expect(middle.bid).toBeLessThan(small.bid)
    expect(large.ask).toBe(0n)
    expect(await largestOf()).toEqual({
      buy: { size: 1_000n, by: 'hedge' },
      sell: { size: 1_000n, by: 'hedge' },
    })
  }, 300_000)

  it('at night quotes what its providers hold, and says that the depth holds it', async () => {
    await world.goTo(world.at(1, 0.7))
    const quotes = await bySize()
    const [small, middle, large] = [100n, 500n, 2_000n].map((size) => quotes.get(size))
    if (!small || !middle || !large) throw new Error('the desk quotes 100, 500 and 2,000 shares')
    expect(middle.ask).toBeGreaterThan(small.ask)
    expect(middle.bid).toBeLessThan(small.bid)
    expect(large.ask).toBe(0n)
    expect(large.bid).toBe(0n)
    expect(await largestOf()).toEqual({
      buy: { size: 500n, by: 'hedge' },
      sell: { size: 500n, by: 'hedge' },
    })
  }, 300_000)
})
