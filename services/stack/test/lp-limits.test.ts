import { RISK, STOCKS, USD_JPY } from '@desk/params'
import type { RelayApi } from '@desk/relayer'
import type { HedgeVenue } from '@desk/sdk'
import { lpOf, LPS } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { deskStatus, type DeskClient } from '../src/index.ts'
import { fillCap, startWorld, type World } from './world.ts'

const TOYOTA = 3

/**
 * A liquidity provider lets the desk use so much margin. The desk allows itself 60% of
 * that: a provider at that share takes no hedge that adds to its margin, and the hedge
 * goes to another provider or does not happen. A hedge that takes margin off it still goes
 * there.
 *
 * With the caps of the demo no provider comes near the share, so here the engine is shown
 * margin accounts that are fuller than they are.
 */
describe('the share of a margin account the desk allows itself', () => {
  let world: World
  let alice: DeskClient
  /** A labelled team account with the collateral for a large order. */
  let bot: DeskClient
  /** Margin the engine is told a provider holds on top of what it really holds, in JPY x 1e4. */
  const pretended = new Map<string, bigint>()
  const shareOf = (lpId: string): bigint =>
    (lpOf(lpId).marginLimitJpy * 10_000n * RISK.lpMaxMarginUseBps) / 10_000n
  const buy = (symbolId: number, size: bigint) =>
    world.during(alice.order({ symbolId, isBuy: true, size, slippageBps: 80n }), 2_500)

  beforeAll(async () => {
    world = await startWorld({
      engineVenue: (inner): HedgeVenue => ({
        ...inner,
        margin: (venue, change) => {
          const real = inner.margin(venue, change)
          return { usedPx: real.usedPx + (pretended.get(venue) ?? 0n), limitPx: real.limitPx }
        },
      }),
    })
    alice = await world.client('trader: alice')
    bot = await world.client('bot 1', 10_000n)
    await world.goTo(world.at(0, 0.05))
  }, 60_000)

  afterAll(async () => {
    await world.stop()
  })

  it('is 60% of what a provider lets the desk use', () => {
    expect(RISK.lpMaxMarginUseBps).toBe(6_000n)
    // 360 million yen of the 600 million at the provider that fills at the exchange.
    expect(shareOf('LP-S1')).toBe(360_000_000n * 10_000n)
  })

  it('hedges with the provider that has room', async () => {
    const result = await buy(TOYOTA, 100n)
    if (result.status !== 'filled') throw new Error(result.detail)
    expect(result.fills[0]?.hedge?.venues).toEqual(['LP-S1'])
  })

  it('sends a hedge elsewhere once a provider is at the share, and says so', async () => {
    // A hundred shares more would take the provider past the share by a few thousand yen.
    pretended.set('LP-S1', shareOf('LP-S1') - world.stack.simulator.venue.marginOf('LP-S1').usedPx)
    const result = await buy(TOYOTA, 100n)
    if (result.status !== 'filled') throw new Error(result.detail)
    expect(result.fills[0]?.hedge?.venues).toEqual(['LP-S2'])
    const said = world.lines.filter(
      (line) =>
        line.event === 'a provider is at the share of its margin account the desk allows itself',
    )
    expect(said.length).toBeGreaterThanOrEqual(1)
    expect(said.every((line) => line.fields.venue === 'LP-S1')).toBe(true)
  })

  it('still sends it a hedge that takes margin off it', async () => {
    const before = world.stack.simulator.venue.positionOf('LP-S1', TOYOTA)
    expect(before).toBe(100n)
    const result = await world.during(
      alice.order({
        symbolId: TOYOTA,
        isBuy: false,
        size: 100n,
        reduceOnly: true,
        slippageBps: 80n,
      }),
      2_500,
    )
    if (result.status !== 'filled') throw new Error(result.detail)
    expect(result.fills[0]?.hedge?.venues).toEqual(['LP-S1'])
    expect(world.stack.simulator.venue.positionOf('LP-S1', TOYOTA)).toBe(0n)
  })

  it('takes no order it could only hedge with providers at the share', async () => {
    pretended.set('LP-S1', shareOf('LP-S1'))
    pretended.set('LP-S2', shareOf('LP-S2'))
    // What the desk shows a client says so: there is no price for a buy.
    expect(world.stack.engine.indicate(TOYOTA, true, 100n)).toBeNull()
    const mark = world.stack.engine.markOf(TOYOTA).px ?? 0n
    const result = await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 100n, worstPrice: (mark * 101n) / 100n }),
      2_500,
    )
    expect(result).toMatchObject({ status: 'rejected', reason: 'HEDGE_UNAVAILABLE' })
    // A sale still has one: it would take margin off the provider the desk is long with.
    expect(world.stack.engine.indicate(TOYOTA, false, 100n)).not.toBeNull()
    pretended.clear()
  })

  it('hedges an order in the currency pair with the providers that have room, not with the tightest', async () => {
    const full = ['LP-01', 'LP-04', 'LP-07', 'LP-08']
    for (const lpId of full) pretended.set(lpId, shareOf(lpId))
    // The four providers with the tightest prices are at the share. One account may be long about 176,000
    // dollars: a fifth of the budget, at 6.8% of what its yen are worth.
    const result = await world.during(
      bot.order({ symbolId: USD_JPY.id, isBuy: true, size: 170_000n, slippageBps: 80n }),
      2_500,
    )
    if (result.status !== 'filled') throw new Error(result.detail)
    const venues = result.fills.flatMap((fill) => fill.hedge?.venues ?? [])
    expect(venues.length).toBeGreaterThan(0)
    for (const lpId of full) expect(venues).not.toContain(lpId)
    pretended.clear()
  })

  it("shows each provider's use of its margin account", async () => {
    const status = await deskStatus(world.stack)
    expect(status.providers.length).toBeGreaterThan(0)
    // With the caps of the demo no provider is anywhere near the share.
    expect(status.providers.every((one) => one.marginUseBps < 600n)).toBe(true)
    expect(status.alarms.filter((alarm) => alarm.includes('holds margin'))).toEqual([])
  })
})

/**
 * One provider's share of the hedges of an asset class: its part of the gross open hedge
 * notional, at the mark. In a class that three providers or more hedge, the currency pair's
 * and the index's, a provider takes of a hedge only what leaves it, once its own leg is done,
 * with no more than half of the class with that leg in it, or than the floor of 100,000 if
 * that is more. A provider with no room left takes no hedge that adds to what it holds. Stocks
 * have two providers of different kinds, and there the limit is not enforced.
 *
 * From findings of the independent review. First the share was looked at before a hedge and not
 * after it: a provider under half of a class could take a hedge of any size. Then it was judged
 * as if the whole hedge landed, which leaves a provider with far more than half when only its own
 * leg does; and with 200,000 or less in a class it was not in force at all.
 *
 * The orders here are those of labelled team accounts. No public statistic counts them.
 */
describe("one provider's share of the hedges of an asset class", () => {
  let world: World
  let bots: DeskClient[]
  /** Margin the engine is told a provider holds on top of what it really holds, in JPY x 1e4. */
  const pretended = new Map<string, bigint>()
  const USD = 1_000_000n
  /** What a provider may hold of a class whatever its share: the engine's starting value. */
  const FLOOR = 100_000n * USD
  const fxHedges = () => world.stack.engine.hedgeShares().fx
  /** The provider that holds the largest part of the currency pair's hedges, and that part. */
  const largest = (): { lpId: string; part: bigint } => {
    let top = { lpId: '', part: 0n }
    for (const [lpId, part] of fxHedges().byVenue) if (part > top.part) top = { lpId, part }
    return top
  }
  /** The providers of the currency pair whose quotes are firm. */
  const FIRM = LPS.filter((lp) => lp.quotes === 'fxAndIndex' && lp.firm).map((lp) => lp.id)
  /**
   * Trades in the currency pair, and holds every provider that took a leg of the hedge to the rule:
   * once its own leg was done it held no more than the floor, or than half of the class with that leg
   * in it. A provider whose exposure the hedge took off is not asked about.
   */
  const trade = async (
    bot: DeskClient | undefined,
    isBuy: boolean,
    size: bigint,
    close = false,
  ) => {
    if (!bot) throw new Error('no such bot')
    const before = fxHedges()
    const result = await world.during(
      bot.order({ symbolId: USD_JPY.id, isBuy, size, slippageBps: 80n, reduceOnly: close }),
      2_500,
    )
    if (result.status !== 'filled') throw new Error(`${result.reason}: ${result.detail}`)
    for (const [lpId, part] of fxHedges().byVenue) {
      const leg = part - (before.byVenue.get(lpId) ?? 0n)
      if (leg > 0n) expect(part <= FLOOR || part * 2n <= before.total + leg).toBe(true)
    }
    return result.fills.flatMap((fill) => fill.hedge?.venues ?? [])
  }

  beforeAll(async () => {
    world = await startWorld({
      // The price of the currency pair stands still, so that a notional is the dollars that were traded.
      volatility: {
        stockSessionBps: 0,
        stockNightBps: 0,
        indexBps: 0,
        fxBps: 0,
        stockMarketShare: 0.5,
      },
      engineVenue: (inner): HedgeVenue => ({
        ...inner,
        margin: (venue, change) => {
          const real = inner.margin(venue, change)
          return { usedPx: real.usedPx + (pretended.get(venue) ?? 0n), limitPx: real.limitPx }
        },
      }),
    })
    // One account's share of a stock's budget is held against the scenario from the far end of the day's band:
    // at full leverage eight board lots of a long, so seven accounts fill a cap.
    bots = []
    for (let number = 1; number <= 10; number += 1) {
      bots.push(await world.client(`bot ${number}`, 25_000n))
    }
    await world.goTo(world.at(0, 0.05))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  /** Shows a provider with a margin account at the desk's share: no hedge that adds to its margin goes there. */
  const atTheShare = (lpId: string): void => {
    const lp = lpOf(lpId)
    pretended.set(
      lpId,
      (lp.marginLimitJpy * 10_000n * RISK.lpMaxMarginUseBps) / 10_000n -
        world.stack.simulator.venue.marginOf(lpId).usedPx,
    )
  }

  /** The provider that took the floor of the first hedge. */
  let atFloor = ''

  it('holds in a class that holds nothing yet: the first hedge goes to one provider as far as the floor, the rest to the next', async () => {
    // A firm quote covers the 150,000, but no provider has room for all of it: the order is hedged first,
    // and the provider with the best price takes the floor of it.
    const first = await trade(bots[0], true, 150_000n)
    expect(first).toHaveLength(2)
    expect(fxHedges().total).toBe(150_000n * USD)
    const top = largest()
    expect(top.part).toBe(FLOOR)
    atFloor = top.lpId
    expect(fxHedges().byVenue.get(first.find((lpId) => lpId !== top.lpId) ?? '')).toBe(
      50_000n * USD,
    )

    const status = await deskStatus(world.stack)
    expect(status.hedges.find((one) => one.assetClass === 'fx')).toMatchObject({
      providers: 12,
      limitInForce: true,
      notional: 150_000n * USD,
      note: "The 50% limit is in force: a provider takes of a hedge only what leaves it, once its own leg is done, with no more than 50% of the currency pair's hedges, or 100,000 if that is more. One at its limit takes no hedge that adds to what it holds.",
    })
    // It holds two thirds of the class, and the floor: it is at its limit.
    expect(status.providers.find((one) => one.lpId === top.lpId)?.shares).toEqual([
      { assetClass: 'fx', notional: FLOOR, shareBps: 6_666n, atLimit: true },
    ])
  })

  it('sends a hedge elsewhere while a provider has no room, and says so', async () => {
    const venues = await trade(bots[1], true, 170_000n)
    expect(venues.length).toBeGreaterThan(0)
    expect(venues).not.toContain(atFloor)
    const said = world.lines.filter(
      (line) =>
        line.event ===
        'a provider holds as much of the hedges of its asset class as one provider may',
    )
    expect(said.length).toBeGreaterThanOrEqual(1)
    expect(said.every((line) => line.fields.venue === atFloor)).toBe(true)
    expect(fxHedges().total).toBe(320_000n * USD)
    expect(fxHedges().byVenue.get(atFloor)).toBe(FLOOR)
  })

  it('judges a provider by its own leg: of a hedge it takes what leaves it at half of the class with that leg in it', async () => {
    // 100,000 of 320,000: room for 120,000 more. Judged as if all of a hedge of 170,000 landed, it would
    // be given 145,000, and hold 245,000 of 465,000 if only its own leg did: 52.7%.
    // The firm providers' accounts are at the desk's share, so the order is hedged first, and the provider
    // with the best price is offered its room before anybody else.
    for (const lpId of FIRM) atTheShare(lpId)
    const venues = await trade(bots[2], true, 170_000n)
    pretended.clear()
    expect(venues).toContain(atFloor)
    expect(fxHedges().byVenue.get(atFloor)).toBe(220_000n * USD)
    // Exactly half of the class with its own leg in it: 220,000 of 320,000 and 120,000.
    expect(220_000n * 2n).toBe(320_000n + 120_000n)
    expect(fxHedges().total).toBe(490_000n * USD)
    expect(await world.booksBalance()).toBe(true)
  })

  it('is not enforced for stocks: two providers of different kinds hedge them', async () => {
    // Two caps on the long side are some 235,000 dollars of hedges, all in board lots at the provider that
    // fills at the exchange.
    const [toyota, mufg, , , , softbank] = STOCKS
    if (!toyota || !mufg || !softbank) throw new Error('no such stock')
    for (const stock of [toyota, mufg]) await fillCap(world, bots, stock.id, true, 100n)
    const stocks = world.stack.engine.hedgeShares().stock
    expect(stocks.total).toBeGreaterThan(220_000n * USD)
    expect((stocks.byVenue.get('LP-S1') ?? 0n) * 100n).toBeGreaterThan(stocks.total * 99n)

    const status = await deskStatus(world.stack)
    expect(status.hedges.find((one) => one.assetClass === 'stock')).toMatchObject({
      providers: 2,
      limitInForce: false,
      note: 'The 50% limit is not enforced: two providers hedge stocks, of different kinds, and half each would send orders to the wider price. What binds here is the margin each provider lets the desk use and the stock it has to lend.',
    })
    const share = status.providers
      .find((one) => one.lpId === 'LP-S1')
      ?.shares.find((one) => one.assetClass === 'stock')
    expect(share?.shareBps).toBeGreaterThan(9_900n)
    expect(share?.atLimit).toBe(false)

    // The next board lot of another stock goes to the same provider: its price is the better one.
    const result = await world.during(
      bots[0]?.order({ symbolId: softbank.id, isBuy: true, size: 100n, slippageBps: 80n }) ??
        Promise.reject(new Error('no bot')),
      2_500,
    )
    if (result.status !== 'filled') throw new Error(result.detail)
    expect(result.fills[0]?.hedge?.venues).toEqual(['LP-S1'])
    expect(await world.booksBalance()).toBe(true)
  }, 120_000)
})

/**
 * The limit on one provider's share is on what adds to what it holds. A hedge that takes exposure off a
 * provider goes there whatever its share, and nothing is moved between providers to bring a share down.
 */
describe('a hedge that takes exposure off a provider at its limit', () => {
  let world: World
  /** Margin the engine is told a provider holds on top of what it really holds, in JPY x 1e4. */
  const pretended = new Map<string, bigint>()
  const USD = 1_000_000n

  beforeAll(async () => {
    world = await startWorld({
      volatility: {
        stockSessionBps: 0,
        stockNightBps: 0,
        indexBps: 0,
        fxBps: 0,
        stockMarketShare: 0.5,
      },
      engineVenue: (inner): HedgeVenue => ({
        ...inner,
        margin: (venue, change) => {
          const real = inner.margin(venue, change)
          return { usedPx: real.usedPx + (pretended.get(venue) ?? 0n), limitPx: real.limitPx }
        },
      }),
    })
    await world.goTo(world.at(0, 0.05))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('still goes there', async () => {
    const bot = await world.client('bot 1', 25_000n)
    const order = async (isBuy: boolean, size: bigint, reduceOnly = false): Promise<string[]> => {
      const result = await world.during(
        bot.order({ symbolId: USD_JPY.id, isBuy, size, slippageBps: 80n, reduceOnly }),
        2_500,
      )
      if (result.status !== 'filled') throw new Error(`${result.reason}: ${result.detail}`)
      return result.fills.flatMap((fill) => fill.hedge?.venues ?? [])
    }
    await order(true, 150_000n)
    // 100,000 of 150,000 at the provider with the best price: the floor, and two thirds. It is at its limit.
    const { byVenue } = world.stack.engine.hedgeShares().fx
    const [top] = [...byVenue].filter(([, part]) => part === 100_000n * USD).map(([lpId]) => lpId)
    if (!top) throw new Error('no provider took the floor')
    const status = await deskStatus(world.stack)
    expect(
      status.providers
        .find((one) => one.lpId === top)
        ?.shares.find((one) => one.assetClass === 'fx')?.atLimit,
    ).toBe(true)

    // Every other provider is shown with a margin account at the desk's share. A sale of 120,000 leaves
    // each of them short by more than it is long now, which adds to its margin, so none of them can take
    // it. The provider at its limit can: it takes its 100,000 long to 20,000 short.
    for (const lp of LPS) {
      if (lp.id === top || lp.quotes !== 'fxAndIndex') continue
      pretended.set(
        lp.id,
        (lp.marginLimitJpy * 10_000n * RISK.lpMaxMarginUseBps) / 10_000n -
          world.stack.simulator.venue.marginOf(lp.id).usedPx,
      )
    }
    const venues = await order(false, 120_000n, true)
    pretended.clear()
    expect(venues).toEqual([top])
    expect(world.stack.simulator.venue.positionOf(top, USD_JPY.id)).toBe(-20_000n)
  })
})

/**
 * A firm quote is filled as shown, for its whole size. So a provider that has room for only a part of a
 * hedge takes none of it at a firm quote, and an order goes to a firm quote only where one fits whole
 * in its provider's room: otherwise it is hedged first, each provider taking what it has room for.
 */
describe('a firm quote and the room of its provider', () => {
  let world: World
  const USD = 1_000_000n
  const fxHedges = () => world.stack.engine.hedgeShares().fx
  const buy = async (label: string, size: bigint): Promise<string[]> => {
    const bot = await world.client(label, 25_000n)
    const result = await world.during(
      bot.order({ symbolId: USD_JPY.id, isBuy: true, size, slippageBps: 80n }),
      2_500,
    )
    if (result.status !== 'filled') throw new Error(`${result.reason}: ${result.detail}`)
    return result.fills.flatMap((fill) => fill.hedge?.venues ?? [])
  }

  beforeAll(async () => {
    world = await startWorld({
      volatility: {
        stockSessionBps: 0,
        stockNightBps: 0,
        indexBps: 0,
        fxBps: 0,
        stockMarketShare: 0.5,
      },
    })
    await world.goTo(world.at(0, 0.05))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('goes whole to a provider with room for it, and past one without', async () => {
    // An empty class: a firm quote covers 150,000, and no provider has room for more than the floor of it.
    // The order is hedged first: the best price takes 100,000, the next the rest.
    const first = await buy('bot 1', 150_000n)
    expect(first).toHaveLength(2)
    const second = first.find((lpId) => fxHedges().byVenue.get(lpId) === 50_000n * USD)
    if (!second) throw new Error('no second provider took a part of the hedge')

    // 100,000 more. The provider that took 50,000 has room for 50,000: at a firm quote it takes none of it,
    // whatever its price. A firm provider with room for all of it takes it whole.
    const venues = await buy('bot 2', 100_000n)
    expect(venues).toHaveLength(1)
    const [taker] = venues
    expect(LPS.find((lp) => lp.id === taker)?.firm).toBe(true)
    expect(taker).not.toBe(second)
    const after = fxHedges()
    expect(after.total).toBe(250_000n * USD)
    expect(after.byVenue.get(second)).toBe(50_000n * USD)
    expect(after.byVenue.get(taker ?? '')).toBe(100_000n * USD)
    // What the providers hold is what the books say.
    expect(world.stack.simulator.venue.positionOf(second, USD_JPY.id)).toBe(50_000n)
    expect(await world.booksBalance()).toBe(true)
  })
})

/**
 * F-31 (b) of the third pass, from the reviewer's arithmetic of it (ra4-02, part D). A provider's room was
 * worked out from the engine's books, and the books have a hedge only once its fill is posted: two hedges
 * judged on the same books, the one retry after a refusal or two hedges at once in one class, could each
 * take it, which leaves a provider with two thirds of the class. A leg now counts against its provider's
 * room from when it is sent until the books have it, as if it lands and the others' legs do not.
 */
describe('two hedges at once in one class', () => {
  let world: World
  let bots: DeskClient[]
  const USD = 1_000_000n
  /** What a provider may hold of a class whatever its share: the engine's starting value. */
  const FLOOR = 100_000n * USD
  const fxHedges = () => world.stack.engine.hedgeShares().fx

  beforeAll(async () => {
    world = await startWorld({
      volatility: {
        stockSessionBps: 0,
        stockNightBps: 0,
        indexBps: 0,
        fxBps: 0,
        stockMarketShare: 0.5,
      },
    })
    bots = []
    for (const number of [1, 2]) bots.push(await world.client(`bot ${number}`, 25_000n))
    await world.goTo(world.at(0, 0.05))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('leave no provider with more than its room: a leg on its way counts as held', async () => {
    // Two orders of 120,000 at the same moment, in a class that holds nothing yet: together inside what may
    // trade in a second. Each is locked and then hedged, and both hedges are judged before either is in the
    // books.
    const orders = bots.map((bot) =>
      bot.order({ symbolId: USD_JPY.id, isBuy: true, size: 120_000n, slippageBps: 80n }),
    )
    await world.chain.scheduler.advanceBy(5_000)
    for (const result of await Promise.all(orders)) {
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    const { byVenue, total } = fxHedges()
    expect(total).toBe(240_000n * USD)
    // One after the other, the first hedge leaves the provider with the best price at the floor, and the
    // second has no room there. At once, it was given the floor of each: 200,000 of 240,000.
    const most = [...byVenue.values()].reduce((top, part) => (part > top ? part : top), 0n)
    expect(most).toBeLessThanOrEqual(FLOOR)
    expect(await world.booksBalance()).toBe(true)
  })
})

/**
 * F-31 (b) of the fourth pass, the reviewer's reader's test of it (ra5-f31), copied as it was, with what it
 * printed held by an expectation. A leg that was executed counted against its provider's room until a
 * posting took it in, for a minute at the most: with the first fill's path stalled for 70 seconds, a second
 * order at 65 seconds was hedged as if the first leg were not at its provider, and one provider held
 * 200,000 of 240,000 for a few seconds, against the floor of 100,000. A leg now counts for as long as it is
 * on its way, as the engine's journal has it: sent and not answered, or executed and in no posting yet.
 */
describe('ra5: F-31 (b), a leg that the books do not have for more than a minute', () => {
  const FX = 1
  const USD = 1_000_000n
  let world: World
  let bots: DeskClient[]
  let holdFirstFillMs = 0
  const fx = () => world.stack.engine.hedgeShares().fx
  const atProviders = () =>
    LPS.map((lp) => [lp.id, world.stack.simulator.venue.positionOf(lp.id, FX)] as const).filter(
      ([, size]) => size !== 0n,
    )

  beforeAll(async () => {
    world = await startWorld({
      volatility: {
        stockSessionBps: 0,
        stockNightBps: 0,
        indexBps: 0,
        fxBps: 0,
        stockMarketShare: 0.5,
      },
      engineRelay: (inner): RelayApi => ({
        ...inner,
        submit: async (request) => {
          if (holdFirstFillMs > 0 && request.label === 'settleLocked') {
            const ms = holdFirstFillMs
            holdFirstFillMs = 0
            await world.chain.scheduler.sleep(ms)
          }
          return inner.submit(request)
        },
      }),
    })
    bots = []
    for (const number of [1, 2]) bots.push(await world.client(`bot ${number}`, 25_000n))
    await world.goTo(world.at(0, 0.05))
  }, 120_000)
  afterAll(async () => {
    await world.stop()
  })

  it('a second hedge after the minute: where does it go?', async () => {
    const [one, two] = bots
    if (!one || !two) throw new Error('the test needs two bots')
    holdFirstFillMs = 70_000
    const first = one.order({ symbolId: FX, isBuy: true, size: 120_000n, slippageBps: 80n })
    first.catch(() => undefined)
    await world.chain.scheduler.advanceBy(65_000)
    const afterFirst = atProviders()
    const second = await world.during(
      two.order({ symbolId: FX, isBuy: true, size: 120_000n, slippageBps: 80n }),
      5_000,
    )
    const afterSecond = atProviders()
    const most = afterSecond.reduce((top, [, size]) => (size > top ? size : top), 0n)
    console.log(
      'after the first hedge (its fill held):',
      JSON.stringify(afterFirst.map(([id, s]) => [id, String(s)])),
    )
    console.log(
      'second order:',
      second.status,
      '| at the providers after it:',
      JSON.stringify(afterSecond.map(([id, s]) => [id, String(s)])),
      '| most at one provider (units):',
      String(most),
    )
    await world.chain.scheduler.advanceBy(60_000)
    const r1 = await first
    console.log(
      'first order in the end:',
      r1.status,
      r1.status === 'rejected' ? r1.detail : '',
      '| books share now:',
      JSON.stringify([...fx().byVenue].map(([v, p]) => [v, String(p / USD)])),
      'of',
      String(fx().total / USD),
    )
    expect(second.status).toBe('filled')
    // The first leg was at its provider all along: the second hedge found no room there beyond the floor.
    expect(most).toBeLessThanOrEqual(100_000n)
  }, 300_000)
})
