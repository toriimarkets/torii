import type { DeskExecution } from '@desk/sdk'
import { describe, expect, it } from 'vitest'
import {
  explainedBy,
  interestOf,
  matchStatement,
  threeWay,
  threeWayLook,
  vaultCheck,
  type ProviderStatement,
  type StatementTrade,
  type SymbolCounts,
} from '../src/index.ts'

const TOYOTA = 3
const FX = 1

const line = (
  reportId: string,
  index: number,
  size: bigint,
  px: bigint,
  commissionPx = 0n,
  isBuy = true,
): StatementTrade => ({
  tradeId: `${reportId}:${index}`,
  reportId,
  timeMs: 1_000,
  symbolId: TOYOTA,
  isBuy,
  size,
  px,
  commissionPx,
})

const statement = (trades: readonly StatementTrade[], financingPx = 0n): ProviderStatement => ({
  lpId: 'LP-S1',
  day: 0,
  trades,
  positions: [],
  commissionPx: trades.reduce((sum, trade) => sum + trade.commissionPx, 0n),
  financingPx,
  balancePx: 0n,
})

const execution = (
  reportId: string,
  size: bigint,
  notionalPx: bigint,
  commissionPx = 0n,
  venue = 'LP-S1',
): DeskExecution => ({
  record: {
    venue,
    reportId,
    symbolId: BigInt(TOYOTA),
    isBuy: true,
    size,
    notionalPx,
    timeMs: 1_000n,
  },
  commissionPx,
})

describe("a provider's statement against the desk's records, line by line", () => {
  it('finds nothing when every execution is on both sides with the same figures', () => {
    // One execution in two lines at two prices: 100 at 30,000,000 and 200 at 30,010,000.
    const lines = [
      line('LP-S1-1', 1, 100n, 30_000_000n, 900n),
      line('LP-S1-1', 2, 200n, 30_010_000n),
    ]
    const desk = [execution('LP-S1-1', 300n, 100n * 30_000_000n + 200n * 30_010_000n, 900n)]
    expect(matchStatement(statement(lines), desk, 0n)).toEqual([])
  })

  it('leaves the executions at other providers to their own statements', () => {
    const desk = [execution('LP-S2-7', 50n, 50n * 30_000_000n, 0n, 'LP-S2')]
    expect(matchStatement(statement([]), desk)).toEqual([])
  })

  it('finds what the provider has and the desk does not', () => {
    const breaks = matchStatement(statement([line('LP-S1-9', 1, 100n, 30_000_000n)]), [])
    expect(breaks).toMatchObject([
      { kind: 'provider only', symbolId: TOYOTA, venue: 'LP-S1', reportId: 'LP-S1-9' },
    ])
  })

  it('finds what the desk has and the provider does not', () => {
    const breaks = matchStatement(statement([]), [execution('LP-S1-4', 100n, 3_000_000_000n)])
    expect(breaks).toMatchObject([
      { kind: 'desk only', symbolId: TOYOTA, venue: 'LP-S1', reportId: 'LP-S1-4' },
    ])
  })

  it('finds a size that differs, and money that differs', () => {
    const lines = [line('LP-S1-1', 1, 100n, 30_000_000n), line('LP-S1-2', 1, 100n, 30_000_000n)]
    const breaks = matchStatement(statement(lines), [
      execution('LP-S1-1', 200n, 200n * 30_000_000n),
      execution('LP-S1-2', 100n, 100n * 30_000_000n + 1n),
    ])
    expect(breaks.map((one) => [one.kind, one.reportId])).toEqual([
      ['size or price', 'LP-S1-1'],
      ['size or price', 'LP-S1-2'],
    ])
  })

  it('finds a side that differs', () => {
    const breaks = matchStatement(statement([line('LP-S1-1', 1, 100n, 30_000_000n, 0n, false)]), [
      execution('LP-S1-1', 100n, 100n * 30_000_000n),
    ])
    expect(breaks).toMatchObject([{ kind: 'size or price', reportId: 'LP-S1-1' }])
  })

  it('finds a commission that differs, and interest that is not what the terms give', () => {
    const lines = [line('LP-S1-1', 1, 100n, 30_000_000n, 900n)]
    const breaks = matchStatement(
      statement(lines, 5_000n),
      [execution('LP-S1-1', 100n, 100n * 30_000_000n, 901n)],
      4_999n,
    )
    expect(breaks).toMatchObject([
      { kind: 'fees or interest', symbolId: TOYOTA, reportId: 'LP-S1-1' },
      { kind: 'fees or interest', symbolId: null, venue: 'LP-S1' },
    ])
    expect(breaks[1]?.reportId).toBeUndefined()
  })
})

describe("a day's interest by the terms", () => {
  const terms = { benchmarkBps: 50n, markupBps: 50n, borrowBps: 40n }
  const isStock = (symbolId: number): boolean => symbolId === TOYOTA
  const held = (symbolId: number, size: bigint, markPx: bigint) => [
    { symbolId, size, costPx: 0n, markPx },
  ]

  it('charges a long the benchmark plus the markup, rounded up', () => {
    // 100 at 30,000,000 is 3,000,000,000. One per cent a year over 365 days: 82,191.78...
    expect(interestOf(held(TOYOTA, 100n, 30_000_000n), terms, isStock)).toBe(82_192n)
  })

  it('charges a short stock the borrow fee when the benchmark does not cover it', () => {
    // The benchmark less the markup is nothing, so the short pays the 40 basis points: 32,876.71...
    expect(interestOf(held(TOYOTA, -100n, 30_000_000n), terms, isStock)).toBe(32_877n)
  })

  it('pays a short what the benchmark leaves after the markup, rounded down', () => {
    const rich = { benchmarkBps: 150n, markupBps: 50n, borrowBps: 40n }
    // The currency pair borrows nothing: one per cent a year, received.
    expect(interestOf(held(FX, -100n, 30_000_000n), rich, isStock)).toBe(-82_191n)
    expect(interestOf(held(TOYOTA, -100n, 30_000_000n), rich, isStock)).toBe(-49_315n)
  })

  it('adds up position by position', () => {
    const both = [...held(TOYOTA, 100n, 30_000_000n), ...held(TOYOTA, -100n, 30_000_000n)]
    expect(interestOf(both, terms, isStock)).toBe(82_192n + 32_877n)
    expect(interestOf([], terms, isStock)).toBe(0n)
  })
})

describe('three counts of the same positions', () => {
  const counts = (change: Partial<SymbolCounts> = {}): SymbolCounts => ({
    symbolId: TOYOTA,
    onchainNet: 300n,
    positionsNet: 300n,
    bookClient: 300n,
    bookHedge: new Map([
      ['LP-S1', 200n],
      ['LP-S2', 100n],
    ]),
    atProviders: new Map([
      ['LP-S1', 200n],
      ['LP-S2', 100n],
    ]),
    ...change,
  })

  it('agree', () => {
    expect(threeWay([counts()])).toEqual([])
  })

  it('differ between the chain and the books of the desk', () => {
    expect(threeWay([counts({ bookClient: 200n })])).toMatchObject([
      { kind: 'position', symbolId: TOYOTA },
    ])
  })

  it('differ between the books and one provider, and name the provider', () => {
    const breaks = threeWay([counts({ atProviders: new Map([['LP-S1', 200n]]) })])
    expect(breaks).toMatchObject([{ kind: 'position', symbolId: TOYOTA, venue: 'LP-S2' }])
    // A provider that holds something the books do not know of is found from the other side.
    const other = threeWay([
      counts({
        atProviders: new Map([
          ['LP-S1', 200n],
          ['LP-S2', 100n],
          ['LP-07', 5n],
        ]),
      }),
    ])
    expect(other).toMatchObject([{ kind: 'position', venue: 'LP-07' }])
  })

  it("differ between the chain's own two counts", () => {
    expect(threeWay([counts({ positionsNet: 299n })])).toMatchObject([
      { kind: 'position', symbolId: TOYOTA },
    ])
  })
})

/**
 * From findings of the independent review. Reconciliation counted a difference that it found at two
 * looks, five seconds apart, and two different fills on their way at the two looks were one difference
 * found twice: the symbol was closed for everybody. So the desk names what is on its way with its
 * books, and only what that does not explain is a difference. Then what the desk named was taken at its
 * word: books that lacked 100 against the chain were explained by a fill it named at every look, and the
 * chain's own two counts by seventeen fills of 1. Now reconciliation hands these counts only the fills
 * that the chain and the relayer bear out, and the books must agree with the chain to the unit.
 */
describe('three counts while fills and hedges are on their way', () => {
  const counts = (over: Partial<SymbolCounts> = {}): SymbolCounts => ({
    symbolId: TOYOTA,
    onchainNet: 300n,
    positionsNet: 300n,
    bookClient: 300n,
    bookHedge: new Map([['LP-S1', 300n]]),
    atProviders: new Map([['LP-S1', 300n]]),
    ...over,
  })

  it('is explained by a fill that the books hold and the chain has not taken, at one look and by another fill at the next', () => {
    // The first look: a buy of 100 is on its way. The second, five seconds later: that one has landed,
    // and a sale of 40 is on its way.
    const first = counts({ bookClient: 400n, booksAhead: [100n] })
    const second = counts({
      onchainNet: 400n,
      positionsNet: 400n,
      bookClient: 360n,
      booksAhead: [-40n],
    })
    expect(threeWay([first])).toEqual([])
    expect(threeWay([second])).toEqual([])
    // Without what is on its way, each look finds a difference, and both have the same key.
    expect(threeWay([{ ...first, booksAhead: [] }])).toHaveLength(1)
    expect(threeWay([{ ...second, booksAhead: [] }])).toHaveLength(1)
  })

  it('is explained to the unit: the chain has taken a fill or it has not, and says which', () => {
    // Three fills that the chain has not taken: the books are ahead by all three, and by nothing else.
    const three = [100n, -40n, 25n]
    expect(threeWay([counts({ bookClient: 385n, booksAhead: three })])).toEqual([])
    for (const ahead of [0n, 100n, -40n, 25n, 60n, 125n, -15n, 50n]) {
      expect(threeWay([counts({ bookClient: 300n + ahead, booksAhead: three })])).toMatchObject([
        { kind: 'position', symbolId: TOYOTA },
      ])
    }
    // Books that agree with the chain while the desk says it holds a fill that the chain has not taken.
    expect(threeWay([counts({ booksAhead: [100n] })])).toHaveLength(1)
  })

  it('is explained the other way round by a forced action that the chain has taken and the books not yet', () => {
    // A reduction of 60 was signed and sent. The chain has taken it, and the books have not posted it yet.
    const landed = counts({
      onchainNet: 240n,
      positionsNet: 240n,
      chainAhead: [-60n],
      taken: [-60n],
    })
    expect(threeWay([landed])).toEqual([])
    // A fill that the books hold would put the books ahead, not the chain.
    expect(threeWay([{ ...landed, chainAhead: [], booksAhead: [-60n] }])).toHaveLength(1)
  })

  it("is explained between the chain's own two counts only by a fill that the chain has taken", () => {
    // A buy of 100 landed between the reading of the positions and the chain's count. The books hold it.
    const between = counts({ positionsNet: 300n, onchainNet: 400n, bookClient: 400n })
    expect(threeWay([{ ...between, taken: [100n] }])).toEqual([])
    expect(threeWay([between])).toHaveLength(1)
    // A fill that the chain has not taken is in neither of its counts.
    expect(
      threeWay([
        counts({ positionsNet: 400n, bookClient: 400n, onchainNet: 300n, booksAhead: [100n] }),
      ]),
    ).toMatchObject([
      { detail: 'the chain counts 300 for all clients, and its positions add up to 400' },
    ])
  })

  it('says which differences what is on its way explained, for whoever keeps the time of each', () => {
    expect(threeWayLook([counts({ bookClient: 400n, booksAhead: [100n] })])).toEqual({
      breaks: [],
      explained: [
        {
          kind: 'position',
          symbolId: TOYOTA,
          detail: "the chain holds 300 for all clients, and the desk's books 400",
        },
      ],
    })
    expect(threeWayLook([counts()])).toEqual({ breaks: [], explained: [] })
  })

  it('is explained at a provider by an execution that the books do not hold yet, and by an order without an answer', () => {
    // The provider has executed a hedge of 100 that no posting accounts for.
    const executed = counts({
      atProviders: new Map([['LP-S1', 400n]]),
      hedgesOnTheWay: [{ venue: 'LP-S1', size: 100n, upTo: false }],
    })
    expect(threeWay([executed])).toEqual([])
    // An order to sell 200 has no answer: the provider may have sold any of it.
    const unanswered = [{ venue: 'LP-S1', size: -200n, upTo: true }]
    for (const provider of [300n, 250n, 100n]) {
      expect(
        threeWay([
          counts({ atProviders: new Map([['LP-S1', provider]]), hedgesOnTheWay: unanswered }),
        ]),
      ).toEqual([])
    }
    // More than the order, or the other way: a difference. And what is on its way at one provider
    // explains nothing at another.
    for (const provider of [99n, 301n]) {
      expect(
        threeWay([
          counts({ atProviders: new Map([['LP-S1', provider]]), hedgesOnTheWay: unanswered }),
        ]),
      ).toMatchObject([{ venue: 'LP-S1' }])
    }
    expect(
      threeWay([
        counts({
          atProviders: new Map([
            ['LP-S1', 300n],
            ['LP-S2', 100n],
          ]),
          hedgesOnTheWay: [{ venue: 'LP-S1', size: 100n, upTo: false }],
        }),
      ]),
    ).toMatchObject([{ venue: 'LP-S2' }])
  })

  it('explains no more than its pieces add up to, however many are on their way', () => {
    // Seventeen pieces of 1 to 17: more than a look tries every choice of. Together they make 153.
    const many = Array.from({ length: 17 }, (_unused, index) => BigInt(index + 1))
    expect(explainedBy(999_999n, many)).toBe(false)
    expect(explainedBy(154n, many)).toBe(false)
    expect(explainedBy(153n, many)).toBe(true)
    expect(explainedBy(-1n, many)).toBe(false)
    expect(explainedBy(999_999n, many.slice(0, 16))).toBe(false)
    expect(explainedBy(136n, many.slice(0, 16))).toBe(true)
  })
})

describe('the vault', () => {
  it('holds at least what its accounts add up to', () => {
    expect(vaultCheck(1_000n, 1_000n)).toEqual([])
    expect(vaultCheck(1_001n, 1_000n)).toEqual([])
    expect(vaultCheck(999n, 1_000n)).toMatchObject([{ kind: 'vault', symbolId: null }])
  })
})
