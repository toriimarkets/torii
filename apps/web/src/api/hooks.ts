import { useQuery } from '@tanstack/react-query'
import type { Address } from 'viem'
import { readOf } from '../first-steps.ts'
import type { CandleInterval } from '../types.ts'
import { desk } from './desk.ts'

/** What a client signs with: the chain, the contracts, the typed-data domains. Asked once. */
export function useConfig() {
  return useQuery({ queryKey: ['config'], queryFn: () => desk.config(), staleTime: Infinity })
}

/**
 * Whether the desk takes an opening from where this visitor's requests come from: not from the United States.
 * Asked when the site opens, and again every ten minutes. The desk asks nobody for it.
 */
export function useHere() {
  return useQuery({
    queryKey: ['here'],
    queryFn: () => desk.here(),
    staleTime: 600_000,
    refetchInterval: 600_000,
  })
}

/** Every symbol with its state, its band and its prices. Asked again every second and a half. */
export function useSymbols() {
  return useQuery({
    queryKey: ['symbols'],
    queryFn: () => desk.symbols(),
    refetchInterval: 1_500,
    // The last answer stays on the page while the next one is on its way, and while none comes.
    placeholderData: (before) => before,
  })
}

/** Signed two-way quotes for a symbol, with the size on the ticket among them. Asked again every second. */
export function useQuotes(symbolId: number, size: bigint | null) {
  return useQuery({
    queryKey: ['quotes', symbolId, size?.toString() ?? null],
    queryFn: () => desk.quotes(symbolId, size ?? undefined),
    refetchInterval: 1_000,
    placeholderData: (before, query) =>
      // A quote of another symbol is not a placeholder for this one.
      query?.queryKey[1] === symbolId ? before : undefined,
  })
}

/**
 * The simulated price of a symbol in candles of an interval, up to now. A candle of a simulated minute is asked for
 * again every two seconds, a longer one every five. A look costs the node nothing: the simulator works the candles out.
 */
export function useCandles(symbolId: number, interval: CandleInterval) {
  return useQuery({
    queryKey: ['candles', symbolId, interval],
    queryFn: () => desk.candles(symbolId, interval),
    refetchInterval: interval === '1m' ? 2_000 : 5_000,
    placeholderData: (before, query) =>
      // The candles of another symbol or interval are not a placeholder for these.
      query?.queryKey[1] === symbolId && query.queryKey[2] === interval ? before : undefined,
  })
}

/** The risk page: the worst case, the budgets and what uses them, the sources of each price. Every five seconds. */
export function useRisk() {
  return useQuery({
    queryKey: ['risk'],
    queryFn: () => desk.risk(),
    refetchInterval: 5_000,
    placeholderData: (before) => before,
  })
}

/** The books: the last statement, how far the hedges cover the clients, the differences. Every ten seconds. */
export function useRecon() {
  return useQuery({
    queryKey: ['recon'],
    queryFn: () => desk.recon(),
    refetchInterval: 10_000,
    placeholderData: (before) => before,
  })
}

/** The drills: what the calendar has next, and every event so far. Every ten seconds. */
export function useDrills() {
  return useQuery({
    queryKey: ['drills'],
    queryFn: () => desk.drills(),
    refetchInterval: 10_000,
    placeholderData: (before) => before,
  })
}

/** Activity by simulated day. Every fifteen seconds. */
export function useStats() {
  return useQuery({
    queryKey: ['stats'],
    queryFn: () => desk.stats(),
    refetchInterval: 15_000,
    placeholderData: (before) => before,
  })
}

/**
 * What an account holds. Asked again every three seconds while a wallet is connected. While the desk says that the
 * account is loading, there is no data: every page that reads the account takes it as not read (`readOf`).
 */
export function useAccountView(address: Address | undefined, closely = false) {
  return useQuery({
    queryKey: ['account', address ?? null],
    queryFn: () => {
      if (!address) throw new Error('no account')
      return desk.account(address)
    },
    select: readOf,
    enabled: address !== undefined,
    // While an order of the account's is under way, and while something is locked for one, it is asked for
    // more often: what the desk has set aside for an order shows for a second or two, and should not be
    // shown for longer than it lasts. A look costs the node nothing: the API shows what it keeps.
    refetchInterval: (query) =>
      closely || (query.state.data?.lockedForOrders.length ?? 0) > 0 ? 400 : 3_000,
    placeholderData: (before) => before,
  })
}

/**
 * The faucet's hour: how many grants are left for everybody together, and when the next comes if none
 * is. Asked every ten seconds while the page offers the faucet, and not at all otherwise.
 */
export function useFaucet(enabled: boolean) {
  return useQuery({
    queryKey: ['faucet'],
    queryFn: () => desk.faucetView(),
    enabled,
    refetchInterval: 10_000,
    placeholderData: (before) => before,
  })
}
