import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { addressBits } from '@desk/engine'
import type { Logger, Scheduler } from '@desk/runtime'

/**
 * Where a network address is, as far as the open API asks: in the United States, elsewhere, or not known. An
 * address that the country file does not list as a public one, a private, reserved or local address, is not
 * known, and so is a text that is no address at all.
 */
export type Country = 'US' | 'elsewhere' | 'unknown'

/** The table the open API takes the country of a caller from. */
export interface Countries {
  /** Where a network address is. It asks nothing of anybody: the table is read once, when the server starts. */
  readonly of: (address: string) => Country
  /** The release of the country file the table was made from, such as `2026-11`. */
  readonly release: string
}

/** What `scripts/us-addresses.mjs` writes beside the table. */
interface Manifest {
  readonly source: { readonly release: string }
  readonly table: { readonly file: string; readonly bytes: number; readonly sha256: string }
}

const DATA = new URL('../../data/', import.meta.url)
const MAGIC = 'USIP'

/** Whether a value lies in one of the runs, each from `firsts[i]` to `lasts[i]`, in order and apart. */
function inRuns4(firsts: Uint32Array, lasts: Uint32Array, value: number): boolean {
  let low = 0
  let high = firsts.length - 1
  while (low <= high) {
    const mid = (low + high) >>> 1
    if ((firsts[mid] ?? 0) > value) high = mid - 1
    else if ((lasts[mid] ?? 0) < value) low = mid + 1
    else return true
  }
  return false
}

function inRuns6(firsts: BigUint64Array, lasts: BigUint64Array, value: bigint): boolean {
  let low = 0
  let high = firsts.length - 1
  while (low <= high) {
    const mid = (low + high) >>> 1
    if ((firsts[mid] ?? 0n) > value) high = mid - 1
    else if ((lasts[mid] ?? 0n) < value) low = mid + 1
    else return true
  }
  return false
}

/**
 * The table as `scripts/us-addresses.mjs` lays it out: runs of the addresses of the United States and runs of
 * addresses that are not listed, IPv4 by address and IPv6 by /64.
 * @throws If the bytes are not such a table.
 */
export function countriesOf(table: Uint8Array, release: string): Countries {
  const view = new DataView(table.buffer, table.byteOffset, table.byteLength)
  const magic = String.fromCharCode(...table.subarray(0, 4))
  if (table.byteLength < 24 || magic !== MAGIC || view.getUint32(4, true) !== 1) {
    throw new Error('the table of the addresses of the United States is not one this code reads')
  }
  const counts = [0, 1, 2, 3].map((index) => view.getUint32(8 + 4 * index, true))
  const widths = [4, 4, 8, 8]
  const size = counts.reduce((sum, count, index) => sum + count * 2 * (widths[index] ?? 0), 24)
  if (size !== table.byteLength) {
    throw new Error('the table of the addresses of the United States is cut short or too long')
  }
  let at = 24
  const four = (count: number): [Uint32Array, Uint32Array] => {
    const firsts = new Uint32Array(count)
    const lasts = new Uint32Array(count)
    for (let index = 0; index < count; index += 1) {
      firsts[index] = view.getUint32(at, true)
      lasts[index] = view.getUint32(at + 4, true)
      at += 8
    }
    return [firsts, lasts]
  }
  const six = (count: number): [BigUint64Array, BigUint64Array] => {
    const firsts = new BigUint64Array(count)
    const lasts = new BigUint64Array(count)
    for (let index = 0; index < count; index += 1) {
      firsts[index] = view.getBigUint64(at, true)
      lasts[index] = view.getBigUint64(at + 8, true)
      at += 16
    }
    return [firsts, lasts]
  }
  const [us4, notListed4] = [four(counts[0] ?? 0), four(counts[1] ?? 0)]
  const [us6, notListed6] = [six(counts[2] ?? 0), six(counts[3] ?? 0)]
  return {
    release,
    of: (address) => {
      const bits = addressBits(address)
      if (bits === null) return 'unknown'
      if (bits.family === 4) {
        if (inRuns4(...us4, bits.bits)) return 'US'
        return inRuns4(...notListed4, bits.bits) ? 'unknown' : 'elsewhere'
      }
      if (inRuns6(...us6, bits.prefix)) return 'US'
      return inRuns6(...notListed6, bits.prefix) ? 'unknown' : 'elsewhere'
    },
  }
}

/**
 * Reads the table that `scripts/us-addresses.mjs` made from the release of DB-IP's IP to Country Lite its
 * manifest names, from `services/stack/data`. It reads nothing else and asks nothing of any network.
 * @throws If the table is not the one its manifest names, byte for byte.
 */
export function loadCountries(directory: URL = DATA): Countries {
  const manifest = JSON.parse(
    readFileSync(new URL('us-addresses.json', directory), 'utf8'),
  ) as Manifest
  const table = readFileSync(new URL(manifest.table.file, directory))
  const sha256 = createHash('sha256').update(table).digest('hex')
  if (table.byteLength !== manifest.table.bytes || sha256 !== manifest.table.sha256) {
    throw new Error(
      'the table of the addresses of the United States is not the one its manifest names',
    )
  }
  return countriesOf(table, manifest.source.release)
}

/** How long the orders from addresses of no known country are counted before the count goes to the log. */
export const NOT_KNOWN_COUNTED_OVER_MS = 3_600_000
/** The most network addresses of them kept apart in an hour: past it, more orders are counted and no more addresses. */
const MOST_ADDRESSES_KEPT = 10_000

/**
 * The orders that may open and come from a network address whose country the table does not know: a private,
 * reserved or local address, as a desk on one's own machine sees every caller. They are taken as from anywhere
 * else, and counted. The first of an hour starts the count, and when the hour is over what it came to goes to
 * the log in one line: the orders, and the network addresses they came from. An hour without any writes nothing.
 */
export class NotKnownCountries {
  readonly #scheduler: Scheduler
  readonly #logger: Logger
  readonly #addresses = new Set<string>()
  #orders = 0
  #counting = false
  #inAll = 0

  constructor(scheduler: Scheduler, logger: Logger) {
    this.#scheduler = scheduler
    this.#logger = logger
  }

  /** An order that may open came from this caller, whose country is not known. */
  note(caller: string): void {
    this.#orders += 1
    this.#inAll += 1
    if (this.#addresses.size < MOST_ADDRESSES_KEPT) this.#addresses.add(caller)
    if (this.#counting) return
    this.#counting = true
    this.#scheduler.setTimeout(() => {
      this.#logger.info('orders that may open came from network addresses of no known country', {
        overMs: NOT_KNOWN_COUNTED_OVER_MS,
        orders: this.#orders,
        addresses: this.#addresses.size,
        sinceTheStart: this.#inAll,
      })
      this.#orders = 0
      this.#addresses.clear()
      this.#counting = false
    }, NOT_KNOWN_COUNTED_OVER_MS)
  }

  /** How many such orders came since the open API started. */
  get inAll(): number {
    return this.#inAll
  }
}
