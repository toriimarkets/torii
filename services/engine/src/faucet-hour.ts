import type { Slot } from '@desk/runtime'
import { callerKey } from './network-key.ts'

/** The stretch over which the faucet's grants are counted: an hour. */
export const FAUCET_HOUR_MS = 3_600_000

/**
 * A grant of the faucet: when it was taken, and the network address the request came from, if one did,
 * by its key: an IPv6 address by its /64.
 */
export interface FaucetGrantKept {
  readonly atMs: number
  readonly from?: string
}

/**
 * What is written down of the faucet's hour: the grants of the last hour, oldest first, and when the
 * hour last gave the last grant it may.
 */
export interface FaucetHourKept {
  readonly grants: readonly FaucetGrantKept[]
  readonly ranOutAtMs?: number
}

/** How many grants the faucet gives in any hour. */
export interface FaucetLimits {
  /** To everybody together. */
  readonly anHour: number
  /** To the requests of one network address. */
  readonly ofOneSource: number
}

/** A grant that the hour had room for. */
export interface FaucetGrant {
  readonly ok: true
  /** The grant was not paid after all: the hour has its place back. */
  readonly giveBack: () => void
}

/** Why no grant can be taken now, and from when one can. */
export interface FaucetNo {
  readonly ok: false
  /** `hour`: the hour has given all it gives to everybody together. `source`: all it gives one network address. */
  readonly by: 'hour' | 'source'
  readonly nextAtMs: number
}

/** What the faucet's hour stands at. */
export interface FaucetHourView {
  /** The grants of the last hour. */
  readonly lastHour: number
  /** When the next grant can be taken, if the hour has none left. Null: one can be taken now. */
  readonly nextAtMs: number | null
  /** When the hour last gave the last grant it may. Null: it never did. */
  readonly ranOutAtMs: number | null
}

/** When the next grant fits under `most`, of grants that are as many or more, oldest first: an hour after the one that must leave last. */
function nextOf(grants: readonly FaucetGrantKept[], most: number): number {
  return (grants[grants.length - most]?.atMs ?? 0) + FAUCET_HOUR_MS
}

/**
 * The faucet's grants of the last hour, for the whole desk: so many in any hour, whoever asks, and so
 * many of them for the requests of one network address.
 *
 * The faucet pays an address once, and an address costs nothing to make. A limit for each caller
 * holds back one caller; the hour holds back all of them together, and its limit for one network
 * address keeps one address from emptying it for everybody. A grant is counted when it is taken,
 * before it is sent, and it is written down first, with the network address it came from, so that an
 * engine that starts again in between finds it counted. A grant that was not paid after all is given
 * back. The hour also writes down when it last gave the last grant it may: the operator is told of
 * that. The open API serves the faucet in the engine's process, and so the engine keeps this.
 */
export class FaucetHour {
  readonly #slot: Slot<FaucetHourKept>
  readonly #now: () => number
  #grants: readonly FaucetGrantKept[]
  #ranOutAtMs: number | undefined

  constructor(slot: Slot<FaucetHourKept>, now: () => number) {
    this.#slot = slot
    this.#now = now
    const kept = slot.read()
    this.#grants = [...(kept?.grants ?? [])].sort((one, other) => one.atMs - other.atMs)
    this.#ranOutAtMs = kept?.ranOutAtMs
  }

  /**
   * Why a grant for a request from `from` cannot be taken now. Null: it can. A network address is
   * counted by its key: the addresses of one IPv6 /64 are one (`callerKey`).
   */
  refusal(limits: FaucetLimits, from?: string): FaucetNo | null {
    const recent = this.#recent(this.#now())
    if (recent.length >= limits.anHour) {
      return { ok: false, by: 'hour', nextAtMs: nextOf(recent, limits.anHour) }
    }
    if (from === undefined) return null
    const key = callerKey(from)
    // As an engine before this one may have written it: the address as it was.
    const theirs = recent.filter(
      (grant) => grant.from !== undefined && callerKey(grant.from) === key,
    )
    return theirs.length >= limits.ofOneSource
      ? { ok: false, by: 'source', nextAtMs: nextOf(theirs, limits.ofOneSource) }
      : null
  }

  /** Takes a grant for a request from `from`, if the hour has room for it. It is written down by the key of `from`. */
  take(limits: FaucetLimits, from?: string): FaucetGrant | FaucetNo {
    const no = this.refusal(limits, from)
    if (no) return no
    const now = this.#now()
    const grant: FaucetGrantKept =
      from === undefined ? { atMs: now } : { atMs: now, from: callerKey(from) }
    const grants = [...this.#recent(now), grant]
    // The hour has given the last it may: whoever comes next is refused, and the operator is told.
    this.#write(grants, grants.length >= limits.anHour ? now : this.#ranOutAtMs)
    let given = false
    return {
      ok: true,
      giveBack: () => {
        if (given) return
        given = true
        // A grant that is an hour old has left the count by itself.
        if (this.#grants.includes(grant)) this.#write(this.#grants.filter((one) => one !== grant))
      },
    }
  }

  /** How many grants the last hour gave, when the next can be taken if none is left, and when it last ran out. */
  view(anHour: number): FaucetHourView {
    const recent = this.#recent(this.#now())
    return {
      lastHour: recent.length,
      nextAtMs: recent.length >= anHour ? nextOf(recent, anHour) : null,
      ranOutAtMs: this.#ranOutAtMs ?? null,
    }
  }

  #recent(now: number): readonly FaucetGrantKept[] {
    return this.#grants.filter((grant) => now - grant.atMs < FAUCET_HOUR_MS)
  }

  #write(grants: readonly FaucetGrantKept[], ranOutAtMs = this.#ranOutAtMs): void {
    this.#slot.write({ grants, ...(ranOutAtMs === undefined ? {} : { ranOutAtMs }) })
    this.#grants = grants
    this.#ranOutAtMs = ranOutAtMs
  }
}
