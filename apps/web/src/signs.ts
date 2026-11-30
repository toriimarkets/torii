const abs = (value: bigint): bigint => (value < 0n ? -value : value)

/** A figure with its sign: "+" or "−" before it, nothing before zero. */
export function signed(value: bigint, show: (magnitude: bigint) => string): string {
  if (value === 0n) return show(0n)
  return `${value > 0n ? '+' : '−'}${show(abs(value))}`
}

/** The class that colours a figure by its sign: green up, red down, none at zero. */
export function upOrDown(value: bigint): string {
  return value > 0n ? 'up' : value < 0n ? 'down' : ''
}
