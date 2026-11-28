import { formatYen, type Px } from '@desk/params'
import type { Hex } from 'viem'

/** Collateral units as dollars with two decimals and thousands separators: `1057291304n` is `1,057.29`. */
export function usd(amount: bigint): string {
  const sign = amount < 0n ? '-' : ''
  const abs = amount < 0n ? -amount : amount
  const cents = (abs + 5_000n) / 10_000n
  const whole = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${sign}${whole}.${(cents % 100n).toString().padStart(2, '0')}`
}

/** A number of units with thousands separators: `-5700n` is `-5,700`. */
export function count(units: bigint): string {
  return units.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/** A price in yen with thousands separators: `34180000n` is `3,418`. */
export function yenOf(px: Px): string {
  const [whole, fraction] = formatYen(px).split('.')
  const grouped = (whole ?? '0').replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return fraction ? `${grouped}.${fraction}` : grouped
}

/** A transaction hash, shortened for a line of the terminal. */
export function short(hash: Hex): string {
  return `${hash.slice(0, 10)}…${hash.slice(-6)}`
}

/** Leverage with two decimals: `449n` is `4.49x`. */
export function leverage(x100: bigint): string {
  return `${x100 / 100n}.${(x100 % 100n).toString().padStart(2, '0')}x`
}

/** Basis points as a percentage: `2227n` is `22.27%`. */
export function percent(bps: bigint): string {
  return `${bps / 100n}.${(bps % 100n).toString().padStart(2, '0')}%`
}
