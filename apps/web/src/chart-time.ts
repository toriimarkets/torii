/**
 * A candle's start as the chart takes it, in seconds with their fraction: late at night a simulated minute lasts a third
 * of a real second, so whole seconds would give three candles one time, and name a candle by the minute before its own.
 */
export const chartTime = (startMs: number): number => startMs / 1_000

/** The instant a time of the chart stands for, to the millisecond. */
export const instantOf = (time: number): number => Math.round(time * 1_000)
