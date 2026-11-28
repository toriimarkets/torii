import { describe, expect, it } from 'vitest'
import { systemScheduler, VirtualScheduler } from '../src/index.ts'

describe('VirtualScheduler', () => {
  it('stands still until it is moved', async () => {
    const scheduler = new VirtualScheduler(1_000)
    const seen: string[] = []
    scheduler.setTimeout(() => seen.push('a'), 50)
    expect(scheduler.now()).toBe(1_000)
    await scheduler.advanceTo(1_049)
    expect(seen).toEqual([])
    await scheduler.advanceTo(1_050)
    expect(seen).toEqual(['a'])
    expect(scheduler.now()).toBe(1_050)
  })

  it('runs timers in order of time, and timers of one instant in order of creation', async () => {
    const scheduler = new VirtualScheduler(0)
    const seen: string[] = []
    scheduler.setTimeout(() => seen.push('late'), 30)
    scheduler.setTimeout(() => seen.push('first at 10'), 10)
    scheduler.setTimeout(() => seen.push('second at 10'), 10)
    scheduler.setTimeout(() => seen.push('now'), 0)
    await scheduler.advanceTo(100)
    expect(seen).toEqual(['now', 'first at 10', 'second at 10', 'late'])
  })

  it('shows each timer the time it was set for', async () => {
    const scheduler = new VirtualScheduler(0)
    const times: number[] = []
    scheduler.setTimeout(() => times.push(scheduler.now()), 7)
    scheduler.setTimeout(() => times.push(scheduler.now()), 19)
    await scheduler.advanceTo(50)
    expect(times).toEqual([7, 19])
    expect(scheduler.now()).toBe(50)
  })

  it('runs timers that a timer sets, if they fall due in time', async () => {
    const scheduler = new VirtualScheduler(0)
    const seen: number[] = []
    const tick = (): void => {
      seen.push(scheduler.now())
      if (seen.length < 4) scheduler.setTimeout(tick, 10)
    }
    scheduler.setTimeout(tick, 10)
    await scheduler.advanceTo(35)
    expect(seen).toEqual([10, 20, 30])
    await scheduler.advanceTo(40)
    expect(seen).toEqual([10, 20, 30, 40])
  })

  it('forgets a cleared timer', async () => {
    const scheduler = new VirtualScheduler(0)
    const seen: string[] = []
    const handle = scheduler.setTimeout(() => seen.push('cleared'), 5)
    scheduler.setTimeout(() => seen.push('kept'), 5)
    scheduler.clearTimeout(handle)
    expect(scheduler.pending).toBe(1)
    await scheduler.advanceTo(10)
    expect(seen).toEqual(['kept'])
  })

  it('wakes a sleeper at its time and lets it finish before the next timer', async () => {
    const scheduler = new VirtualScheduler(0)
    const seen: string[] = []
    scheduler.spawn(async () => {
      await scheduler.sleep(10)
      seen.push(`woke at ${scheduler.now()}`)
      await scheduler.sleep(10)
      seen.push(`woke again at ${scheduler.now()}`)
    })
    scheduler.setTimeout(() => seen.push('timer at 15'), 15)
    await scheduler.advanceTo(30)
    expect(seen).toEqual(['woke at 10', 'timer at 15', 'woke again at 20'])
  })

  it('does not move on while tracked work is in flight', async () => {
    const scheduler = new VirtualScheduler(0)
    const seen: string[] = []
    scheduler.setTimeout(() => {
      scheduler.spawn(async () => {
        // Real time passes outside the process, as in a request to a node.
        await scheduler.track(new Promise((resolve) => setTimeout(resolve, 20)))
        seen.push(`answered at ${scheduler.now()}`)
      })
    }, 5)
    scheduler.setTimeout(() => seen.push('timer at 6'), 6)
    await scheduler.advanceTo(10)
    expect(seen).toEqual(['answered at 5', 'timer at 6'])
  })

  it('throws what spawned work threw, once', async () => {
    const scheduler = new VirtualScheduler(0)
    scheduler.setTimeout(() => {
      scheduler.spawn(() => Promise.reject(new Error('the work failed')))
    }, 1)
    await expect(scheduler.advanceTo(2)).rejects.toThrow('the work failed')
    await scheduler.advanceTo(3)
  })

  it('throws what a timer threw', async () => {
    const scheduler = new VirtualScheduler(0)
    scheduler.setTimeout(() => {
      throw new Error('the timer failed')
    }, 1)
    await expect(scheduler.advanceTo(2)).rejects.toThrow('the timer failed')
  })

  it('refuses to run backwards', async () => {
    const scheduler = new VirtualScheduler(100)
    await expect(scheduler.advanceTo(99)).rejects.toThrow(RangeError)
    await scheduler.advanceBy(1)
    expect(scheduler.now()).toBe(101)
  })
})

describe('systemScheduler', () => {
  it('reads the clock and sleeps', async () => {
    const before = systemScheduler.now()
    await systemScheduler.sleep(5)
    expect(systemScheduler.now()).toBeGreaterThanOrEqual(before + 4)
    expect(await systemScheduler.track(Promise.resolve(7))).toBe(7)
  })

  it('sets and clears a timer', async () => {
    let fired = false
    const handle = systemScheduler.setTimeout(() => {
      fired = true
    }, 5)
    systemScheduler.clearTimeout(handle)
    await systemScheduler.sleep(15)
    expect(fired).toBe(false)
  })
})
