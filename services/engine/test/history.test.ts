import { memoryStore, type Segments, type Store } from '@desk/runtime'
import { describe, expect, it } from 'vitest'
import { History, type ActivityRecord, type HistoryEntry } from '../src/index.ts'

const ACCOUNT = '0x00000000000000000000000000000000000000a1'

/** An entry of the history, with only what a case is about named. */
function entry(timeMs: number, kind: HistoryEntry['kind'], symbolId = 3): HistoryEntry {
  return {
    timeMs,
    kind,
    account: ACCOUNT,
    symbolId,
    isBuy: true,
    size: kind === 'interest' ? 0n : 100n,
    price: kind === 'interest' ? 0n : 34_180_000n,
    fxRate: kind === 'interest' ? 0n : 1_600_000n,
    amount: 2_136_250_000n,
    txHash: null,
  }
}

describe('the history', () => {
  const history = new History(memoryStore().segments<HistoryEntry>('history'))
  for (const one of [
    entry(1_000, 'fill'),
    entry(2_000, 'fill', 4),
    entry(2_000, 'forced'),
    entry(3_000, 'takeover'),
    entry(3_500, 'interest'),
    entry(4_000, 'fill'),
  ]) {
    history.append(one)
  }

  it('counts what the chain took in a stretch of time, which ends just before its end', () => {
    expect(history.between(0, 10_000)).toEqual({ fills: 3, forced: 1, takeovers: 1 })
    // From 2,000 to just before 4,000: the fill at 4,000 is not in it, and interest is never counted.
    expect(history.between(2_000, 4_000)).toEqual({ fills: 1, forced: 1, takeovers: 1 })
    expect(history.between(2_001, 3_000)).toEqual({ fills: 0, forced: 0, takeovers: 0 })
    expect(history.between(4_000, 4_001)).toEqual({ fills: 1, forced: 0, takeovers: 0 })
  })

  it('counts one symbol alone when it is asked for one', () => {
    expect(history.between(0, 10_000, 4)).toEqual({ fills: 1, forced: 0, takeovers: 0 })
    expect(history.between(0, 10_000, 3)).toEqual({ fills: 2, forced: 1, takeovers: 1 })
    expect(history.between(0, 10_000, 5)).toEqual({ fills: 0, forced: 0, takeovers: 0 })
  })

  it('counts each account once among the wallets, in the group its label puts it in', () => {
    const none = new Set<string>()
    const dayOf = (timeMs: number): number => Math.floor(timeMs / 2_000)
    const totalsWith = (labels: { bots: Set<string>; team: Set<string> }) => {
      const { totals } = history.activity(dayOf, labels).view(96)
      return [totals.clients.wallets, totals.bots.wallets, totals.team.wallets]
    }
    // Three fills of one account: one client wallet.
    expect(totalsWith({ bots: none, team: none })).toEqual([1, 0, 0])
    expect(totalsWith({ bots: new Set([ACCOUNT]), team: none })).toEqual([0, 1, 0])
    expect(totalsWith({ bots: none, team: new Set([ACCOUNT]) })).toEqual([0, 0, 1])
  })

  it("gives an account's own entries, newest first, however many others there are", () => {
    expect(history.of(ACCOUNT, 2).map((one) => one.timeMs)).toEqual([4_000, 3_500])
    expect(history.of(ACCOUNT)).toHaveLength(6)
    expect(history.of('0x00000000000000000000000000000000000000B2')).toEqual([])
    // Asked for in another case of letters: the same account.
    expect(history.of(ACCOUNT.toUpperCase().replace('0X', '0x') as typeof ACCOUNT)).toHaveLength(6)
  })

  it('finds nothing before its first entry and nothing after its last', () => {
    expect(history.between(0, 1_000)).toEqual({ fills: 0, forced: 0, takeovers: 0 })
    expect(history.between(4_001, 9_000)).toEqual({ fills: 0, forced: 0, takeovers: 0 })
  })
})

describe('the public numbers, kept as the entries come', () => {
  const BOT = '0x00000000000000000000000000000000000000b0'
  const other = (number: number): `0x${string}` => `0x${number.toString(16).padStart(40, '0')}`
  const fill = (timeMs: number, account: `0x${string}`, amount = 1_000n): HistoryEntry => ({
    ...entry(timeMs, 'fill'),
    account,
    amount,
  })
  // A day of 1,000 ms.
  const dayOf = (timeMs: number): number => Math.floor(timeMs / 1_000)
  const labels = { bots: new Set([BOT]), team: new Set<string>() }

  it('counts a wallet once a day and once in the total, and a bot apart', () => {
    const history = new History(memoryStore().segments<HistoryEntry>('history'))
    // Entries that were there before anybody asked, and entries that come afterwards: the same count.
    history.append(fill(100, other(1)))
    history.append(fill(200, other(1), 500n))
    history.append(fill(300, BOT))
    const activity = history.activity(dayOf, labels)
    history.append(fill(400, other(2)))
    history.append(entry(450, 'forced'))
    history.append(fill(1_100, other(1)))
    const view = activity.view(96)
    expect(view.days).toEqual([
      {
        day: 0,
        clients: { wallets: 2, fills: 3, volume: 2_500n },
        bots: { wallets: 1, fills: 1, volume: 1_000n },
        team: { wallets: 0, fills: 0, volume: 0n },
      },
      {
        day: 1,
        clients: { wallets: 1, fills: 1, volume: 1_000n },
        bots: { wallets: 0, fills: 0, volume: 0n },
        team: { wallets: 0, fills: 0, volume: 0n },
      },
    ])
    expect(view.totals).toEqual({
      clients: { wallets: 2, fills: 4, volume: 3_500n },
      bots: { wallets: 1, fills: 1, volume: 1_000n },
      team: { wallets: 0, fills: 0, volume: 0n },
    })
    expect(view.daysWithAFill).toBe(2)
    expect(view.mostClientWallets).toBe(2)
  })

  it('shows the latest days one by one and everything in the totals', () => {
    const history = new History(memoryStore().segments<HistoryEntry>('history'))
    const activity = history.activity(dayOf, labels)
    for (let day = 0; day < 300; day += 1) {
      history.append(fill(day * 1_000 + 10, other(1 + (day % 7))))
      // A fill that the chain took a moment after the day had turned still counts for its own day.
      if (day > 0) history.append(fill(day * 1_000 - 5, other(50)))
    }
    const view = activity.view(96)
    expect(view.days).toHaveLength(96)
    expect(view.days[0]?.day).toBe(204)
    expect(view.days.at(-1)?.day).toBe(299)
    // The day before the last one: its own wallet and the late one.
    expect(view.days.at(-2)?.clients).toEqual({ wallets: 2, fills: 2, volume: 2_000n })
    expect(view.totals.clients).toEqual({ wallets: 8, fills: 599, volume: 599_000n })
    expect(view.daysWithAFill).toBe(300)
    expect(view.mostClientWallets).toBe(2)
  })
})

/**
 * The history keeps the latest entries, and the public numbers keep every day.
 *
 * From a finding of the independent review: what the engine wrote down only grew, 404 bytes
 * an order in the history alone, and a start read all of it into memory. A history that keeps
 * only its latest entries must not make the public numbers smaller, so each day that is over
 * is written down by wallet.
 */
describe('a history in parts, with each day written down for the public numbers', () => {
  const other = (number: number): `0x${string}` => `0x${number.toString(16).padStart(40, '0')}`
  const fill = (timeMs: number, account: `0x${string}`, amount = 1_000n): HistoryEntry => ({
    ...entry(timeMs, 'fill'),
    account,
    amount,
  })
  // A day of 1,000 ms.
  const dayOf = (timeMs: number): number => Math.floor(timeMs / 1_000)
  const none = { bots: new Set<string>(), team: new Set<string>() }
  const open = (store: Store, mostEntries = 100): History =>
    new History(store.segments<HistoryEntry>('history'), {
      dayOf,
      days: store.segments<ActivityRecord>('activity'),
      mostEntries,
    })
  /** Twenty days. On each, five wallets have two fills, and one of them is new that day. */
  const twentyDays = (history: History): void => {
    for (let day = 0; day < 20; day += 1) {
      history.turnTo(day)
      for (let number = 0; number < 5; number += 1) {
        const wallet = other(number === 0 ? 100 + day : number)
        history.append(fill(day * 1_000 + number * 10, wallet))
        history.append(fill(day * 1_000 + number * 10 + 5, wallet, 500n))
      }
    }
  }

  it('keeps the latest entries, in memory and on the disk, and lets the older ones go', () => {
    const store = memoryStore()
    const history = open(store)
    twentyDays(history)
    // Two hundred entries were added. A little over a hundred are kept, the newest.
    expect(history.length).toBeGreaterThanOrEqual(100)
    expect(history.length).toBeLessThanOrEqual(112)
    expect(history.recent(1)[0]?.timeMs).toBe(19_045)
    expect(history.of(other(1), 3).map((one) => one.timeMs)).toEqual([19_015, 19_010, 18_015])
    // A wallet that traded on the first day only has no entry left.
    expect(history.of(other(100))).toEqual([])
    // On the disk: the part that is written to, the ten before it that hold a hundred entries, and none
    // before those.
    expect(store.segments('history').list()).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
    // What a stretch of time took is counted from what is kept.
    expect(history.between(19_000, 20_000)).toEqual({ fills: 10, forced: 0, takeovers: 0 })
  })

  it('shows the public numbers of every day all the same, and after a restart too', () => {
    const store = memoryStore()
    const first = open(store)
    twentyDays(first)
    const numbers = first.activity(dayOf, none).view(96)
    expect(numbers.totals.clients).toEqual({ wallets: 24, fills: 200, volume: 150_000n })
    expect(numbers.days).toHaveLength(20)
    expect(numbers.days[0]).toMatchObject({
      day: 0,
      clients: { wallets: 5, fills: 10, volume: 7_500n },
    })
    expect(numbers.daysWithAFill).toBe(20)
    expect(numbers.mostClientWallets).toBe(5)

    // Another engine starts on what the first wrote down: half of the entries are gone, and no number is.
    const second = open(store)
    expect(second.length).toBeLessThanOrEqual(112)
    expect(second.activity(dayOf, none).view(96)).toEqual(numbers)
    // And it counts on from there.
    second.append(fill(19_900, other(7)))
    second.turnTo(20)
    second.append(fill(20_100, other(7)))
    const later = open(store).activity(dayOf, none).view(96)
    expect(later.totals.clients).toEqual({ wallets: 25, fills: 202, volume: 152_000n })
    expect(later.days.at(-1)).toMatchObject({ day: 20, clients: { wallets: 1, fills: 1 } })
    expect(later.days.at(-2)).toMatchObject({ day: 19, clients: { wallets: 6, fills: 11 } })
  })

  it('counts a wallet that is labelled later apart for every day it ever traded on', () => {
    const store = memoryStore()
    twentyDays(open(store))
    // The wallet numbered 1 traded on all twenty days. It turns out to be a team wallet.
    const labelled = { bots: new Set<string>(), team: new Set([other(1)]) }
    const view = open(store).activity(dayOf, labelled).view(96)
    expect(view.totals.team).toEqual({ wallets: 1, fills: 40, volume: 30_000n })
    expect(view.totals.clients).toEqual({ wallets: 23, fills: 160, volume: 120_000n })
    expect(view.days[0]).toMatchObject({
      clients: { wallets: 4, fills: 8 },
      team: { wallets: 1, fills: 2 },
    })
    expect(view.mostClientWallets).toBe(4)
  })

  it('counts a fill that the chain took after its day was written down, and counts it once', () => {
    const store = memoryStore()
    const history = open(store)
    history.append(fill(100, other(1)))
    history.turnTo(1)
    // Day 0 is written down. A fill of day 0 arrives a moment into day 1.
    history.append(fill(990, other(2)))
    history.append(fill(1_010, other(1)))
    const expected = {
      clients: { wallets: 2, fills: 3, volume: 3_000n },
      bots: { wallets: 0, fills: 0, volume: 0n },
      team: { wallets: 0, fills: 0, volume: 0n },
    }
    expect(history.activity(dayOf, none).view(96).totals).toEqual(expected)
    const again = open(store).activity(dayOf, none).view(96)
    expect(again.totals).toEqual(expected)
    expect(again.days.map((day) => [day.day, day.clients.fills, day.clients.wallets])).toEqual([
      [0, 2, 2],
      [1, 1, 1],
    ])
  })

  it('counts no fill twice when the engine ended between writing a day down and beginning a new part', () => {
    const store = memoryStore()
    const inner = store.segments<HistoryEntry>('history')
    // The process ends where the new part would begin: the day is written down, the part is not begun.
    const dying: Segments<HistoryEntry> = {
      ...inner,
      roll: () => {
        throw new Error('the process ended here')
      },
    }
    const first = new History(dying, { dayOf, days: store.segments<ActivityRecord>('activity') })
    first.append(fill(100, other(1)))
    first.append(fill(200, other(2)))
    expect(() => {
      first.turnTo(1)
    }).toThrow('the process ended here')

    const second = open(store)
    second.append(fill(1_100, other(1)))
    expect(second.activity(dayOf, none).view(96).totals.clients).toEqual({
      wallets: 2,
      fills: 3,
      volume: 3_000n,
    })
    // Its entries are all there: the part was never begun, so they are in the one before.
    expect(second.length).toBe(3)
  })
})
