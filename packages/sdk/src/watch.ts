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
/** Each contract of the desk, with its events: a block that cannot be read whole is read a contract, or an event, at a time. */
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
 * the node does not answer for is read in two halves, and each half that fails in two again, down to a single
 * block. A single block that is refused is read a contract at a time, and a contract that is refused while another
 * one of the same block is served, an event at a time. What still cannot be read, while the node serves the logs of
 * a block it served before, the watch goes past: what was read of the block is handed out, the block and what could
 * not be read are kept to say (`passed`), and whoever listens is told (`onPassed`) at once, or, within half a minute
 * of the last time, when that half minute is over: once for however many blocks.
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
    this.#looking ??= this.#look().finally(() => {
      this.#looking = undefined
    })
    return this.#looking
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
    if (this.#anchor) {
      // How far the latest block may be by now: a little faster than the chain's pace, to be on the safe side.
      const since = BigInt(Math.ceil(((now - this.#anchor.atMs) * 11) / (this.#blockMs * 10))) + 2n
      if (this.#anchor.block + since - this.#next < this.#maxRange) {
        let logs: Log[] | undefined
        try {
          logs = await scheduler.track(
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
    const latest = await scheduler.track(client.getBlockNumber({ cacheTime: 0 }))
    this.#servesNow = false
    while (this.#next <= latest) {
      const toBlock =
        this.#next + this.#maxRange - 1n < latest ? this.#next + this.#maxRange - 1n : latest
      await this.#stretch(this.#next, toBlock)
    }
    this.#anchor = { block: latest, atMs: now }
    this.#readAtMs = now
  }

  /** Reads the logs of `from` to `to`, and of a stretch that the node does not answer for, its two halves. */
  async #stretch(from: bigint, to: bigint): Promise<void> {
    let logs: Log[]
    try {
      logs = await this.#logs(from, to)
    } catch (error) {
      // A node that serves no logs at all is waited for: the look ends here, and the next one reads from the same block.
      if (!(await this.#serves(from))) throw error
      if (from === to) {
        await this.#single(from, error)
        return
      }
      const middle = from + (to - from) / 2n
      await this.#stretch(from, middle)
      await this.#stretch(middle + 1n, to)
      return
    }
    this.#next = to + 1n
    this.#hand(logs)
    this.#keep()
  }

  /** A request for the logs of `from` to `to`. A stretch the node answers for is one it serves. */
  async #logs(from: bigint, to: bigint): Promise<Log[]> {
    const logs = await this.#o.scheduler.track(
      this.#o.client.getLogs({ address: this.#addresses, fromBlock: from, toBlock: to }),
    )
    this.#served = to
    this.#servesNow = true
    return logs
  }

  /**
   * Whether the node serves logs at all just now: it has in this look, or it serves the logs of a block it served before,
   * asked for once. Only for a node that serves others is a stretch it refuses read narrower.
   */
  async #serves(from: bigint): Promise<boolean> {
    if (this.#servesNow) return true
    const served = this.#served ?? (from > 0n ? from - 1n : undefined)
    if (served === undefined || served >= from) return false
    try {
      await this.#logs(served, served)
      return true
    } catch {
      return false
    }
  }

  /**
   * A block whose logs the node would not serve whole: read a contract at a time, and a contract that is refused while
   * another is served, an event at a time. What cannot be read is gone past while the node serves the logs of a block
   * it served before. Otherwise the look ends here, and the next one asks again.
   */
  async #single(block: bigint, first: unknown): Promise<void> {
    const logs: Log[] = []
    const refused: (typeof PIECES)[number][] = []
    for (const piece of PIECES) {
      try {
        logs.push(...(await this.#piece(block, piece.name)))
      } catch {
        refused.push(piece)
      }
    }
    const unread: string[] = []
    if (refused.length === PIECES.length) {
      // The block is refused whatever is asked of it: event by event would be refused as well.
      unread.push(...refused.map((piece) => piece.name))
    } else {
      for (const piece of refused) {
        for (const event of piece.events) {
          try {
            logs.push(...(await this.#piece(block, piece.name, event)))
          } catch {
            unread.push(`${piece.name} ${event.name}`)
          }
        }
      }
    }
    logs.sort((one, other) => (one.logIndex ?? 0) - (other.logIndex ?? 0))
    if (unread.length === 0) {
      this.#read(block, logs)
      return
    }
    // Before anything is gone past: does the node serve logs at all? A block it served before says.
    const served = this.#served ?? (block > 0n ? block - 1n : undefined)
    if (served === undefined || served >= block) throw first
    try {
      await this.#logs(served, served)
    } catch {
      // It serves none at this moment: the watch waits for it, and passes nothing.
      throw first
    }
    this.#hand(logs)
    this.#pass(block, first, unread)
  }

  /** The logs of one contract in one block, or of one of its events. */
  async #piece(
    block: bigint,
    name: (typeof PIECES)[number]['name'],
    event?: AbiEvent,
  ): Promise<Log[]> {
    const address = this.#o.deployment.contracts[name]
    return this.#o.scheduler.track(
      event
        ? this.#o.client.getLogs({
            address,
            event,
            fromBlock: block,
            toBlock: block,
            strict: false,
          })
        : this.#o.client.getLogs({ address, fromBlock: block, toBlock: block }),
    )
  }

  /** A block read whole, or piece by piece: its logs are handed out and the watch reads on after it. */
  #read(block: bigint, logs: readonly Log[]): void {
    this.#next = block + 1n
    this.#hand(logs)
    this.#keep()
  }

  #pass(block: bigint, error: unknown, unread: readonly string[]): void {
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
    this.#next = block + 1n
    this.#keep()
    this.#sayPassed()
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
