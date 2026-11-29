// `POST /v1/levels` takes a request to close that the account's own key signed, and two prices beside it. The prices
// are signed by nobody: whoever holds a signed request of an account could set that account's levels, in place of any
// it had. A request is public once it is in a block (the calldata of `requestCloseFor`), and it is used then, so the
// contract takes it no more. What the open API remembers of the requests it sent is kept in memory alone, so it asks
// the chain whether a request is used before it sets levels with it.
//
//   alice    buys 2,000 of the currency pair and sets a take profit 10 bps up, with a request R1 signed for a day.
//            The price jumps 20 bps: the desk sends R1 and closes her position. R1 is public and used.
//            She buys 2,000 again and sets a stop loss 15 bps down, with a new request R2.
//   the engine starts again, and forgets what it sent.
//   mallory  from another network address, posts R1 with a take profit far above and no stop loss.
//   The price falls 40 bps, through alice's stop loss.
//
// Mallory is refused, alice's levels are hers, and at her stop loss the desk sends R2 and closes her position.

import { hashCloseRequest } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, type DeskApi, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, indexBps: 0, stockSessionBps: 0, stockNightBps: 0 }
const SIZE = 2_000n
const UP_STEP = 541
const DOWN_STEP = 1_000
const MALLORY = '198.51.100.7'

describe("a request that the chain has used, set as somebody else's levels", () => {
  let world: World
  let api: DeskApi
  let stopLevels: (() => void) | undefined
  let nonce = 23_100n

  const now = (): number => world.chain.scheduler.now()
  const signed = async (client: DeskClient) => {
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
    return { request, signature }
  }
  const bodyOf = (
    held: Awaited<ReturnType<typeof signed>>,
    takeProfit: bigint | null,
    stopLoss: bigint | null,
  ) => ({
    request: {
      trader: held.request.trader,
      symbolId: String(held.request.symbolId),
      close: true,
      nonce: String(held.request.nonce),
      deadline: String(held.request.deadline),
    },
    signature: held.signature,
    takeProfit: takeProfit === null ? null : String(takeProfit),
    stopLoss: stopLoss === null ? null : String(stopLoss),
  })
  const buy = async (client: DeskClient): Promise<void> => {
    const result = await world.during(
      client.order({ symbolId: FX, isBuy: true, size: SIZE, slippageBps: 60n }),
      2_500,
    )
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    api = apiOf(world.stack)
    stopLevels = api.watchLevels()
  }, 300_000)

  afterAll(async () => {
    stopLevels?.()
    await world.stop()
  })

  it('is refused, and a client keeps the stop loss she set', async () => {
    const { market } = world.stack.simulator
    const base = market.dayOf(FX, 0).openPx
    const bps = (px: bigint, by: bigint): bigint => (px * (10_000n + by)) / 10_000n
    const up = bps(base, 20n)
    const down = bps(up, -40n)
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: FX,
      day: 1,
      waypoints: [
        { at: (UP_STEP - 1) / 1_800, px: base },
        { at: UP_STEP / 1_800, px: up },
        { at: (DOWN_STEP - 1) / 1_800, px: up },
        { at: DOWN_STEP / 1_800, px: down },
      ],
      quiet: true,
    })
    const dayStart = world.at(1, 0)
    const alice = await world.client('client: alice')
    await world.chain.fundEth(alice.address)
    await world.goTo(world.at(1, 0.1))
    await buy(alice)
    await world.chain.scheduler.advanceBy(20_000)

    // R1, for a day.
    const first = await signed(alice)
    await world.during(api.setLevels(bodyOf(first, bps(base, 10n), null), '203.0.113.5'), 1_000)
    // Past the jump: the desk has sent R1, or heard of it, and closed her position.
    await world.goTo(dayStart + UP_STEP * 1_000 + 120_000)
    const afterFirst = await alice.position(FX)
    const usedOnChain = await world.stack.reader
      .once()
      .settlementRequestUsed(hashCloseRequest(world.stack.domains.settlement, first.request))

    // A new position, and a stop loss of her own with R2.
    await buy(alice)
    await world.chain.scheduler.advanceBy(20_000)
    const second = await signed(alice)
    const mark = world.stack.engine.markOf(FX).px ?? up
    const stop = bps(mark, -15n)
    await world.during(api.setLevels(bodyOf(second, null, stop), '203.0.113.5'), 1_000)
    const hers = world.stack.engine.levels.of(alice.address, FX)

    // The engine starts again: the open API forgets the requests it sent.
    stopLevels?.()
    world.stack.kill('engine')
    await world.chain.scheduler.advanceBy(2_000)
    await world.stack.start('engine')
    await world.chain.scheduler.advanceBy(1_000)
    api = apiOf(world.stack)
    stopLevels = api.watchLevels()

    // Mallory, from another network address, with the request that the chain has used.
    let answer = 'taken'
    try {
      await world.during(api.setLevels(bodyOf(first, bps(mark, 600n), null), MALLORY), 1_000)
    } catch (error) {
      answer = `refused: ${error instanceof Error ? error.message : String(error)}`
    }
    const afterMallory = world.stack.engine.levels.of(alice.address, FX)
    const shown = (await api.account(alice.address)).positions.find(
      (one) => one.symbolId === FX,
    )?.levels

    // The fall, through her stop loss.
    await world.goTo(dayStart + DOWN_STEP * 1_000 + 120_000)
    const atTheEnd = await alice.position(FX)
    expect(afterFirst.size, 'the set-up: her first position was not closed').toBe(0n)
    expect(usedOnChain, 'the set-up: the chain does not hold R1 used').toBe(true)
    expect(hers?.request.nonce, 'the set-up: her stop loss was not taken').toBe(
      second.request.nonce,
    )
    expect(answer, 'a request that the chain has used was taken as levels').toMatch(/^refused/)
    expect(afterMallory?.request.nonce, 'her levels were replaced').toBe(second.request.nonce)
    expect(afterMallory?.stopLoss).toBe(stop)
    expect(shown?.stopLoss, 'her account shows levels that are not hers').toBe(stop)
    expect(atTheEnd.size, 'her stop loss was reached and nothing closed her position').toBe(0n)
  }, 600_000)
})
