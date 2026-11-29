// Three things that could take a position's take profit and stop loss away, or keep them from working, while the
// account's view shows them.
//
//   K  The risk kernel is killed and started again while levels stand. The watch drops levels whose position the
//      kernel's last word does not list, ten seconds after they were set. A kernel that starts again lists the
//      positions that stand, and the levels are kept.
//   C  An account whose address has code (a wallet that has delegated its address, which a wallet can do on any day)
//      sets levels with its own key's signature. The relayer never sends what such an account's own signature
//      authorises, so its levels are refused when they are set, and not shown for a day.
//   R  A position's levels are set again (a new request, other prices) while the request of the old ones waits for the
//      position's turn. The old one then finds that it is no longer held and is not sent, and only the levels it was
//      sent for go: the new ones are kept.

import { hashCloseRequest } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, type DeskApi, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, indexBps: 0, stockSessionBps: 0, stockNightBps: 0 }
const SIZE = 2_000n
const JUMP_STEP = 541
const LOOK_PHASE_MS = 600

describe('levels the desk shows and does not keep', () => {
  let world: World
  let api: DeskApi
  let stopLevels: (() => void) | undefined
  let nonce = 23_200n
  let base = 0n
  let B = 0
  let alice: DeskClient
  let bob: DeskClient
  let carol: DeskClient

  const now = (): number => world.chain.scheduler.now()
  const bps = (px: bigint, by: bigint): bigint => (px * (10_000n + by)) / 10_000n
  const body = async (client: DeskClient, takeProfit: bigint | null, stopLoss: bigint | null) => {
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
      takeProfit: takeProfit === null ? null : String(takeProfit),
      stopLoss: stopLoss === null ? null : String(stopLoss),
    }
  }
  const stepTo = async (untilMs: number): Promise<void> => {
    while (now() < untilMs) await world.chain.scheduler.advanceBy(Math.min(10, untilMs - now()))
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    api = apiOf(world.stack)
    const { market } = world.stack.simulator
    base = market.dayOf(FX, 0).openPx
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: FX,
      day: 1,
      waypoints: [
        { at: (JUMP_STEP - 1) / 1_800, px: base },
        { at: JUMP_STEP / 1_800, px: bps(base, 20n) },
      ],
      quiet: true,
    })
    B = world.at(1, 0) + JUMP_STEP * 1_000
    alice = await world.client('client: alice')
    bob = await world.client('client: bob')
    carol = await world.client('client: carol')
    await world.goTo(world.at(1, 0.1))
    for (const one of [alice, bob, carol]) {
      const opened = await world.during(
        one.order({ symbolId: FX, isBuy: true, size: SIZE, slippageBps: 60n }),
        2_500,
      )
      expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    }
    await world.chain.scheduler.advanceBy(20_000)
    // The watch looks 600 ms after each whole second.
    await world.goTo(world.at(1, 0.1) + 40_000 + LOOK_PHASE_MS)
    stopLevels = api.watchLevels()
  }, 300_000)

  afterAll(async () => {
    stopLevels?.()
    await world.stop()
  })

  it('K: keeps the levels of a position while the risk kernel is killed and started again', async () => {
    await world.during(api.setLevels(await body(alice, bps(base, 300n), bps(base, -300n))), 1_000)
    await world.chain.scheduler.advanceBy(30_000)
    const before = world.stack.engine.levels.of(alice.address, FX)
    world.stack.kill('kernel')
    await world.chain.scheduler.advanceBy(5_000)
    const whileDown = world.stack.engine.levels.of(alice.address, FX)
    await world.stack.start('kernel')
    await world.chain.scheduler.advanceBy(60_000)
    const after = world.stack.engine.levels.of(alice.address, FX)
    expect(whileDown, 'the levels went while the kernel was down').toEqual(before)
    expect(before).toBeDefined()
    expect(after, 'the levels went with the kernel').toEqual(before)
  }, 300_000)

  it('C: refuses levels of an account with code when they are set, since their request is never sent', async () => {
    // Bob's address gets code, as a wallet that delegates its address does.
    await world.chain.test.setCode({ address: bob.address, bytecode: '0x60006000f3' })
    let answer = 'taken'
    try {
      await world.during(api.setLevels(await body(bob, bps(base, 10n), null), '203.0.113.9'), 1_000)
    } catch (error) {
      answer = `refused: ${error instanceof Error ? error.message : String(error)}`
    }
    const shown = (await api.account(bob.address)).positions.find(
      (one) => one.symbolId === FX,
    )?.levels
    expect(
      shown?.takeProfit ?? null,
      'its account shows levels the desk will never send',
    ).toBeNull()
    expect(
      answer,
      'levels whose request the desk will never send were taken, and are shown',
    ).toMatch(/^refused/)
  }, 300_000)

  it("R: keeps levels that were set again while the old request waited for the position's turn", async () => {
    await world.during(
      api.setLevels(await body(carol, bps(base, 10n), null), '203.0.113.11'),
      1_000,
    )
    const look = B + LOOK_PHASE_MS
    // An order of hers is in the position's line when the watch looks: it sells a part, and takes 50 ms.
    await stepTo(look - 30)
    const selling = carol.order({
      symbolId: FX,
      isBuy: false,
      size: 500n,
      reduceOnly: true,
      slippageBps: 60n,
    })
    await stepTo(look)
    // The watch has looked: the request of the old levels waits behind the order. She sets her levels again.
    const again = await body(carol, bps(base, 60n), bps(base, -60n))
    const setting = api.setLevels(again, '203.0.113.11')
    await stepTo(look + 3_000)
    expect((await selling).status).toBe('filled')
    let answer = 'taken'
    try {
      await setting
    } catch (error) {
      answer = `refused: ${error instanceof Error ? error.message : String(error)}`
    }
    await stepTo(look + 30_000)
    const held = world.stack.engine.levels.of(carol.address, FX)
    const afterBob = world.stack.engine.levels.of(bob.address, FX)
    expect(afterBob, 'the engine holds levels of the account with code').toBeUndefined()
    expect(answer).toBe('taken')
    expect(held?.request.nonce, 'the levels she set again were dropped with the old ones').toBe(
      BigInt(again.request.nonce),
    )
  }, 300_000)
})
