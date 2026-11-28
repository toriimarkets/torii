import { InvalidRequestError } from '@desk/sdk'
import { getAddress, isAddress, isHex, parseSignature, type Address, type Hex } from 'viem'

/**
 * JSON as the open API speaks it.
 *
 * A whole number that may be too large for a JSON number is written as a decimal string:
 * every amount, price, size and timestamp of the chain. `docs/API.md` says which fields those
 * are and in which unit. What comes in is read strictly: a field that is missing or of the
 * wrong shape is a malformed request, and nothing is guessed.
 */
export function toJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === 'bigint') return item.toString()
    if (item instanceof Map) {
      return Object.fromEntries(item as Map<string, unknown>) as Record<string, unknown>
    }
    if (item instanceof Set) return [...(item as Set<unknown>)]
    return item
  })
}

/** A request's body as an object with named fields. */
export function fields(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new InvalidRequestError('the body is a JSON object')
  }
  return input as Record<string, unknown>
}

/** The largest and the smallest whole number a contract takes: 256 bits, unsigned and signed. */
const MOST = 2n ** 256n - 1n
const LEAST = -(2n ** 255n)

/**
 * A whole number, given as a decimal string or as a JSON number that is one. It fits in 256
 * bits: a larger one could not be sent to a contract, and is a malformed request.
 */
export function big(value: unknown, name: string): bigint {
  let number: bigint
  if (typeof value === 'string' && /^-?\d{1,78}$/.test(value)) number = BigInt(value)
  else if (typeof value === 'number' && Number.isSafeInteger(value)) number = BigInt(value)
  else throw new InvalidRequestError(`${name} is a whole number, as a decimal string`)
  if (number > MOST || number < LEAST) throw new InvalidRequestError(`${name} is out of range`)
  return number
}

/** A whole number that is not negative. */
export function natural(value: unknown, name: string): bigint {
  const number = big(value, name)
  if (number < 0n) throw new InvalidRequestError(`${name} is not negative`)
  return number
}

/** A small whole number, such as the id of a symbol. */
export function int(value: unknown, name: string): number {
  const number = big(value, name)
  if (number < 0n || number > 1_000_000n) throw new InvalidRequestError(`${name} is out of range`)
  return Number(number)
}

export function bool(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw new InvalidRequestError(`${name} is true or false`)
  return value
}

export function address(value: unknown, name: string): Address {
  if (typeof value !== 'string' || !isAddress(value, { strict: false })) {
    throw new InvalidRequestError(`${name} is an address`)
  }
  return getAddress(value)
}

/** Bytes as hex. With `bytes`, exactly that many. */
export function hex(value: unknown, name: string, bytes?: number): Hex {
  if (typeof value !== 'string' || !isHex(value) || value.length % 2 !== 0) {
    throw new InvalidRequestError(`${name} is hex`)
  }
  if (bytes !== undefined && value.length !== 2 + bytes * 2) {
    throw new InvalidRequestError(`${name} is ${bytes} bytes of hex`)
  }
  if (value.length > 2 + 2 * 1_024) throw new InvalidRequestError(`${name} is too long`)
  return value
}

/**
 * A signature of a key, as 65 bytes: r, s and a recovery byte. Where a contract takes the
 * three parts apart, as a permit does, what does not parse is a malformed request.
 */
export function keySignature(value: unknown, name: string): Hex {
  const signature = hex(value, name, 65)
  try {
    parseSignature(signature)
  } catch {
    throw new InvalidRequestError(`${name} is not a signature of a key`)
  }
  return signature
}
