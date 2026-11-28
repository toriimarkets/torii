import { describe, expect, it } from 'vitest'
import { RecentCount } from '../src/index.ts'

describe('a count of the time just past', () => {
  it('counts what happened in the minute up to now, and forgets what is older', () => {
    let now = 1_000_000
    const count = new RecentCount(() => now)
    expect(count.count).toBe(0)
    count.note()
    count.note(4)
    now += 30_000
    count.note()
    expect(count.count).toBe(6)
    // A second before the first five are a minute old they still count, and then no more.
    now += 29_000
    expect(count.count).toBe(6)
    now += 1_000
    expect(count.count).toBe(1)
    now += 30_000
    expect(count.count).toBe(0)
  })

  it('keeps one number for a second, however often it is told in it', () => {
    let now = 0
    const count = new RecentCount(() => now)
    for (let times = 0; times < 1_000; times += 1) count.note()
    now += 999
    count.note()
    expect(count.count).toBe(1_001)
    now += 59_001
    expect(count.count).toBe(0)
  })

  it('counts over the stretch it is given: ten minutes hold what one minute has let go', () => {
    let now = 0
    const minute = new RecentCount(() => now)
    const ten = new RecentCount(() => now, 600_000)
    minute.note(7)
    ten.note(7)
    now += 61_000
    expect(minute.count).toBe(0)
    expect(ten.count).toBe(7)
    now += 538_000
    expect(ten.count).toBe(7)
    now += 1_000
    expect(ten.count).toBe(0)
  })

  it('takes nothing for a count of none', () => {
    const count = new RecentCount(() => 0)
    count.note(0)
    count.note(-3)
    expect(count.count).toBe(0)
  })
})
