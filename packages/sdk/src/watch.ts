import type { Logger, Scheduler, Slot } from '@desk/runtime'
import { parseEventLogs, type AbiEvent, type Address, type Log, type PublicClient } from 'viem'
import { limitsAbi, reconAbi, settlementAbi, vaultAbi } from './abis.generated.ts'
import { blockTimeMs } from './chain.ts'
import type { Deployment } from './deployment.ts'

const ABI = [...settlementAbi, ...limitsAbi, ...vaultAbi, ...reconAbi] as const

/** How many passed blocks a watch keeps to say. */
const PASSED_KEPT = 20
/**
 * Whoever listens is told of the blocks gone past at most this often, once for however many: what each keeps is read
 * again at most twenty times in ten minutes, however many blocks a node refuses.
 */
const PASSES_SAID_EVERY_MS = 30_000
/** How many requests for pieces of a refused stretch a watch has on their way at once. */
const ASKED_AT_ONCE = 4
/** Into how many parts a refused stretch is cut at a time: three steps take two hundred blocks down to one. */
const PARTS = 8n
/** How long a watch waits before it asks again for what a node refused for its load: twice as long each time, up to the most. */
const BACKOFF_FIRST_MS = 500
const BACKOFF_MOST_MS = 8_000
/** How long a look waits on a node's load in all before it ends: the next look goes on from the same block. */
const WAITED_IN_A_LOOK_MS = 60_000
/** A refusal for the size of an answer, by the services' client or by the node: the one refusal a stretch is read narrower for. */
const SIZE =
  /too large|size limit|response size|max(?:imum)? results|more than \d+ results|too many results|results? exceed/i
/** A refusal for the node's load: asked again a little later, and never read narrower for. */
const LOAD = /too many requests|rate.?limit|request limit|limit reached/i
/**
 * In how many looks a stretch may fail other than for its size or for the node's load before it is read by pieces all
 * the same, in the last of them and only while the node serves the block before it: a node may refuse a heavy answer
 * in words the watch does not know, or never finish it. The risk kernel looks every half a minute, and opens nothing
 * once three of its looks in a row have read nothing.
 */
const FAILED_LOOKS_BEFORE_PIECES = 3
/**
 * How many times a request that fails in words of neither size nor load is asked again in a look, as one refused for load
 * is: one request at a time, after half a second, one, two, four and eight. A node may shed load by a status or in words
 * the watch does not know, and the watch takes it to answer at once when it does. So a failure that took `SLOW_MS` or
 * more is not asked again: a node that takes as long to shed a request is not waited for. The latest block, the stretch whole and its pieces are asked again so in the looks before the third in which the
 * stretch fails, and the request that asks whether the node serves logs at all in every look. A stretch or a piece that
 * still fails ends the look, and counts as a look in which the stretch failed. Words in which the node has stated its
 * limit (`#limitWords`) are asked again as often, in every look and for every request.
 */
const OTHER_FAILURES_ASKED_AGAIN = 5
/**
 * How long a failure may have taken to be one the node shed at once: the services' client tries an answer of an HTTP
 * status twice, 150 ms apart, so such a failure takes that and two round trips. A node that took longer to say no is
 * taken to have worked on the request, or never to have answered it.
 */
const SLOW_MS = 1_000
/** Words of time, the client's or the node's for its own time: never taken for the words in which a node states its limit. */
const OF_TIME = /took too long|timed? ?out|timeout|deadline/i

/**
 * Whether a request is asked again for a failure in words of neither size nor load that came at once: no, yes, or only
 * for one in words a node may state its limit in, not of time.
 */
type AskAgain = boolean | 'for its limit'

/** What a request for a piece is told once a request of its look has failed: the look has ended. */
class LookEndedError extends Error {
  constructor() {
    super('the look ended: a request of it had failed')
  }
}

/** An error and what caused it, the error first. */
function chainOf(error: unknown): unknown[] {
  const chain: unknown[] = []
  let current: unknown = error
  while (current !== undefined && current !== null && chain.length < 10) {
    chain.push(current)
    current = typeof current === 'object' ? (current as { cause?: unknown }).cause : undefined
  }
  return chain
}

const textOf = (one: unknown): string => {
  if (typeof one !== 'object' || one === null) return String(one)
  const { shortMessage, details, message } = one as Record<string, unknown>
  return [shortMessage, details, message].filter((part) => typeof part === 'string').join(' ')
}

/** Whether a request failed because the answer was too large to send or to take. */
function refusedForSize(error: unknown): boolean {
  return chainOf(error).some(
    (one) =>
      (one as { name?: unknown }).name === 'ResponseBodyTooLargeError' || SIZE.test(textOf(one)),
  )
}

/** Whether a node refused a request for its load: HTTP 429, or a rate limit by its code or its words. */
function refusedForLoad(error: unknown): boolean {
  return chainOf(error).some((one) => {
    const { status, code } = (typeof one === 'object' && one !== null ? one : {}) as Record<
      string,
      unknown
    >
    return (
      status === 429 || code === 429 || code === -32005 || code === -32007 || LOAD.test(textOf(one))
    )
  })
}

/**
 * Whether nobody answered a request in its time: the client gave up on it, or a gateway did (HTTP 504 or 408). A node
 * that says it ran out of its own time answered.
 */
function gotNoAnswer(error: unknown): boolean {
  return chainOf(error).some((one) => {
    const { name, status } = (typeof one === 'object' && one !== null ? one : {}) as Record<
      string,
      unknown
    >
    return name === 'TimeoutError' || status === 504 || status === 408
  })
}

/** Whether a failure got no answer in its time, or speaks of time: it is not one in which a node states its limit. */
const ofTime = (error: unknown): boolean =>
  gotNoAnswer(error) || chainOf(error).some((one) => OF_TIME.test(textOf(one)))

/** What one error of a chain says: its details, or its short message, or the first line of its message. */
function saysOf(one: unknown): string {
  if (typeof one !== 'object' || one === null) return String(one)
  const { details, shortMessage, message } = one as Record<string, unknown>
  for (const part of [details, shortMessage, message]) {
    if (typeof part === 'string' && part.length > 0) return part.split('\n')[0] ?? part
  }
  return ''
}

/**
 * The words of a failure, to know it again: the status of an HTTP answer that has one, or a node's error code with its
 * words, or the words alone, in small letters and without figures.
 */
function wordsOf(error: unknown): string {
  const plain = (text: string): string =>
    text.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 200)
  const chain = chainOf(error)
  for (const one of chain) {
    const { status, code } = (typeof one === 'object' && one !== null ? one : {}) as Record<
      string,
      unknown
    >
    if (typeof status === 'number') return `HTTP ${String(status)}`
    if (typeof code === 'number') return `code ${String(code)}: ${plain(saysOf(one))}`
  }
  return plain(saysOf(chain[0]))
}

/** Each contract of the desk, with its events: a stretch that cannot be read whole is read a contract, or an event, at a time. */
const PIECES = (
  [
    ['settlement', settlementAbi],
    ['limits', limitsAbi],
    ['vault', vaultAbi],
    ['recon', reconAbi],
  ] as const
).map(([name, abi]) => ({
  name,
  events: (abi as readonly { readonly type: string }[]).filter(
    (item): item is AbiEvent => item.type === 'event',
  ),
}))

type Parsed = ReturnType<typeof parseEventLogs<typeof ABI>>[number]

type Name = (typeof PIECES)[number]['name']
/** A request for a piece of a stretch: of some contracts, and of some kinds of event of one, or of every kind. */
interface Ask {
  readonly names: readonly Name[]
  readonly kinds?: readonly AbiEvent[]
}
/** Every contract, every kind: a stretch, or a part of one, asked for whole. */
const EVERYTHING: Ask = { names: PIECES.map((piece) => piece.name) }
/** What a stretch read by pieces held: its logs, and for each block what of it could not be read. */
interface Read {
  readonly logs: Log[]
  readonly unread: Map<bigint, Set<string>>
}

const unreadOf = (read: Read, block: bigint): Set<string> => {
  const known = read.unread.get(block)
  if (known) return known
  const fresh = new Set<string>()
  read.unread.set(block, fresh)
  return fresh
}

/** `from` to `to` cut into at most `PARTS` stretches of blocks next to each other, as even as they come. */
function partsOf(from: bigint, to: bigint): (readonly [bigint, bigint])[] {
  const blocks = to - from + 1n
  const count = blocks < PARTS ? blocks : PARTS
  const parts: (readonly [bigint, bigint])[] = []
  let start = from
  for (let index = 0n; index < count; index += 1n) {
    const size = blocks / count + (index < blocks % count ? 1n : 0n)
    parts.push([start, start + size - 1n])
    start += size
  }
  return parts
}

/** Logs in the order of the chain: by block, and in a block by their index. */
const inChainOrder = (one: Log, other: Log): number => {
  const a = one.blockNumber ?? 0n
  const b = other.blockNumber ?? 0n
  if (a !== b) return a < b ? -1 : 1
  return (one.logIndex ?? 0) - (other.logIndex ?? 0)
}

/** An event of one of the desk's contracts, with the contract that emitted it. */
export type DeskEvent = Parsed & {
  readonly contract: 'settlement' | 'limits' | 'vault' | 'recon'
}

export interface ChainWatchOptions {
  readonly client: PublicClient
  readonly deployment: Deployment
  readonly scheduler: Scheduler
  readonly logger: Logger
  /**
   * The most blocks one request for logs may span. A provider's plan sets it: some serve ten
   * blocks a request, some ten thousand. Default 100.
   */
  readonly maxRangeBlocks?: bigint
  /** The first block to read. Default: the block the contracts were deployed at. */
  readonly fromBlock?: bigint
  /**
   * Where the watch writes down how far it has read. A service that starts again carries on
   * from there, and not from the block of the deployment: on a chain with 200 ms blocks that
   * is 432,000 blocks for every day gone by.
   */
  readonly cursor?: Slot<WatchCursor>
}

/** A block whose events the node would not serve, not even of that block alone, and that the watch went past. */
export interface PassedBlock {
  readonly block: bigint
  /** When the watch went past it, by the service's clock. */
  readonly atMs: number
  /** What the node answered. */
  readonly error: string
  /** What of it could not be read, by contract or by contract and event: whatever else it held was read and handed out. */
  readonly unread: readonly string[]
}

/** Since when every look of a watch has failed, in how many looks, and the block it stands at. */
export interface WatchFailing {
  readonly sinceMs: number
  readonly looks: number
  readonly block: number
}

/** A watch's `failing` as a service shows it to others: the block as a number. Null while its last look read through. */
export function failingOf(
  failing: { readonly sinceMs: number; readonly looks: number; readonly block: bigint } | null,
): WatchFailing | null {
  return failing === null
    ? null
    : { sinceMs: failing.sinceMs, looks: failing.looks, block: Number(failing.block) }
}

/** How far a watch has read: the first block it has not read yet. */
export interface WatchCursor {
  readonly next: bigint
  /**
   * A block whose logs the node served whole, at or before the one the watch read last: a watch that starts again asks
   * for it to tell a node that refuses one block from a node that refuses all. Not the block before `next`, which may
   * be one the watch went past.
   */
  readonly served?: bigint
  /**
   * How many positions the service had written down beside the cursor when it wrote it. The events
   * that told of them are behind the cursor: see `chainAccess`.
   */
  readonly positions?: number
}

/**
 * Follows the events of the desk's contracts: the one way a service learns of a change that
 * it did not make itself.
 *
 * A look is one request for logs, for all four contracts at once, from the block after the
 * last event it saw up to the latest block. While nothing happens the same stretch is asked
 * for again and grows, so before it would pass what the provider serves in one request the
 * watch asks for the number of the latest block, reads up to exactly there, and starts
 * again after it. An event may be handed out twice, never not at all, so whoever listens
 * treats an event as "this may have changed" and reads the fact itself from the chain.
 *
 * The latest block of this chain can still be replaced by its sequencer. A listener that
 * acted on an event without reading the chain again would have to wait for a block that
 * cannot be. None does.
 *
 * A node may refuse the logs of a stretch for good: an answer too large to send, or to take, which the client the
 * services use refuses beyond a set size. Anybody can make a block heavy with events of the vault. A stretch that
 * the node does not answer for whole is read a contract at a time, a contract that is refused a kind of event at a
 * time, and a kind that is refused by parts of the stretch, eight at a time, down to the blocks that hold too much of
 * it; a kind refused for a block is asked for alone from then on, and the rest of its contract apart. A stretch that
 * is refused whatever is asked of it is read by its parts, whole, down to the blocks it is refused for. Four requests
 * are on their way at once. Only a refusal for the size of an answer is read narrower: what the node refuses for its
 * load is asked for again a little later, one request at a time from then on, and any other failure ends the look,
 * which the next one begins again from the same block. A request that fails in words of neither size nor load is asked
 * for again as one refused for load is, five times at the most, unless the failure took a second or more: the latest
 * block, the stretch whole and its pieces, and the request that asks whether the node serves logs at all. Words that a
 * request got past when it was asked again are the node's way of stating its limit, unless they speak of time: they are
 * waited out as its load from then on, five times a request at the most, in every look. A look after one that failed at
 * the stretch from the watch's place asks for it the exact way at once. A stretch that fails other than for its size or
 * the node's load in three looks, whole or at a piece, is read by pieces in the third all the same: a piece that fails
 * so there is asked once more, the node's load waited out, at once if it failed at once and otherwise only if it is a
 * single block that nobody answered in its time, and is taken for a refusal while the node answers for a block it
 * served before. If the node does not, the look ends with nothing gone past. The node may refuse a heavy answer in words
 * the watch does not know, or never finish it; it may also shed load in such words. What still cannot be read, while
 * the node serves the logs of a block it served before, the watch goes past: everything else of the stretch is handed
 * out, each block and what of it could not be read are kept to say (`passed`), and whoever listens is told (`onPassed`)
 * at once, or, within half a minute of the last time, when that half minute is over: once for however many blocks.
 * Whoever keeps what the events would have told of reads it again from the chain. A node that serves no logs at all
 * is waited for: one request for a block it served before tells, and nothing is read narrower or passed for it.
 */
export class ChainWatch {
  readonly #o: ChainWatchOptions
  readonly #addresses: Address[]
  readonly #contractOf = new Map<string, DeskEvent['contract']>()
  readonly #listeners: ((events: readonly DeskEvent[]) => void)[] = []
  readonly #passListeners: ((block: bigint) => void)[] = []
  readonly #passed: PassedBlock[] = []
  /**
   * A block whose logs the node served whole, by a request for exactly a stretch that held it: one it will serve again, to
   * tell a node that refuses one block from a node that refuses all.
   */
  #served: bigint | undefined
  /** Whether the node has served logs in the look under way: a stretch it refuses is then read narrower. */
  #servesNow = false
  /** The latest block gone past that whoever listens has not been told of yet. */
  #passPending: bigint | undefined
  #passSaidAtMs = Number.NEGATIVE_INFINITY
  /** Set while whoever listens is to be told when the half minute is over. */
  #passTimer: unknown
  /** Kinds of event of each contract that the node refused for a block, which a refused stretch asks for alone. */
  readonly #heavy = new Map<Name, Set<string>>()
  /** Requests for pieces on their way, and those waiting for their turn. */
  #asking = 0
  readonly #waiting: (() => void)[] = []
  /** The look under way, by its number, and the last look a request of which failed other than for its size. */
  #lookNumber = 0
  #spoilt = -1
  /** Whether the node refused a request for its load in the look under way: one request at a time from then on. */
  #limited = false
  /** A stretch that failed other than for its size or the node's load, by its first block: in how many looks, and the last. */
  #failed: { readonly from: bigint; looks: number; lastLook: number } | undefined
  /** The third look in which a stretch failed so, and the stretch's first block: it reads the stretch by pieces. */
  #third: { readonly look: number; readonly from: bigint } | undefined
  /** The failure that ended the look `#spoilt` names: the first request of it that failed so. */
  #spoiledBy: unknown
  /**
   * Words in which the node has stated its limit: those of a failure, in words of neither size nor load and not of time,
   * that the request got past when it was asked again. Waited out as its load from then on, as long as the watch runs.
   */
  readonly #limitWords = new Set<string>()
  /** Failures in such words that were asked again as often as they may be: failures in other words from then on. */
  readonly #pastLimit = new WeakSet<object>()
  /** How long each failure took, from the request that it ended to its answer. */
  readonly #tookMs = new WeakMap<object, number>()
  /** The start of the first look that failed after the last that read up to the chain's latest block, and how many have. */
  #failingSinceMs: number | undefined
  #failingLooks = 0
  #backoffMs = BACKOFF_FIRST_MS
  /** How long the look under way has waited on the node's load. */
  #waitedMs = 0
  readonly #maxRange: bigint
  readonly #blockMs: number
  /** The first block not read yet. */
  #next: bigint
  /** The same, as it was last written down. */
  #kept: bigint | undefined
  /** A block that was the latest at a known moment, to tell how far the chain has come since. */
  #anchor: { readonly block: bigint; readonly atMs: number } | undefined
  #looking: Promise<void> | undefined
  /** When a look last read the events up to the chain's latest block, by the service's clock. */
  #readAtMs: number | undefined

  constructor(options: ChainWatchOptions) {
    this.#o = options
    const { contracts } = options.deployment
    for (const name of ['settlement', 'limits', 'vault', 'recon'] as const) {
      this.#contractOf.set(contracts[name].toLowerCase(), name)
    }
    this.#addresses = [contracts.settlement, contracts.limits, contracts.vault, contracts.recon]
    this.#maxRange = options.maxRangeBlocks ?? 100n
    this.#blockMs = blockTimeMs(options.deployment.chainId)
    const cursor = options.cursor?.read()
    this.#kept = cursor?.next
    this.#served = cursor?.served
    this.#next = this.#kept ?? options.fromBlock ?? BigInt(options.deployment.deployedAtBlock)
  }

  /** The first block the watch has not read yet. A service that restarts carries on from it. */
  get nextBlock(): bigint {
    return this.#next
  }

  /**
   * When a look last read the chain's events up to its latest block, by the service's clock: undefined
   * before the first. A look that fails reads nothing, and a node that does not answer leaves this where
   * it was: whoever relies on the events can tell how long it has heard nothing.
   */
  get lastReadAtMs(): number | undefined {
    return this.#readAtMs
  }

  /**
   * Since when every look has failed, in how many looks, and the block the watch stands at: from the start of the first
   * look that failed after the last that read up to the chain's latest block. Null while the last look read through,
   * and before any failed. A watch that is not asked to look is not failing, however long its place stands.
   */
  get failing(): {
    readonly sinceMs: number
    readonly looks: number
    readonly block: bigint
  } | null {
    return this.#failingSinceMs === undefined
      ? null
      : { sinceMs: this.#failingSinceMs, looks: this.#failingLooks, block: this.#next }
  }

  /** Hands every new event to `listener`, in the order of the chain. */
  on(listener: (events: readonly DeskEvent[]) => void): void {
    this.#listeners.push(listener)
  }

  /**
   * Tells `listener` of each block the watch went past without its events, before it reads on: whatever the events
   * of that block would have told of may have changed, and is to be read again from the chain.
   */
  onPassed(listener: (block: bigint) => void): void {
    this.#passListeners.push(listener)
  }

  /** The blocks the watch went past without their events, the latest last: the last twenty. */
  get passed(): readonly PassedBlock[] {
    return this.#passed
  }

  /**
   * Reads what has happened since the last look. Looks that are asked for while one is under
   * way wait for that one.
   */
  look(): Promise<void> {
    this.#looking ??= this.#lookAndNote().finally(() => {
      this.#looking = undefined
    })
    return this.#looking
  }

  /** A look, and whether looks are failing: since the start of the first that failed after one that read through. */
  async #lookAndNote(): Promise<void> {
    const startedAtMs = this.#o.scheduler.now()
    try {
      await this.#look()
    } catch (error) {
      this.#failingSinceMs ??= startedAtMs
      this.#failingLooks += 1
      throw error
    }
    this.#failingSinceMs = undefined
    this.#failingLooks = 0
    this.#failed = undefined
  }

  /** Looks now and then every `everyMs`. Returns a function that stops it. */
  start(everyMs: number): () => void {
    const { scheduler, logger } = this.#o
    let stopped = false
    const tick = (): void => {
      if (stopped) return
      scheduler.setTimeout(tick, everyMs)
      scheduler.spawn(async () => {
        try {
          await this.look()
        } catch (error) {
          // The next look reads the same stretch again.
          logger.warn('the chain could not be read for events', {
            error: error instanceof Error ? error.message : String(error),
          })
        }
      })
    }
    tick()
    return () => {
      stopped = true
    }
  }

  async #look(): Promise<void> {
    const { client, scheduler } = this.#o
    const now = scheduler.now()
    this.#lookNumber += 1
    this.#limited = false
    this.#waitedMs = 0
    this.#backoffMs = BACKOFF_FIRST_MS
    // A stretch from the watch's place that failed other than for its size or the node's load is asked for the exact way:
    // one request up to the latest block would hold it as well.
    if (this.#anchor && this.#failed?.from !== this.#next) {
      // How far the latest block may be by now: a little faster than the chain's pace, to be on the safe side.
      const since = BigInt(Math.ceil(((now - this.#anchor.atMs) * 11) / (this.#blockMs * 10))) + 2n
      if (this.#anchor.block + since - this.#next < this.#maxRange) {
        let logs: Log[] | undefined
        try {
          logs = await this.#patiently(() =>
            client.getLogs({ address: this.#addresses, fromBlock: this.#next, toBlock: 'latest' }),
          )
        } catch {
          // Too wide for the provider after all, or the node is behind: read it the exact way.
        }
        if (logs) {
          // Which blocks this served is not known, and the block before the first one asked for may be one gone past:
          // the block kept as served stays one that a request for exactly its stretch was served for.
          this.#hand(logs)
          this.#keep()
          this.#readAtMs = now
          return
        }
      }
    }
    // The exact way: up to a block that is known to exist, a stretch at a time.
    const latest = await this.#patiently(() => client.getBlockNumber({ cacheTime: 0 }), true)
    this.#servesNow = false
    while (this.#next <= latest) {
      const toBlock =
        this.#next + this.#maxRange - 1n < latest ? this.#next + this.#maxRange - 1n : latest
      await this.#stretch(this.#next, toBlock)
    }
    this.#anchor = { block: latest, atMs: now }
    this.#readAtMs = now
  }

  /**
   * Reads the logs of `from` to `to`. A stretch that the node does not answer for whole is read by pieces (`#pieces`):
   * everything of it that the node serves is handed out, and what it will not serve, block by block, is gone past.
   */
  async #stretch(from: bigint, to: bigint): Promise<void> {
    // The third look in which the stretch failed other than for its size or the node's load, whole or at a piece: it
    // asks for the stretch whole once, and reads it by pieces. A look before it asks again as for a piece.
    const third = this.#failedBefore(from) + 1 >= FAILED_LOOKS_BEFORE_PIECES
    let logs: Log[]
    try {
      logs = await this.#logs(from, to, !third)
    } catch (error) {
      // A refusal for the answer's size is read by pieces, and so is any other failure but the node's load that the same
      // stretch has met in looks before, whole or at a piece. Anything else ends the look, and the next one asks again
      // from the same block: a node that serves no logs at all is waited for, and one that sheds load is asked later.
      const forSize = refusedForSize(error)
      if (!forSize && this.#ofLoad(error)) throw error
      // In how many looks the stretch has failed other than for its size or the node's load, whole or at a piece: this
      // look among them if it did so whole, and if it was refused for its size, the looks before it.
      const failedLooks = forSize ? this.#failedBefore(from) : this.#failedLooks(from)
      if (!forSize && failedLooks < FAILED_LOOKS_BEFORE_PIECES) throw error
      if (!(await this.#serves(from))) throw error
      // The third such look reads it by pieces, taking a failure of a piece for a refusal while the node answers.
      if (third) {
        this.#third = { look: this.#lookNumber, from }
        this.#o.logger.warn(
          'a stretch that failed in looks in a row, while the node served the block before it, is read by pieces',
          {
            from: from.toString(),
            to: to.toString(),
            looks: FAILED_LOOKS_BEFORE_PIECES,
            error: error instanceof Error ? error.message : String(error),
          },
        )
      }
      const read: Read = { logs: [], unread: new Map() }
      try {
        await this.#pieces(from, to, read)
        // Before anything is gone past: does the node serve logs at all just now? A block it served whole says.
        if (read.unread.size > 0) await this.#stillServes(from, error)
      } catch (failure) {
        // A piece that failed other than for its size or the node's load, after it was asked again, is a look in which
        // the stretch failed so. It is counted by the failure that ended the look: another request's word that the look
        // had ended may come up first.
        const ended = this.#spoilt === this.#lookNumber ? this.#spoiledBy : failure
        if (this.#otherFailure(ended)) this.#failedLooks(from)
        throw failure
      } finally {
        // A stretch after it in the same look is read as any other.
        this.#third = undefined
      }
      this.#hand(read.logs.sort(inChainOrder))
      for (const [block, what] of [...read.unread].sort(([one], [other]) =>
        one < other ? -1 : 1,
      )) {
        this.#record(block, error, [...what])
      }
      this.#next = to + 1n
      this.#keep()
      this.#sayPassed()
      return
    }
    this.#next = to + 1n
    this.#hand(logs)
    this.#keep()
  }

  /**
   * A request for the logs of `from` to `to`, asked again for a failure in other words if `askAgain`. A stretch the node
   * answers for is one it serves.
   */
  async #logs(from: bigint, to: bigint, askAgain: AskAgain = false): Promise<Log[]> {
    const logs = await this.#patiently(
      () => this.#o.client.getLogs({ address: this.#addresses, fromBlock: from, toBlock: to }),
      askAgain,
    )
    this.#served = to
    this.#servesNow = true
    return logs
  }

  /**
   * Whether the node serves logs at all just now: it has in this look, or it serves the logs of a block it served before,
   * asked for now. Only for a node that serves others is a stretch it refuses read by pieces.
   */
  async #serves(from: bigint): Promise<boolean> {
    if (this.#servesNow) return true
    return (await this.#answers(from)).ok
  }

  /**
   * Whether the node serves the logs of a block before the stretch from `from` that it served whole before, asked for
   * now, and again as `askAgain` has it.
   */
  async #answers(
    from: bigint,
    askAgain: AskAgain = true,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: unknown }> {
    const served = this.#servedBefore(from)
    if (served === undefined) {
      return {
        ok: false,
        error: new Error('no block before the stretch is known that the node served'),
      }
    }
    try {
      await this.#logs(served, served, askAgain)
      return { ok: true }
    } catch (error) {
      return { ok: false, error }
    }
  }

  /**
   * A block before `from` that the node served whole, to ask for again: the one kept as served, or the block before
   * `from`. Never one at or after `from`: that part of the chain is still to be read.
   */
  #servedBefore(from: bigint): bigint | undefined {
    if (this.#served !== undefined && this.#served < from) return this.#served
    return from > 0n ? from - 1n : undefined
  }

  /**
   * One more look in which the stretch from `from` failed other than for its size or the node's load, counted once in a
   * look. Returns in how many looks it has since the watch last read through.
   */
  #failedLooks(from: bigint): number {
    const failed = this.#failed
    if (failed?.from !== from) {
      this.#failed = { from, looks: 1, lastLook: this.#lookNumber }
      return 1
    }
    if (failed.lastLook !== this.#lookNumber) {
      failed.looks += 1
      failed.lastLook = this.#lookNumber
    }
    return failed.looks
  }

  /** In how many looks before this one the stretch from `from` failed other than for its size or the node's load. */
  #failedBefore(from: bigint): number {
    const failed = this.#failed
    if (failed?.from !== from) return 0
    return failed.lastLook === this.#lookNumber ? failed.looks - 1 : failed.looks
  }

  /** Throws `error` unless the node serves the logs of a block it served whole before, asked for now. */
  async #stillServes(from: bigint, error: unknown): Promise<void> {
    // If it serves none at this moment, the watch waits for it, and passes nothing.
    if (!(await this.#answers(from)).ok) throw error
  }

  /**
   * A stretch refused whole, read a contract at a time. Of a contract with kinds of event known to be too heavy, the other
   * kinds are asked for together and each heavy one alone. If every one of those is refused, the stretch is refused
   * whatever is asked of it: it is read by its parts, whole, down to the blocks it is refused for. Otherwise a contract
   * that is refused is read a kind at a time, and a kind that is refused by parts of the stretch, down to the blocks that
   * hold too much of it: only those blocks' events of that kind are left unread.
   */
  async #pieces(from: bigint, to: bigint, read: Read): Promise<void> {
    const asks = PIECES.flatMap(({ name, events }): Ask[] => {
      const heavy = this.#heavy.get(name)
      if (!heavy || heavy.size === 0) return [{ names: [name] }]
      const others = events.filter((event) => !heavy.has(event.name))
      return [
        ...(others.length > 0 ? [{ names: [name], kinds: others }] : []),
        ...events
          .filter((event) => heavy.has(event.name))
          .map((event) => ({ names: [name], kinds: [event] })),
      ]
    })
    const answers = await Promise.all(asks.map((ask) => this.#ask(ask, from, to)))
    const refused = asks.filter((_, index) => answers[index] === undefined)
    for (const answer of answers) if (answer) read.logs.push(...answer)
    if (refused.length === 0) return
    if (refused.length === asks.length) {
      if (from === to) {
        // Refused whatever is asked of it, even a contract at a time: event by event would be refused as well.
        for (const { name } of PIECES) unreadOf(read, from).add(name)
        return
      }
      await Promise.all(partsOf(from, to).map(([one, other]) => this.#whole(one, other, read)))
      return
    }
    await Promise.all(refused.map((ask) => this.#byKind(ask, from, to, read)))
  }

  /** A part of a stretch that was refused whatever was asked of it: whole, and if that is refused, by its parts. */
  async #whole(from: bigint, to: bigint, read: Read): Promise<void> {
    const answer = await this.#ask(EVERYTHING, from, to)
    if (answer) {
      read.logs.push(...answer)
      return
    }
    if (from === to) {
      await this.#pieces(from, to, read)
      return
    }
    await Promise.all(partsOf(from, to).map(([one, other]) => this.#whole(one, other, read)))
  }

  /** A contract refused over a stretch, or several kinds of it: a kind at a time. */
  async #byKind(ask: Ask, from: bigint, to: bigint, read: Read): Promise<void> {
    const [name] = ask.names
    if (name === undefined) return
    const kinds = ask.kinds ?? PIECES.find((piece) => piece.name === name)?.events ?? []
    if (kinds.length === 0) {
      unreadOf(read, from).add(name)
      return
    }
    if (kinds.length === 1) {
      await this.#byParts({ names: [name], kinds }, from, to, read)
      return
    }
    await Promise.all(
      kinds.map(async (kind) => {
        const one: Ask = { names: [name], kinds: [kind] }
        const answer = await this.#ask(one, from, to)
        if (answer) read.logs.push(...answer)
        else await this.#byParts(one, from, to, read)
      }),
    )
  }

  /** One kind of one contract, refused over a stretch: by its parts, down to the blocks that hold too much of it. */
  async #byParts(ask: Ask, from: bigint, to: bigint, read: Read): Promise<void> {
    const [name] = ask.names
    const [kind] = ask.kinds ?? []
    if (name === undefined || kind === undefined) return
    if (from === to) {
      unreadOf(read, from).add(`${name} ${kind.name}`)
      // Known from now on: a stretch this kind is refused in asks for it alone, and for the rest of the contract apart.
      const heavy = this.#heavy.get(name) ?? new Set<string>()
      heavy.add(kind.name)
      this.#heavy.set(name, heavy)
      return
    }
    await Promise.all(
      partsOf(from, to).map(async ([one, other]) => {
        const answer = await this.#ask(ask, one, other)
        if (answer) read.logs.push(...answer)
        else await this.#byParts(ask, one, other, read)
      }),
    )
  }

  /**
   * One request for a piece of a stretch, in turn with the others: its logs, or undefined if the node refused it (see
   * `#piece`). Any other failure ends the look, and no request of it is sent after it: the first such failure is kept as
   * the one that ended it. A part served whole is not kept as the block served: the watch's place is still at the start
   * of the stretch.
   */
  async #ask(ask: Ask, from: bigint, to: bigint): Promise<Log[] | undefined> {
    const look = this.#lookNumber
    await this.#turn()
    try {
      if (this.#spoilt === look) throw new LookEndedError()
      const third = this.#third?.look === look ? this.#third.from : undefined
      return await this.#piece(ask, from, to, third)
    } catch (error) {
      if (!(error instanceof LookEndedError) && this.#spoilt !== look) {
        this.#spoilt = look
        this.#spoiledBy = error
      }
      throw error
    } finally {
      this.#turnDone()
    }
  }

  /**
   * A piece's logs, or undefined if the node refused it: for its size, or, in the third look in which its stretch failed
   * so (`third`, the stretch's first block), in words of neither size nor load. Before such a failure is taken for a
   * refusal the piece is asked for once more, the node's load waited out: at once if it failed at once, as a node that
   * sheds at random sheds at once, and otherwise only if it is a single block that nobody answered in its time, before
   * it is gone past: a failure the node took its time to state is its answer. Then the node is asked for a block it
   * served before, once for each failure, and if it does not answer, the look ends with nothing gone past. That request
   * is asked again for a failure in words a node may state its limit in, not of time: a failure that ends the look is
   * what stops a node that sheds at random from being taken for one that refuses. If it gets past the words the piece
   * failed in, they are the node's limit, and the piece is asked again as for its load. In the looks before the third
   * the piece is asked again as `#patiently` has it.
   */
  async #piece(
    ask: Ask,
    from: bigint,
    to: bigint,
    third: bigint | undefined,
  ): Promise<Log[] | undefined> {
    const asked = async (
      askAgain: boolean,
    ): Promise<{ readonly logs: Log[] } | { readonly failure: unknown }> => {
      try {
        const logs = await this.#patiently(() => this.#request(ask, from, to), askAgain)
        this.#servesNow = true
        return { logs }
      } catch (failure) {
        return { failure }
      }
    }
    let answer = await asked(third === undefined)
    if ('logs' in answer) return answer.logs
    let { failure } = answer
    if (refusedForSize(failure)) return undefined
    if (third === undefined || this.#ofLoad(failure)) throw failure
    if (
      !this.#isPastLimit(failure) &&
      (this.#cameAtOnce(failure) || (from === to && gotNoAnswer(failure)))
    ) {
      answer = await asked(false)
      if ('logs' in answer) return answer.logs
      failure = answer.failure
      if (refusedForSize(failure)) return undefined
      if (this.#ofLoad(failure)) throw failure
    }
    const answered = await this.#answers(third, 'for its limit')
    if (!answered.ok) throw answered.error
    if (this.#ofLoad(failure)) {
      answer = await asked(false)
      if ('logs' in answer) return answer.logs
      if (!refusedForSize(answer.failure) && this.#ofLoad(answer.failure)) throw answer.failure
    }
    return undefined
  }

  /**
   * A request, asked again while the node refuses it for its load: after half a second, then twice as long each time up
   * to eight; from the first such refusal on, one request at a time for the rest of the look. A look that has waited a
   * minute in all on the node's load ends, and the next one goes on from the same block. A failure in words in which the
   * node has stated its limit is asked again so five times at the most; with `askAgain`, a failure in other words that
   * came within `SLOW_MS` is too, and with `'for its limit'` only one not in words of time. Once the request is
   * answered, the words of every failure it got past that were not of time are the node's limit from then on.
   */
  async #patiently<T>(work: () => Promise<T>, askAgain: AskAgain = false): Promise<T> {
    const { scheduler } = this.#o
    let askedAgain = 0
    const gotPast = new Set<string>()
    for (;;) {
      const startedAtMs = scheduler.now()
      try {
        const answer = await scheduler.track(work())
        this.#backoffMs = BACKOFF_FIRST_MS
        for (const words of gotPast) this.#learnLimit(words)
        return answer
      } catch (error) {
        if (typeof error === 'object' && error !== null) {
          this.#tookMs.set(error, scheduler.now() - startedAtMs)
        }
        if (refusedForSize(error)) throw error
        if (!refusedForLoad(error)) {
          const limit = this.#ofLoad(error)
          const again =
            askAgain !== false && this.#cameAtOnce(error) && (askAgain === true || !ofTime(error))
          if (!(limit || again)) throw error
          if (askedAgain >= OTHER_FAILURES_ASKED_AGAIN) {
            if (limit && typeof error === 'object' && error !== null) this.#pastLimit.add(error)
            throw error
          }
          askedAgain += 1
          if (!ofTime(error)) gotPast.add(wordsOf(error))
        }
        this.#limited = true
        const waitMs = this.#backoffMs
        if (this.#waitedMs + waitMs > WAITED_IN_A_LOOK_MS) throw error
        this.#waitedMs += waitMs
        this.#backoffMs = Math.min(this.#backoffMs * 2, BACKOFF_MOST_MS)
        await scheduler.sleep(waitMs)
      }
    }
  }

  /**
   * Whether a failure is the node's load: HTTP 429 and the words the watch knows, or words in which the node has stated
   * its limit, unless the failure was asked again in them as often as it may be.
   */
  #ofLoad(error: unknown): boolean {
    if (refusedForLoad(error)) return true
    if (ofTime(error) || !this.#limitWords.has(wordsOf(error))) return false
    return !this.#isPastLimit(error)
  }

  /** A failure for neither the size of an answer nor the node's load, and not the word that the look had ended. */
  #otherFailure(error: unknown): boolean {
    return !refusedForSize(error) && !this.#ofLoad(error) && !(error instanceof LookEndedError)
  }

  #isPastLimit(error: unknown): boolean {
    return typeof error === 'object' && error !== null && this.#pastLimit.has(error)
  }

  /** How long a failure took from its request, as far as it is known. */
  #tookOf(error: unknown): number {
    return (typeof error === 'object' && error !== null ? this.#tookMs.get(error) : undefined) ?? 0
  }

  /** Whether a failure came within `SLOW_MS` of its request, as one a node sheds does. */
  #cameAtOnce(error: unknown): boolean {
    return this.#tookOf(error) < SLOW_MS
  }

  /** Takes words a request got past when it was asked again for the node's way of stating its limit, and says so once. */
  #learnLimit(words: string): void {
    if (this.#limitWords.has(words)) return
    this.#limitWords.add(words)
    this.#o.logger.warn(
      'the node failed a request in words of its own that it got past when asked again: they are taken for its limit, and waited out as its load from now on',
      { words },
    )
  }

  #request(ask: Ask, from: bigint, to: bigint): Promise<Log[]> {
    const { client, deployment } = this.#o
    const addresses = ask.names.map((name) => deployment.contracts[name])
    const address = addresses.length === 1 ? addresses[0] : addresses
    const range = { fromBlock: from, toBlock: to }
    const [kind] = ask.kinds ?? []
    if (ask.kinds === undefined || kind === undefined) return client.getLogs({ address, ...range })
    if (ask.kinds.length === 1) {
      return client.getLogs({ address, event: kind, ...range, strict: false })
    }
    return client.getLogs({ address, events: ask.kinds, ...range, strict: false })
  }

  /**
   * Waits until fewer requests for pieces are on their way than may be: `ASKED_AT_ONCE`, or one once the node has refused
   * a request of the look for its load.
   */
  #turn(): Promise<void> {
    return new Promise((resolve) => {
      this.#waiting.push(resolve)
      this.#letIn()
    })
  }

  #turnDone(): void {
    this.#asking -= 1
    this.#letIn()
  }

  #letIn(): void {
    const most = this.#limited ? 1 : ASKED_AT_ONCE
    while (this.#asking < most) {
      const next = this.#waiting.shift()
      if (!next) return
      this.#asking += 1
      next()
    }
  }

  /** Keeps a block gone past, and says so in the log; whoever listens is told once the stretch is written down. */
  #record(block: bigint, error: unknown, unread: readonly string[]): void {
    const { scheduler, logger } = this.#o
    const said =
      error instanceof Error ? (error.message.split('\n')[0] ?? error.name) : String(error)
    this.#passed.push({ block, atMs: scheduler.now(), error: said, unread })
    if (this.#passed.length > PASSED_KEPT) this.#passed.shift()
    logger.error(
      'the node would not serve the events of a block, not even of that block alone: the watch went past it',
      { block, error: said, unread },
    )
    if (this.#passPending === undefined || block > this.#passPending) this.#passPending = block
  }

  /**
   * Tells whoever listens of the latest block gone past since it was last told, once for however many: at once if the
   * last time is half a minute ago, and otherwise when the half minute is over.
   */
  #sayPassed(): void {
    const block = this.#passPending
    if (block === undefined || this.#passTimer !== undefined) return
    const { scheduler } = this.#o
    const waitMs = this.#passSaidAtMs + PASSES_SAID_EVERY_MS - scheduler.now()
    if (waitMs > 0) {
      this.#passTimer = scheduler.setTimeout(() => {
        this.#passTimer = undefined
        this.#sayPassed()
      }, waitMs)
      return
    }
    this.#passPending = undefined
    this.#passSaidAtMs = scheduler.now()
    for (const listener of this.#passListeners) listener(block)
  }

  /**
   * Writes down how far the watch has read, once whoever listens has heard everything up to
   * there. Written first, a crash between the two would lose the events for good.
   */
  #keep(): void {
    if (!this.#o.cursor || this.#kept === this.#next) return
    this.#o.cursor.write({
      next: this.#next,
      ...(this.#served === undefined ? {} : { served: this.#served }),
    })
    this.#kept = this.#next
  }

  #hand(logs: readonly Log[]): void {
    if (logs.length === 0) return
    const events: DeskEvent[] = []
    for (const event of parseEventLogs({ abi: ABI, logs: [...logs] })) {
      const contract = this.#contractOf.get(event.address.toLowerCase())
      if (!contract) continue
      events.push({ ...event, contract })
      if (event.blockNumber >= this.#next) this.#next = event.blockNumber + 1n
    }
    for (const listener of this.#listeners) listener(events)
  }
}
