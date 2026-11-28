import type { HistoryEntry, Wire } from './types.ts'

/**
 * What the nights have cost a position so far, from the account's history, which is newest
 * first. Walking back, the position's size is undone fill by fill: where it reaches nothing,
 * the position began, and older interest belongs to an earlier one.
 *
 * `paid` is positive where the client paid on balance and negative where the client received.
 * `whole` is false where the history shown does not reach back to where the position began.
 */
export function interestOf(
  history: readonly Wire<Pick<HistoryEntry, 'kind' | 'symbolId' | 'isBuy' | 'size' | 'amount'>>[],
  symbolId: number,
  sizeNow: bigint,
): { readonly paid: bigint; readonly whole: boolean } {
  let size = sizeNow
  let paid = 0n
  for (const entry of history) {
    if (entry.symbolId !== symbolId) continue
    if (entry.kind === 'interest') {
      paid += entry.isBuy ? BigInt(entry.amount) : -BigInt(entry.amount)
      continue
    }
    size -= entry.isBuy ? BigInt(entry.size) : -BigInt(entry.size)
    if (size === 0n) return { paid, whole: true }
  }
  return { paid, whole: false }
}
