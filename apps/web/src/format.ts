/**
 * How numbers are written on every page.
 *
 * The open API sends every whole number of the chain as a decimal string. A price is JPY
 * times 10,000, collateral has six decimals and a ratio is in basis points. Nothing here
 * goes through a floating-point number until the last step, where a value that is already
 * rounded is given its thousands separators.
 */
export type Kind = 'fx' | 'index' | 'stock'

const big = (value: string | bigint): bigint => (typeof value === 'bigint' ? value : BigInt(value))

/** A whole number with separators: 1234567 is "1,234,567". */
export function whole(value: string | bigint): string {
  const number = big(value)
  const digits = (number < 0n ? -number : number).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return number < 0n ? `−${digits}` : digits
}

/** A value with `decimals` digits behind the point, shown with `shown` of them, rounded half up. */
export function fixed(value: string | bigint, decimals: number, shown: number): string {
  const number = big(value)
  const negative = number < 0n
  const cut = 10n ** BigInt(decimals - shown)
  const rounded = ((negative ? -number : number) + cut / 2n) / cut
  const unit = 10n ** BigInt(shown)
  const head = whole(rounded / unit)
  const tail = shown === 0 ? '' : `.${(rounded % unit).toString().padStart(shown, '0')}`
  return `${negative ? '−' : ''}${head}${tail}`
}

/** How many decimals of a yen a symbol's price is shown with. */
export const priceDecimals = (kind: Kind): number => (kind === 'fx' ? 3 : kind === 'stock' ? 1 : 0)

/**
 * A price in JPY x 1e4: "159.801" for the currency pair, "58,770" for the index, and for a
 * stock "3,004" or "3,004.5" when its tick is half a yen.
 */
export function price(value: string | bigint | null | undefined, kind: Kind): string {
  if (value === null || value === undefined) return '—'
  const number = big(value)
  if (kind === 'stock' && number % 10_000n === 0n) return fixed(number, 4, 0)
  return fixed(number, 4, priceDecimals(kind))
}

/**
 * A price the client chose, such as a take profit or a stop loss, with its kind's decimals also where they are zero,
 * as the desk's prices beside it: "3,392.0", "159.750", "58,770".
 */
export function levelPrice(value: string | bigint | null | undefined, kind: Kind): string {
  if (value === null || value === undefined) return '—'
  return fixed(value, 4, priceDecimals(kind))
}

/**
 * A price as a visitor types it, with or without thousands separators, and with no more decimals than its kind is
 * shown with: "3,392.0" or "3392" for a stock. It is read digit by digit, never through a float. Null: not a price.
 */
export function typedLevel(text: string, kind: Kind): bigint | null {
  const shown = priceDecimals(kind)
  const plain = text.trim()
  if (!/^\d{1,3}(?:,\d{3})*(?:\.\d*)?$|^\d+(?:\.\d*)?$/.test(plain)) return null
  const typed = /^(\d{1,7})(?:\.(\d*))?$/.exec(plain.replaceAll(',', ''))
  const decimals = typed?.[2] ?? ''
  if (!typed || decimals.length > shown) return null
  return BigInt(typed[1] ?? '0') * 10_000n + BigInt(decimals.padEnd(4, '0'))
}

/** What a field of a level is left with: what it reads, written as every price is. What it cannot read stays. */
export function tidiedLevel(text: string, kind: Kind): string {
  const value = typedLevel(text, kind)
  return value === null ? text : levelPrice(value, kind)
}

/** Collateral, six decimals: "1,234.56". */
export function usd(value: string | bigint | null | undefined, shown = 2): string {
  if (value === null || value === undefined) return '—'
  return fixed(value, 6, shown)
}

/** Basis points as a percentage: 325 is "3.25%". */
export function percent(bps: string | bigint | number, shown = 2): string {
  return `${fixed(BigInt(bps), 2, shown)}%`
}

/** Leverage times 100 as a factor: 833 is "8.33×". */
export function leverage(x100: string | bigint): string {
  return `${fixed(x100, 2, 2)}×`
}

/** An address or a hash, shortened in the middle. */
export function short(value: string, head = 6, tail = 4): string {
  return value.length <= head + tail + 1 ? value : `${value.slice(0, head)}…${value.slice(-tail)}`
}

/** What a unit of a symbol is called. */
export const unitOf = (kind: Kind, many: boolean): string =>
  kind === 'fx' ? 'USD' : kind === 'index' ? (many ? 'units' : 'unit') : many ? 'shares' : 'share'

/**
 * An amount of collateral as a visitor types it: whole units and up to two decimals, such as
 * "500" or "250.50". It is read digit by digit, never through a fraction of a float.
 * Null: not an amount.
 */
export function typedUsd(text: string): bigint | null {
  const typed = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(text)
  if (!typed) return null
  return BigInt(typed[1] ?? '0') * 1_000_000n + BigInt((typed[2] ?? '').padEnd(2, '0')) * 10_000n
}
