import { DEMO, INSTRUMENTS } from '@desk/params'
import { NOT_SEEN_SINCE_A_RESTART, type KernelView, type StressLevel } from '@desk/risk'
import { SYMBOL_STATE, type Terms } from '@desk/sdk'
import { describe, expect, it } from 'vitest'
import { whyNotOpen } from '../src/api/desk-api.ts'

const STOCK = INSTRUMENTS.find(
  (instrument) => instrument.kind === 'stock' && instrument.id !== DEMO.drillStockId,
)
if (!STOCK) throw new Error('no stock')
const { id } = STOCK
/** A stock in the day session, open, its band rolled for today. */
const TERMS = {
  paused: false,
  state: SYMBOL_STATE.open,
  kind: 1,
  daySession: true,
  bandDay: 4n,
  today: 4n,
} as unknown as Terms

/** The risk kernel's view of the stock: whether it has seen it since it started, and its level. */
const seen = (limitKnown: boolean, level: StressLevel): KernelView['symbols'][number] => ({
  symbolId: id,
  level,
  why: null,
  movesPct: 0n,
  limitUsedBps: level >= 2 ? 9_000n : 0n,
  limitSide: level >= 2 ? 'up' : null,
  limitKnown,
  lockEnded: false,
  broken: false,
})

/**
 * A risk kernel that started again outside a session, with nothing written down of how a stock stood at the day's
 * last look, opens nothing in it until a look of the session, and holds it at stress level 2 meanwhile. The open API
 * says why: not that the stock is near its limit, which nobody knows yet.
 */
describe('what the open API says of a stock that the risk kernel has not seen since it started again', () => {
  it('is that the kernel has not seen it yet, and not that it is near its limit', () => {
    expect(whyNotOpen(id, TERMS, seen(false, 2), true)).toEqual({
      open: false,
      why: NOT_SEEN_SINCE_A_RESTART,
      reason: 'CLOSE_ONLY',
    })
  })

  it('is its limit once the kernel has seen it near it, and nothing once it has seen it away from it', () => {
    expect(whyNotOpen(id, TERMS, seen(true, 2), true)).toMatchObject({
      open: false,
      reason: 'NEAR_LIMIT',
    })
    expect(whyNotOpen(id, TERMS, seen(true, 0), true)).toEqual({ open: true, why: null })
  })
})
