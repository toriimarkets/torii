import type { Slot } from '@desk/runtime'
import { networkKeyOf } from './network-key.ts'

/** How long the operator's word turns an address away: a day. */
export const TURNED_AWAY_MS = 86_400_000

/** Who turned an address away: the operator, or the desk itself by its rule. */
export type TurnedAwayBy = 'operator' | 'desk'

/** What is written down of the addresses that are turned away: each with the time it may come back. */
export interface TurnedAwayKept {
  readonly until: Readonly<Record<string, number>>
  /** The addresses whose time the desk set by itself. The operator set every other one. */
  readonly byDesk?: readonly string[]
}

/** An address that is turned away, the time it may come back, and who set that time. */
export interface TurnedAwayEntry {
  readonly address: string
  readonly untilMs: number
  readonly by: TurnedAwayBy
}

/**
 * An address as the open API names it: an account in lower case, or the network address a
 * caller calls from, by its key: an IPv6 address by its /64 (`networkKeyOf`). Anything else is
 * not an address.
 * @throws {RangeError} naming what is not an address.
 */
export function addressKey(address: string): string {
  const given = address.trim()
  if (/^0x[0-9a-fA-F]{40}$/.test(given)) return given.toLowerCase()
  const network = networkKeyOf(given)
  if (network !== null) return network
  throw new RangeError(`${given.slice(0, 64)} is neither an account nor a network address`)
}

/**
 * The addresses that are turned away from the open API: an account, or the network address a
 * caller calls from. The operator turns one away for a day, and the desk turns one away for an
 * hour by itself, by a rule of the open API's.
 *
 * Nothing takes one off before its time is over. A second word for an address that is turned
 * away makes its time end later, never sooner: the list only tightens, and it loosens by itself
 * when the time of the last word is over. Whoever set the time that stands is said with it. The
 * list is written down before it holds, so that an engine that starts again turns the same
 * addresses away.
 */
export class TurnedAway {
  readonly #slot: Slot<TurnedAwayKept>
  readonly #now: () => number
  #until: ReadonlyMap<string, number>
  #byDesk: ReadonlySet<string>

  constructor(slot: Slot<TurnedAwayKept>, now: () => number) {
    this.#slot = slot
    this.#now = now
    const kept = slot.read()
    const desk = new Set(kept?.byDesk ?? [])
    // What an engine before this one wrote down is keyed as this one keys it: an IPv6 address by its /64.
    // Where two addresses come to one key, the later time stands, with whoever set it.
    const until = new Map<string, number>()
    const byDesk = new Set<string>()
    for (const [written, untilMs] of Object.entries(kept?.until ?? {})) {
      let key = written
      try {
        key = addressKey(written)
      } catch {
        // Kept as it was written: nothing that is not an address was ever let onto the list.
      }
      if ((until.get(key) ?? Number.NEGATIVE_INFINITY) >= untilMs) continue
      until.set(key, untilMs)
      if (desk.has(written)) byDesk.add(key)
      else byDesk.delete(key)
    }
    this.#until = until
    this.#byDesk = byDesk
  }

  /**
   * Turns these addresses away for `forMs` from now, or for as long as they are already.
   * @param by Who says so. The time that stands is said to be of whoever set it.
   * @throws {RangeError} if one of them is not an address: then none is turned away.
   */
  add(
    addresses: readonly string[],
    forMs = TURNED_AWAY_MS,
    by: TurnedAwayBy = 'operator',
  ): TurnedAwayEntry[] {
    const keys = addresses.map(addressKey)
    const now = this.#now()
    const until = new Map([...this.#until].filter(([, atMs]) => atMs > now))
    const byDesk = new Set([...this.#byDesk].filter((key) => until.has(key)))
    for (const key of keys) {
      const later = now + forMs
      if ((until.get(key) ?? 0) >= later) continue
      until.set(key, later)
      if (by === 'desk') byDesk.add(key)
      else byDesk.delete(key)
    }
    // Written down first: what a restart would lose must not have been acted on.
    this.#slot.write({
      until: Object.fromEntries(until),
      ...(byDesk.size > 0 ? { byDesk: [...byDesk] } : {}),
    })
    this.#until = until
    this.#byDesk = byDesk
    return [...new Set(keys)].map((key) => this.#entry(key, until.get(key) ?? now))
  }

  /** Until when an address is turned away, or null if it is not. */
  until(address: string): number | null {
    return this.of(address)?.untilMs ?? null
  }

  /** An address that is turned away now, with until when and who set that, or null if it is not. */
  of(address: string): TurnedAwayEntry | null {
    let key: string
    try {
      key = addressKey(address)
    } catch {
      return null
    }
    const atMs = this.#until.get(key)
    return atMs !== undefined && atMs > this.#now() ? this.#entry(key, atMs) : null
  }

  /** Every address that is turned away now, the one that comes back first first. */
  now(): TurnedAwayEntry[] {
    const now = this.#now()
    return [...this.#until]
      .filter(([, untilMs]) => untilMs > now)
      .map(([address, untilMs]) => this.#entry(address, untilMs))
      .sort((one, other) => one.untilMs - other.untilMs)
  }

  #entry(address: string, untilMs: number): TurnedAwayEntry {
    return { address, untilMs, by: this.#byDesk.has(address) ? 'desk' : 'operator' }
  }
}
