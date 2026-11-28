/**
 * How often something happened in the time just past, by a clock that is handed in.
 *
 * A service counts its requests to its node with one of these, and the open API the refusals of
 * an address. It keeps a number for each second that saw any, and forgets a second once it is
 * older than the stretch that is counted.
 */
export class RecentCount {
  readonly #now: () => number
  readonly #seconds: number
  /** Seconds in the order they came, which is the order of the clock. */
  readonly #bySecond = new Map<number, number>()

  /**
   * @param now The clock, in milliseconds: a scheduler's `now`.
   * @param overMs The stretch that is counted. A minute if left out.
   */
  constructor(now: () => number, overMs = 60_000) {
    this.#now = now
    this.#seconds = Math.max(1, Math.ceil(overMs / 1_000))
  }

  /** It happened, once or `times` over. */
  note(times = 1): void {
    if (times <= 0) return
    const second = Math.floor(this.#now() / 1_000)
    this.#forget(second)
    this.#bySecond.set(second, (this.#bySecond.get(second) ?? 0) + times)
  }

  /** How often it happened in the stretch up to now. */
  get count(): number {
    this.#forget(Math.floor(this.#now() / 1_000))
    let sum = 0
    for (const count of this.#bySecond.values()) sum += count
    return sum
  }

  #forget(second: number): void {
    for (const key of this.#bySecond.keys()) {
      if (second - key < this.#seconds) break
      this.#bySecond.delete(key)
    }
  }
}
