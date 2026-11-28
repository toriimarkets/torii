import { STARTING_VALUES } from '@desk/params'
import type { Address } from 'viem'
import { describe, expect, it } from 'vitest'
import { answersInTheWindow, answersNeeded, inTurn, type Asked } from '../src/forced.ts'

const MINUTE = 60_000
const WINDOW = STARTING_VALUES.nodeRequestsOverMinutes * MINUTE
const NOW = 1_800_000_000_000
const accountOf = (index: number): Address => `0x${index.toString(16).padStart(40, '0')}`

/** A request of an account in a symbol, asked so many seconds before now. */
const asked = (account: number, symbolId: number, secondsAgo: number): Asked => ({
  key: `close:${accountOf(account)}:${String(symbolId)}`,
  account: accountOf(account),
  symbolId: BigInt(symbolId),
  size: 1n,
  askedAt: NOW / 1_000 - secondsAgo,
})
const named = (order: readonly Asked[]): string[] =>
  order.map((one) => `${String(Number(BigInt(one.account)))}:${String(one.symbolId)}`)

describe('the turns of the requests to close', () => {
  it('take one request of each account that stood before somebody who asked after a burst, and then hers', () => {
    // Three accounts ask to close two positions each, and somebody a minute after them.
    const burst = [1, 2, 3].flatMap((account) => [asked(account, 1, 120), asked(account, 2, 120)])
    const order = inTurn([...burst, asked(9, 1, 60)], new Map(), new Map(), NOW)
    expect(named(order)).toEqual(['1:1', '2:1', '3:1', '9:1', '1:2', '2:2', '3:2'])
  })

  it('stand an account again from when a close of its own was begun, behind whoever asked before that', () => {
    // The first account had a close begun before she asked, the second after: one goes before her, one after.
    const begun = new Map([
      [accountOf(1).toLowerCase(), NOW - 90_000],
      [accountOf(2).toLowerCase(), NOW - 30_000],
    ])
    const order = inTurn(
      [asked(1, 2, 120), asked(2, 2, 120), asked(9, 1, 60)],
      begun,
      new Map(),
      NOW,
    )
    expect(named(order)).toEqual(['1:2', '9:1', '2:2'])
  })

  it('put a request asked again behind those that waited, however many there are', () => {
    // Accounts that take their requests back and ask again are always young: they stand behind her.
    const young = Array.from({ length: 40 }, (_, index) => asked(index + 10, 1, 5))
    const order = inTurn([...young, asked(9, 1, 600)], new Map(), new Map(), NOW)
    expect(named(order)[0]).toBe('9:1')
  })

  it("take of an account's own requests one not tried yet before one that was, and then the oldest", () => {
    const tried = new Map([[asked(1, 1, 300).key, NOW - 10_000]])
    const order = inTurn([asked(1, 1, 300), asked(1, 2, 200)], new Map(), tried, NOW)
    expect(named(order)).toEqual(['1:2', '1:1'])
  })
})

describe('the pace of the answers to requests to close', () => {
  const nodeRequestsAMinute = STARTING_VALUES.nodeRequestsAMinute
  const share = answersInTheWindow(nodeRequestsAMinute, 0)
  const most = answersInTheWindow(nodeRequestsAMinute, Number.MAX_SAFE_INTEGER)

  it("is the answers' share while that answers every request in time, and at most what four fifths of the budget hold", () => {
    expect(share).toBe(10)
    expect(most).toBe(24)
    expect(answersInTheWindow(nodeRequestsAMinute, 17)).toBe(17)
  })

  it('takes nothing off for requests that are young, however many', () => {
    const young = Array.from({ length: 200 }, () => NOW + 51 * MINUTE)
    expect(answersInTheWindow(nodeRequestsAMinute, answersNeeded(young, NOW, 0))).toBe(most)
    expect(answersInTheWindow(nodeRequestsAMinute, answersNeeded([], NOW, 0))).toBe(share)
  })

  it('rises to what the requests standing need to be begun by their time', () => {
    // Eighty requests to be begun within 51 minutes: the first fourteen at once, then fourteen in each ten minutes.
    const eighty = Array.from({ length: 80 }, () => NOW + 51 * MINUTE)
    expect(answersNeeded(eighty, NOW, 0)).toBe(14)
    // Twenty: the share does.
    expect(answersNeeded(eighty.slice(0, 20), NOW, 0)).toBeLessThanOrEqual(share)
    // Those begun in the window count: they leave it only as it moves on.
    expect(answersNeeded(eighty, NOW, 10)).toBe(15)
    // One whose time is past needs all there are.
    expect(answersNeeded([NOW - 1], NOW, 0)).toBe(Number.MAX_SAFE_INTEGER)
    // At that pace the eightieth is begun in time.
    const pace = answersNeeded(eighty, NOW, 0)
    expect(((80 - pace) * WINDOW) / pace).toBeLessThanOrEqual(51 * MINUTE)
  })
})
