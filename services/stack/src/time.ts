import type { VirtualScheduler } from '@desk/runtime'

/** The most seconds a piece of work is given beyond what its caller allowed for. */
const MOST_MORE_SECONDS = 60

/**
 * Lets virtual time pass while something is under way, and then hands back its outcome.
 *
 * In virtual time nothing happens until time is moved: an order waits for its hedge, a
 * transaction for its block. So whoever starts something moves time and looks at the
 * outcome afterwards. If the work fails while time is passing, the failure is the
 * caller's to look at: it is marked as seen here, so that it is not reported as a failure
 * nobody handled.
 */
export async function whileTimePasses<T>(
  scheduler: VirtualScheduler,
  work: Promise<T>,
  ms: number,
): Promise<T> {
  const state = { over: false }
  const end = (): void => {
    state.over = true
  }
  work.then(end, end)
  await scheduler.advanceBy(ms)
  // Work that needs longer than was allowed for is given the time, a second at a time. Without that it
  // would wait for ever: an order that is locked before its hedge takes a block more than one that is not.
  for (let more = 0; !state.over && more < MOST_MORE_SECONDS; more += 1) {
    await scheduler.advanceBy(1_000)
  }
  return work
}
