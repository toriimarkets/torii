import type { ProviderBooks } from '@desk/recon'
import type { HedgeView } from '@desk/risk'
import type { HedgeExecution, HedgeRecord, HedgeVenue } from '@desk/sdk'
import { BORROW, FINANCING, LPS, type ExecutionReport, type Simulator } from '@desk/sim'

/**
 * The simulated liquidity providers, seen through the interfaces the services use. Each
 * service gets its own adapter, as each would have its own connection to a real provider.
 */

function recordOf(report: ExecutionReport): HedgeRecord | null {
  if (report.filledSize <= 0n) return null
  return {
    venue: report.lpId,
    reportId: report.reportId,
    symbolId: BigInt(report.symbolId),
    isBuy: report.side === 'buy',
    size: report.filledSize,
    notionalPx: report.notionalPx,
    timeMs: BigInt(report.timeMs),
  }
}

function executionOf(report: ExecutionReport): HedgeExecution {
  return {
    record: recordOf(report),
    commissionPx: report.commissionPx,
    ...(report.reason ? { reason: report.reason } : {}),
  }
}

/** Where the engine sends its hedge orders. */
export function hedgeVenueOf(simulator: Simulator): HedgeVenue {
  return {
    execute: async (order) =>
      executionOf(
        await simulator.venue.execute({
          lpId: order.venue,
          symbolId: Number(order.symbolId),
          side: order.isBuy ? 'buy' : 'sell',
          size: order.size,
          limitPx: order.limitPx,
          orderId: order.orderId,
          ...(order.quotedAtMs === undefined ? {} : { quotedAtMs: order.quotedAtMs }),
        }),
      ),
    // In a promise, so that a provider that no longer keeps the order says so as an answer that failed.
    // No time comes over the wire as null.
    orderOf: async (venue, orderId, sentAtMs) => {
      const report = simulator.venue.reportOfOrder(venue, orderId, sentAtMs ?? undefined)
      return Promise.resolve(report && executionOf(report))
    },
    positions: () =>
      Promise.resolve(
        LPS.flatMap((lp) =>
          simulator.venue
            .accountOf(lp.id)
            .positions.filter((position) => position.size !== 0n)
            .map((position) => ({
              venue: lp.id,
              symbolId: BigInt(position.symbolId),
              size: position.size,
            })),
        ),
      ),
    borrowFeeBps: (venue) => BORROW[venue]?.feeBps ?? 0n,
    margin: (venue, change) =>
      simulator.venue.marginOf(
        venue,
        change && { symbolId: Number(change.symbolId), size: change.size },
      ),
  }
}

/** What the risk kernel asks the providers itself. */
export function hedgeViewOf(simulator: Simulator): HedgeView {
  return {
    netPositions: () => {
      const net = new Map<number, bigint>()
      for (const lp of LPS) {
        for (const { symbolId, size } of simulator.venue.accountOf(lp.id).positions) {
          if (size !== 0n) net.set(symbolId, (net.get(symbolId) ?? 0n) + size)
        }
      }
      return Promise.resolve(net)
    },
    record: (venue, reportId) => {
      const report = simulator.venue.reportOf(reportId)
      return Promise.resolve(report?.lpId === venue ? (recordOf(report) ?? undefined) : undefined)
    },
    accounts: () => Promise.resolve(LPS.map((lp) => simulator.venue.accountOf(lp.id))),
    maxBorrowFeeBps: () =>
      Promise.resolve(
        Object.values(BORROW).reduce((most, { feeBps }) => (feeBps > most ? feeBps : most), 0n),
      ),
  }
}

/** The providers the desk has an account with. */
export const PROVIDER_IDS: readonly string[] = LPS.map((lp) => lp.id)

/**
 * What the desk and a simulated provider agreed for carrying a position overnight. These
 * are the provider's published rates: the desk computes each day's interest from them
 * itself and holds the provider's statement against its own figure.
 */
export function providerTerms(lpId: string): ReturnType<ProviderBooks['terms']> {
  return {
    benchmarkBps: FINANCING.benchmarkBps,
    markupBps: FINANCING.lpMarkupBps,
    borrowBps: BORROW[lpId]?.feeBps ?? 0n,
  }
}

/** What reconciliation reads from the providers. */
export function providerBooksOf(simulator: Simulator): ProviderBooks {
  return {
    ids: PROVIDER_IDS,
    accounts: () =>
      Promise.resolve(LPS.map((lp) => ({ lpId: lp.id, ...simulator.venue.accountOf(lp.id) }))),
    statement: (lpId, day) => {
      const statement = simulator.venue.statementOf(lpId, day)
      return Promise.resolve({
        lpId: statement.lpId,
        day: statement.day,
        trades: statement.trades.map((trade) => ({
          tradeId: trade.tradeId,
          reportId: trade.reportId,
          timeMs: trade.timeMs,
          symbolId: trade.symbolId,
          isBuy: trade.side === 'buy',
          size: trade.size,
          px: trade.px,
          commissionPx: trade.commissionPx,
        })),
        positions: statement.positions,
        commissionPx: statement.commissionPx,
        financingPx: statement.financingPx,
        balancePx: statement.balancePx,
      })
    },
    terms: providerTerms,
  }
}
