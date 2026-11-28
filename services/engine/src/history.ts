import type { Segments } from '@desk/runtime'
import type { PathId } from '@desk/sdk'
import type { Address, Hex } from 'viem'

/**
 * One thing that happened to a client's position and that the chain has taken: a fill of an
 * order, a reduction the desk made without one because the margin no longer reached
 * (`forced`) or because the position's side stood over its budget (`budget`), a takeover, a
 * night's interest, or the client's own exit through the escape hatch.
 */
export interface HistoryEntry {
  readonly timeMs: number
  /**
   * `request` is a close the desk made because the position's owner asked it to: its own fill, like a
   * forced reduction, but at the client's word and without a fee.
   */
  readonly kind: 'fill' | 'forced' | 'budget' | 'request' | 'takeover' | 'interest' | 'escape'
  readonly account: Address
  readonly symbolId: number
  /** From the client's side: whether the client bought. For interest: whether the client paid. */
  readonly isBuy: boolean
  /** Units. Zero for interest. */
  readonly size: bigint
  /** JPY x 1e4. Zero for interest. */
  readonly price: bigint
  readonly fxRate: bigint
  /** What it was worth in collateral: the notional of a fill, the amount of a night's interest. */
  readonly amount: bigint
  /** How an order was executed. */
  readonly path?: PathId
  /** Whether a fill opened or added to a position. */
  readonly opening?: boolean
  /** The front end that sent the order, as the order named it. */
  readonly originId?: Hex
  /** The transaction that settled it. Null if the engine restarted before it heard which one. */
  readonly txHash: Hex | null
}

/** How many things of each kind the chain took in a stretch of time. Interest is not among them. */
export interface Taken {
  readonly fills: number
  /** Reductions the desk made without an order. */
  readonly forced: number
  readonly takeovers: number
}

/** Whose activity counts in which column. An address that is neither is a client. */
export interface Labels {
  readonly bots: ReadonlySet<string>
  readonly team: ReadonlySet<string>
}

/** One simulated day's activity of one group of accounts. */
export interface DayActivity {
  /** Accounts with at least one fill of an order that day. */
  readonly wallets: number
  readonly fills: number
  /** Notional of those fills, in collateral. */
  readonly volume: bigint
}

/** A simulated day in numbers. Bots and team wallets are counted apart, never together with clients. */
export interface DayStats {
  readonly day: number
  readonly clients: DayActivity
  readonly bots: DayActivity
  readonly team: DayActivity
}

/** The activity of one group of accounts over all days. A wallet is counted once. */
export interface GroupTotal {
  readonly wallets: number
  readonly fills: number
  readonly volume: bigint
}

/** The public numbers: the latest simulated days one by one, and everything so far in sums. */
export interface ActivityView {
  /** The latest simulated days that had a fill, oldest first. */
  readonly days: DayStats[]
  readonly totals: {
    readonly clients: GroupTotal
    readonly bots: GroupTotal
    readonly team: GroupTotal
  }
  /** How many simulated days had a fill of an order, of anybody. */
  readonly daysWithAFill: number
  /** The most client wallets that traded in one simulated day. */
  readonly mostClientWallets: number
}

type GroupName = 'clients' | 'bots' | 'team'

/**
 * The public numbers, kept as the entries come. Nothing here is worked out from the whole
 * history when somebody asks: a look costs the days it shows, however long the desk has run.
 *
 * A wallet is counted once a day and once in the total. The wallets of a day are kept as a
 * set for the latest two days, which is where an entry can still arrive, and as a number
 * for the days before.
 */
export class Activity {
  readonly #dayOf: (timeMs: number) => number
  readonly #labels: Labels
  readonly #days = new Map<
    number,
    Record<GroupName, { wallets: number; fills: number; volume: bigint }>
  >()
  readonly #walletsOfDay = new Map<number, Record<GroupName, Set<string>>>()
  readonly #ever: Record<GroupName, Set<string>> = {
    clients: new Set(),
    bots: new Set(),
    team: new Set(),
  }
  readonly #sums: Record<GroupName, { fills: number; volume: bigint }> = {
    clients: { fills: 0, volume: 0n },
    bots: { fills: 0, volume: 0n },
    team: { fills: 0, volume: 0n },
  }
  #latestDay = -1
  #mostClientWallets = 0

  /** @param dayOf The simulated day an instant falls on. */
  constructor(dayOf: (timeMs: number) => number, labels: Labels) {
    this.#dayOf = dayOf
    this.#labels = labels
  }

  /** Takes one entry in. Only a fill of an order is activity: a reduction the desk forced is nobody's. */
  take(entry: HistoryEntry): void {
    if (entry.kind !== 'fill') return
    this.add(this.#dayOf(entry.timeMs), entry.account, 1, entry.amount)
  }

  /**
   * Counts fills of one wallet on one simulated day. Days come in their order, as they do when they
   * happen: a day's wallets are told apart while the day is one of the latest two.
   * @param volume The notional of those fills, in collateral.
   */
  add(day: number, wallet: string, fills: number, volume: bigint): void {
    const account = wallet.toLowerCase()
    const group: GroupName = this.#labels.bots.has(account)
      ? 'bots'
      : this.#labels.team.has(account)
        ? 'team'
        : 'clients'
    const fresh = () => ({ wallets: 0, fills: 0, volume: 0n })
    const numbers = this.#days.get(day) ?? { clients: fresh(), bots: fresh(), team: fresh() }
    this.#days.set(day, numbers)
    numbers[group].fills += fills
    numbers[group].volume += volume
    this.#sums[group].fills += fills
    this.#sums[group].volume += volume
    this.#ever[group].add(account)

    if (day > this.#latestDay) {
      this.#latestDay = day
      // An entry is added when the chain has taken it, seconds after it happened: two days of sets are enough.
      for (const kept of this.#walletsOfDay.keys()) {
        if (kept < day - 1) this.#walletsOfDay.delete(kept)
      }
    }
    const sets = this.#walletsOfDay.get(day)
    if (sets) {
      sets[group].add(account)
      numbers[group].wallets = sets[group].size
    } else if (day >= this.#latestDay - 1) {
      const started: Record<GroupName, Set<string>> = {
        clients: new Set(),
        bots: new Set(),
        team: new Set(),
      }
      started[group].add(account)
      this.#walletsOfDay.set(day, started)
      numbers[group].wallets = 1
    }
    if (numbers.clients.wallets > this.#mostClientWallets) {
      this.#mostClientWallets = numbers.clients.wallets
    }
  }

  /** The numbers as they stand. @param lastDays How many of the latest days with a fill to show. */
  view(lastDays: number): ActivityView {
    const days = [...this.#days.keys()].sort((a, b) => a - b).slice(-lastDays)
    const total = (group: GroupName): GroupTotal => ({
      wallets: this.#ever[group].size,
      fills: this.#sums[group].fills,
      volume: this.#sums[group].volume,
    })
    return {
      days: days.map((day) => {
        const numbers = this.#days.get(day)
        const of = (group: GroupName): DayActivity => ({
          ...(numbers?.[group] ?? { wallets: 0, fills: 0, volume: 0n }),
        })
        return { day, clients: of('clients'), bots: of('bots'), team: of('team') }
      }),
      totals: { clients: total('clients'), bots: total('bots'), team: total('team') },
      daysWithAFill: this.#days.size,
      mostClientWallets: this.#mostClientWallets,
    }
  }
}

/** What one wallet did on one simulated day: how many of its orders were filled, and their notional. */
export type WalletDay = readonly [account: string, fills: number, volume: bigint]

/**
 * What is written down for the public numbers: a simulated day that is over, with every wallet that
 * had a fill of an order on it, and a fill that the chain took after its day had been written down.
 * A day without a fill is written down too, with no wallet: the last day written is how far the
 * numbers on the disk go.
 */
export type ActivityRecord =
  | { readonly t: 'day'; readonly day: number; readonly wallets: readonly WalletDay[] }
  | { readonly t: 'late'; readonly day: number; readonly account: string; readonly volume: bigint }

export interface HistoryOptions {
  /**
   * The simulated day an instant falls on, and where the days that are over are written down. With
   * both, the public numbers do not depend on how many entries are still kept.
   */
  readonly dayOf?: (timeMs: number) => number
  readonly days?: Segments<ActivityRecord>
  /** The most entries that are kept, in memory and on the disk. Default: 20,000. */
  readonly mostEntries?: number
}

/** The most entries of all accounts that the history keeps. An entry is some 400 bytes on the disk. */
const MOST_ENTRIES = 20_000

/**
 * What the engine keeps of what happened to clients' positions, for a client's own history
 * and for the public numbers.
 *
 * An entry is added when the chain has taken what it describes, so nothing here was ever
 * taken back. The chain's events are the record that counts, and this is the copy that can be
 * read without asking a node.
 *
 * It is a copy of the latest entries, and not of all of them. The journal is in parts, a new
 * one for each simulated day, and the parts that hold only entries older than the latest
 * 20,000 are dropped: a history that kept everything would take a start as long as the
 * desk's whole life, and memory with it. The public numbers do not shrink with that. Each day
 * that is over is written down by wallet in a record of its own, and the numbers are added up
 * from those records, with the labels of the moment.
 */
export class History {
  readonly #parts: Segments<HistoryEntry>
  readonly #dayOf: ((timeMs: number) => number) | undefined
  readonly #days: Segments<ActivityRecord> | undefined
  readonly #most: number
  #entries: HistoryEntry[] = []
  /** The entries of each account, in order: a client's history is asked for with every look at an account. */
  readonly #byAccount = new Map<string, HistoryEntry[]>()
  /** How many entries each part of the journal holds. */
  readonly #counts = new Map<number, number>()
  /** The last simulated day that is written down for the public numbers. */
  #closedThrough = -1
  /** The days after it that had a fill: what each wallet did on them. */
  readonly #openDays = new Map<number, Map<string, { fills: number; volume: bigint }>>()
  readonly #listeners: ((entry: HistoryEntry) => void)[] = []
  readonly #watchers: ((account: Address, atBlock?: bigint) => void)[] = []

  constructor(parts: Segments<HistoryEntry>, options: HistoryOptions = {}) {
    this.#parts = parts
    this.#dayOf = options.dayOf
    this.#days = options.dayOf ? options.days : undefined
    this.#most = options.mostEntries ?? MOST_ENTRIES
    this.#days?.each(0, (record) => {
      if (record.t === 'day' && record.day > this.#closedThrough) this.#closedThrough = record.day
    })
    for (const part of parts.list()) {
      let count = 0
      parts.each(part, (entry) => {
        count += 1
        this.#keep(entry)
        this.#count(entry)
      })
      this.#counts.set(part, count)
    }
  }

  append(entry: HistoryEntry): void {
    this.#parts.append(entry)
    const part = this.#parts.current()
    this.#counts.set(part, (this.#counts.get(part) ?? 0) + 1)
    this.#keep(entry)
    // A fill of a day that is written down already is written down by itself.
    if (!this.#count(entry) && this.#days && this.#dayOf && entry.kind === 'fill') {
      this.#days.append({
        t: 'late',
        day: this.#dayOf(entry.timeMs),
        account: entry.account.toLowerCase(),
        volume: entry.amount,
      })
    }
    for (const listener of this.#listeners) listener(entry)
  }

  /** Keeps an entry in memory, and lets go of the oldest when there are more than are kept. */
  #keep(entry: HistoryEntry): void {
    this.#entries.push(entry)
    const account = entry.account.toLowerCase()
    const mine = this.#byAccount.get(account)
    if (mine) mine.push(entry)
    else this.#byAccount.set(account, [entry])
    // Let go of in one go now and then, and not an entry at a time.
    if (this.#entries.length < this.#most + Math.max(1, this.#most >> 3)) return
    const gone = this.#entries.splice(0, this.#entries.length - this.#most)
    for (const old of gone) {
      const key = old.account.toLowerCase()
      const theirs = this.#byAccount.get(key)
      // An account's entries are in the order of all entries: its oldest is the one that goes.
      if (theirs?.[0] === old) theirs.shift()
      if (theirs?.length === 0) this.#byAccount.delete(key)
    }
  }

  /**
   * Counts a fill for its day, if that day is not written down yet.
   * @returns False for a fill of a day that is written down already.
   */
  #count(entry: HistoryEntry): boolean {
    if (!this.#dayOf || entry.kind !== 'fill') return true
    const day = this.#dayOf(entry.timeMs)
    if (day <= this.#closedThrough) return false
    let wallets = this.#openDays.get(day)
    if (!wallets) {
      wallets = new Map()
      this.#openDays.set(day, wallets)
    }
    const account = entry.account.toLowerCase()
    const wallet = wallets.get(account) ?? { fills: 0, volume: 0n }
    wallet.fills += 1
    wallet.volume += entry.amount
    wallets.set(account, wallet)
    return true
  }

  /**
   * Tells the history which simulated day it is. Every day before it is written down for the public
   * numbers, by wallet, and the journal begins a new part if the last one holds anything. The parts
   * that hold only entries older than the history keeps are dropped.
   */
  turnTo(day: number): void {
    if (day - 1 <= this.#closedThrough) return
    if (this.#days) {
      // The days first, then the new part: a history that ends in between finds the days written down,
      // and counts none of their fills a second time.
      for (const open of [...this.#openDays.keys()].sort((a, b) => a - b)) {
        if (open >= day) continue
        const wallets = [...(this.#openDays.get(open) ?? [])].map(
          ([account, { fills, volume }]): WalletDay => [account, fills, volume],
        )
        this.#days.append({ t: 'day', day: open, wallets })
        this.#openDays.delete(open)
      }
      this.#days.append({ t: 'day', day: day - 1, wallets: [] })
    }
    this.#closedThrough = day - 1
    if ((this.#counts.get(this.#parts.current()) ?? 0) === 0) return
    this.#counts.set(this.#parts.roll(), 0)
    // From the newest part back: once the parts that are kept hold as many entries as the history keeps,
    // the ones before them go.
    let held = 0
    let oldest = this.#parts.current()
    for (const part of [...this.#counts.keys()].sort((a, b) => b - a)) {
      if (held >= this.#most) {
        this.#counts.delete(part)
        continue
      }
      held += this.#counts.get(part) ?? 0
      oldest = part
    }
    this.#parts.dropBelow(oldest)
  }

  /** Tells `listener` of every entry from now on. */
  on(listener: (entry: HistoryEntry) => void): void {
    this.#listeners.push(listener)
  }

  /**
   * Says that the chain holds something else for an account than a moment ago, without an entry:
   * a lock set margin aside for an order, or gave it back, or the vault's event of a deposit or a
   * withdrawal. Whoever keeps what it read of the account reads it again.
   * @param atBlock The block of the event that said so, if one did: a read of an older block is not of it.
   */
  touch(account: Address, atBlock?: bigint): void {
    for (const watcher of this.#watchers) watcher(account, atBlock)
  }

  /** Tells `watcher` of every account that is touched from now on. */
  onTouched(watcher: (account: Address, atBlock?: bigint) => void): void {
    this.#watchers.push(watcher)
  }

  get length(): number {
    return this.#entries.length
  }

  /** The latest entries of one account, newest first. */
  of(account: Address, limit = 100): HistoryEntry[] {
    return (this.#byAccount.get(account.toLowerCase()) ?? []).slice(-limit).reverse()
  }

  /**
   * The public numbers of this history, kept from now on: one pass over what is written down of the
   * days that are over, the days since, and every entry as it is added. Whoever shows the numbers asks
   * for this once and keeps it. Which group a wallet belongs to is decided here, by the labels given: a
   * wallet that is labelled later is counted apart for every day it ever traded on.
   * @param dayOf The simulated day an instant falls on.
   */
  activity(dayOf: (timeMs: number) => number, labels: Labels): Activity {
    const activity = new Activity(dayOf, labels)
    if (this.#days) {
      // The days that are over, as they were written down, and then the days since.
      this.#days.each(0, (record) => {
        if (record.t === 'late') activity.add(record.day, record.account, 1, record.volume)
        else
          for (const [account, fills, volume] of record.wallets) {
            activity.add(record.day, account, fills, volume)
          }
      })
      for (const day of [...this.#openDays.keys()].sort((a, b) => a - b)) {
        for (const [account, { fills, volume }] of this.#openDays.get(day) ?? []) {
          activity.add(day, account, fills, volume)
        }
      }
    } else {
      for (const entry of this.#entries) activity.take(entry)
    }
    this.on((entry) => {
      activity.take(entry)
    })
    return activity
  }

  /**
   * What the chain took in a stretch of time, from `fromMs` to just before `toMs`: fills of
   * orders, reductions the desk made without an order, and takeovers. With a symbol, in that
   * symbol alone. The entries are in the order of their time, so the first one of the stretch
   * is found by halving.
   */
  between(fromMs: number, toMs: number, symbolId?: number): Taken {
    let low = 0
    let high = this.#entries.length
    while (low < high) {
      const middle = (low + high) >> 1
      if ((this.#entries[middle]?.timeMs ?? 0) < fromMs) low = middle + 1
      else high = middle
    }
    const taken = { fills: 0, forced: 0, takeovers: 0 }
    for (let index = low; index < this.#entries.length; index += 1) {
      const entry = this.#entries[index]
      if (!entry || entry.timeMs >= toMs) break
      if (symbolId !== undefined && entry.symbolId !== symbolId) continue
      if (entry.kind === 'fill') taken.fills += 1
      else if (entry.kind === 'forced' || entry.kind === 'budget') taken.forced += 1
      else if (entry.kind === 'takeover') taken.takeovers += 1
    }
    return taken
  }

  /** The latest entries of every account, newest first. */
  recent(limit = 100): HistoryEntry[] {
    return this.#entries.slice(-limit).reverse()
  }
}
