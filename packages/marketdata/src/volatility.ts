import type { Px } from '@desk/params'

export interface VolGaugeConfig {
  /** How far back the gauge looks, in milliseconds. */
  readonly windowMs: number
  /**
   * What the price usually moves in one second, as one standard deviation in hundredths of
   * a basis point.
   */
  readonly usualCentiBpsPerSecond: bigint
  /** With fewer price changes to look at than this, the gauge says nothing. */
  readonly minSamples: number
}

/** The largest whole number whose square is at most `value`. */
export function sqrtFloor(value: bigint): bigint {
  if (value < 0n) throw new RangeError('no square root of a negative number')
  if (value < 2n) return value
  let low = 1n
  let high = value
  while (low < high) {
    const middle = (low + high + 1n) / 2n
    if (middle * middle <= value) low = middle
    else high = middle - 1n
  }
  return low
}

/**
 * How much a price has been moving lately, against what it usually moves.
 *
 * It is fed the price at regular looks and keeps the moves of the last window. The answer
 * is a ratio in per cent: 100 is a market as usual, 400 one that moves four times as much.
 * Whole numbers only: the ratio decides spreads and a stress level.
 *
 * A stretch with no price counts as time that passed. The move across it counts as one
 * move, so a stock that resumes far from where it was halted shows as what it is.
 */
export class VolGauge {
  readonly #config: VolGaugeConfig
  /** The price at each look, oldest first. */
  readonly #looks: { timeMs: number; px: Px }[] = []

  constructor(config: VolGaugeConfig) {
    this.#config = config
  }

  /** Records what the price is now. Null: there is none, and nothing is recorded. */
  sample(timeMs: number, px: Px | null): void {
    if (px === null || px <= 0n) return
    const last = this.#looks[this.#looks.length - 1]
    if (last && timeMs <= last.timeMs) return
    this.#looks.push({ timeMs, px })
    // One look older than the window is kept: the first move inside the window starts from it.
    while (
      this.#looks.length > 2 &&
      (this.#looks[1]?.timeMs ?? 0) <= timeMs - this.#config.windowMs
    )
      this.#looks.shift()
  }

  /**
   * The realised volatility over the window as a share of the usual, in per cent.
   * Zero while there is too little to go by.
   */
  ratioPct(nowMs: number): bigint {
    const from = nowMs - this.#config.windowMs
    let squares = 0n
    let ms = 0n
    let moves = 0
    for (let index = 1; index < this.#looks.length; index += 1) {
      const before = this.#looks[index - 1]
      const after = this.#looks[index]
      if (!before || !after || after.timeMs <= from) continue
      // The move in hundredths of a basis point of the earlier price.
      const move = ((after.px - before.px) * 1_000_000n) / before.px
      squares += move * move
      ms += BigInt(after.timeMs - before.timeMs)
      moves += 1
    }
    if (moves < this.#config.minSamples || ms === 0n) return 0n
    const usual = this.#config.usualCentiBpsPerSecond
    // variance per second over the usual variance per second, times 100 squared, and the root of that.
    return sqrtFloor((squares * 1_000n * 10_000n) / (usual * usual * ms))
  }
}
