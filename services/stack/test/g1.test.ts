import { band, STOCKS, tickSize, type Px } from '@desk/params'
import { LOCK, SYMBOL_STATE } from '@desk/sdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { PINNED } from './pinned.ts'
import { startWorld, type World } from './world.ts'

const TOYOTA = 3
const SONY = 4
const SYMBOL = BigInt(TOYOTA)
const TICKS = STOCKS[0]?.tickTable ?? 'narrow'

/** A price on the tick grid, at or below `px`. */
const onTick = (px: Px): Px => px - (px % tickSize(px, TICKS))

/**
 * G1: one limit day costs a stock position no more than its margin.
 *
 * Every position's margin reaches the far end of the band it trades in, and by the next
 * morning the far end of the next one. So a stock may trade down to its limit, open the
 * next day a full limit away, or be halted and resume anywhere in its band: the loss
 * stays inside the margin.
 */
describe('G1: a day that trades down to the limit', () => {
  let world: World
  let alice: DeskClient
  let bob: DeskClient
  let carol: DeskClient
  let dave: DeskClient
  let erin: DeskClient
  let base: Px
  let low: Px
  let insuranceAtStart: bigint
  /** The share of the day at which the price has used `used` of the limit, on the way down. */
  const whenUsed = (used: number): number => 0.02 + 0.2 * used

  /** No bad debt, nobody taken over, and every position can still cross today's band. */
  async function nothingIsOwed(): Promise<void> {
    expect(await world.badDebts()).toEqual([])
    expect(await world.takeovers()).toBe(0)
    for (const client of [alice, bob, carol, dave, erin]) {
      expect(await world.shortOf(client, TOYOTA, 'today')).toBeLessThanOrEqual(0n)
    }
    expect(await world.stack.reader.insuranceFund()).toBeGreaterThanOrEqual(insuranceAtStart)
  }

  beforeAll(async () => {
    world = await startWorld()
    const { market } = world.stack.simulator
    alice = await world.client('trader: alice')
    bob = await world.client('trader: bob')
    carol = await world.client('trader: carol')
    dave = await world.client('trader: dave')
    erin = await world.client('trader: erin')
    insuranceAtStart = await world.stack.reader.insuranceFund()

    // Day 1 opens where the night left the price, is back at the close of day 0 half a minute later,
    // falls in a straight line to the lower limit through the morning session, and stays there.
    base = market.dayOf(TOYOTA, 0).closePx
    low = band(base, TICKS).lowPx
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: TOYOTA,
      day: 1,
      waypoints: [
        { at: 0, px: market.dayOf(TOYOTA, 0).nextOpenPx },
        { at: whenUsed(0), px: base },
        { at: whenUsed(1), px: low },
      ],
      quiet: true,
    })
  }, 60_000)

  afterAll(async () => {
    await world.stop()
  })

  it('starts with longs at full leverage, one long with twice the margin, and a short', async () => {
    await world.goTo(world.at(1, whenUsed(0)) - 12_000)
    const orders = [
      [alice, { isBuy: true, size: 300n }],
      [carol, { isBuy: true, size: 200n, marginBps: 4_800n }],
      [dave, { isBuy: false, size: 100n }],
      [erin, { isBuy: true, size: 37n }],
    ] as const
    for (const [client, order] of orders) {
      const result = await world.during(client.order({ symbolId: TOYOTA, ...order }), 2_500)
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    expect((await world.stack.reader.terms(SYMBOL)).low).toBe(low)
    await nothingIsOwed()
  })

  it('reduces nothing while the price is inside 70% of the limit', async () => {
    // Bob buys on the way down, a third of the way to the limit.
    await world.goTo(world.at(1, whenUsed(0.33)))
    const result = await world.during(bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n }))
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')

    await world.goTo(world.at(1, whenUsed(0.66)))
    expect(await world.forced()).toEqual([])
    expect((await alice.position(TOYOTA)).size).toBe(300n)
    await nothingIsOwed()
  })

  it("past 70% checks the losing side against tomorrow's band at once, and reduces by the fewest shares that do", async () => {
    await world.goTo(world.at(1, whenUsed(0.74)))
    const terms = await world.stack.reader.terms(SYMBOL)
    // Tomorrow's band is announced from where the price is now: lower than today's.
    expect(terms.nextLow).toBeGreaterThan(0n)
    expect(terms.nextLow).toBeLessThan(terms.low)

    const forced = await world.forced()
    const reducedOf = (client: DeskClient): bigint =>
      forced
        .filter((one) => one.account === client.address)
        .reduce((sum, one) => sum + one.size, 0n)
    // Alice bought at the top with the least margin. About two thirds of her position go, not all of it.
    expect(reducedOf(alice)).toBeGreaterThan(150n)
    expect(reducedOf(alice)).toBeLessThan(260n)
    expect((await alice.position(TOYOTA)).size).toBe(300n - reducedOf(alice))
    // Erin's 37 shares are an odd lot. They are reduced in single shares too.
    expect(reducedOf(erin)).toBeGreaterThan(15n)
    expect(reducedOf(erin)).toBeLessThan(37n)
    // Bob bought lower: his margin was sized for a band that is still far.
    expect(reducedOf(bob)).toBeLessThan(reducedOf(alice))
    // Carol posted twice the margin and Dave is short. Neither is touched.
    expect(reducedOf(carol)).toBe(0n)
    expect(reducedOf(dave)).toBe(0n)

    // What is left of each long reaches tomorrow's band as announced.
    for (const client of [alice, bob, carol, erin]) {
      expect(await world.shortOf(client, TOYOTA, 'next')).toBeLessThanOrEqual(0n)
    }
    await nothingIsOwed()
  })

  it('past 80% opens nothing new, and still closes', async () => {
    await world.goTo(world.at(1, whenUsed(0.86)))
    const opening = await world.during(bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n }))
    expect(opening).toMatchObject({ status: 'rejected', reason: 'NEAR_LIMIT' })
    const selling = await world.during(dave.order({ symbolId: TOYOTA, isBuy: false, size: 100n }))
    expect(selling).toMatchObject({ status: 'rejected', reason: 'NEAR_LIMIT' })

    const before = (await carol.position(TOYOTA)).size
    const closing = await world.during(
      carol.order({
        symbolId: TOYOTA,
        isBuy: false,
        size: 50n,
        reduceOnly: true,
        slippageBps: 80n,
      }),
    )
    expect(closing.status, closing.status === 'rejected' ? closing.detail : '').toBe('filled')
    expect((await carol.position(TOYOTA)).size).toBe(before - 50n)
    await nothingIsOwed()
  })

  it('follows the price down: the band for tomorrow is announced again and again, and the longs shrink with it', async () => {
    const earlier = (await world.forced()).length
    const announcedBefore = (await world.stack.reader.terms(SYMBOL)).nextLow
    await world.goTo(world.at(1, whenUsed(0.97)))
    const terms = await world.stack.reader.terms(SYMBOL)
    expect(terms.nextLow).toBeLessThan(announcedBefore)
    expect((await world.forced()).length).toBeGreaterThan(earlier)
    for (const client of [alice, bob, carol, erin]) {
      expect(await world.shortOf(client, TOYOTA, 'next')).toBeLessThanOrEqual(0n)
    }
    await nothingIsOwed()
  })

  it('at the limit freezes the stock, takes nobody over, and owes nothing', async () => {
    await world.goTo(world.at(1, whenUsed(1)) + 20_000)
    const terms = await world.stack.reader.terms(SYMBOL)
    expect(world.stack.simulator.market.priceAt(TOYOTA, world.chain.scheduler.now())).toBe(low)
    expect(terms.state).toBe(SYMBOL_STATE.frozen)
    expect(terms.lock).toBe(LOCK.down)

    // Alice bought 300 shares at the top with the least margin. docs/RISK.md quotes what she has left.
    expect((await alice.position(TOYOTA)).size).toBe(PINNED.g1.sharesLeft)
    // The longs have lost most of their margin and not a cent more.
    for (const client of [alice, bob, carol, erin]) {
      const position = await client.position(TOYOTA)
      expect(position.size).toBeGreaterThan(0n)
      const loss = ((position.entryPrice - low) * position.size * 1_000_000n) / terms.fxLow
      expect(loss).toBeLessThan(position.margin)
    }
    await nothingIsOwed()

    // Nothing trades in a frozen stock, and nobody buys at the lower limit anyway.
    const closing = await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: false, size: 10n, reduceOnly: true, worstPrice: low }),
    )
    expect(closing).toMatchObject({ status: 'rejected' })
  })

  it('goes through the close and the night without a debt, with nothing to trade', async () => {
    const before = (await world.forced()).length
    await world.goTo(world.at(1, 0.98))
    // Locked from the morning on: what the last stretch to the limit left short could not be reduced.
    expect((await world.forced()).length).toBe(before)
    await nothingIsOwed()
  })

  it('reduces what the lock left short as soon as the stock trades again, frozen onchain or not', async () => {
    const before = (await world.forced()).length
    // The next day opens where the last one closed: in the middle of its new band.
    await world.goTo(world.at(2, 0.02))
    expect(world.stack.kernel.day.rolledDay).toBe(2)
    const terms = await world.stack.reader.terms(SYMBOL)
    expect(terms.high - low).toBe(low - terms.low)
    // Only a person reopens a stock. The desk does not wait for that to cut its risk.
    expect(terms.state).toBe(SYMBOL_STATE.frozen)
    expect((await world.forced()).length).toBeGreaterThan(before)
    await nothingIsOwed()

    // The fund has only taken in the fees of the reductions.
    const fees = (await world.forced()).reduce((sum, one) => sum + one.fee, 0n)
    expect(fees).toBeGreaterThan(0n)
    expect(await world.stack.reader.insuranceFund()).toBe(insuranceAtStart + fees)
    expect(await world.booksBalance()).toBe(true)
    expect(world.hedged(TOYOTA)).toBe(await world.stack.reader.clientNet(SYMBOL))
  })
})

describe('G1: an overnight gap of one full limit', () => {
  let world: World
  /** Long Toyota, which gaps down. */
  let alice: DeskClient
  let carol: DeskClient
  let erin: DeskClient
  /** Short Toyota: on the winning side of the gap. */
  let bob: DeskClient
  /** Short Sony, which gaps up. */
  let frank: DeskClient
  /** Long Sony: on the winning side. */
  let gina: DeskClient
  let toyota: { base: Px; close: Px }
  let sony: { base: Px; close: Px }
  let insuranceAtStart: bigint
  const everyone = (): [DeskClient, number][] => [
    [alice, TOYOTA],
    [carol, TOYOTA],
    [erin, TOYOTA],
    [bob, TOYOTA],
    [frank, SONY],
    [gina, SONY],
  ]
  /** The late announcement goes out fifteen seconds before the close, which is at 60% of the day. */
  const LATE = 0.6 - 15 / 1_800
  const CLOSE = 0.6

  beforeAll(async () => {
    world = await startWorld()
    const { simulator } = world.stack
    alice = await world.client('trader: alice')
    carol = await world.client('trader: carol')
    erin = await world.client('trader: erin')
    bob = await world.client('trader: bob')
    frank = await world.client('trader: frank')
    gina = await world.client('trader: gina')
    insuranceAtStart = await world.stack.reader.insuranceFund()

    // Day 1. Toyota is flat, slides 3% into the pre-close window, and loses another 4% in the last
    // ten seconds of the session, after the last announcement before the close. Sony mirrors it upward.
    const script = (symbolId: number, towards: 1n | -1n): { base: Px; close: Px } => {
      const base = simulator.market.dayOf(symbolId, 0).closePx
      const moved = (percent: bigint): Px => onTick(base + (towards * base * percent) / 100n)
      simulator.addEvent({
        kind: 'scriptedDay',
        symbolId,
        day: 1,
        waypoints: [
          { at: 0, px: simulator.market.dayOf(symbolId, 0).nextOpenPx },
          { at: 0.03, px: base },
          { at: 0.4, px: base },
          { at: 0.56, px: moved(3n) },
          { at: LATE + 5 / 1_800, px: moved(3n) },
          { at: CLOSE - 1 / 1_800, px: moved(7n) },
        ],
        quiet: true,
      })
      const { closePx, band: dayBand } = simulator.market.dayOf(symbolId, 1)
      // Day 2 opens one full limit away, sits there for a while, and then comes a third of the way back.
      const far = towards < 0n ? band(closePx, TICKS).lowPx : band(closePx, TICKS).highPx
      simulator.addEvent({
        kind: 'scriptedDay',
        symbolId,
        day: 2,
        waypoints: [
          { at: 0, px: far },
          { at: 0.1, px: far },
          { at: 0.2, px: onTick(far + (closePx - far) / 3n) },
        ],
        quiet: true,
      })
      expect(closePx > dayBand.lowPx && closePx < dayBand.highPx).toBe(true)
      return { base, close: closePx }
    }
    toyota = script(TOYOTA, -1n)
    sony = script(SONY, 1n)
  }, 60_000)

  afterAll(async () => {
    await world.stop()
  })

  it('starts with positions at full leverage on both sides of two stocks', async () => {
    await world.goTo(world.at(1, 0.05))
    const orders = [
      [alice, TOYOTA, true, 300n],
      [carol, TOYOTA, true, 500n],
      [erin, TOYOTA, true, 37n],
      [bob, TOYOTA, false, 200n],
      [frank, SONY, false, 200n],
      [gina, SONY, true, 100n],
    ] as const
    for (const [client, symbolId, isBuy, size] of orders) {
      const result = await world.during(client.order({ symbolId, isBuy, size }), 2_500)
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    expect(await world.forced()).toEqual([])
  })

  it("reduces before the close what would not reach tomorrow's band from the provisional close", async () => {
    // Just before the last announcement: the price has moved 3% and nobody was touched yet.
    await world.goTo(world.at(1, LATE) - 3_000)
    expect(await world.forced()).toEqual([])
    expect(await world.shortOf(alice, TOYOTA, 'next')).toBeGreaterThan(0n)
    expect(await world.shortOf(frank, SONY, 'next')).toBeGreaterThan(0n)

    await world.goTo(world.at(1, CLOSE) - 1_000)
    const forced = await world.forced()
    const reduced = (client: DeskClient): bigint =>
      forced
        .filter((one) => one.account === client.address)
        .reduce((sum, one) => sum + one.size, 0n)
    for (const client of [alice, carol, erin, frank]) expect(reduced(client)).toBeGreaterThan(0n)
    // The winning side is left alone.
    expect(reduced(bob)).toBe(0n)
    expect(reduced(gina)).toBe(0n)
    // A 3% move takes off a small part of a position, in single shares.
    expect(reduced(alice)).toBeLessThan(80n)
    expect(reduced(erin)).toBeLessThan(10n)
  })

  it('announces the band again from the official close, which the last seconds moved by another 4%', async () => {
    await world.goTo(world.at(1, CLOSE) + 20_000)
    const official = world.stack.simulator.market.dayOf(TOYOTA, 1).closePx
    expect(official).toBe(toyota.close)
    // Seven per cent under the base, on the tick grid.
    expect(Number(official) / Number(toyota.base)).toBeCloseTo(0.93, 2)
    const terms = await world.stack.reader.terms(SYMBOL)
    expect({ lowPx: terms.nextLow, highPx: terms.nextHigh }).toEqual(band(official, TICKS))
    const sonyTerms = await world.stack.reader.terms(BigInt(SONY))
    expect({ lowPx: sonyTerms.nextLow, highPx: sonyTerms.nextHigh }).toEqual(
      band(sony.close, TICKS),
    )
    expect(
      world.lines.filter(
        (line) => line.event === 'next band announced' && line.fields.from === 'the official close',
      ).length,
    ).toBeGreaterThanOrEqual(1)

    // Nobody quotes a stock in the minute after the close: the losing side is short of tomorrow's band for now.
    expect(await world.shortOf(alice, TOYOTA, 'next')).toBeGreaterThan(0n)
    expect(await world.shortOf(frank, SONY, 'next')).toBeGreaterThan(0n)
  })

  it('reduces at night what the official close left short, so that every position reaches the band of the morning', async () => {
    const before = (await world.forced()).length
    await world.goTo(world.at(1, 0.75))
    const forced = await world.forced()
    expect(forced.length).toBeGreaterThan(before)
    const nightStart = world.at(1, 1_140 / 1_800) / 1_000
    expect(forced.slice(before).every((one) => one.atSecond >= nightStart)).toBe(true)
    for (const [client, symbolId] of everyone()) {
      expect((await client.position(symbolId)).size).not.toBe(0n)
      expect(await world.shortOf(client, symbolId, 'next')).toBeLessThanOrEqual(0n)
    }
    expect(await world.badDebts()).toEqual([])
  })

  it('opens the next day one full limit away, and owes nothing', async () => {
    await world.goTo(world.at(2, 0.03))
    const { market } = world.stack.simulator
    const now = world.chain.scheduler.now()
    const terms = await world.stack.reader.terms(SYMBOL)
    const sonyTerms = await world.stack.reader.terms(BigInt(SONY))
    // The bands of the day are the ones announced after the close.
    expect({ lowPx: terms.low, highPx: terms.high }).toEqual(band(toyota.close, TICKS))
    expect(market.priceAt(TOYOTA, now)).toBe(terms.low)
    expect(market.priceAt(SONY, now)).toBe(sonyTerms.high)
    expect(terms).toMatchObject({ state: SYMBOL_STATE.frozen, lock: LOCK.down })
    expect(sonyTerms).toMatchObject({ state: SYMBOL_STATE.frozen, lock: LOCK.up })

    // Every position is still there. The losing ones have lost up to their margin and no more.
    for (const [client, symbolId] of everyone()) {
      expect((await client.position(symbolId)).size).not.toBe(0n)
      expect(await world.shortOf(client, symbolId, 'today')).toBeLessThanOrEqual(0n)
    }
    expect(await world.takeovers()).toBe(0)
    expect(await world.badDebts()).toEqual([])
  })

  it('stays without a debt when the stocks come off their limits, through the close and into the day after', async () => {
    await world.goTo(world.at(2, 0.3))
    expect(await world.badDebts()).toEqual([])
    await world.goTo(world.at(3, 0.02))
    expect(world.stack.kernel.day.rolledDay).toBe(3)
    expect(await world.takeovers()).toBe(0)
    expect(await world.badDebts()).toEqual([])
    const fees = (await world.forced()).reduce((sum, one) => sum + one.fee, 0n)
    expect(await world.stack.reader.insuranceFund()).toBe(insuranceAtStart + fees)
    expect(await world.booksBalance()).toBe(true)
  })
})

describe('G1: a halt and resume', () => {
  let world: World
  let alice: DeskClient
  let bob: DeskClient
  let carol: DeskClient
  let base: Px
  let low: Px
  let resumePx: Px
  let insuranceAtStart: bigint
  const HALT = { from: 0.1, to: 0.15 }

  beforeAll(async () => {
    world = await startWorld()
    const { simulator } = world.stack
    alice = await world.client('trader: alice')
    bob = await world.client('trader: bob')
    carol = await world.client('trader: carol')
    insuranceAtStart = await world.stack.reader.insuranceFund()

    // Day 1. The exchange halts the stock for ninety seconds. When trading resumes the price is 85% of
    // the way to the lower limit. It stays there for a while and recovers half of the way by the afternoon.
    base = simulator.market.dayOf(TOYOTA, 0).closePx
    low = band(base, TICKS).lowPx
    const used = (percent: bigint): Px => onTick(base - ((base - low) * percent) / 100n)
    resumePx = used(85n)
    simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: TOYOTA,
      day: 1,
      waypoints: [
        { at: 0, px: simulator.market.dayOf(TOYOTA, 0).nextOpenPx },
        { at: 0.02, px: base },
        { at: HALT.from, px: onTick((base * 99n) / 100n) },
        { at: HALT.from + 1 / 1_800, px: resumePx },
        { at: 0.25, px: resumePx },
        { at: 0.4, px: used(50n) },
      ],
      quiet: true,
    })
    await world.goTo(world.at(0, 0.5))
    simulator.addEvent({
      kind: 'halt',
      symbolId: TOYOTA,
      fromMs: world.at(1, HALT.from),
      toMs: world.at(1, HALT.to),
    })
  }, 60_000)

  afterAll(async () => {
    await world.stop()
  })

  it('starts with a long and a short at full leverage and a long with twice the margin', async () => {
    await world.goTo(world.at(1, 0.03))
    const orders = [
      [alice, { isBuy: true, size: 300n }],
      [bob, { isBuy: false, size: 100n }],
      [carol, { isBuy: true, size: 100n, marginBps: 4_800n }],
    ] as const
    for (const [client, order] of orders) {
      const result = await world.during(client.order({ symbolId: TOYOTA, ...order }), 2_500)
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
  })

  it('trades nothing while the stock is halted, and closes it to new positions onchain', async () => {
    await world.goTo(world.at(1, HALT.from) + 3_000)
    const mark = world.stack.engine.markOf(TOYOTA)
    expect(mark.px).toBeNull()
    expect(mark.silent).toEqual(['EXCHANGE', 'LP-S1', 'LP-S2'])

    const opening = await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 100n, worstPrice: base }),
    )
    expect(opening).toMatchObject({ status: 'rejected', reason: 'HEDGE_UNAVAILABLE' })
    const closing = await world.during(
      alice.order({
        symbolId: TOYOTA,
        isBuy: false,
        size: 100n,
        reduceOnly: true,
        worstPrice: low,
      }),
    )
    expect(closing).toMatchObject({ status: 'rejected', reason: 'HEDGE_UNAVAILABLE' })
    expect((await alice.position(TOYOTA)).size).toBe(300n)

    // No price for ten seconds: the kernel says so, and has closed nothing yet.
    await world.goTo(world.at(1, HALT.from) + 24_000)
    expect((await world.stack.reader.terms(SYMBOL)).state).toBe(SYMBOL_STATE.open)
    expect(world.stack.kernel.health().symbols[TOYOTA - 1]).toMatchObject({
      missing: 'no price',
      closedFor: null,
    })
    // No price for a minute: it closes the symbol to new positions onchain, and says why.
    await world.goTo(world.at(1, HALT.from) + 70_000)
    expect((await world.stack.reader.terms(SYMBOL)).state).toBe(SYMBOL_STATE.closeOnly)
    expect(world.stack.kernel.health().symbols[TOYOTA - 1]).toMatchObject({ closedFor: 'no price' })
    // Another stock trades on.
    const other = await world.during(alice.order({ symbolId: SONY, isBuy: true, size: 10n }))
    expect(other.status, other.status === 'rejected' ? other.detail : '').toBe('filled')
    expect(await world.forced()).toEqual([])
  })

  it('resumes far down in its band: every loss is inside its margin, and nothing is owed', async () => {
    await world.goTo(world.at(1, HALT.to) + 20_000)
    const now = world.chain.scheduler.now()
    expect(world.stack.simulator.market.priceAt(TOYOTA, now)).toBe(resumePx)
    expect(world.stack.engine.markOf(TOYOTA).px).not.toBeNull()

    for (const client of [alice, bob, carol]) {
      expect((await client.position(TOYOTA)).size).not.toBe(0n)
      expect(await world.shortOf(client, TOYOTA, 'today')).toBeLessThanOrEqual(0n)
    }
    expect(await world.takeovers()).toBe(0)
    expect(await world.badDebts()).toEqual([])

    // At 85% of the limit the check against tomorrow's band has come at once: Alice's long is smaller.
    const forced = await world.forced()
    expect(forced.length).toBeGreaterThan(0)
    expect(forced.every((one) => one.account === alice.address)).toBe(true)
    expect(forced.every((one) => one.atSecond * 1_000 >= world.at(1, HALT.to))).toBe(true)
    const left = (await alice.position(TOYOTA)).size
    expect(left).toBeGreaterThan(0n)
    expect(left).toBeLessThan(120n)
    expect(await world.shortOf(alice, TOYOTA, 'next')).toBeLessThanOrEqual(0n)
  })

  it('stays closed to new positions until a person reopens it, and closes positions meanwhile', async () => {
    expect((await world.stack.reader.terms(SYMBOL)).state).toBe(SYMBOL_STATE.closeOnly)
    const opening = await world.during(bob.order({ symbolId: TOYOTA, isBuy: false, size: 100n }))
    expect(opening).toMatchObject({ status: 'rejected', reason: 'CLOSE_ONLY' })
    const closing = await world.during(
      carol.order({
        symbolId: TOYOTA,
        isBuy: false,
        size: 40n,
        reduceOnly: true,
        slippageBps: 80n,
      }),
    )
    expect(closing.status, closing.status === 'rejected' ? closing.detail : '').toBe('filled')
    expect((await carol.position(TOYOTA)).size).toBe(60n)

    const reopened = await world.during(world.operator.reopen(TOYOTA), 130_000)
    expect(reopened.executed.status).toBe('success')
    expect((await world.stack.reader.terms(SYMBOL)).state).toBe(SYMBOL_STATE.open)
    // Reopened, and still at 85% of its limit: nothing new is opened there.
    const near = await world.during(bob.order({ symbolId: TOYOTA, isBuy: false, size: 100n }))
    expect(near).toMatchObject({ status: 'rejected', reason: 'NEAR_LIMIT' })
  })

  it('opens positions again once the price is back inside 80% of the limit', async () => {
    await world.goTo(world.at(1, 0.42))
    const opening = await world.during(bob.order({ symbolId: TOYOTA, isBuy: false, size: 100n }))
    expect(opening.status, opening.status === 'rejected' ? opening.detail : '').toBe('filled')
    expect((await bob.position(TOYOTA)).size).toBe(-200n)
  })

  it('ends the day and starts the next without a debt', async () => {
    await world.goTo(world.at(2, 0.02))
    expect(world.stack.kernel.day.rolledDay).toBe(2)
    expect(await world.takeovers()).toBe(0)
    expect(await world.badDebts()).toEqual([])
    const fees = (await world.forced()).reduce((sum, one) => sum + one.fee, 0n)
    expect(await world.stack.reader.insuranceFund()).toBe(insuranceAtStart + fees)
    expect(await world.booksBalance()).toBe(true)
  })
})
