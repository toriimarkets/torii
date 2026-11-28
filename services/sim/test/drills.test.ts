import { DEMO, type ClockConfig } from '@desk/params'
import { memoryStore, VirtualScheduler } from '@desk/runtime'
import { describe, expect, it } from 'vitest'
import {
  calendarFor,
  drillEvents,
  DRILLS,
  DRILL_TEXT,
  layOutCalendar,
  lockOf,
  Simulator,
} from '../src/index.ts'

const EPOCH = Date.UTC(2026, 10, 22)
const clock: ClockConfig = { epochMs: EPOCH, daySeconds: 1_800 }
const DAY_MS = 1_800_000
const TOYOTA = 3

function world(startMs = EPOCH + 60_000) {
  const scheduler = new VirtualScheduler(startMs)
  const store = memoryStore()
  return { scheduler, store, sim: new Simulator({ seed: 'desk', clock }, scheduler, store) }
}

describe('the drills that are events of the simulated world', () => {
  it('each has a sentence that says what it does', () => {
    for (const name of DRILLS) expect(DRILL_TEXT[name].length).toBeGreaterThan(20)
  })

  it('an outlier is one provider 1.5% off for 20 seconds', () => {
    const { sim, scheduler } = world()
    const now = scheduler.now()
    expect(drillEvents(sim, clock, 'lp-outlier', now)).toEqual([
      { kind: 'lpOutlier', lpId: 'LP-07', offsetBps: -150, fromMs: now, toMs: now + 20_000 },
    ])
    expect(drillEvents(sim, clock, 'lp-outlier', now, { lpId: 'LP-03' })[0]).toMatchObject({
      lpId: 'LP-03',
    })
  })

  it('rejected hedges are half of the orders for a minute, and a fast market four times the moves for two', () => {
    const { sim, scheduler } = world()
    const now = scheduler.now()
    expect(drillEvents(sim, clock, 'hedge-reject', now)).toEqual([
      { kind: 'hedgeReject', rejectRate: 0.5, fromMs: now, toMs: now + 60_000 },
    ])
    expect(drillEvents(sim, clock, 'fast-market', now)).toEqual([
      { kind: 'fastMarket', factor: 4, fromMs: now, toMs: now + 120_000 },
    ])
  })

  it('a disconnect is the main stock provider for three minutes, or both', () => {
    const { sim, scheduler } = world()
    const now = scheduler.now()
    expect(drillEvents(sim, clock, 'lp-disconnect', now)).toEqual([
      { kind: 'lpDisconnect', lpId: 'LP-S1', fromMs: now, toMs: now + 180_000 },
    ])
    expect(
      drillEvents(sim, clock, 'lp-disconnect', now, { both: true }).map((event) =>
        event.kind === 'lpDisconnect' ? event.lpId : '',
      ),
    ).toEqual(['LP-S1', 'LP-S2'])
  })

  it('a limit lock begins with the next simulated day and takes three', () => {
    const { sim } = world()
    const events = drillEvents(sim, clock, 'limit-lock', EPOCH + 5 * DAY_MS + 1_000)
    expect(events.map((event) => (event.kind === 'scriptedDay' ? event.day : -1))).toEqual([
      6, 7, 8,
    ])
    // Where nobody names a stock it is the one set aside for the lock.
    expect(
      events.every((event) => event.kind === 'scriptedDay' && event.symbolId === DEMO.drillStockId),
    ).toBe(true)
    const named = drillEvents(sim, clock, 'limit-lock', EPOCH + 5 * DAY_MS + 1_000, {
      symbolId: TOYOTA,
    })
    expect(named.every((event) => event.kind === 'scriptedDay' && event.symbolId === TOYOTA)).toBe(
      true,
    )
    for (const event of events) sim.addEvent(event)
    expect(() => drillEvents(sim, clock, 'limit-lock', EPOCH, { symbolId: 1 })).toThrow(
      'only a stock has a daily limit to lock at',
    )
  })
})

describe('the calendar of drills', () => {
  const SEEDS = ['desk', 'another seed', 'a third one']

  it('has every drill in a real day of 48 simulated days, and one limit lock', () => {
    for (const seed of SEEDS) {
      for (const cycle of [0, 1, 7]) {
        const names = Array.from({ length: 48 }, (_unused, day) =>
          calendarFor(seed, cycle * 48 + day),
        )
          .flat()
          .map((drill) => drill.name)
        for (const name of DRILLS) expect(names, name).toContain(name)
        expect(names.filter((name) => name === 'limit-lock')).toHaveLength(1)
      }
    }
  })

  // From the independent review's check of the first fix: the day a lock was laid out on had no other
  // drill, and the other drills follow rules anybody can read. On 14 of every 24 days one is due: when it
  // did not come, a visitor knew that a lock began at the next open, while the stock still traded.
  it('lays a lock out on a day that has its other drills like any day, and leaves the three days of the lock to it', () => {
    /** What a day has by the rules that do not depend on the seed. */
    const byTheRules = (day: number): string[] => [
      ...(day % 3 === 1 ? ['lp-outlier'] : []),
      ...(day % 6 === 2 ? ['hedge-reject'] : []),
      ...(day % 8 === 5 ? ['fast-market'] : []),
      ...(day % 12 === 10 ? ['lp-disconnect'] : []),
    ]
    let withAnother = 0
    for (const seed of SEEDS) {
      for (let cycle = 0; cycle < 24; cycle += 1) {
        const lock = lockOf(seed, cycle)
        const day = cycle * 48 + lock.day
        const planned = calendarFor(seed, day)
        expect(planned.at(-1)).toEqual({
          name: 'limit-lock',
          atShare: 0,
          params: { symbolId: lock.symbolId, side: lock.side },
        })
        // Everything else the day has is what the rules give it, lock or no lock.
        expect(planned.slice(0, -1).map((drill) => drill.name)).toEqual(byTheRules(day))
        if (planned.length > 1) withAnother += 1
        for (const after of [1, 2, 3]) expect(calendarFor(seed, day + after)).toEqual([])
      }
    }
    // Not a rule that happens to hold of days without a drill: many of these days have one.
    expect(withAnother).toBeGreaterThan(10)
  })

  it('takes the day and the side of a lock from the seed and from nothing else, and plays it in the stock set aside for it', () => {
    const plansOf = (seed: string) => Array.from({ length: 40 }, (_unused, c) => lockOf(seed, c))
    for (const seed of SEEDS) {
      const plans = plansOf(seed)
      // The same seed gives the same calendar: a simulator that starts again lays out the same lock.
      expect(plansOf(seed)).toEqual(plans)
      for (const plan of plans) {
        // Laid out no earlier than day 1, and over inside its cycle: day 44 is locked on 45 and 46 and gaps on 47.
        expect(plan.day).toBeGreaterThanOrEqual(1)
        expect(plan.day).toBeLessThanOrEqual(44)
        // Always in the stock that is set aside for it, in which only the desk's labelled bots open: whoever
        // holds both sides of a stock that locks is paid the move, and needs to know nothing of when.
        expect(plan.symbolId).toBe(DEMO.drillStockId)
      }
      // Not one day of the cycle, and not one side.
      expect(new Set(plans.map((plan) => plan.day)).size).toBeGreaterThan(10)
      expect(new Set(plans.map((plan) => plan.side))).toEqual(new Set(['up', 'down']))
    }
    // Another seed, another calendar. Whoever does not know the seed cannot say what is to come.
    expect(plansOf('desk')).not.toEqual(plansOf('another seed'))
    const firstDays = new Set(SEEDS.map((seed) => lockOf(seed, 0).day))
    expect(firstDays.size).toBe(SEEDS.length)
  })

  it('is laid out a day ahead, once, and a simulator that starts again adds nothing twice', async () => {
    const { sim, scheduler, store } = world()
    layOutCalendar(sim, clock, scheduler.now())
    // Day 0 is running: day 1 is laid out, and it has an outlier.
    expect(sim.plannedThrough).toBe(1)
    expect(sim.log.map(({ event }) => event.kind)).toEqual(['lpOutlier'])
    layOutCalendar(sim, clock, scheduler.now())
    expect(sim.log).toHaveLength(1)

    await scheduler.advanceTo(EPOCH + DAY_MS + 1_000)
    layOutCalendar(sim, clock, scheduler.now())
    expect(sim.plannedThrough).toBe(2)
    expect(sim.log.map(({ event }) => event.kind)).toEqual(['lpOutlier', 'hedgeReject'])

    const again = new Simulator({ seed: 'desk', clock }, scheduler, store)
    expect(again.plannedThrough).toBe(2)
    layOutCalendar(again, clock, scheduler.now())
    expect(again.log).toEqual(sim.log)
  })

  it('lays out a lock while the day before its first day has not begun', async () => {
    const { sim, scheduler } = world()
    const lock = lockOf('desk', 0)
    await scheduler.advanceTo(EPOCH + (lock.day - 1) * DAY_MS + 1_000)
    layOutCalendar(sim, clock, scheduler.now())
    expect(sim.plannedThrough).toBe(lock.day)
    const scripted = sim.log.filter(({ event }) => event.kind === 'scriptedDay')
    expect(scripted.map(({ event }) => (event.kind === 'scriptedDay' ? event.day : -1))).toEqual([
      lock.day + 1,
      lock.day + 2,
      lock.day + 3,
    ])
    expect(
      scripted.every(({ event }) => 'symbolId' in event && event.symbolId === lock.symbolId),
    ).toBe(true)
  })

  it('shows what has begun and keeps what is ahead to itself', async () => {
    const { sim, scheduler } = world()
    const lock = lockOf('desk', 0)
    const firstLockedDay = lock.day + 1
    // The day before the lock is laid out on: the lock's three days are in the log, and none has begun.
    await scheduler.advanceTo(EPOCH + (lock.day - 1) * DAY_MS + 1_000)
    layOutCalendar(sim, clock, scheduler.now())
    expect(sim.log.filter(({ event }) => event.kind === 'scriptedDay')).toHaveLength(3)
    expect(sim.begun).toEqual([])
    // The last second before the first locked day: still nothing.
    await scheduler.advanceTo(EPOCH + firstLockedDay * DAY_MS - 1_000)
    expect(sim.begun.filter(({ event }) => event.kind === 'scriptedDay')).toEqual([])
    // Each day of the lock shows once it has begun, and the days after it do not.
    for (const [index, day] of [firstLockedDay, firstLockedDay + 1, firstLockedDay + 2].entries()) {
      await scheduler.advanceTo(EPOCH + day * DAY_MS)
      const shown = sim.begun.flatMap(({ event }) =>
        event.kind === 'scriptedDay' ? [event.day] : [],
      )
      expect(shown).toEqual(
        [firstLockedDay, firstLockedDay + 1, firstLockedDay + 2].slice(0, index + 1),
      )
    }
    // A timed event shows from its first moment.
    const startMs = scheduler.now() + 5_000
    for (const event of drillEvents(sim, clock, 'fast-market', startMs)) sim.addEvent(event)
    expect(sim.begun.some(({ event }) => event.kind === 'fastMarket')).toBe(false)
    await scheduler.advanceTo(startMs)
    expect(sim.begun.some(({ event }) => event.kind === 'fastMarket')).toBe(true)
  })
})
