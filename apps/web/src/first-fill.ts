import type { AccountView, Wire } from './types.ts'

/**
 * Whether a wallet has had a first fill: a fill of its own in the history the desk shows, or a position that stands.
 * The masthead offers Start here until it has, and the page that says how the desk works offers it always.
 */
export function hasAFirstFill(
  account: Wire<Pick<AccountView, 'history' | 'positions'>> | undefined,
): boolean {
  if (!account) return false
  return (
    account.history.some((entry) => entry.kind === 'fill') ||
    account.positions.some((position) => BigInt(position.size) !== 0n)
  )
}
