/**
 * Time, as every service sees it.
 *
 * No service reads the system clock or sets a timer directly. Each is handed a scheduler.
 * In production that is the system's. In tests and in the terminal demo it is a virtual
 * one: time stands still until the test moves it, so three simulated days pass in seconds
 * and every run takes the same course.
 */
export interface Scheduler {
  /** Unix time in milliseconds. */
  readonly now: () => number
  readonly setTimeout: (callback: () => void, delayMs: number) => unknown
  readonly clearTimeout: (handle: unknown) => void
  /** Resolves `delayMs` from now. */
  readonly sleep: (delayMs: number) => Promise<void>
  /**
   * Registers work that is in flight outside this process, such as a request to a chain
   * node. Virtual time does not move on before it is done. The system scheduler passes
   * it through.
   */
  readonly track: <T>(work: Promise<T>) => Promise<T>
  /**
   * Starts work whose result nothing awaits, such as what a timer sets off. A failure is
   * never dropped: the system scheduler lets it end the process, and a dead service
   * fails closed. The virtual one throws it from the next `advanceTo`.
   */
  readonly spawn: (work: () => Promise<void>) => void
}

/** What became of work that was waited for a set time at the most. */
export type Settled =
  | { readonly outcome: 'done' }
  | { readonly outcome: 'failed'; readonly error: unknown }
  | { readonly outcome: 'late' }

/**
 * Waits for work for `ms` at the most, by the scheduler's clock. Work that is late goes on, and whoever waits for it
 * again joins it. The timer is cleared as soon as the work settles: a virtual clock is not held to it.
 */
export function settledWithin(
  scheduler: Scheduler,
  work: Promise<unknown>,
  ms: number,
): Promise<Settled> {
  return new Promise((resolve) => {
    const timer = scheduler.setTimeout(
      () => {
        resolve({ outcome: 'late' })
      },
      Math.max(0, ms),
    )
    work.then(
      () => {
        scheduler.clearTimeout(timer)
        resolve({ outcome: 'done' })
      },
      (error: unknown) => {
        scheduler.clearTimeout(timer)
        resolve({ outcome: 'failed', error })
      },
    )
  })
}

const asError = (thrown: unknown): Error =>
  thrown instanceof Error ? thrown : new Error(String(thrown))

export const systemScheduler: Scheduler = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => {
    clearTimeout(handle as NodeJS.Timeout)
  },
  // A sleep of no time lets what waits on the network go first: it resolves once the loop has read it. Timers of no
  // time that follow one another can run back to back before it does, and a process that slices its work with them
  // answers nobody meanwhile.
  sleep: (delayMs) =>
    new Promise((resolve) => {
      if (delayMs <= 0) setImmediate(resolve)
      else setTimeout(resolve, delayMs)
    }),
  track: (work) => work,
  spawn: (work) => {
    work().catch((error: unknown) => {
      // Outside the promise, so that it reaches the process as an uncaught exception.
      setImmediate(() => {
        throw asError(error)
      })
    })
  },
}

interface Timer {
  readonly at: number
  readonly order: number
  readonly callback: () => void
}

/** Lets promise callbacks and finished I/O run. */
const turn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve)
  })

/**
 * A scheduler whose time moves only when `advanceTo` is called.
 *
 * `advanceTo` runs every timer that falls due, in order of time and then of creation.
 * After each one it waits until nothing is in flight: no tracked work, and no promise
 * callback left to run. So what a timer starts is finished before the next timer runs,
 * and a run is repeatable.
 */
export class VirtualScheduler implements Scheduler {
  #now: number
  #created = 0
  #inFlight = 0
  #timers: Timer[] = []
  #failure: unknown

  constructor(startMs: number) {
    this.#now = startMs
  }

  readonly now = (): number => this.#now

  readonly setTimeout = (callback: () => void, delayMs: number): unknown => {
    const timer: Timer = {
      at: this.#now + Math.max(0, Math.ceil(delayMs)),
      order: this.#created++,
      callback,
    }
    // Kept sorted: by time, then by creation.
    let index = this.#timers.length
    while (index > 0 && (this.#timers[index - 1]?.at ?? 0) > timer.at) index -= 1
    this.#timers.splice(index, 0, timer)
    return timer
  }

  readonly clearTimeout = (handle: unknown): void => {
    const index = this.#timers.indexOf(handle as Timer)
    if (index >= 0) this.#timers.splice(index, 1)
  }

  readonly sleep = (delayMs: number): Promise<void> =>
    new Promise((resolve) => {
      this.setTimeout(resolve, delayMs)
    })

  readonly track = <T>(work: Promise<T>): Promise<T> => {
    this.#inFlight += 1
    const done = (): void => {
      this.#inFlight -= 1
    }
    work.then(done, done)
    return work
  }

  /**
   * A failure is kept and thrown by the next `advanceTo` or `settle`, so a test cannot
   * pass over it.
   *
   * The work itself is not tracked: it may sleep, and a sleeper waits for time to move.
   * What it has in flight outside the process is tracked where it is sent.
   */
  readonly spawn = (work: () => Promise<void>): void => {
    work().catch((error: unknown) => {
      this.#failure ??= error
    })
  }

  /** How many timers are waiting. */
  get pending(): number {
    return this.#timers.length
  }

  /** Waits until nothing is in flight, without moving time. */
  async settle(): Promise<void> {
    // Finished I/O may start new work, so look twice before trusting the quiet.
    for (let quiet = 0; quiet < 2;) {
      await turn()
      quiet = this.#inFlight === 0 ? quiet + 1 : 0
    }
    this.#rethrow()
  }

  /** Runs every timer due at or before `targetMs`, then sets the time to `targetMs`. */
  async advanceTo(targetMs: number): Promise<void> {
    if (targetMs < this.#now) throw new RangeError('virtual time does not run backwards')
    await this.settle()
    for (;;) {
      const next = this.#timers[0]
      if (!next || next.at > targetMs) break
      this.#timers.shift()
      this.#now = next.at
      try {
        next.callback()
      } catch (error) {
        this.#failure ??= error
      }
      await this.settle()
    }
    this.#now = targetMs
  }

  advanceBy(durationMs: number): Promise<void> {
    return this.advanceTo(this.#now + durationMs)
  }

  #rethrow(): void {
    if (this.#failure === undefined) return
    const failure = this.#failure
    this.#failure = undefined
    throw asError(failure)
  }
}
