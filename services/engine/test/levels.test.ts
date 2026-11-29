import { memoryStore } from '@desk/runtime'
import { describe, expect, it } from 'vitest'
import { Levels, type HistoryEntry, type LevelsKept } from '../src/index.ts'

const ACCOUNT = '0x00000000000000000000000000000000000000a1'
const OTHER = '0x00000000000000000000000000000000000000b2'

/** Levels of a long position in Toyota Motor that hold a request of the nonce given. */
function kept(nonce: bigint, account: `0x${string}` = ACCOUNT): LevelsKept {
  return {
    account,
    symbolId: 3,
    isLong: true,
    takeProfit: 35_000_000n,
    stopLoss: 33_000_000n,
    request: { trader: account, symbolId: 3n, close: true, nonce, deadline: 2_000_000_000n },
    signature: '0x00',
    setAtMs: 1_000,
  }
}

/** A fill in Toyota Motor of the history: one that opens or adds to the position, or one that reduces it. */
function fill(opening: boolean, account: `0x${string}` = ACCOUNT): HistoryEntry {
  return {
    timeMs: 2_000,
    kind: 'fill',
    account,
    symbolId: 3,
    isBuy: opening,
    size: 100n,
    price: 34_000_000n,
    fxRate: 1_600_000n,
    amount: 2_125_000_000n,
    opening,
    txHash: null,
  }
}

const fresh = (): Levels => new Levels(memoryStore().slot<Record<string, LevelsKept>>('levels'))

describe('the levels of positions', () => {
  it('take away only the levels named: levels set again since stay', () => {
    const levels = fresh()
    levels.set(kept(1n))
    const first = levels.of(ACCOUNT, 3)
    levels.set(kept(2n))
    expect(first && levels.dropIf(first, 'its take profit was reached')).toBe(false)
    expect(levels.of(ACCOUNT, 3)?.request.nonce).toBe(2n)
    const second = levels.of(ACCOUNT, 3)
    expect(second && levels.dropIf(second, 'its take profit was reached')).toBe(true)
    expect(levels.of(ACCOUNT, 3)).toBeUndefined()
  })

  it('go when a fill opens or adds to the position, and stay when one reduces it', () => {
    const levels = fresh()
    levels.set(kept(1n))
    levels.heard(fill(false))
    expect(levels.of(ACCOUNT, 3)).toBeDefined()
    levels.heard(fill(true, OTHER))
    expect(levels.of(ACCOUNT, 3)).toBeDefined()
    levels.heard(fill(true, '0x00000000000000000000000000000000000000A1'))
    expect(levels.of(ACCOUNT, 3)).toBeUndefined()
  })

  it('tell whoever watches a position of a fill that opens or adds to it, until the watch stops', () => {
    const levels = fresh()
    const watch = levels.watch(ACCOUNT, 3)
    const other = levels.watch(OTHER, 3)
    levels.heard(fill(false))
    expect(watch.opened()).toBe(false)
    levels.heard(fill(true))
    expect(watch.opened()).toBe(true)
    expect(other.opened()).toBe(false)
    watch.stop()
    other.stop()
    // A watch begun later knows nothing of what was heard before it.
    const later = levels.watch(ACCOUNT, 3)
    expect(later.opened()).toBe(false)
    later.stop()
  })
})
