import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SIM_DAY_SECONDS,
  DEMO,
  HATCH_AFTER_DAYS,
  ONCHAIN,
  STARTING_VALUES,
} from '../src/index.ts'

describe('the positions that stand at the desk at once', () => {
  it('are as many as the risk kernel can answer requests to close for before the hatch, less ten minutes', () => {
    const {
      nodeRequestsAMinute,
      nodeRequestsOverMinutes,
      closeAnswersMostShareBps,
      closeAnswerRequests,
      positionsAtOnce,
    } = STARTING_VALUES
    // The most answers the kernel begins in any window of the node budget: three fifths of it, at fifteen requests an
    // answer. Four a minute at the most bounds them too, and holds fewer back.
    const window = nodeRequestsAMinute * nodeRequestsOverMinutes
    const aWindow = Math.floor((window * closeAnswersMostShareBps) / 10_000 / closeAnswerRequests)
    expect(aWindow).toBe(24)
    expect(aWindow).toBeLessThanOrEqual(4 * nodeRequestsOverMinutes)
    // The two simulated days after which a request opens the hatch, at the default day: an hour, six windows.
    const windows = (HATCH_AFTER_DAYS * DEFAULT_SIM_DAY_SECONDS) / (nodeRequestsOverMinutes * 60)
    expect(windows).toBe(6)
    // 144 answers before the hatch, and one window less to spare.
    expect(positionsAtOnce).toBe(aWindow * windows - aWindow)
    expect(positionsAtOnce).toBe(120)
  })

  it('take thirty accounts from ten network addresses to fill, by their shares', () => {
    const { positionsAtOnce, positionsOfAnAccount, positionsOfAnAddress } = STARTING_VALUES
    expect(positionsAtOnce / positionsOfAnAccount).toBe(30)
    expect(positionsAtOnce / positionsOfAnAddress).toBe(10)
    // Each position carries the least margin: 120,000 of the test collateral, 24 grants of the faucet's 5,000.
    const collateral = BigInt(positionsAtOnce) * ONCHAIN.minPositionMarginUsd
    expect(collateral).toBe(120_000n)
    expect(collateral / DEMO.faucetUsdPerAddress).toBe(24n)
  })
})
