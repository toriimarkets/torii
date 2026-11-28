import { INSTRUMENTS, type ClockConfig } from '@desk/params'
import type { Logger, Scheduler, Slot, Store } from '@desk/runtime'
import type { PublicClient } from 'viem'
import type { Deployment } from './deployment.ts'
import { LimitsView } from './limits-view.ts'
import { PositionIndex, type KnownPosition } from './positions.ts'
import { DeskReader } from './reader.ts'
import { ChainWatch, type WatchCursor } from './watch.ts'

/**
 * One service's way to the chain: a connection to a node of its own, and what it keeps of
 * what it read there.
 *
 * - `reader` reads the contracts at the latest block. What is asked for together is one request.
 * - `watch` follows the contracts' events: how the service learns of changes it did not make.
 * - `positions` is every open position, read again where an event or the service itself touched it.
 * - `limits` is what the limits contract holds for every symbol, read again when an event
 *   of that contract or of the attestor says it changed.
 *
 * Nothing here is shared between services. Each has its own, as each is a process of its own.
 *
 * With a store, the service writes down how far it has read the events and which positions
 * it knows of. One that starts again then reads the events since it stopped and each known
 * position once, and not the chain's whole history.
 */
export interface ChainAccess {
  readonly reader: DeskReader
  readonly watch: ChainWatch
  readonly positions: PositionIndex
  readonly limits: LimitsView
}

export interface ChainAccessOptions {
  readonly client: PublicClient
  /**
   * The node the events are read from, if not `client`'s: one that serves logs of blocks of any
   * age. What an event names is still read through `client`, and counts as read only at the
   * event's block or later.
   */
  readonly eventsClient?: PublicClient
  readonly deployment: Deployment
  readonly clock: ClockConfig
  readonly scheduler: Scheduler
  readonly logger: Logger
  /** The most blocks one request for logs may span at the provider in use. */
  readonly maxRangeBlocks?: bigint
  /** The first block whose events are read. Default: the block of the deployment. */
  readonly fromBlock?: bigint
  /** Where the service keeps what must outlive it. Two names in it are taken here: `chain-cursor` and `positions`. */
  readonly store?: Store
}

export function chainAccess(options: ChainAccessOptions): ChainAccess {
  const { client, deployment, clock, scheduler, logger, store } = options
  const reader = new DeskReader(client, deployment, scheduler.track)
  const journal = store?.journal<KnownPosition>('positions')
  const slot = store?.slot<WatchCursor>('chain-cursor')
  const made: { index?: PositionIndex } = {}
  /**
   * The cursor says how far the chain's events were read, and the positions they told of are written
   * down beside it. A cursor without those positions would have the service forget them for good: the
   * events that named them are behind it. So the cursor carries how many positions were written down, and
   * a service that finds fewer reads the events again from the deployment.
   */
  const cursor: Slot<WatchCursor> | undefined = slot && {
    read: () => {
      const kept = slot.read()
      const written = journal?.read().length ?? 0
      if (kept && (kept.positions ?? 0) > written) {
        logger.error('positions that were written down are gone: the events are read again', {
          written,
          were: kept.positions,
        })
        return undefined
      }
      return kept
    },
    write: (value) => {
      slot.write({ ...value, positions: made.index?.known ?? 0 })
    },
  }
  const watch = new ChainWatch({
    client: options.eventsClient ?? client,
    deployment,
    scheduler,
    logger,
    ...(options.maxRangeBlocks === undefined ? {} : { maxRangeBlocks: options.maxRangeBlocks }),
    ...(options.fromBlock === undefined ? {} : { fromBlock: options.fromBlock }),
    ...(cursor ? { cursor } : {}),
  })
  const positions = new PositionIndex(watch, journal)
  made.index = positions
  const limits = new LimitsView(
    reader,
    INSTRUMENTS.map((instrument) => BigInt(instrument.id)),
    scheduler,
    clock,
  )
  watch.on((events) => {
    // A band, a state, a limit, the capital or the roles: any of them may be in what the view holds. It is
    // read again, and a read of a block before the latest such event is not taken for it.
    let latest = -1n
    for (const event of events) {
      if (event.contract !== 'limits' && event.contract !== 'recon') continue
      const block = event.blockNumber
      if (block > latest) latest = block
    }
    if (latest >= 0n) limits.changed(latest)
  })
  // A block whose events nobody heard may have changed anything the view holds.
  watch.onPassed((block) => {
    limits.changed(block)
  })
  return { reader, watch, positions, limits }
}
