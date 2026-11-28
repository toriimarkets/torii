import { JAPAN_225, USD_JPY, type ClockConfig } from '@desk/params'
import { memoryStore, VirtualScheduler } from '@desk/runtime'
import { describe, expect, it } from 'vitest'
import {
  calendarFor,
  layOutCalendar,
  limitLockDrill,
  LPS,
  Simulator,
  VENUE_PARTS_KEPT,
  type HedgeOrder,
  type VenueRecord,
} from '../src/index.ts'

const EPOCH = Date.UTC(2026, 10, 22)
const clock: ClockConfig = { epochMs: EPOCH, daySeconds: 1_800 }
const DAY_MS = 1_800_000
const TOYOTA = 3
const at = (day: number, share: number): number => EPOCH + day * DAY_MS + Math.floor(share * DAY_MS)

/**
 * The world outside the desk does not start over when a process does.
 *
 * A simulator is run for two days with events and orders, and a second one is started on
 * what the first wrote down. The two must show the same world: the same prices at every
 * instant, the same accounts of the desk with every provider, the same statements.
 */
describe('a simulator that begins after a day has ended', () => {
  const nameOf = (call: () => unknown): string => {
    try {
      call()
    } catch (error) {
      return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    }
    return 'no error'
  }
  const notKept = (lpId: string, day: number): string =>
    `NoLongerKeptError: ${lpId} keeps no statement for day ${day}: the simulator began after that day ended`

  it('keeps no statement of that day, and says so as of a day no longer kept', () => {
    // Begun 43 seconds into day 1, as on a host whose simulator came up after the first turn.
    const scheduler = new VirtualScheduler(at(1, 0) + 43_000)
    const store = memoryStore()
    for (const venue of [
      new Simulator({ seed: 'desk', clock }, scheduler, store).venue,
      // Started again on what the first wrote down, which is its opening alone: the same answers.
      new Simulator({ seed: 'desk', clock }, scheduler, store).venue,
    ]) {
      // Reconciliation leaves such a day without a statement and posts the next one.
      for (const lp of LPS)
        expect(nameOf(() => venue.statementOf(lp.id, 0))).toBe(notKept(lp.id, 0))
      // The day that has begun is not over: not yet.
      expect(nameOf(() => venue.statementOf('LP-S1', 1))).toBe(
        'RangeError: LP-S1 has no statement for day 1 yet',
      )
    }
  })

  it('answers every day it saw end when it starts again later, and only the days before it began are not kept', async () => {
    const scheduler = new VirtualScheduler(at(1, 0) + 43_000)
    const store = memoryStore()
    const first = new Simulator({ seed: 'desk', clock }, scheduler, store)
    // It sees days 1 to 3 end, with a hedge on day 2.
    await scheduler.advanceTo(at(2, 0.1))
    const filled = first.venue.execute({
      orderId: 'order-1',
      lpId: 'LP-S1',
      symbolId: TOYOTA,
      side: 'buy',
      size: 100n,
      limitPx: 10n ** 12n,
    })
    await scheduler.advanceBy(1_100)
    expect((await filled).status).toBe('filled')
    await scheduler.advanceTo(at(4, 0.1))
    const trades = (venue: Simulator['venue'], days: number[]): number[] =>
      days.map((day) => venue.statementOf('LP-S1', day).trades.length)
    expect(trades(first.venue, [1, 2, 3])).toEqual([0, 1, 0])
    // Started again a day later on what the first wrote down: every day the first saw end, and the one since.
    await scheduler.advanceTo(at(5, 0.1))
    const again = new Simulator({ seed: 'desk', clock }, scheduler, store).venue
    expect(trades(again, [1, 2, 3, 4])).toEqual([0, 1, 0, 0])
    for (const lp of LPS) expect(nameOf(() => again.statementOf(lp.id, 0))).toBe(notKept(lp.id, 0))
  })
})

describe('a simulator that starts again', () => {
  async function twoDays() {
    const scheduler = new VirtualScheduler(EPOCH + 60_000)
    const store = memoryStore()
    const first = new Simulator({ seed: 'desk', clock }, scheduler, store)
    let orders = 0
    const execute = async (sim: Simulator, order: Omit<HedgeOrder, 'orderId'>) => {
      const report = sim.venue.execute({ orderId: `order-${(orders += 1)}`, ...order })
      await scheduler.advanceBy(1_100)
      return report
    }
    // A drill for later days, and a provider that rejects everything for a while on day 0.
    for (const event of limitLockDrill(first.market, TOYOTA, 2, 'up')) first.addEvent(event)
    first.addEvent({
      kind: 'hedgeReject',
      fromMs: at(0, 0.3),
      toMs: at(0, 0.32),
      rejectRate: 1,
      lpIds: ['LP-01'],
    })
    await scheduler.advanceTo(at(0, 0.1))
    const far = 10n ** 12n
    await execute(first, { lpId: 'LP-S1', symbolId: TOYOTA, side: 'buy', size: 300n, limitPx: far })
    await execute(first, { lpId: 'LP-S2', symbolId: TOYOTA, side: 'sell', size: 40n, limitPx: 1n })
    await execute(first, {
      lpId: 'LP-01',
      symbolId: USD_JPY.id,
      side: 'buy',
      size: 50_000n,
      limitPx: far,
    })
    await scheduler.advanceTo(at(0, 0.31))
    const rejected = await execute(first, {
      lpId: 'LP-01',
      symbolId: USD_JPY.id,
      side: 'sell',
      size: 10_000n,
      limitPx: 1n,
    })
    expect(rejected.status).toBe('rejected')
    // Into day 1: day 0 has statements, and part of the stock is sold again on the new day.
    await scheduler.advanceTo(at(1, 0.1))
    await execute(first, { lpId: 'LP-S1', symbolId: TOYOTA, side: 'sell', size: 100n, limitPx: 1n })
    await execute(first, {
      lpId: 'LP-02',
      symbolId: JAPAN_225.id,
      side: 'sell',
      size: 3n,
      limitPx: 1n,
    })
    return { scheduler, store, first, execute, orders: () => orders }
  }

  it('shows the same market, the same accounts and the same statements', async () => {
    const { scheduler, store, first } = await twoDays()
    const second = new Simulator({ seed: 'desk', clock }, scheduler, store)

    expect(second.events).toEqual(first.events)
    for (const symbolId of [USD_JPY.id, JAPAN_225.id, TOYOTA]) {
      for (const when of [at(0, 0.4), at(1, 0.05), at(2, 0.3), at(4, 0.01)]) {
        expect(second.market.priceAt(symbolId, when)).toBe(first.market.priceAt(symbolId, when))
      }
    }
    for (const lp of LPS) {
      expect(second.venue.accountOf(lp.id)).toEqual(first.venue.accountOf(lp.id))
      expect(second.venue.marginOf(lp.id)).toEqual(first.venue.marginOf(lp.id))
      expect(second.venue.statementOf(lp.id, 0)).toEqual(first.venue.statementOf(lp.id, 0))
    }
    // The desk was long 300 and short 40, then sold 100 of the long.
    expect(second.venue.positionOf('LP-S1', TOYOTA)).toBe(200n)
    expect(second.venue.positionOf('LP-S2', TOYOTA)).toBe(-40n)
    expect(second.venue.statementOf('LP-S1', 0).trades).toHaveLength(
      first.venue.statementOf('LP-S1', 0).trades.length,
    )
    expect(second.venue.statementOf('LP-S1', 0).financingPx).toBeGreaterThan(0n)
  })

  it('knows every answer a provider gave, and gives no id a second time', async () => {
    const { scheduler, store, first, execute } = await twoDays()
    const second = new Simulator({ seed: 'desk', clock }, scheduler, store)

    for (const number of [1, 2, 3, 4, 5, 6]) {
      const before = first.venue.reportOfOrder(
        number === 2
          ? 'LP-S2'
          : number === 3 || number === 4
            ? 'LP-01'
            : number === 6
              ? 'LP-02'
              : 'LP-S1',
        `order-${number}`,
      )
      if (!before) throw new Error(`order ${number} has no report`)
      expect(second.venue.reportOfOrder(before.lpId, before.orderId)).toEqual(before)
      expect(second.venue.reportOf(before.reportId)).toEqual(before)
    }
    // An order id that a provider took before the restart is still taken.
    const again = second.venue.execute({
      lpId: 'LP-S1',
      symbolId: TOYOTA,
      side: 'buy',
      size: 100n,
      limitPx: 10n ** 12n,
      orderId: 'order-1',
    })
    await scheduler.advanceBy(1_100)
    expect(await again).toMatchObject({ status: 'rejected', reason: 'DUPLICATE' })
    // And a new order gets a report id that no report has.
    const next = await execute(second, {
      lpId: 'LP-S1',
      symbolId: TOYOTA,
      side: 'buy',
      size: 100n,
      limitPx: 10n ** 12n,
    })
    expect(next.status).toBe('filled')
    expect(first.venue.reportOf(next.reportId)).toBeUndefined()
    expect(second.venue.positionOf('LP-S1', TOYOTA)).toBe(300n)
  })

  it('a third one, started on what the first two wrote, is where the second was', async () => {
    const { scheduler, store, execute } = await twoDays()
    const second = new Simulator({ seed: 'desk', clock }, scheduler, store)
    await execute(second, {
      lpId: 'LP-S2',
      symbolId: TOYOTA,
      side: 'buy',
      size: 40n,
      limitPx: 10n ** 12n,
    })
    second.addEvent({ kind: 'halt', symbolId: TOYOTA, fromMs: at(1, 0.2), toMs: at(1, 0.25) })
    await scheduler.advanceTo(at(2, 0.05))

    const third = new Simulator({ seed: 'desk', clock }, scheduler, store)
    expect(third.events).toEqual(second.events)
    expect(third.market.haltedAt(TOYOTA, at(1, 0.22))).toBe(true)
    for (const lp of LPS) {
      expect(third.venue.accountOf(lp.id)).toEqual(second.venue.accountOf(lp.id))
      for (const day of [0, 1]) {
        expect(third.venue.statementOf(lp.id, day)).toEqual(second.venue.statementOf(lp.id, day))
      }
    }
    expect(third.venue.positionOf('LP-S2', TOYOTA)).toBe(0n)
  })

  it('without a store starts with empty accounts, as before', async () => {
    const { scheduler } = await twoDays()
    const fresh = new Simulator({ seed: 'desk', clock }, scheduler)
    for (const lp of LPS) expect(fresh.venue.accountOf(lp.id).positions).toEqual([])
  })

  /**
   * From a finding of the independent review. A limit lock is laid out as scripted days, and a scripted
   * day changes where the night before it ends, unless that night's day was built already. The simulator
   * that heard of the lock had built it. One that read the lock back from its journal built the day
   * afterwards: it showed another price on 659 seconds of the night before the first locked day, up
   * to 698 yen apart, and every service that kept a figure of the first run disagreed with the market.
   */
  it('shows the same market around a limit lock, whenever it starts again', async () => {
    const scheduler = new VirtualScheduler(EPOCH + 60_000)
    const store = memoryStore()
    const first = new Simulator({ seed: 'desk', clock }, scheduler, store)
    // The lock is laid out in the middle of day 1, for days 2 and 3. The simulator has shown prices all along.
    await scheduler.advanceTo(at(1, 0.5))
    first.market.priceAt(TOYOTA, scheduler.now())
    for (const event of limitLockDrill(first.market, TOYOTA, 2, 'up')) first.addEvent(event)
    const instants: number[] = []
    for (let when = at(1, 0.5); when < at(4, 0); when += 10_000) instants.push(when)
    const shown = instants.map((when) => first.market.priceAt(TOYOTA, when))

    // One that starts again right away, and one that starts again in the night before the lock.
    for (const startAt of [at(1, 0.5) + 1_000, at(1, 0.8)]) {
      await scheduler.advanceTo(startAt)
      const again = new Simulator({ seed: 'desk', clock }, scheduler, store)
      const differs = instants.filter(
        (when, index) => again.market.priceAt(TOYOTA, when) !== shown[index],
      )
      expect(differs).toEqual([])
    }
    // The other symbols are what they were too.
    const again = new Simulator({ seed: 'desk', clock }, scheduler, store)
    for (const symbolId of [USD_JPY.id, JAPAN_225.id]) {
      for (const when of [at(1, 0.9), at(2, 0.3), at(3, 0.7)]) {
        expect(again.market.priceAt(symbolId, when)).toBe(first.market.priceAt(symbolId, when))
      }
    }
  })

  /**
   * From the independent review's check of the fix above, whose test lays its lock out one day ahead.
   * The calendar lays a day out while the day before it runs, and a lock of that day begins the day after
   * it: so the calendar's lock is laid out two days ahead. The simulator that laid it out had built the day
   * between, to price the lock from it, before it added the lock; one that read the lock back from its
   * journal built that day afterwards. Started again on the day the lock was laid out, or on the day after,
   * it showed other prices on 65 looks of the night before the first locked day, up to 1,416 yen apart.
   */
  it("shows the same market around the calendar's own lock, started again on either day before it", async () => {
    const seed = 'desk'
    let day = 1
    while (!calendarFor(seed, day).some((one) => one.name === 'limit-lock')) day += 1
    const lock = calendarFor(seed, day).find((one) => one.name === 'limit-lock')
    const symbolId = (lock?.params as { symbolId: number }).symbolId
    const scheduler = new VirtualScheduler(at(day - 1, 0.5) - 1_000)
    const store = memoryStore()
    const first = new Simulator({ seed, clock }, scheduler, store)
    // It has shown prices all along, and lays the calendar out every five seconds.
    for (let when = at(day - 1, 0); when < at(day - 1, 0.5); when += 10_000) {
      first.market.priceAt(symbolId, when)
    }
    await scheduler.advanceTo(at(day - 1, 0.5))
    layOutCalendar(first, clock, scheduler.now())
    expect(first.plannedThrough).toBe(day)
    const instants: number[] = []
    for (let when = at(day - 1, 0.5); when < at(day + 3, 0); when += 10_000) instants.push(when)
    const shown = instants.map((when) => first.market.priceAt(symbolId, when))

    // Right after the lay-out, in the night of that day, on the day before the first locked day, and on it.
    const differ: number[] = []
    for (const startAt of [
      at(day - 1, 0.5) + 1_000,
      at(day - 1, 0.9),
      at(day, 0.5),
      at(day + 1, 0.5),
    ]) {
      await scheduler.advanceTo(startAt)
      const again = new Simulator({ seed, clock }, scheduler, store)
      differ.push(
        instants.filter(
          (when, index) => when >= startAt && again.market.priceAt(symbolId, when) !== shown[index],
        ).length,
      )
    }
    expect(differ).toEqual([0, 0, 0, 0])
  })
})

/**
 * From a finding of the independent review, as far as it is the simulator's. A provider answers
 * every hedge order, and the venue wrote two records for each into one journal that only grew, and
 * kept every report and every statement in memory. A simulator that started read all of it. The
 * orders are anybody's to send: the journal and the start grew with them, without an end.
 */
describe("the venue's journal, with the accounts written down whole between its parts", () => {
  const far = 10n ** 12n
  /** How long the provider of these orders takes: a part begins when it takes the first order of a day. */
  const LATENCY = LPS.find((lp) => lp.id === 'LP-S1')?.latencyMs ?? 0

  /** A simulator that is sent a buy and a sell of the stock on each of some days, from day 0 on. */
  async function days(count: number, store = memoryStore()) {
    const scheduler = new VirtualScheduler(EPOCH + 60_000)
    const simulator = new Simulator({ seed: 'desk', clock }, scheduler, store)
    let orders = 0
    const execute = async (sim: Simulator, order: Omit<HedgeOrder, 'orderId'>) => {
      const report = sim.venue.execute({ orderId: `order-${(orders += 1)}`, ...order })
      await scheduler.advanceBy(1_100)
      return report
    }
    for (let day = 0; day < count; day += 1) {
      await scheduler.advanceTo(at(day, 0.1))
      await execute(simulator, {
        lpId: 'LP-S1',
        symbolId: TOYOTA,
        side: 'buy',
        size: 300n,
        limitPx: far,
      })
      await execute(simulator, {
        lpId: 'LP-S1',
        symbolId: TOYOTA,
        side: 'sell',
        size: 100n,
        limitPx: 1n,
      })
    }
    return { scheduler, store, simulator, execute }
  }

  it('begins a part with every simulated day, and a start reads the accounts and the part since', async () => {
    const { scheduler, store, simulator } = await days(4)
    const parts = store.segments<VenueRecord>('venue')
    // Days 1, 2 and 3 each began a part: the first order of a day finds the day before it closed.
    expect(parts.list()).toEqual([0, 1, 2, 3])
    const state = store.slot<{ part: number; timeMs: number }>('venue-state').read()
    expect(state).toMatchObject({ part: 3, timeMs: at(3, 0.1) + LATENCY })

    // What a start books: counted by reading the parts as the simulator does.
    const read = new Map<number, number>()
    const counting = {
      ...store,
      segments: <T>(name: string) => {
        const inner = store.segments<T>(name)
        return {
          ...inner,
          each: (part: number, visit: (record: T) => void) => {
            inner.each(part, (record) => {
              read.set(part, (read.get(part) ?? 0) + 1)
              visit(record)
            })
          },
        }
      },
    }
    const second = new Simulator({ seed: 'desk', clock }, scheduler, counting)
    // Every part that is kept is read: the earlier ones for their reports, and nothing of them is booked.
    expect([...read.keys()]).toEqual([0, 1, 2, 3])
    for (const lp of LPS) {
      expect(second.venue.accountOf(lp.id)).toEqual(simulator.venue.accountOf(lp.id))
      for (const day of [0, 1, 2]) {
        expect(second.venue.statementOf(lp.id, day)).toEqual(
          simulator.venue.statementOf(lp.id, day),
        )
      }
    }
    // Long 200 more with every day.
    expect(second.venue.positionOf('LP-S1', TOYOTA)).toBe(800n)
  })

  it('holds the same accounts when the parts before the last are gone: they are in what was written down', async () => {
    const { scheduler, store, simulator } = await days(4)
    const parts = store.segments<VenueRecord>('venue')
    parts.dropBelow(3)
    expect(parts.list()).toEqual([3])
    const second = new Simulator({ seed: 'desk', clock }, scheduler, store)
    for (const lp of LPS) {
      expect(second.venue.accountOf(lp.id)).toEqual(simulator.venue.accountOf(lp.id))
      expect(second.venue.statementOf(lp.id, 2)).toEqual(simulator.venue.statementOf(lp.id, 2))
    }
    expect(second.venue.positionOf('LP-S1', TOYOTA)).toBe(800n)
    // And the report numbers go on where they were.
    const next = second.venue.execute({
      lpId: 'LP-S1',
      symbolId: TOYOTA,
      side: 'buy',
      size: 100n,
      limitPx: far,
      orderId: 'one more',
    })
    await scheduler.advanceBy(1_100)
    expect((await next).reportId).toBe('LP-S1-9')
  })

  it('keeps the reports and the statements of the last parts, and says so when it is asked for older ones', async () => {
    const count = VENUE_PARTS_KEPT + 4
    const { scheduler, store, simulator } = await days(count)
    const parts = store.segments<VenueRecord>('venue')
    // The current part and the eight before it.
    expect(parts.list()).toHaveLength(VENUE_PARTS_KEPT + 1)
    expect(parts.list().at(-1)).toBe(count - 1)

    for (const venue of [
      simulator.venue,
      new Simulator({ seed: 'desk', clock }, scheduler, store).venue,
    ]) {
      // The oldest part that is kept began with the first order of day 3.
      expect(venue.keptFromMs).toBe(at(3, 0.1) + LATENCY)
      // An order of a day that is kept: found, with or without the time it was sent.
      expect(venue.reportOfOrder('LP-S1', 'order-9')?.status).toBe('filled')
      expect(venue.reportOfOrder('LP-S1', 'order-9', at(4, 0.1))?.status).toBe('filled')
      // An order of day 0: the venue no longer keeps it, and says so to whoever says how old the order is.
      expect(() => venue.reportOfOrder('LP-S1', 'order-1', at(0, 0.1))).toThrow(
        'no longer keeps what it made of the orders of that time',
      )
      // Whoever does not say is told what the venue finds: nothing.
      expect(venue.reportOfOrder('LP-S1', 'order-1')).toBeUndefined()
      // An order it never took, sent at a time it keeps: it never took it.
      expect(venue.reportOfOrder('LP-S1', 'never sent', at(5, 0.5))).toBeUndefined()
      // The statements: of the days that are kept, and an answer that is not "not yet" for the others.
      expect(venue.statementOf('LP-S1', 3).trades).toHaveLength(2)
      expect(venue.statementOf('LP-S1', count - 2).trades).toHaveLength(2)
      expect(() => venue.statementOf('LP-S1', 2)).toThrow('no longer keeps its statement for day 2')
      expect(() => venue.statementOf('LP-S1', count - 1)).toThrow('has no statement for day')
      // Nothing of this touched the account.
      expect(venue.positionOf('LP-S1', TOYOTA)).toBe(BigInt(count) * 200n)
    }
    // An id of a day that is dropped can be taken again: by then no engine asks about it.
    expect(simulator.venue.reportOf('LP-S1-1')).toBeUndefined()
  })

  it('keeps what it had when it was away: the parts are counted, not the days', async () => {
    const { scheduler, store, simulator } = await days(3)
    const held = simulator.venue.accountOf('LP-S1')
    // Thirty simulated days with no simulator. Then one starts.
    await scheduler.advanceTo(at(33, 0.2))
    const second = new Simulator({ seed: 'desk', clock }, scheduler, store)
    // The first look closes thirty-one days at once, and begins one part.
    expect(second.venue.accountOf('LP-S1').positions).toEqual(held.positions)
    expect(store.segments<VenueRecord>('venue').list()).toEqual([0, 1, 2, 3])
    // What the providers made of the orders before it went away is still there, for an engine that asks.
    expect(second.venue.reportOfOrder('LP-S1', 'order-1', at(0, 0.1))?.status).toBe('filled')
    expect(second.venue.reportOfOrder('LP-S1', 'order-6', at(2, 0.1))?.status).toBe('filled')
    expect(second.venue.keptFromMs).toBeNull()
    // Every day in between has its statement, with the interest of the position that was carried.
    expect(second.venue.statementOf('LP-S1', 20)).toMatchObject({ trades: [] })
    expect(second.venue.statementOf('LP-S1', 20).financingPx).toBeGreaterThan(0n)
    expect(second.venue.statementOf('LP-S1', 32).positions[0]?.size).toBe(600n)
  })

  it('ends a part before the day does when it has taken twenty thousand records, with orders on their way', async () => {
    const scheduler = new VirtualScheduler(EPOCH + 60_000)
    const store = memoryStore()
    const simulator = new Simulator({ seed: 'desk', clock }, scheduler, store)
    await scheduler.advanceTo(at(0, 0.1))
    // A hundred orders at a time, all on their way together: ten thousand and a hundred in ten seconds.
    let orders = 0
    for (let batch = 0; batch < 101; batch += 1) {
      const sent = Array.from({ length: 100 }, (_unused, index) =>
        simulator.venue.execute({
          orderId: `order-${(orders += 1)}`,
          lpId: 'LP-S1',
          symbolId: TOYOTA,
          side: index % 2 === 0 ? 'buy' : 'sell',
          size: 100n,
          limitPx: index % 2 === 0 ? far : 1n,
        }),
      )
      await scheduler.advanceBy(100)
      await Promise.all(sent)
    }
    expect(simulator.market.dayAt(scheduler.now())).toBe(0)
    // Two records an order: the ten-thousandth order ended the part, in the middle of a batch.
    const parts = store.segments<VenueRecord>('venue')
    expect(parts.list()).toEqual([0, 1])
    let first = 0
    parts.each(0, () => (first += 1))
    expect(first).toBe(20_000)
    // Whoever starts on it holds the account that the one before it held, to the last lot.
    const second = new Simulator({ seed: 'desk', clock }, scheduler, store)
    expect(second.venue.accountOf('LP-S1')).toEqual(simulator.venue.accountOf('LP-S1'))
    expect(second.venue.marginOf('LP-S1')).toEqual(simulator.venue.marginOf('LP-S1'))
    expect(second.venue.reportOfOrder('LP-S1', 'order-1')).toEqual(
      simulator.venue.reportOfOrder('LP-S1', 'order-1'),
    )
    expect(second.venue.reportOfOrder('LP-S1', `order-${orders}`)).toEqual(
      simulator.venue.reportOfOrder('LP-S1', `order-${orders}`),
    )
    // Ten thousand orders: under a second here, and several on a small machine.
  }, 120_000)

  it('reads the venue records of a journal that an older simulator wrote, and books them once', async () => {
    // As the simulator wrote them before its venue had a journal of its own: in the one journal, without a time.
    const { scheduler, store, simulator } = await days(2, memoryStore())
    const old = memoryStore()
    const journal = old.journal<unknown>('simulator')
    for (const record of store.journal<unknown>('simulator').read()) journal.append(record)
    for (const part of store.segments<VenueRecord>('venue').list()) {
      store.segments<VenueRecord>('venue').each(part, (record) => {
        journal.append(
          record.t === 'taken'
            ? { t: 'taken', lpId: record.lpId, orderId: record.orderId }
            : record,
        )
      })
    }
    const second = new Simulator({ seed: 'desk', clock }, scheduler, old)
    expect(second.venue.accountOf('LP-S1')).toEqual(simulator.venue.accountOf('LP-S1'))
    expect(second.venue.reportOfOrder('LP-S1', 'order-1')?.status).toBe('filled')
    // The next day it writes its accounts down, and whoever starts after that books the old records no more.
    await scheduler.advanceTo(at(2, 0.1))
    const report = second.venue.execute({
      lpId: 'LP-S1',
      symbolId: TOYOTA,
      side: 'sell',
      size: 100n,
      limitPx: 1n,
      orderId: 'on the new day',
    })
    await scheduler.advanceBy(1_100)
    expect((await report).status).toBe('filled')
    const third = new Simulator({ seed: 'desk', clock }, scheduler, old)
    expect(third.venue.positionOf('LP-S1', TOYOTA)).toBe(300n)
    expect(third.venue.accountOf('LP-S1')).toEqual(second.venue.accountOf('LP-S1'))
    expect(third.venue.statementOf('LP-S1', 1)).toEqual(second.venue.statementOf('LP-S1', 1))
    expect(third.venue.reportOfOrder('LP-S1', 'order-1')?.status).toBe('filled')
  })
})
