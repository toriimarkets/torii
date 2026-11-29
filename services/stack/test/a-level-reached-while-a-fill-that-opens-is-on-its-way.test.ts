// A position's take profit and stop loss hold one request to close that the wallet signed, and nothing is ever sent
// for a position that a fill opened or added to after its levels were set (services/engine/src/levels.ts).
//
// What takes the levels away is the engine's history hearing of a fill that opens (`Levels.heard`). The history hears
// of a fill when the chain has taken it: after the fill's receipt, which the sender asks for one block time after it
// handed the fill in. The order's turn in the position's line ends earlier, when the fill is handed in. So the request
// of a level that is reached waits in the position's turn until every fill of the position on its way is written down
// (`Engine.settledOf`), and is sent only if the levels still stand.
//
// Three clients buy 2,000 of the currency pair and set a take profit a little above the price. The price jumps past
// the level within one step of the simulated market, at an instant B. The watch of the levels looks once a second, here
// 600 ms after each whole second, so its first look that sees the level reached is at B + 600 ms.
//
//   alice  adds 2,000 with an order sent 950 ms before that look: its fill is on its way then.
//   bob    closes with an order that only reduces 2,600 ms before the look, and opens again with an order sent 950 ms
//          before it: the fill that opens the new position is on its way then.
//   carol  does nothing: her request is sent and the desk closes her position, so the timing holds.
//
// Nothing is sent for alice or bob: no request stands on their positions, which stay.

import { hashCloseRequest } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, type DeskApi, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, indexBps: 0, stockSessionBps: 0, stockNightBps: 0 }
/** How long before the look alice adds and bob opens again. */
const BEFORE_MS = 950
/** How long before the look bob closes. */
const CLOSES_MS = 2_600
/** How far the price jumps, and the take profit lies half as far. */
const JUMP_BPS = 20n
const LEVEL_BPS = JUMP_BPS / 2n
/** The step of day 1 at whose start the price has jumped. A step is a second. */
const JUMP_STEP = 541
/** How long after each whole second the watch of the levels looks. */
const LOOK_PHASE_MS = 600
const SIZE = 2_000n

describe('a level reached while a fill that opens is on its way', () => {
  let world: World
  let api: DeskApi
  let stopLevels: (() => void) | undefined
  let nonce = 23_000n

  const now = (): number => world.chain.scheduler.now()
  /** Advances ten milliseconds at a time, as the chain and the services take their turns. */
  const stepTo = async (untilMs: number): Promise<void> => {
    while (now() < untilMs) {
      await world.chain.scheduler.advanceBy(Math.min(10, untilMs - now()))
    }
  }
  /** Lets an order run until it is answered, ten milliseconds at a time. */
  const answered = async <T>(work: Promise<T>, withinMs = 6_000): Promise<T> => {
    let state: { readonly value: T } | { readonly error: unknown } | undefined
    work.then(
      (value) => (state = { value }),
      (error: unknown) => (state = { error }),
    )
    const until = now() + withinMs
    while (state === undefined && now() < until) await stepTo(now() + 10)
    if (state === undefined) throw new Error('the order was not answered in time')
    if ('error' in state)
      throw state.error instanceof Error ? state.error : new Error(String(state.error))
    return state.value
  }
  const levelsBody = async (client: DeskClient, takeProfit: bigint) => {
    const request = {
      trader: client.address,
      symbolId: BigInt(FX),
      close: true,
      nonce: (nonce += 1n),
      deadline: BigInt(Math.floor(now() / 1_000) + 86_000),
    }
    const signature = await client.account.sign({
      hash: hashCloseRequest(world.stack.domains.settlement, request),
    })
    return {
      request: {
        trader: request.trader,
        symbolId: String(request.symbolId),
        close: true,
        nonce: String(request.nonce),
        deadline: String(request.deadline),
      },
      signature,
      takeProfit: String(takeProfit),
      stopLoss: null,
    }
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    api = apiOf(world.stack)
  }, 300_000)

  afterAll(async () => {
    stopLevels?.()
    await world.stop()
  })

  it('has nothing sent for a position that a fill on its way has opened or added to', async () => {
    const { market } = world.stack.simulator
    const base = market.dayOf(FX, 0).openPx
    const jumped = (base * (10_000n + JUMP_BPS)) / 10_000n
    const level = (base * (10_000n + LEVEL_BPS)) / 10_000n
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: FX,
      day: 1,
      waypoints: [
        { at: (JUMP_STEP - 1) / 1_800, px: base },
        { at: JUMP_STEP / 1_800, px: jumped },
      ],
      quiet: true,
    })
    const dayStart = world.at(1, 0)
    const B = dayStart + JUMP_STEP * 1_000
    const look = B + LOOK_PHASE_MS
    const alice = await world.client('client: alice')
    const bob = await world.client('client: bob')
    const carol = await world.client('client: carol')
    await world.goTo(world.at(1, 0.1))
    for (const one of [alice, bob, carol]) {
      const opened = await world.during(
        one.order({ symbolId: FX, isBuy: true, size: SIZE, slippageBps: 60n }),
        2_500,
      )
      expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    }
    await world.chain.scheduler.advanceBy(20_000)
    for (const one of [alice, bob, carol]) {
      await world.during(api.setLevels(await levelsBody(one, level)), 1_000)
    }
    expect(world.stack.engine.levels.size).toBe(3)
    // The watch looks 600 ms after each whole second from here on.
    await world.goTo(B - 60_000 + LOOK_PHASE_MS)
    stopLevels = api.watchLevels()

    // Bob closes, with an order that only reduces, so long before the look that the engine has heard of it by then.
    await stepTo(look - Math.max(CLOSES_MS, BEFORE_MS + 50))
    const bobCloses = bob.order({
      symbolId: FX,
      isBuy: false,
      size: SIZE,
      reduceOnly: true,
      slippageBps: 60n,
    })
    // Alice adds, and bob opens again, so long before the look.
    await stepTo(look - BEFORE_MS)
    const aliceAdds = alice.order({ symbolId: FX, isBuy: true, size: SIZE, slippageBps: 60n })
    const bobOpens = bob.order({ symbolId: FX, isBuy: true, size: SIZE, slippageBps: 60n })
    const results = await answered(Promise.all([bobCloses, aliceAdds, bobOpens]))
    for (const result of results) {
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    // Past the look, and past the receipt of every fill.
    await stepTo(look + 3_000)
    const after = {
      alice: await alice.position(FX),
      bob: await bob.position(FX),
      carol: await carol.position(FX),
    }
    await stepTo(look + 120_000)
    const later = {
      alice: await alice.position(FX),
      bob: await bob.position(FX),
      carol: await carol.position(FX),
    }
    // The control: carol's level was reached and her request sent, so the timing of the test holds.
    expect(after.carol.closeRequestedAt, 'the control: no request was sent for carol').not.toBe(0)
    expect(later.carol.size).toBe(0n)
    // Nothing is sent for a position that a fill opened or added to after its levels were set.
    expect(
      after.alice.closeRequestedAt,
      'the old request was sent for the position alice had added to',
    ).toBe(0)
    expect(
      after.bob.closeRequestedAt,
      'the old request was sent for the position bob opened after the levels were set',
    ).toBe(0)
    expect(later.alice.size).toBe(2n * SIZE)
    expect(later.bob.size).toBe(SIZE)
  }, 600_000)
})
