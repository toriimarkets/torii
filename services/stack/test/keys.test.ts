import { parseEther } from 'viem'
import { describe, expect, it } from 'vitest'
import { keysReport, type KeyLine } from '../src/keys.ts'

const NOW = 1_800_000_000_000
const DAY_MS = 86_400_000
const eth = (amount: string): bigint => parseEther(amount)
const RELAYER = '0x00000000000000000000000000000000000000a1'
const GUARDIAN = '0x00000000000000000000000000000000000000a2'
const DEPLOYER = '0x00000000000000000000000000000000000000a3'

/** Keys as a desk that has watched them for two days shows them. */
const watched = (relayer: string): KeyLine[] => [
  {
    role: 'relayer',
    address: RELAYER,
    balanceWei: eth(relayer),
    spentLastDayWei: eth('0.004'),
    floorWei: eth('0.012'),
    sinceMs: NOW - 2 * DAY_MS,
  },
  {
    role: 'guardian',
    address: GUARDIAN,
    balanceWei: eth('0.005'),
    spentLastDayWei: 0n,
    floorWei: eth('0.0012'),
    sinceMs: NOW - 2 * DAY_MS,
  },
  { role: 'deployer', address: DEPLOYER, balanceWei: eth('0.08') },
]

/**
 * `pnpm keys`: what each sending key holds, what it spent in the last day and how long that lasts.
 * The owner asked for one command that shows it, beside the alarm that goes off by itself.
 */
describe('the command that shows the sending keys', () => {
  it('shows what each key holds, what it spent in the last day, how long that lasts, and the least it must hold', () => {
    const { lines, low } = keysReport({
      keys: watched('0.03'),
      baseFeeWei: 7_000_000n,
      nowMs: NOW,
    })
    expect(low).toEqual([])
    expect(lines).toEqual([
      'key       address                                     test ETH  spent in the last day  lasts          must hold',
      `relayer   ${RELAYER}  0.03000   0.00400                7.5 days       0.01200`,
      `guardian  ${GUARDIAN}  0.00500   0.00000                spent nothing  0.00120`,
      `deployer  ${DEPLOYER}  0.08000`,
      '',
      "The network asks 0.007 gwei for gas. A transaction of the desk's offers up to 0.1 gwei, and up to 1 gwei if it cuts risk, keeps the day or is a fill the desk has hedged already.",
      'No key is low.',
    ])
  })

  it('names a key that holds less than it must, and says where its test ETH comes from', () => {
    const { lines, low } = keysReport({
      keys: watched('0.0119'),
      baseFeeWei: 7_000_000n,
      nowMs: NOW,
    })
    expect(low).toEqual(['relayer'])
    expect(lines.at(-1)).toBe(
      "LOW: the relayer key holds less than it must. Send it test ETH from the deployer's key.",
    )
    expect(lines).not.toContain('No key is low.')
    expect(lines[1]).toContain('2.9 days')
  })

  it('says for how long the desk has watched, while that is less than a day', () => {
    const keys = watched('0.03').map((key) =>
      key.sinceMs === undefined ? key : { ...key, sinceMs: NOW - 5 * 3_600_000 - 1 },
    )
    const { lines } = keysReport({ keys, baseFeeWei: 7_000_000n, nowMs: NOW })
    expect(lines).toContain(
      'The desk has watched these keys for 5 h: what a key spent in the last day is what it spent in that time.',
    )
  })

  it('shows the balances and the least each key must hold when no desk answers', () => {
    const { lines, low } = keysReport({
      keys: [
        { role: 'relayer', address: RELAYER, balanceWei: eth('0.0005'), floorWei: eth('0.0009') },
        { role: 'deployer', address: DEPLOYER, balanceWei: eth('0.08') },
      ],
      baseFeeWei: 7_000_000n,
      nowMs: NOW,
      noDesk: 'The desk at DESK_API_URL did not answer.',
    })
    expect(low).toEqual(['relayer'])
    expect(lines[1]).toBe(
      `relayer   ${RELAYER}  0.00050   not known              not known  0.00090`,
    )
    expect(lines).toContain(
      'The desk at DESK_API_URL did not answer. What a key spent is known to a desk that runs: "must hold" is what its dearest transaction needs when gas costs the most the desk pays.',
    )
  })

  it('says when the network asks more for gas than the desk pays', () => {
    const report = (baseFeeWei: bigint) =>
      keysReport({ keys: watched('0.03'), baseFeeWei, nowMs: NOW }).lines
    expect(report(300_000_000n)).toContain(
      'That is more than an ordinary transaction may pay: no new order is filled until it falls.',
    )
    expect(report(5_000_000_000n)).toContain(
      'That is more than the desk pays at the most: its keys send nothing until it falls.',
    )
    expect(report(100_000_000n).join('\n')).not.toContain('That is more')
  })
})
