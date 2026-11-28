import { memoryLogger, memoryStore, VirtualScheduler } from '@desk/runtime'
import { domainsOf, hashFill, settlementAbi, type Fill, type Order } from '@desk/sdk'
import { encodeFunctionData, type Address, type Hex } from 'viem'
import { describe, expect, it } from 'vitest'
import { Recon, type Break, type NamedFill } from '../src/index.ts'

const TOYOTA = 3
const RELAYER: Address = '0x00000000000000000000000000000000000000b1'
const SOMEBODY: Address = '0x00000000000000000000000000000000000000b2'
/** The one account whose position the chain holds. */
const HOLDER: Address = '0x0000000000000000000000000000000000000c01'
const DEPLOYMENT = {
  chainId: 31_337,
  name: 'a deployment of the tests',
  contracts: {
    settlement: '0x00000000000000000000000000000000000000a1',
    vault: '0x00000000000000000000000000000000000000a2',
    collateral: '0x00000000000000000000000000000000000000a3',
  },
} as const
const hex = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`

/** What the node has of a transaction. */
interface Transaction {
  readonly from: Address
  readonly to: Address
  readonly input: Hex
  readonly blockNumber: bigint | null
}

/** What reconciliation is shown: the desk's books, the chain and its node, and the stock provider. */
interface Shown {
  bookClient: bigint
  bookHedge: bigint
  chainNet: bigint
  positionsNet: bigint
  atProvider: bigint
  fills: NamedFill[]
  /** The hedges on their way, as the desk names them at each look. */
  hedges: () => { venue: string; size: bigint; upTo: boolean; id?: string }[]
  /** The digests the chain has marked as used. */
  used: Set<Hex>
  transactions: Map<Hex, Transaction>
  /** Fills the desk names in another stock, in which nobody holds anything and the books agree. */
  elsewhere?: NamedFill[]
}

/** The other stock that the books name fills in. */
const SONY = 4

/** The desk unhedged by 100 at its provider, and the chain holding 100 more for its clients than the books. */
const shown = (over: Partial<Shown> = {}): Shown => ({
  bookClient: 500n,
  bookHedge: 500n,
  chainNet: 600n,
  positionsNet: 600n,
  atProvider: 400n,
  fills: [],
  hedges: () => [],
  used: new Set(),
  transactions: new Map(),
  ...over,
})

/** Books, provider and both of the chain's counts in agreement, at 600 for the clients and 400 hedged. */
const agreeing = (over: Partial<Shown> = {}): Shown =>
  shown({ bookClient: 600n, bookHedge: 400n, ...over })

function reconciliation(world: Shown) {
  const scheduler = new VirtualScheduler(1_800_000_000_000)
  const told: number[][] = []
  /** What reconciliation asked the node: transactions, and reads of whether a fill was taken. */
  const asked = { transactions: 0, used: 0 }
  const chain = {
    used: (digest: Hex) => {
      asked.used += 1
      return Promise.resolve(world.used.has(digest))
    },
    vaultHeld: () => Promise.resolve(1_000n),
    vaultAccounted: () => Promise.resolve(1_000n),
    clientNet: (symbolId: bigint) =>
      Promise.resolve(Number(symbolId) === TOYOTA ? world.chainNet : 0n),
  }
  const reader = {
    once: () => chain,
    client: {
      getTransaction: ({ hash }: { hash: Hex }) => {
        asked.transactions += 1
        const transaction = world.transactions.get(hash)
        return transaction
          ? Promise.resolve(transaction)
          : Promise.reject(new Error('the node does not know it'))
      },
    },
    deployment: DEPLOYMENT,
  }
  const recon = new Recon({
    reader: reader as never,
    calls: {} as never,
    sender: {} as never,
    relayer: RELAYER,
    positions: {
      // The events are read at once, nothing was gone past, and reconciliation knows every position there is.
      sync: () => Promise.resolve(),
      passed: [],
      standing: () => new Set<string>(),
      everythingChanged: () => undefined,
      note: () => undefined,
      open: () =>
        Promise.resolve([
          { account: HOLDER, symbolId: BigInt(TOYOTA), position: { size: world.positionsNet } },
        ]),
    } as never,
    providers: {
      ids: ['LP-S1'],
      accounts: () =>
        Promise.resolve([
          {
            lpId: 'LP-S1',
            cashPx: 0n,
            positions: [{ symbolId: TOYOTA, size: world.atProvider, costPx: 0n }],
          },
        ]),
      statement: () => Promise.reject(new Error('not asked')),
      terms: () => ({ benchmarkBps: 0n, markupBps: 0n, borrowBps: 0n }),
    },
    desk: {
      executions: () => Promise.resolve([]),
      books: () =>
        Promise.resolve([
          {
            symbolId: TOYOTA,
            client: world.bookClient,
            hedge: new Map([['LP-S1', world.bookHedge]]),
            fills: world.fills,
            hedges: world.hedges(),
          },
          ...(world.elsewhere
            ? [{ symbolId: SONY, client: 0n, hedge: new Map(), fills: world.elsewhere }]
            : []),
        ]),
    },
    risk: {
      breaks: (symbolIds) => {
        told.push([...symbolIds])
        return Promise.resolve()
      },
    },
    view: {} as never,
    clock: { epochMs: 1_700_000_000_000, daySeconds: 1_800 },
    scheduler,
    logger: memoryLogger().logger,
    store: memoryStore(),
  })
  /** One look at the counts, with its second reading five seconds after the first: what stands after it. */
  const look = async (): Promise<readonly Break[]> => {
    const done = recon.recheck()
    await scheduler.advanceBy(6_000)
    return done
  }
  /** Ten looks, a minute apart: how many differences stood after each. */
  const tenMinutes = async (): Promise<number[]> => {
    const standing: number[] = []
    for (let minute = 0; minute < 10; minute += 1) {
      standing.push((await look()).length)
      await scheduler.advanceBy(54_000)
    }
    return standing
  }
  return { look, tenMinutes, told, asked }
}

/** A reduction of the position of the one account, by force, as both keys signed it, and its transaction. */
function aReduction(
  size: bigint,
  from: Address = RELAYER,
): {
  readonly digest: Hex
  readonly transaction: Transaction
} {
  const fill: Fill = {
    orderHash: hex(15),
    price: 34_180_000n,
    size,
    fxRate: 1_597_300n,
    path: 0,
    hedgeRef: hex(16),
    issuedAt: 1_800_000_000n,
    deadline: 1_800_000_030n,
  }
  const input = encodeFunctionData({
    abi: settlementAbi,
    functionName: 'forceReduce',
    args: [HOLDER, BigInt(TOYOTA), 3n, fill, '0x', '0x'],
  })
  return {
    digest: hashFill(domainsOf(DEPLOYMENT).settlement, fill),
    transaction: { from, to: DEPLOYMENT.contracts.settlement, input, blockNumber: 99n },
  }
}

/** A fill of 100 bought, as both keys signed it, and the relayer's transaction that settles it. */
function aSettlement(from: Address = RELAYER): {
  readonly digest: Hex
  readonly transaction: Transaction
} {
  const order: Order = {
    trader: '0x0000000000000000000000000000000000000c01',
    symbolId: BigInt(TOYOTA),
    isBuy: true,
    size: 100n,
    worstPrice: 34_500_000n,
    marginBps: 2_048n,
    reduceOnly: false,
    expiry: 1_800_000_010n,
    nonce: 7n,
    originId: hex(0),
  }
  const fill: Fill = {
    orderHash: hex(5),
    price: 34_180_000n,
    size: 100n,
    fxRate: 1_597_300n,
    path: 4,
    hedgeRef: hex(6),
    issuedAt: 1_800_000_000n,
    deadline: 1_800_000_030n,
  }
  const input = encodeFunctionData({
    abi: settlementAbi,
    functionName: 'settle',
    args: [order, '0x', fill, '0x', '0x'],
  })
  return {
    digest: hashFill(domainsOf(DEPLOYMENT).settlement, fill),
    transaction: { from, to: DEPLOYMENT.contracts.settlement, input, blockNumber: null },
  }
}

/**
 * From a finding of the independent review. Reconciliation took what the engine names as on its way at
 * its word: books that lacked 100 against the chain, with a provider holding 100 less, gave 20 breaks in
 * ten minutes with nothing named and none with one fill and one unanswered order named at every look;
 * and the chain's own two counts, 700 against 600, none with seventeen fills of 1 named. Reconciliation is
 * how a taken-over engine is noticed. Now a fill on its way is held against the chain and the relayer's
 * transaction, a piece explains a difference for as long as a fill may take to settle, and a difference
 * that pieces explained at every look for three minutes stands.
 */
describe('what the desk names as on its way', () => {
  it('explains nothing on its word: one fill and one unanswered order named at every look', async () => {
    // As the engine named them before: without a digest, a transaction or an id.
    const bare = reconciliation(
      shown({
        fills: [{ client: 100n, posted: false }],
        hedges: () => [{ venue: 'LP-S1', size: -100n, upTo: true }],
      }),
    )
    expect(await bare.tenMinutes()).toEqual([2, 2, 2, 2, 2, 2, 2, 2, 2, 2])
    // As the engine names them now. The chain has not taken the fill, so it explains nothing. The order
    // explains the provider's difference for its first half minute, and nothing after it.
    const named = reconciliation(
      shown({
        fills: [{ client: 100n, posted: false, digest: hex(1), txHash: hex(101) }],
        hedges: () => [{ venue: 'LP-S1', size: -100n, upTo: true, id: 'order-1' }],
      }),
    )
    expect(await named.tenMinutes()).toEqual([1, 2, 2, 2, 2, 2, 2, 2, 2, 2])
    expect(named.told.every((symbols) => symbols.includes(TOYOTA))).toBe(true)
  })

  it("explains nothing of the chain's own two counts by fills that the chain has not taken", async () => {
    const sixteen = Array.from({ length: 16 }, (_unused, n) => ({
      client: 1n,
      posted: true,
      digest: hex(n + 300),
      txHash: hex(n + 400),
    }))
    const world = reconciliation(agreeing({ positionsNet: 700n, fills: sixteen }))
    expect(await world.tenMinutes()).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1, 1])
  })

  it('is explained by a fill that the chain has taken and the books take only once it has', async () => {
    // A reduction of 60 that the chain has taken: it holds 540 for the clients, the books still 600.
    const { digest, transaction } = aReduction(60n)
    const txHash = hex(78)
    const taken = { client: -60n, posted: false, digest, txHash }
    const world = agreeing({
      chainNet: 540n,
      positionsNet: 540n,
      fills: [taken],
      transactions: new Map([[txHash, transaction]]),
    })
    expect(await reconciliation({ ...world, used: new Set([digest]) }).look()).toEqual([])
    // Not taken, it explains nothing.
    expect(await reconciliation(world).look()).toHaveLength(1)
    // And a fill that the chain has taken and the books hold does not put either ahead.
    expect(
      await reconciliation({
        ...world,
        fills: [{ ...taken, posted: true }],
        used: new Set([digest]),
      }).look(),
    ).toHaveLength(1)
  })

  /**
   * F-50 of the third pass, from the reviewer's script of it (rb4-f50). For three minutes the size of a fill
   * that the chain had taken was the engine's word: a fresh digest of somebody else's fill at every look,
   * named with a size of the desk's, hid a difference until it stood. And each fill named with a transaction
   * was a request to the node that nothing bounded: 1,000 made-up fills at each of three looks were 3,000
   * transactions asked for and 3,000 reads. A taken fill now counts by what its transaction moves on the
   * chain, and a look holds 16 named fills at the most: a desk that names more is a difference.
   */
  it("takes the size of a fill that the chain has taken from the chain, not from the desk's word", async () => {
    // The chain's own two counts, 700 against 600, and a fresh digest of somebody else's fill named at each
    // look as taken, by 100: it explained the difference for three minutes.
    let n = 0
    const fresh = (): NamedFill => ({ client: 100n, posted: true, digest: hex((n += 1) + 900) })
    const named = agreeing({ positionsNet: 700n, used: new Set() })
    const world = reconciliation({
      ...named,
      get fills() {
        const fill = fresh()
        if (fill.digest) named.used.add(fill.digest)
        return [fill]
      },
    })
    expect(await world.tenMinutes()).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1, 1])
    // Books 500 against the chain's 600, and such a fill named as taken and not in the books yet: the same.
    const ahead = shown({ bookHedge: 400n, used: new Set() })
    const other = reconciliation({
      ...ahead,
      get fills() {
        const fill: NamedFill = { client: 100n, posted: false, digest: hex((n += 1) + 900) }
        if (fill.digest) ahead.used.add(fill.digest)
        return [fill]
      },
    })
    expect(await other.tenMinutes()).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1, 1])
    // A reduction that the transaction it names carries, of another size than the desk names: the chain's.
    const { digest, transaction } = aReduction(60n)
    const txHash = hex(79)
    const wrong = reconciliation(
      agreeing({
        chainNet: 540n,
        positionsNet: 540n,
        fills: [{ client: -100n, posted: false, digest, txHash }],
        transactions: new Map([[txHash, transaction]]),
        used: new Set([digest]),
      }),
    )
    expect(await wrong.look()).toEqual([])
  })

  it('holds no more fills against the chain than a look may, and a desk that names more where the counts differ is a difference', async () => {
    // 1,000 made-up fills, each with a transaction, new at every look, and books ahead of the chain by 100.
    let m = 0
    const world = reconciliation({
      ...agreeing({ bookClient: 700n }),
      get fills() {
        return Array.from({ length: 1_000 }, () => {
          m += 1
          return { client: 100n, posted: true, digest: hex(m + 10_000), txHash: hex(m + 20_000) }
        })
      },
    })
    // At every look the bound's difference and the books' own, which nothing held explains.
    expect(await world.tenMinutes()).toEqual([2, 2, 2, 2, 2, 2, 2, 2, 2, 2])
    expect(world.asked).toEqual({ transactions: 0, used: 0 })
    expect(world.told.at(-1)).toEqual([TOYOTA])
    // With books that agree with the chain the same fills explain nothing that needs explaining, and stand
    // nothing either: F-50 of the fourth pass, where a desk that named seventeen had its symbol closed.
    let k = 0
    const agreed = reconciliation({
      ...agreeing(),
      get fills() {
        return Array.from({ length: 1_000 }, () => {
          k += 1
          return { client: 0n, posted: true, digest: hex(k + 30_000), txHash: hex(k + 40_000) }
        })
      },
    })
    expect(await agreed.tenMinutes()).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    expect(agreed.asked).toEqual({ transactions: 0, used: 0 })
  })

  it('holds the fills of a symbol whose counts differ when more are named where the counts agree', async () => {
    // The books hold a buy of 100 that the chain has not taken, carried by the relayer's transaction, and the
    // desk names seventeen fills besides in a stock where nobody holds anything and the books agree.
    const { digest, transaction } = aSettlement()
    const txHash = hex(77)
    const world = (elsewhere: NamedFill[]): Shown =>
      agreeing({
        bookClient: 700n,
        fills: [{ client: 100n, posted: true, digest, txHash }],
        transactions: new Map([[txHash, transaction]]),
        elsewhere,
      })
    const seventeen = Array.from({ length: 17 }, (_unused, n) => ({
      client: 0n,
      posted: false,
      digest: hex(n + 50_000),
      txHash: hex(n + 60_000),
    }))
    // One read of the chain's counts first finds which symbols differ: the one fill there is held, and
    // explains the books. Before, the eighteen stood a difference in both symbols.
    const both = reconciliation(world(seventeen))
    expect(await both.look()).toEqual([])
    expect(both.asked).toEqual({ transactions: 1, used: 1 })
    // Seventeen named where the counts differ are more than a look holds: a difference, and nothing asked.
    const over = reconciliation({
      ...world([]),
      fills: [
        { client: 100n, posted: true, digest, txHash },
        ...seventeen.map((fill) => ({ ...fill, client: 0n, posted: true })),
      ],
    })
    expect((await over.look()).length).toBeGreaterThan(0)
    expect(over.asked).toEqual({ transactions: 0, used: 0 })
  })

  it("is explained by a fill that the books hold only as far as the relayer's transaction carries it", async () => {
    const { digest, transaction } = aSettlement()
    const txHash = hex(77)
    // The books hold a buy of 100 that the chain has not taken: they are 100 ahead of it.
    const ahead = (over: Partial<Shown> = {}): Shown =>
      agreeing({
        bookClient: 700n,
        fills: [{ client: 100n, posted: true, digest, txHash }],
        transactions: new Map([[txHash, transaction]]),
        ...over,
      })
    expect(await reconciliation(ahead()).look()).toEqual([])
    // A transaction of somebody else's, one to another contract, one that the node does not know, one that
    // carries another fill, and a fill named with another size or symbol: none of them explains anything.
    const others: Partial<Shown>[] = [
      { transactions: new Map([[txHash, aSettlement(SOMEBODY).transaction]]) },
      { transactions: new Map([[txHash, { ...transaction, to: DEPLOYMENT.contracts.vault }]]) },
      { transactions: new Map() },
      { fills: [{ client: 100n, posted: true, digest: hex(9), txHash }] },
      { bookClient: 690n, fills: [{ client: 90n, posted: true, digest, txHash }] },
    ]
    for (const over of others) expect(await reconciliation(ahead(over)).look()).toHaveLength(1)
  })

  it('explains a difference for as long as a fill may take to settle, and no longer', async () => {
    // The relayer's transaction stays unmined and the chain never takes the fill: from the second minute
    // on, the books standing ahead of the chain is a difference.
    const { digest, transaction } = aSettlement()
    const world = reconciliation(
      agreeing({
        bookClient: 700n,
        fills: [{ client: 100n, posted: true, digest, txHash: hex(77) }],
        transactions: new Map([[hex(77), transaction]]),
      }),
    )
    expect(await world.tenMinutes()).toEqual([0, 1, 1, 1, 1, 1, 1, 1, 1, 1])
  })

  it('stands a difference that what is on its way explained at every look for three minutes', async () => {
    // A new order without an answer at every look, each just named: each explains the provider's difference.
    let orders = 0
    const world = reconciliation(
      shown({
        bookClient: 600n,
        hedges: () => [{ venue: 'LP-S1', size: -100n, upTo: true, id: `order-${(orders += 1)}` }],
      }),
    )
    const standing = await world.tenMinutes()
    expect(standing).toEqual([0, 0, 0, 1, 1, 1, 1, 1, 1, 1])
    expect(world.told.at(-1)).toEqual([TOYOTA])
  })
})
