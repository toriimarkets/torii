import { memoryStore, VirtualScheduler } from '@desk/runtime'
import { describe, expect, it } from 'vitest'
import { SignedLog, type SignedRecord } from '../src/record.ts'

const HALF_HOUR_MS = 1_800_000
const START = 1_700_000_000_000 - (1_700_000_000_000 % HALF_HOUR_MS)

/** A signature, with only its moment named. */
const signedAt = (atMs: number): SignedRecord =>
  ({ atMs, fill: { id: `f${atMs}` }, reports: [], perSecond: 0n }) as unknown as SignedRecord

/**
 * The kernel's record of what it signed.
 *
 * From a finding of the independent review: every service's record only grew, the kernel's by
 * 614 bytes an order, and a kernel that started read two calendar days of it into memory.
 * Nothing in it matters for longer than a fill has to settle.
 */
describe("the kernel's record of what it signed", () => {
  it('hands a kernel that starts what was signed in this half hour and the one before it', async () => {
    const store = memoryStore()
    const scheduler = new VirtualScheduler(START)
    const log = new SignedLog(store, scheduler)
    const times = [10_000, HALF_HOUR_MS - 5_000, HALF_HOUR_MS + 1_000, 2 * HALF_HOUR_MS + 2_000]
    for (const after of times) log.append(signedAt(START + after))
    await scheduler.advanceTo(START + 2 * HALF_HOUR_MS + 30_000)

    const read: number[] = []
    new SignedLog(store, scheduler).recent((record) => read.push(record.atMs - START))
    // The first half hour is two parts back: a fill has half a minute to settle.
    expect(read).toEqual([HALF_HOUR_MS + 1_000, 2 * HALF_HOUR_MS + 2_000])
  })

  it('drops what is older than two hours, so that the disk does not grow with every signature', () => {
    const store = memoryStore()
    const log = new SignedLog(store, new VirtualScheduler(START))
    for (let half = 0; half < 12; half += 1) log.append(signedAt(START + half * HALF_HOUR_MS))
    const parts = store.segments('signed').list()
    expect(parts).toHaveLength(5)
    expect(parts.at(-1)).toBe(START / HALF_HOUR_MS + 11)
  })
})
