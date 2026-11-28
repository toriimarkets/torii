import { divCeil, divFloor } from '@desk/params'
import type { DeskExecution } from '@desk/sdk'

/**
 * The second and the third layer of reconciliation, as pure rules.
 *
 * The first layer is the risk kernel's: it holds every hedge execution against the
 * provider's own record before it signs the fill. The second holds each provider's statement
 * of a day against the desk's records of that day, line by line. The third holds three
 * counts of the same positions against each other: the chain's, the desk's books and the
 * providers' accounts. And it holds the tokens in the vault against what the vault says it
 * owes.
 *
 * Amounts of money are in JPY x 1e4, like prices: a price times a size.
 */

/** One line of a provider's statement: one fill of an execution. */
export interface StatementTrade {
  readonly tradeId: string
  /** The provider's id for the execution the line is part of. */
  readonly reportId: string
  readonly timeMs: number
  readonly symbolId: number
  readonly isBuy: boolean
  readonly size: bigint
  readonly px: bigint
  readonly commissionPx: bigint
}

/** A provider's statement for one simulated day, as the provider wrote it. */
export interface ProviderStatement {
  readonly lpId: string
  readonly day: number
  readonly trades: readonly StatementTrade[]
  /** What the desk held with the provider when the day ended. Positive is long. */
  readonly positions: readonly {
    readonly symbolId: number
    readonly size: bigint
    readonly costPx: bigint
    readonly markPx: bigint
  }[]
  readonly commissionPx: bigint
  /** Overnight interest and borrow fees of the day. Positive: the desk paid. */
  readonly financingPx: bigint
  readonly balancePx: bigint
}

/** What the desk and a provider agreed for carrying a position overnight, in basis points a year. */
export interface FinancingTerms {
  readonly benchmarkBps: bigint
  /** What the provider adds for a long and takes off for a short. */
  readonly markupBps: bigint
  /** What it charges for lending a stock. */
  readonly borrowBps: bigint
}

/**
 * How two records of the same thing differ.
 *
 * - `provider only`: the provider has an execution that the desk does not.
 * - `desk only`: the desk has one that the provider does not.
 * - `size or price`: both have it, and the symbol, the side, the size or the money differs.
 * - `fees or interest`: the commission of an execution differs, or the day's interest is not what the terms give.
 * - `position`: two counts of a position differ.
 * - `vault`: the vault holds fewer tokens than its accounts add up to.
 */
export type BreakKind =
  'provider only' | 'desk only' | 'size or price' | 'fees or interest' | 'position' | 'vault'

/** A difference that reconciliation found. Until it is cleared, nothing new is opened in its symbol. */
export interface Break {
  readonly kind: BreakKind
  /** The symbol it is in. Null for one that is in no symbol: a day's interest, the vault. */
  readonly symbolId: number | null
  /**
   * The simulated day whose statements it was found in: a difference between a provider's statement of
   * that day and the desk's records. Left out for a difference between counts, which is of no day.
   */
  readonly day?: number
  readonly venue?: string
  readonly reportId?: string
  /** What differs, in words and figures. */
  readonly detail: string
}

/** One side's sum of an execution's lines. */
interface Sum {
  readonly symbolId: number
  readonly isBuy: boolean
  size: bigint
  notionalPx: bigint
  commissionPx: bigint
}

/**
 * Holds a provider's statement of a day against the desk's records of the executions at
 * that provider on that day.
 *
 * @param executions The desk's records for this provider and this day.
 * @param interestPx What the day's interest should be by the desk's own count. Leave it out to skip that check.
 */
export function matchStatement(
  statement: ProviderStatement,
  executions: readonly DeskExecution[],
  interestPx?: bigint,
): Break[] {
  const venue = statement.lpId
  const theirs = new Map<string, Sum>()
  for (const trade of statement.trades) {
    const sum = theirs.get(trade.reportId) ?? {
      symbolId: trade.symbolId,
      isBuy: trade.isBuy,
      size: 0n,
      notionalPx: 0n,
      commissionPx: 0n,
    }
    theirs.set(trade.reportId, sum)
    sum.size += trade.size
    sum.notionalPx += trade.px * trade.size
    sum.commissionPx += trade.commissionPx
  }
  const breaks: Break[] = []
  const seen = new Set<string>()
  for (const { record, commissionPx } of executions) {
    if (record.venue !== venue) continue
    const { reportId } = record
    const symbolId = Number(record.symbolId)
    seen.add(reportId)
    const sum = theirs.get(reportId)
    if (!sum) {
      breaks.push({
        kind: 'desk only',
        symbolId,
        venue,
        reportId,
        detail: `the desk has ${record.isBuy ? 'bought' : 'sold'} ${record.size} that the statement does not show`,
      })
      continue
    }
    if (
      sum.symbolId !== symbolId ||
      sum.isBuy !== record.isBuy ||
      sum.size !== record.size ||
      sum.notionalPx !== record.notionalPx
    ) {
      breaks.push({
        kind: 'size or price',
        symbolId,
        venue,
        reportId,
        detail: `the desk has ${record.isBuy ? 'bought' : 'sold'} ${record.size} for ${record.notionalPx}, the statement ${sum.isBuy ? 'bought' : 'sold'} ${sum.size} for ${sum.notionalPx}`,
      })
      continue
    }
    if (sum.commissionPx !== commissionPx) {
      breaks.push({
        kind: 'fees or interest',
        symbolId,
        venue,
        reportId,
        detail: `the desk has a commission of ${commissionPx}, the statement ${sum.commissionPx}`,
      })
    }
  }
  for (const [reportId, sum] of theirs) {
    if (seen.has(reportId)) continue
    breaks.push({
      kind: 'provider only',
      symbolId: sum.symbolId,
      venue,
      reportId,
      detail: `the statement shows ${sum.size} ${sum.isBuy ? 'bought' : 'sold'} that the desk does not have`,
    })
  }
  if (interestPx !== undefined && interestPx !== statement.financingPx) {
    breaks.push({
      kind: 'fees or interest',
      symbolId: null,
      venue,
      detail: `the day's interest is ${statement.financingPx} on the statement, and ${interestPx} by the terms`,
    })
  }
  return breaks
}

/**
 * One day's interest on what the desk held with a provider when the day ended, by the terms
 * the two agreed. Positive: the desk pays.
 *
 * A long pays the benchmark rate plus the markup. A short receives the benchmark rate less
 * the markup and, for a stock, less the borrow fee: if that is negative, the short pays.
 * What the desk pays rounds up and what it receives rounds down, position by position.
 */
export function interestOf(
  positions: ProviderStatement['positions'],
  terms: FinancingTerms,
  isStock: (symbolId: number) => boolean,
): bigint {
  const perYear = 365n * 10_000n
  let total = 0n
  for (const { symbolId, size, markPx } of positions) {
    const notionalPx = (size < 0n ? -size : size) * markPx
    if (size > 0n) {
      total += divCeil(notionalPx * (terms.benchmarkBps + terms.markupBps), perYear)
      continue
    }
    const receiveBps =
      terms.benchmarkBps - terms.markupBps - (isStock(symbolId) ? terms.borrowBps : 0n)
    total +=
      receiveBps >= 0n
        ? -divFloor(notionalPx * receiveBps, perYear)
        : divCeil(notionalPx * -receiveBps, perYear)
  }
  return total
}

/** Three counts of the positions in one symbol, and a fourth that the chain keeps by itself. */
export interface SymbolCounts {
  readonly symbolId: number
  /** The clients' net position as the settlement contract counts it. */
  readonly onchainNet: bigint
  /** The same, added up from every position the chain holds. */
  readonly positionsNet: bigint
  /** The clients' net position in the desk's books. */
  readonly bookClient: bigint
  /** The desk's position at each provider, in the desk's books. */
  readonly bookHedge: ReadonlyMap<string, bigint>
  /** The desk's position at each provider, as the provider has it. */
  readonly atProviders: ReadonlyMap<string, bigint>
  /**
   * Fills on their way that the books hold and the chain has not taken, by what each moves the clients'
   * net position: the books are ahead of the chain by their sum. Only fills that the chain shows untaken
   * at the block of `onchainNet` and that the node shows in the relayer's transaction, with their digest
   * and size in its call: the desk's word that they are on their way is not taken for it.
   */
  readonly booksAhead?: readonly bigint[]
  /**
   * Fills on their way that the chain has taken, at the block of `onchainNet`, and the books not yet,
   * which the books take once the chain has them: the chain is ahead of the books by their sum.
   */
  readonly chainAhead?: readonly bigint[]
  /**
   * Every fill on its way that the chain has taken, at the block of `onchainNet`. The chain's two counts
   * are read a moment apart, and such a fill may be in one of them only. A fill the chain has not taken
   * is in neither.
   */
  readonly taken?: readonly bigint[]
  /**
   * What the providers held or may have held that the books did not yet: an execution by its size, and
   * an order without an answer, of which anything up to its size may have executed. The desk's word, and
   * so taken only for as long as a fill may take to settle.
   */
  readonly hedgesOnTheWay?: readonly {
    readonly venue: string
    readonly size: bigint
    readonly upTo: boolean
  }[]
}

/** More pieces than this on their way in one symbol, and a look does not try every choice of them. */
const MOST_PIECES = 16

/**
 * Whether a difference is one that pieces on their way explain: each of them has arrived where it
 * goes, or it has not. So the difference is the sum of some of them, and of none of the others.
 *
 * With more pieces than a look tries every choice of, the difference must at least lie between what
 * all of them together could make it: no more is explained than the pieces add up to.
 * @param pieces What each moves the difference by if it counts.
 * @param upTo Pieces of which any part may count: an order that a provider has not answered.
 */
export function explainedBy(
  difference: bigint,
  pieces: readonly bigint[],
  upTo: readonly bigint[] = [],
): boolean {
  if (pieces.length + upTo.length === 0) return difference === 0n
  let above = 0n
  let below = 0n
  for (const most of upTo) {
    if (most > 0n) above += most
    else below -= most
  }
  if (pieces.length > MOST_PIECES) {
    let high = above
    let low = -below
    for (const piece of pieces) {
      if (piece > 0n) high += piece
      else low += piece
    }
    return difference >= low && difference <= high
  }
  let sums = new Set<bigint>([0n])
  for (const piece of pieces) {
    const next = new Set(sums)
    for (const sum of sums) next.add(sum + piece)
    sums = next
  }
  for (const sum of sums) {
    if (difference >= sum - below && difference <= sum + above) return true
  }
  return false
}

/** What one look of the three-way check found. */
export interface Look {
  /** The differences that nothing on its way explains. */
  readonly breaks: Break[]
  /**
   * The differences that what is on its way explains at this look. One that it explains at every look
   * for some minutes stands all the same: whoever looks keeps the time of each.
   */
  readonly explained: Break[]
}

const sum = (values: readonly bigint[]): bigint => values.reduce((total, one) => total + one, 0n)

/**
 * The three-way check: the chain against the desk's books, and the books against the providers.
 *
 * The three never agree at one instant while orders are worked: a fill is in the books when it is
 * sent and on the chain a block later, a forced action the other way round, and a hedge is at its
 * provider before the books hold it. What is between them is held against the chain where the chain
 * can say: the fills the chain has taken, and the fills that the relayer's transactions carry. Against
 * the chain the books must then agree to the unit. What only the desk can name, a hedge at a provider
 * that the books do not hold yet, explains a difference for a moment.
 */
export function threeWayLook(counts: readonly SymbolCounts[]): Look {
  const breaks: Break[] = []
  const explained: Break[] = []
  for (const count of counts) {
    const { symbolId } = count
    // The two figures of the chain are read a moment apart: a fill that the chain has taken and that
    // landed in between is in one of them.
    const between = count.positionsNet - count.onchainNet
    if (between !== 0n) {
      const taken = (count.taken ?? []).flatMap((client) => [client, -client])
      ;(explainedBy(between, taken) ? explained : breaks).push({
        kind: 'position',
        symbolId,
        detail: `the chain counts ${count.onchainNet} for all clients, and its positions add up to ${count.positionsNet}`,
      })
    }
    // A fill that the books hold and the chain has not taken puts the books ahead by it. One that the
    // chain has taken and the books take only once it has puts the chain ahead. Nothing else does.
    const ahead = count.bookClient - count.onchainNet
    const expected = sum(count.booksAhead ?? []) - sum(count.chainAhead ?? [])
    if (ahead !== expected || ahead !== 0n) {
      ;(ahead === expected ? explained : breaks).push({
        kind: 'position',
        symbolId,
        detail: `the chain holds ${count.onchainNet} for all clients, and the desk's books ${count.bookClient}`,
      })
    }
    const hedges = count.hedgesOnTheWay ?? []
    const venues = new Set([
      ...count.bookHedge.keys(),
      ...count.atProviders.keys(),
      ...hedges.map((one) => one.venue),
    ])
    for (const venue of venues) {
      const book = count.bookHedge.get(venue) ?? 0n
      const provider = count.atProviders.get(venue) ?? 0n
      if (provider === book) continue
      const there = hedges.filter((one) => one.venue === venue)
      const isExplained = explainedBy(
        provider - book,
        there.filter((one) => !one.upTo).map((one) => one.size),
        there.filter((one) => one.upTo).map((one) => one.size),
      )
      ;(isExplained ? explained : breaks).push({
        kind: 'position',
        symbolId,
        venue,
        detail: `the desk's books hold ${book} at the provider, and the provider ${provider}`,
      })
    }
  }
  return { breaks, explained }
}

/** The differences of one look of the three-way check that nothing on its way explains. */
export function threeWay(counts: readonly SymbolCounts[]): Break[] {
  return threeWayLook(counts).breaks
}

/** The vault holds at least what its accounts add up to: the clients' collateral, the desk's capital, the insurance fund. */
export function vaultCheck(held: bigint, accounted: bigint): Break[] {
  return held >= accounted
    ? []
    : [
        {
          kind: 'vault',
          symbolId: null,
          detail: `the vault holds ${held} and owes ${accounted}`,
        },
      ]
}

/** What makes two breaks the same one: found again on a second look, a difference is no longer a fill on its way. */
export const breakKey = (one: Break): string =>
  [one.kind, one.symbolId ?? '', one.venue ?? '', one.reportId ?? ''].join('|')
