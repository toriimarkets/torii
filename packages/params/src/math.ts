/**
 * Integer and exact-fraction arithmetic. Nothing here uses floating point, so a
 * result such as "16 board lots exactly" cannot come out as 15.
 */

function requirePositive(divisor: bigint): void {
  if (divisor <= 0n) throw new RangeError('the divisor must be positive')
}

/** Integer division rounding toward minus infinity. */
export function divFloor(a: bigint, b: bigint): bigint {
  requirePositive(b)
  const quotient = a / b
  return a % b !== 0n && a < 0n ? quotient - 1n : quotient
}

/** Integer division rounding toward plus infinity. */
export function divCeil(a: bigint, b: bigint): bigint {
  requirePositive(b)
  const quotient = a / b
  return a % b !== 0n && a > 0n ? quotient + 1n : quotient
}

/** Integer division rounding to the nearest integer, halves away from minus infinity. */
export function divNearest(a: bigint, b: bigint): bigint {
  return divFloor(2n * a + b, 2n * b)
}

export function maxOf(a: bigint, b: bigint): bigint {
  return a > b ? a : b
}

export function minOf(a: bigint, b: bigint): bigint {
  return a < b ? a : b
}

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a
  let y = b < 0n ? -b : b
  while (y !== 0n) {
    ;[x, y] = [y, x % y]
  }
  return x
}

/** An exact fraction in lowest terms with a positive denominator. */
export interface Fraction {
  readonly num: bigint
  readonly den: bigint
}

export function fraction(num: bigint, den = 1n): Fraction {
  if (den === 0n) throw new RangeError('a fraction cannot have a zero denominator')
  const sign = den < 0n ? -1n : 1n
  const divisor = gcd(num, den)
  if (divisor === 0n) return { num: 0n, den: 1n }
  return { num: (sign * num) / divisor, den: (sign * den) / divisor }
}

export const Fr = {
  zero: fraction(0n),
  add: (a: Fraction, b: Fraction): Fraction =>
    fraction(a.num * b.den + b.num * a.den, a.den * b.den),
  sub: (a: Fraction, b: Fraction): Fraction =>
    fraction(a.num * b.den - b.num * a.den, a.den * b.den),
  mul: (a: Fraction, b: Fraction): Fraction => fraction(a.num * b.num, a.den * b.den),
  div: (a: Fraction, b: Fraction): Fraction => fraction(a.num * b.den, a.den * b.num),
  /** Negative, zero or positive as `a` is below, equal to or above `b`. */
  compare: (a: Fraction, b: Fraction): bigint => a.num * b.den - b.num * a.den,
  max: (a: Fraction, b: Fraction): Fraction => (a.num * b.den >= b.num * a.den ? a : b),
  floor: (a: Fraction): bigint => divFloor(a.num, a.den),
  ceil: (a: Fraction): bigint => divCeil(a.num, a.den),
  nearest: (a: Fraction): bigint => divNearest(a.num, a.den),
  /** `a` times `scale`, rounded to the nearest integer: `scaled(x, 10_000n)` is x in basis points. */
  scaled: (a: Fraction, scale: bigint): bigint => divNearest(a.num * scale, a.den),
  /** For display only. */
  toNumber: (a: Fraction): number => Number(a.num) / Number(a.den),
} as const
