import { STARTING_VALUES } from '@desk/params'
import type { Address } from 'viem'

/** One key as `pnpm keys` shows it. */
export interface KeyLine {
  readonly role: string
  readonly address: Address
  /** What the node says it holds now. */
  readonly balanceWei: bigint
  /**
   * What the key must hold not to be low. With `spentLastDayWei` it is the desk's own figure, three
   * times that spending or what its dearest transaction needs at the cap of its fee. Without, it is the
   * second of the two. Undefined for a key that sends nothing for the desk, such as the deployer's.
   */
  readonly floorWei?: bigint
  /** What the desk's watch saw the key spend in the last day. Undefined: no desk said. */
  readonly spentLastDayWei?: bigint
  /** Since when the desk has watched the key, in Unix milliseconds. */
  readonly sinceMs?: number
}

export interface KeysInput {
  readonly keys: readonly KeyLine[]
  /** The base fee of the next block, in wei for a unit of gas. */
  readonly baseFeeWei: bigint
  readonly nowMs: number
  /** Why nothing is known of what the keys spent: the desk was not asked, or did not answer. */
  readonly noDesk?: string
}

export interface KeysReport {
  /** What to print, a line each. */
  readonly lines: readonly string[]
  /** The roles of the keys that are low. */
  readonly low: readonly string[]
}

const DAY_MS = 86_400_000
/** Wei as test ETH with five places: the least a key must hold is a few of the last of them. */
const eth = (wei: bigint): string => (Number(wei) / 1e18).toFixed(5)
/** Wei for a unit of gas as gwei, to three figures: a quiet network asks a few thousandths of one. */
const gwei = (wei: bigint): string =>
  (Number(wei) / 1e9).toLocaleString('en-US', { maximumSignificantDigits: 3 })
/** A role as a person reads it: `riskSigner` is the risk signer. */
export const roleName = (role: string): string =>
  role.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()

/** How long a balance lasts at what was spent in the last day, in days with one place. */
function lasts(balanceWei: bigint, spentLastDayWei: bigint | undefined): string {
  if (spentLastDayWei === undefined) return 'not known'
  if (spentLastDayWei === 0n) return 'spent nothing'
  const tenths = (balanceWei * 10n) / spentLastDayWei
  return tenths > 9_999n ? 'over 999 days' : `${tenths / 10n}.${tenths % 10n} days`
}

/**
 * What `pnpm keys` prints: each key's test ETH, what it spent in the last day, how long the balance
 * lasts at that, and the least it must hold. Then what the network asks for gas against what the desk
 * pays, and which keys are low.
 */
export function keysReport(input: KeysInput): KeysReport {
  const { keys, baseFeeWei, nowMs, noDesk } = input
  const { ordinary, urgent } = STARTING_VALUES.feeCapWei
  const rows = keys.map((key) => [
    roleName(key.role),
    key.address,
    eth(key.balanceWei),
    key.floorWei === undefined
      ? ''
      : key.spentLastDayWei === undefined
        ? 'not known'
        : eth(key.spentLastDayWei),
    key.floorWei === undefined ? '' : lasts(key.balanceWei, key.spentLastDayWei),
    key.floorWei === undefined ? '' : eth(key.floorWei),
  ])
  const head = ['key', 'address', 'test ETH', 'spent in the last day', 'lasts', 'must hold']
  const widths = head.map((title, column) =>
    Math.max(title.length, ...rows.map((row) => row[column]?.length ?? 0)),
  )
  const line = (cells: readonly string[]): string =>
    cells
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join('  ')
      .trimEnd()
  const lines = [line(head), ...rows.map(line), '']

  const since = keys.reduce<number | undefined>(
    (latest, key) =>
      key.sinceMs === undefined ? latest : Math.max(latest ?? key.sinceMs, key.sinceMs),
    undefined,
  )
  if (noDesk !== undefined) {
    lines.push(
      `${noDesk} What a key spent is known to a desk that runs: "must hold" is what its dearest transaction needs when gas costs the most the desk pays.`,
    )
  } else if (since !== undefined && nowMs - since < DAY_MS) {
    const hours = Math.max(0, Math.floor((nowMs - since) / 3_600_000))
    lines.push(
      `The desk has watched these keys for ${hours} h: what a key spent in the last day is what it spent in that time.`,
    )
  }
  lines.push(
    `The network asks ${gwei(baseFeeWei)} gwei for gas. A transaction of the desk's offers up to ${gwei(ordinary)} gwei, and up to ${gwei(urgent)} gwei if it cuts risk, keeps the day or is a fill the desk has hedged already.`,
  )
  if (baseFeeWei > urgent) {
    lines.push('That is more than the desk pays at the most: its keys send nothing until it falls.')
  } else if (baseFeeWei > ordinary) {
    lines.push(
      'That is more than an ordinary transaction may pay: no new order is filled until it falls.',
    )
  }
  const low = keys.filter((key) => key.floorWei !== undefined && key.balanceWei < key.floorWei)
  for (const key of low) {
    lines.push(
      `LOW: the ${roleName(key.role)} key holds less than it must. Send it test ETH from the deployer's key.`,
    )
  }
  if (low.length === 0) lines.push('No key is low.')
  return { lines, low: low.map((key) => roleName(key.role)) }
}
