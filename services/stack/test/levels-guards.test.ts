import { hashCloseRequest } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import type { Hex } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, type DeskApi, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

/*
 * What a position's take profit and stop loss never hold, and what is never sent for them. The request they hold names
 * the account and the symbol, not the position, and anybody may send it: so the desk keeps no request that settlement
 * has taken, none of an account with code, none older than the levels it would replace, and sends none for a position
 * that a fill opened or added to after the request was signed, even while that fill is still on its way to the chain.
 */

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, indexBps: 0, stockSessionBps: 0, stockNightBps: 0 }
const SIZE = 2_000n

/** A close request in USD/JPY that the client's wallet signed, running out `seconds` from now. */
async function signed(world: World, client: DeskClient, nonce: bigint, seconds = 86_000) {
  const request = {
    trader: client.address,
    symbolId: BigInt(FX),
    close: true,
    nonce,
    deadline: BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + seconds),
  }
  const signature: Hex = await client.account.sign({
    hash: hashCloseRequest(world.stack.domains.settlement, request),
  })
  return { request, signature }
}

/** The body that sets levels with a signed request, as the web app sends it. */
function bodyOf(
  held: Awaited<ReturnType<typeof signed>>,
  takeProfit: bigint | null,
  stopLoss: bigint | null,
) {
  const { request, signature } = held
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

/** The refusal of a promise, or null if it was answered. */
async function refusalOf(work: Promise<unknown>): Promise<string | null> {
  try {
    await work
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

describe('the requests that levels hold', () => {
  let world: World
  let api: DeskApi
  let base: bigint
  const at = (bps: bigint): bigint => (base * (10_000n + bps)) / 10_000n

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    api = apiOf(world.stack)
    base = world.stack.simulator.market.dayOf(FX, 0).openPx
    await world.goTo(world.at(1, 0.1))
  }, 300_000)

  afterAll(async () => {
    await world.stop()
  })

  const opens = async (client: DeskClient): Promise<void> => {
    const opened = await world.during(
      client.order({ symbolId: FX, isBuy: true, size: SIZE, slippageBps: 60n }),
      2_500,
    )
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
  }

  it('are not one that settlement has taken, though the desk never sent it', async () => {
    const dana = await world.client('client: dana')
    await opens(dana)
    // She sends a request to close to the settlement contract herself, with gas of her own: it is in a transaction
    // anybody reads.
    await world.chain.test.setBalance({ address: dana.address, value: 10n ** 17n })
    const first = await signed(world, dana, 41n)
    const call = world.stack.calls.requestCloseFor(first.request, first.signature)
    await world.chain.wallet(dana.account).sendTransaction({
      to: call.to,
      data: call.data,
      gas: 400_000n,
      chain: null,
      account: dana.account,
    })
    await world.goTo(world.chain.scheduler.now() + 120_000)
    expect((await dana.position(FX)).size, 'the desk answered her request').toBe(0n)
    await opens(dana)
    const refused = await refusalOf(
      world.during(api.setLevels(bodyOf(first, at(10n), null), '203.0.113.21'), 1_000),
    )
    expect(refused).toMatch(/taken this close request already/)
    expect(world.stack.engine.levels.of(dana.address, FX)).toBeUndefined()
  }, 300_000)

  it('are not of an account with code, whose requests the relayer never sends', async () => {
    const ezra = await world.client('client: ezra')
    await opens(ezra)
    // A wallet that delegates its address gives it code.
    await world.chain.test.setCode({ address: ezra.address, bytecode: '0x60006000f3' })
    const refused = await refusalOf(
      world.during(
        api.setLevels(bodyOf(await signed(world, ezra, 51n), at(10n), null), '203.0.113.22'),
        1_000,
      ),
    )
    expect(refused).toMatch(/an account with code/)
    expect(world.stack.engine.levels.of(ezra.address, FX)).toBeUndefined()
  }, 300_000)

  it('are not older than the levels they would replace, whatever the two requests run for', async () => {
    const fay = await world.client('client: fay')
    await opens(fay)
    // A request for a day, and later one for an hour: the later one has the larger nonce.
    const older = await signed(world, fay, 61n)
    await world.chain.scheduler.advanceBy(5_000)
    const newer = await signed(world, fay, 62n, 3_600)
    await world.during(api.setLevels(bodyOf(newer, at(30n), at(-30n)), '203.0.113.23'), 1_000)
    // The older request, which nobody has sent, does not put other levels in place of hers.
    const refused = await refusalOf(
      world.during(api.setLevels(bodyOf(older, at(5n), null), '203.0.113.24'), 1_000),
    )
    expect(refused).toMatch(/nonce no smaller/)
    const held = world.stack.engine.levels.of(fay.address, FX)
    expect(held?.request.nonce).toBe(62n)
    expect(held?.stopLoss).toBe(at(-30n))
  }, 300_000)
})

describe('a level reached while a fill that opens is on its way', () => {
  /** The step of day 1 at whose start the price jumps. A step is a second. */
  const JUMP_STEP = 541
  /** How long after each whole second the watch of the levels looks, once it is started where this case starts it. */
  const LOOK_PHASE_MS = 600
  let world: World
  let api: DeskApi
  let stopLevels: (() => void) | undefined

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    api = apiOf(world.stack)
  }, 300_000)

  afterAll(async () => {
    stopLevels?.()
    await world.stop()
  })

  const now = (): number => world.chain.scheduler.now()
  /** Advances ten milliseconds at a time, as the chain and the services take their turns. */
  const stepTo = async (untilMs: number): Promise<void> => {
    while (now() < untilMs) await world.chain.scheduler.advanceBy(Math.min(10, untilMs - now()))
  }

  it('has nothing sent for a position that a fill on its way added to, or opened after the request was signed', async () => {
    const { market } = world.stack.simulator
    const base = market.dayOf(FX, 0).openPx
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: FX,
      day: 1,
      waypoints: [
        { at: (JUMP_STEP - 1) / 1_800, px: base },
        { at: JUMP_STEP / 1_800, px: (base * 10_020n) / 10_000n },
      ],
      quiet: true,
    })
    const jump = world.at(1, 0) + JUMP_STEP * 1_000
    const look = jump + LOOK_PHASE_MS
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
    // A take profit 10 bps above the price, for each: the jump of 20 bps reaches it.
    let nonce = 70n
    for (const one of [alice, bob, carol]) {
      const held = await signed(world, one, (nonce += 1n))
      await world.during(
        api.setLevels(bodyOf(held, (base * 10_010n) / 10_000n, null), '203.0.113.31'),
        1_000,
      )
    }
    expect(world.stack.engine.levels.size).toBe(3)
    await world.goTo(jump - 60_000 + LOOK_PHASE_MS)
    stopLevels = api.watchLevels()

    // Bob closes long before the look. Then, 950 ms before it, alice adds and bob opens again: at the look both fills are
    // on their way, and the engine hears of them only once their receipts are read.
    await stepTo(look - 2_600)
    const bobCloses = bob.order({
      symbolId: FX,
      isBuy: false,
      size: SIZE,
      reduceOnly: true,
      slippageBps: 60n,
    })
    await stepTo(look - 950)
    const aliceAdds = alice.order({ symbolId: FX, isBuy: true, size: SIZE, slippageBps: 60n })
    const bobOpens = bob.order({ symbolId: FX, isBuy: true, size: SIZE, slippageBps: 60n })
    let results: Awaited<typeof bobCloses>[] | undefined
    void Promise.all([bobCloses, aliceAdds, bobOpens]).then((all) => (results = all))
    while (results === undefined && now() < look + 6_000) await stepTo(now() + 10)
    for (const result of results ?? []) {
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    expect(results).toBeDefined()
    await stepTo(look + 3_000)
    // Carol's level was reached and her request sent: the timing of the case holds.
    expect((await carol.position(FX)).closeRequestedAt).not.toBe(0)
    expect((await alice.position(FX)).closeRequestedAt).toBe(0)
    expect((await bob.position(FX)).closeRequestedAt).toBe(0)
    await stepTo(look + 120_000)
    expect((await carol.position(FX)).size).toBe(0n)
    expect((await alice.position(FX)).size).toBe(2n * SIZE)
    expect((await bob.position(FX)).size).toBe(SIZE)
  }, 600_000)
})
