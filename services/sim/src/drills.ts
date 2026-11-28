import { DEMO, type ClockConfig } from '@desk/params'
import type { SimEvent } from './events.ts'
import { instrumentOf } from './market.ts'
import { randomStream } from './rng.ts'
import { limitLockDrill, type Simulator } from './simulator.ts'

/**
 * The drills that are events of the simulated world: something happens to the market or to
 * the liquidity providers, and the desk must be seen to deal with it. Two more drills are
 * not events here: filling a budget is orders of labelled bot accounts, and stopping the
 * risk kernel is done to its process.
 */
export const DRILLS = [
  'lp-outlier',
  'hedge-reject',
  'lp-disconnect',
  'fast-market',
  'limit-lock',
] as const
export type DrillName = (typeof DRILLS)[number]

/** What a drill may be told. Each has a default. */
export interface DrillParams {
  /** The stock of a limit lock. Default: the first stock. */
  readonly symbolId?: number
  /** The provider of an outlier or a disconnect. */
  readonly lpId?: string
  /** The limit a lock is at. Default: the upper one. */
  readonly side?: 'up' | 'down'
  /** A disconnect of both stock providers, not of the main one alone. */
  readonly both?: boolean
}

/** What each drill does, for whoever starts one and for the log. */
export const DRILL_TEXT: Record<DrillName, string> = {
  'lp-outlier': 'One liquidity provider quotes 1.5% off the market for 20 seconds.',
  'hedge-reject': 'The liquidity providers reject half of the hedge orders for 60 seconds.',
  'lp-disconnect': 'The main stock provider is unreachable for 3 minutes.',
  'fast-market': 'Every price moves four times as much as usual for 2 minutes.',
  'limit-lock':
    'The stock set aside for it sits at its limit with no trade for two simulated days and opens on the third with a gap.',
}

/** The calendar repeats in cycles of this many simulated days: one real day at half an hour a day. */
const CYCLE_DAYS = 48
/** A lock takes this many days after the one it is laid out on: two locked days and the day of the gap. */
const LOCK_DAYS = 3

/**
 * The events of a drill.
 *
 * @param startMs When a timed drill begins. A limit lock begins with the first simulated
 * day that has not started at that moment.
 */
export function drillEvents(
  simulator: Simulator,
  clock: ClockConfig,
  name: DrillName,
  startMs: number,
  params: DrillParams = {},
): SimEvent[] {
  const span = (seconds: number) => ({ fromMs: startMs, toMs: startMs + seconds * 1_000 })
  switch (name) {
    case 'lp-outlier':
      return [{ kind: 'lpOutlier', lpId: params.lpId ?? 'LP-07', offsetBps: -150, ...span(20) }]
    case 'hedge-reject':
      return [{ kind: 'hedgeReject', rejectRate: 0.5, ...span(60) }]
    case 'lp-disconnect':
      return (params.both ? ['LP-S1', 'LP-S2'] : [params.lpId ?? 'LP-S1']).map((lpId) => ({
        kind: 'lpDisconnect' as const,
        lpId,
        ...span(180),
      }))
    case 'fast-market':
      return [{ kind: 'fastMarket', factor: 4, ...span(120) }]
    case 'limit-lock': {
      const symbolId = params.symbolId ?? DEMO.drillStockId
      if (instrumentOf(symbolId).kind !== 'stock') {
        throw new RangeError('only a stock has a daily limit to lock at')
      }
      const dayMs = clock.daySeconds * 1_000
      const firstDay = Math.floor((Math.max(startMs, clock.epochMs) - clock.epochMs) / dayMs) + 1
      return limitLockDrill(simulator.market, symbolId, firstDay, params.side ?? 'up')
    }
  }
}

/** A drill of the calendar: which one, and how far into the simulated day it begins. */
export interface PlannedDrill {
  readonly name: DrillName
  /** The share of the day gone when a timed drill begins, from 0 to 1. */
  readonly atShare: number
  readonly params?: DrillParams
}

/** Where the limit lock of one cycle falls. */
export interface LockPlan {
  /** The day of the cycle the lock is laid out on, from 1. The stock is locked on the two days after it. */
  readonly day: number
  readonly symbolId: number
  readonly side: 'up' | 'down'
}

/**
 * The limit lock of a cycle: its day and its side, in the stock that is set aside for it.
 *
 * The day and the side follow from the seed and from nothing else, and the seed is a secret of
 * the simulator's host. A lock is a scripted path of three days. Whoever knew the day and the
 * side beforehand would know the prices to come.
 *
 * The stock is always the same one, and everybody may know which: `DEMO.drillStockId`. Nobody
 * needs to know when a lock comes to be paid by it. Two accounts that hold the same size long
 * and short in a stock that locks gain the whole move on one side and lose a margin on the
 * other, and it is enough to hold both sides of every stock and wait. So the lock is played in
 * a stock in which only the desk's own labelled bots open positions: the risk kernel signs no
 * other account's opening there.
 */
export function lockOf(seed: string, cycle: number): LockPlan {
  if (!Number.isSafeInteger(cycle) || cycle < 0) throw new RangeError('a cycle is 0 or more')
  const draw = (index: number): number =>
    randomStream(seed, 'drill:limit-lock', cycle).uniform(index)
  return {
    // Not day 0: the first day of a desk is never laid out. And early enough for the lock to end inside the cycle.
    day: 1 + Math.floor(draw(1) * (CYCLE_DAYS - LOCK_DAYS - 1)),
    symbolId: DEMO.drillStockId,
    side: draw(2) < 0.5 ? 'up' : 'down',
  }
}

/**
 * The drills of the calendar for one simulated day.
 *
 * A simulated day takes half an hour, so a real day has 48. Each real day sees every
 * drill: an outlier every third simulated day, rejected hedges every sixth, a fast market
 * every eighth, a provider that drops every twelfth, and one limit lock. When the lock
 * comes, in which stock and at which limit, follows from the seed: see `lockOf`.
 *
 * The day a lock is laid out on has its other drills like any day. They follow rules that
 * anybody can read here, so a drill that was due and did not come would say that a lock begins
 * at the next open, while the stock still trades. The three days of the lock itself have no
 * other drill: by then the lock is there for everybody to see.
 */
export function calendarFor(seed: string, day: number): PlannedDrill[] {
  const planned: PlannedDrill[] = []
  const lock = lockOf(seed, Math.floor(day / CYCLE_DAYS))
  const inCycle = day % CYCLE_DAYS
  // The three days of the lock are left to it.
  if (inCycle > lock.day && inCycle <= lock.day + LOCK_DAYS) return []
  if (day % 3 === 1) planned.push({ name: 'lp-outlier', atShare: 0.12 })
  if (day % 6 === 2) planned.push({ name: 'hedge-reject', atShare: 0.2 })
  if (day % 8 === 5) planned.push({ name: 'fast-market', atShare: 0.42 })
  if (day % 12 === 10) planned.push({ name: 'lp-disconnect', atShare: 0.5 })
  if (inCycle === lock.day) {
    planned.push({
      name: 'limit-lock',
      atShare: 0,
      params: { symbolId: lock.symbolId, side: lock.side },
    })
  }
  return planned
}

/**
 * Lays out the calendar's drills of the next simulated day, unless that is done. Called
 * every few seconds by whoever runs the simulator: a day is laid out while the day before
 * it runs, because a scripted day must not have begun when it is added.
 */
export function layOutCalendar(simulator: Simulator, clock: ClockConfig, nowMs: number): void {
  if (nowMs < clock.epochMs) return
  const dayMs = clock.daySeconds * 1_000
  const day = Math.floor((nowMs - clock.epochMs) / dayMs) + 1
  if (simulator.plannedThrough >= day) return
  const dayStart = clock.epochMs + day * dayMs
  const events = calendarFor(simulator.seed, day).flatMap((drill) =>
    drillEvents(
      simulator,
      clock,
      drill.name,
      drill.name === 'limit-lock' ? dayStart : dayStart + Math.floor(drill.atShare * dayMs),
      drill.params,
    ),
  )
  simulator.plan(day, events)
}
