/**
 * Units. Every amount in this package is an integer in a fixed unit, so the
 * TypeScript services and the contracts compute the same numbers.
 *
 *   Px     a price in JPY x 1e4 (one unit is 0.0001 yen), as the contracts store it
 *   bps    a ratio in 1/10,000
 *   USD    whole dollars of the collateral token, unless a name says otherwise
 */
export type Px = bigint

export const PX_PER_YEN = 10_000n
export const BPS = 10_000n

const DECIMAL = /^(\d+)(?:\.(\d{1,4}))?$/

/** Converts a yen amount such as `3418`, `'2920.5'` or `'2,920.5'` to price units, exactly. */
export function yen(amount: number | bigint | string): Px {
  if (typeof amount === 'bigint') {
    if (amount < 0n) throw new RangeError(`not a yen amount: ${amount}`)
    return amount * PX_PER_YEN
  }
  const text = (typeof amount === 'number' ? amount.toString() : amount).replaceAll(',', '')
  const match = DECIMAL.exec(text)
  if (!match) throw new RangeError(`not a yen amount with at most four decimals: ${amount}`)
  const whole = match[1] ?? '0'
  const fraction = match[2] ?? ''
  return BigInt(whole) * PX_PER_YEN + BigInt(fraction.padEnd(4, '0'))
}

/** Formats price units as yen without trailing zeros: `29205000n` becomes `'2920.5'`. */
export function formatYen(px: Px): string {
  const sign = px < 0n ? '-' : ''
  const abs = px < 0n ? -px : px
  const whole = abs / PX_PER_YEN
  const fraction = (abs % PX_PER_YEN).toString().padStart(4, '0').replace(/0+$/, '')
  return fraction === '' ? `${sign}${whole}` : `${sign}${whole}.${fraction}`
}
