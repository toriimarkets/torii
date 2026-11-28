import type { Logger, Scheduler, Slot } from '@desk/runtime'
import { parseEventLogs, type Address, type Log, type PublicClient } from 'viem'
import { limitsAbi, reconAbi, settlementAbi, vaultAbi } from './abis.generated.ts'
import { blockTimeMs } from './chain.ts'
import type { Deployment } from './deployment.ts'

const ABI = [...settlementAbi, ...limitsAbi, ...vaultAbi, ...reconAbi] as const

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

/** How far a watch has read: the first block it has not read yet. */
export interface WatchCursor {
  readonly next: bigint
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
 */
export class ChainWatch {
  readonly #o: ChainWatchOptions
  readonly #addresses: Address[]
  readonly #contractOf = new Map<string, DeskEvent['contract']>()
  readonly #listeners: ((events: readonly DeskEvent[]) => void)[] = []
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
    this.#kept = options.cursor?.read()?.next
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
          this.#hand(logs)
          this.#keep()
          this.#readAtMs = now
          return
        }
      }
    }
    // The exact way: up to a block that is known to exist, a stretch at a time.
    const latest = await scheduler.track(client.getBlockNumber({ cacheTime: 0 }))
    while (this.#next <= latest) {
      const toBlock =
        this.#next + this.#maxRange - 1n < latest ? this.#next + this.#maxRange - 1n : latest
      const logs = await scheduler.track(
        client.getLogs({ address: this.#addresses, fromBlock: this.#next, toBlock }),
      )
      this.#next = toBlock + 1n
      this.#hand(logs)
      this.#keep()
    }
    this.#anchor = { block: latest, atMs: now }
    this.#readAtMs = now
  }

  /**
   * Writes down how far the watch has read, once whoever listens has heard everything up to
   * there. Written first, a crash between the two would lose the events for good.
   */
  #keep(): void {
    if (!this.#o.cursor || this.#kept === this.#next) return
    this.#o.cursor.write({ next: this.#next })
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
