import { VirtualScheduler } from '@desk/runtime'
import type { Address, PublicClient } from 'viem'
import { describe, expect, it } from 'vitest'
import {
  DeskReader,
  LimitsView,
  MULTICALL3_ADDRESS,
  PositionIndex,
  type ChainWatch,
  type Deployment,
  type DeskEvent,
} from '../src/index.ts'

const ALICE: Address = '0x00000000000000000000000000000000000000a1'
const BOB: Address = '0x00000000000000000000000000000000000000b0'

const deployment = {
  chainId: 31337,
  contracts: {
    settlement: '0x0000000000000000000000000000000000000c01',
    limits: '0x0000000000000000000000000000000000000c02',
    vault: '0x0000000000000000000000000000000000000c03',
    recon: '0x0000000000000000000000000000000000000c04',
  },
} as unknown as Deployment

/**
 * A node of reads that answers every read of a request at the block it has, which may be
 * behind the node the events come from. A test sets the block and what the chain held there.
 */
function nodeOfReads() {
  const chain = {
    block: 10n,
    size: 1n,
    book: 0n,
    capital: 100n,
    requests: 0,
    /** The next request fails as a whole, as a node that does not answer. */
    failNext: false,
    /** In the next request, the reads of positions fail and the rest is answered. */
    failPositionsNext: false,
  }
  const answer = (functionName: string): unknown => {
    switch (functionName) {
      case 'getBlockNumber':
        return chain.block
      case 'positionOf':
        return { size: chain.size }
      case 'takeoverBookOf':
        return { size: chain.book }
      case 'capital':
        return chain.capital
      case 'terms':
      case 'symbolOf':
        return { state: 0 }
      default:
        throw new Error(`no answer for ${functionName}`)
    }
  }
  const client = {
    chain: { contracts: { multicall3: { address: MULTICALL3_ADDRESS } } },
    multicall: ({ contracts }: { contracts: readonly { functionName: string }[] }) => {
      chain.requests += 1
      if (chain.failNext) {
        chain.failNext = false
        return Promise.reject(new Error('the node did not answer'))
      }
      const failPositions = chain.failPositionsNext
      chain.failPositionsNext = false
      return Promise.resolve(
        contracts.map(({ functionName }) =>
          failPositions && functionName === 'positionOf'
            ? { status: 'failure', error: new Error('the read reverted') }
            : { status: 'success', result: answer(functionName) },
        ),
      )
    },
  } as unknown as PublicClient
  return { chain, reader: new DeskReader(client, deployment) }
}

/** A watch whose events a test hands out, each with the block it is of. */
function watchOfEvents() {
  const listeners: ((events: readonly DeskEvent[]) => void)[] = []
  const watch = {
    on: (listener: (events: readonly DeskEvent[]) => void) => listeners.push(listener),
    onPassed: () => undefined,
    look: () => Promise.resolve(),
  } as unknown as ChainWatch
  const hear = (eventName: string, blockNumber: bigint, args: Record<string, unknown>): void => {
    const event = { contract: 'settlement', eventName, args, blockNumber } as unknown as DeskEvent
    for (const listener of listeners) listener([event])
  }
  return { watch, hear }
}

describe('a position named by an event counts as read only at the block of the event or later', () => {
  it('reads it again at each ask while the node of reads is behind, and keeps the first read that is not', async () => {
    const { chain, reader } = nodeOfReads()
    const { watch, hear } = watchOfEvents()
    const index = new PositionIndex(watch)
    hear('Filled', 10n, { trader: ALICE, symbolId: 1n })
    expect((await index.open(reader))[0]?.position.size).toBe(1n)

    // A second fill, heard at block 12 from the node of the events. The node of reads is at 11.
    hear('Filled', 12n, { trader: ALICE, symbolId: 1n })
    chain.block = 11n
    expect((await index.open(reader))[0]?.position.size).toBe(1n)
    // No event since, and still it is read again: what was read is older than what the event said.
    chain.block = 12n
    chain.size = 3n
    const before = chain.requests
    expect((await index.open(reader))[0]?.position.size).toBe(3n)
    expect(chain.requests - before).toBe(1)
    // Of the event's block now: kept, and not asked for again.
    await index.open(reader)
    expect(chain.requests - before).toBe(1)
  })

  it('reads the block of a request in that same request', async () => {
    const { chain, reader } = nodeOfReads()
    const { watch, hear } = watchOfEvents()
    const index = new PositionIndex(watch)
    hear('Filled', 10n, { trader: ALICE, symbolId: 1n })
    hear('Filled', 10n, { trader: BOB, symbolId: 1n })
    await index.open(reader)
    expect(chain.requests).toBe(1)
  })

  it('keeps the block an event asked for through a read that failed', async () => {
    const { chain, reader } = nodeOfReads()
    const { watch, hear } = watchOfEvents()
    const index = new PositionIndex(watch)
    hear('Filled', 20n, { trader: ALICE, symbolId: 1n })
    chain.failNext = true
    await expect(index.open(reader)).rejects.toThrow('the node did not answer')
    // Read again, but behind the event: not taken for it.
    chain.block = 19n
    await index.open(reader)
    chain.block = 20n
    chain.size = 4n
    expect((await index.open(reader))[0]?.position.size).toBe(4n)
    const before = chain.requests
    await index.open(reader)
    expect(chain.requests).toBe(before)
  })

  it('keeps the block an event asked for through a read that failed in a request that was answered', async () => {
    const { chain, reader } = nodeOfReads()
    const { watch, hear } = watchOfEvents()
    const index = new PositionIndex(watch)
    hear('Filled', 20n, { trader: ALICE, symbolId: 1n })
    chain.block = 20n
    chain.failPositionsNext = true
    await expect(index.open(reader)).rejects.toThrow('the read reverted')
    // Read again at a node that is behind, as a fallback may be: not taken for the event.
    chain.block = 19n
    await index.open(reader)
    chain.block = 20n
    chain.size = 4n
    expect((await index.open(reader))[0]?.position.size).toBe(4n)
  })

  it('takes any read of a position the service marked itself, without a block', async () => {
    const { chain, reader } = nodeOfReads()
    const { watch } = watchOfEvents()
    const index = new PositionIndex(watch)
    index.note(ALICE, 1n)
    chain.block = 3n
    await index.open(reader)
    const before = chain.requests
    await index.open(reader)
    expect(chain.requests).toBe(before)
  })

  it('reads the positions of a counted side again at the block of the count', async () => {
    const { chain, reader } = nodeOfReads()
    const { watch, hear } = watchOfEvents()
    const index = new PositionIndex(watch)
    hear('Filled', 10n, { trader: ALICE, symbolId: 1n })
    await index.open(reader)
    hear('SideCounted', 15n, { symbolId: 1n })
    chain.block = 14n
    await index.open(reader)
    chain.block = 15n
    chain.size = 2n
    expect((await index.open(reader))[0]?.position.size).toBe(2n)
    const before = chain.requests
    await index.open(reader)
    expect(chain.requests).toBe(before)
  })
})

describe('a takeover book named by an event is kept only when read at its block or later', () => {
  it('hands out what it read, and reads again at the next ask until the read is of the event', async () => {
    const { chain, reader } = nodeOfReads()
    const { watch, hear } = watchOfEvents()
    const index = new PositionIndex(watch)
    hear('TakeoverSettled', 30n, { symbolId: 3n })
    chain.block = 29n
    chain.book = 5n
    expect((await index.takeoverBook(reader, 3n, true)).size).toBe(5n)
    chain.block = 30n
    chain.book = 0n
    const before = chain.requests
    expect((await index.takeoverBook(reader, 3n, true)).size).toBe(0n)
    expect(chain.requests - before).toBe(1)
    await index.takeoverBook(reader, 3n, true)
    expect(chain.requests - before).toBe(1)
  })

  it('after a block gone past reads every book it knows in one request, asked one after another or all at once', async () => {
    const { chain, reader } = nodeOfReads()
    const { watch } = watchOfEvents()
    const index = new PositionIndex(watch)
    // Both sides of ten stocks, each read once and kept.
    const books: (readonly [bigint, boolean])[] = []
    for (let symbol = 3n; symbol < 13n; symbol += 1n) {
      for (const isLong of [true, false]) books.push([symbol, isLong])
    }
    for (const [symbol, isLong] of books) await index.takeoverBook(reader, symbol, isLong)
    const before = chain.requests
    // A block gone past marks every one of them. Asked for one after another, as the forced actions of the kernel ask,
    // they are one request.
    index.everythingChanged(10n)
    for (const [symbol, isLong] of books) await index.takeoverBook(reader, symbol, isLong)
    expect(chain.requests - before).toBe(1)
    // Asked for all at once, as the count of the sides asks, they are one request too.
    index.everythingChanged(10n)
    await Promise.all(books.map(([symbol, isLong]) => index.takeoverBook(reader, symbol, isLong)))
    expect(chain.requests - before).toBe(2)
  })
})

describe('the view of the limits, told of a change by an event of a later block than its node has', () => {
  const clock = { epochMs: Number.MAX_SAFE_INTEGER, daySeconds: 86_400 }

  it('reads again a second later, and hands out the first read that is of the change', async () => {
    const { chain, reader } = nodeOfReads()
    const scheduler = new VirtualScheduler(1_000_000)
    const view = new LimitsView(reader, [1n], scheduler, clock)
    expect(await view.capital()).toBe(100n)
    view.changed(12n)
    chain.block = 11n
    let answer: bigint | undefined
    void view.capital().then((capital) => {
      answer = capital
    })
    await scheduler.settle()
    expect(answer).toBeUndefined()
    // A second later the node has the block, and what changed in it.
    chain.block = 12n
    chain.capital = 200n
    await scheduler.advanceBy(1_000)
    expect(answer).toBe(200n)
    // Kept from then on.
    const before = chain.requests
    expect(await view.capital()).toBe(200n)
    expect(chain.requests).toBe(before)
  })

  it('believes a node that stays behind after five reads, for a second at a time', async () => {
    const { chain, reader } = nodeOfReads()
    const scheduler = new VirtualScheduler(1_000_000)
    const view = new LimitsView(reader, [1n], scheduler, clock)
    view.changed(20n)
    chain.block = 19n
    let answer: bigint | undefined
    void view.capital().then((capital) => {
      answer = capital
    })
    await scheduler.advanceBy(3_999)
    expect(answer).toBeUndefined()
    await scheduler.advanceBy(1)
    expect(answer).toBe(100n)
    expect(chain.requests).toBe(5)
    // Within the second it is shown as it is. After it, it is read again.
    expect(await view.capital()).toBe(100n)
    expect(chain.requests).toBe(5)
    await scheduler.advanceBy(1_001)
    chain.block = 20n
    chain.capital = 300n
    expect(await view.capital()).toBe(300n)
    expect(chain.requests).toBe(6)
  })

  it('takes any read when no event named a block', async () => {
    const { chain, reader } = nodeOfReads()
    const scheduler = new VirtualScheduler(1_000_000)
    const view = new LimitsView(reader, [1n], scheduler, clock)
    view.changed()
    chain.block = 1n
    expect(await view.capital()).toBe(100n)
    expect(chain.requests).toBe(1)
  })
})

describe('the open positions read again in the request of the view of the limits', () => {
  const clock = { epochMs: Number.MAX_SAFE_INTEGER, daySeconds: 86_400 }

  /** An index that knows Alice's position of 1, and a view whose reads take the index's audit along. */
  async function setUp() {
    const node = nodeOfReads()
    const events = watchOfEvents()
    const index = new PositionIndex(events.watch)
    events.hear('Filled', 10n, { trader: ALICE, symbolId: 1n })
    await index.open(node.reader)
    const scheduler = new VirtualScheduler(1_000_000)
    const view = new LimitsView(node.reader, [1n], scheduler, clock)
    let audit: Promise<void> | undefined
    view.alongside(() => {
      audit = index.audit(node.reader, scheduler.now())
    })
    const look = async (): Promise<void> => {
      view.changed()
      await view.capital()
      await audit
    }
    return { ...node, ...events, index, look }
  }

  it('costs no request of its own', async () => {
    const { chain, look } = await setUp()
    const before = chain.requests
    await look()
    expect(chain.requests - before).toBe(1)
  })

  it('keeps a change that no event told of as the chain has it, and says so', async () => {
    const { chain, index, reader, look } = await setUp()
    chain.block = 20n
    chain.size = 0n
    await look()
    expect(await index.open(reader)).toEqual([])
    expect(index.unexplained(1_000_000)).toEqual([
      { account: ALICE, symbolId: 1n, atBlock: 20n, foundAtMs: 1_000_000 },
    ])
    // Each is handed out once.
    expect(index.unexplained(1_000_000)).toEqual([])
  })

  it('says nothing of a change that an event of its block or an earlier one tells of', async () => {
    const { chain, index, hear, look } = await setUp()
    chain.block = 20n
    chain.size = 2n
    await look()
    // An event of a later block is of another change.
    hear('MarginAdded', 21n, { account: ALICE, symbolId: 1n })
    expect(index.unexplained(1_000_000)).toHaveLength(1)
    chain.size = 3n
    await look()
    hear('CloseRequested', 20n, { account: ALICE, symbolId: 1n })
    expect(index.unexplained(1_000_000)).toEqual([])
  })
})

describe('the positions that stand, as the index keeps them', () => {
  it('counts one heard of and not read, one read with a size and one marked since its read, and not one read empty', async () => {
    const { chain, reader } = nodeOfReads()
    const { watch, hear } = watchOfEvents()
    const index = new PositionIndex(watch)
    const alice = `${ALICE.toLowerCase()}:1`
    hear('Filled', 10n, { trader: ALICE, symbolId: 1n })
    // Heard of and not read yet: it may stand.
    expect([...index.standing()]).toEqual([alice])
    await index.open(reader)
    expect([...index.standing()]).toEqual([alice])
    // Closed, and read so: it stands no more, and asks nothing to be told.
    chain.block = 11n
    chain.size = 0n
    hear('Filled', 11n, { trader: ALICE, symbolId: 1n })
    await index.open(reader)
    const before = chain.requests
    expect(index.standing().size).toBe(0)
    expect(chain.requests).toBe(before)
    // A fill that a service signed is noted before it is read: from then on the position may stand.
    index.note(ALICE, 1n)
    expect([...index.standing()]).toEqual([alice])
  })
})
