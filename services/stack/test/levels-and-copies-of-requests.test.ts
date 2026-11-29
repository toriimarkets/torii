// A position's levels hold a request to close that its owner signed, and two prices that nobody signed: a request
// that went public can be posted by anybody. Three cases.
//
//   U  Alice sent a request R1 to the settlement contract herself, so it is used and the desk has no memory of it. She
//      holds a new position and no levels. Mallory posts R1 with levels of her own: refused, because settlement has
//      taken the request, at a cost of two requests to the node.
//
//   L  Bob signs R-long for a day. It becomes public without being used: here mallory simply has it, which stands for
//      a send that the chain refused in its block. Later bob sets a stop loss with R-short, signed for an hour, with a
//      larger nonce, as the web app's nonces grow with time. Mallory posts R-long with a take profit far away and no
//      stop loss: refused, since levels set again hold a request of a nonce no smaller, and bob's stop loss stands.
//
//   S  A request that the chain has used is a copy: anybody reads it in the calldata and posts it. Carol sent a
//      request to the contract herself; she holds a new position and no levels. Mallory posts that request as levels
//      from four network addresses, one each every two seconds, for six minutes. The node is asked for the first copy
//      alone, at the cost of its sender, and every later copy is refused at no cost. Then carol sells a part with an
//      order that only reduces, through the open API, from an address of her own: it is filled.

import { hashCloseRequest, hashOrder, type Order } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, indexBps: 0, stockSessionBps: 0, stockNightBps: 0 }
const SIZE = 2_000n
const MALLORY = '198.51.100.7'
/** The network addresses mallory posts copies from, one each every two seconds. */
const ADDRESSES = 4
/** For how long she posts them. */
const MINUTES = 6

describe('levels, and the requests that anybody may post', () => {
  let world: World
  let api: DeskApi
  let stopLevels: (() => void) | undefined
  let nonce = 23_400n
  let base = 0n

  const now = (): number => world.chain.scheduler.now()
  const bps = (px: bigint, by: bigint): bigint => (px * (10_000n + by)) / 10_000n
  const signed = async (client: DeskClient, seconds: number) => {
    const request = {
      trader: client.address,
      symbolId: BigInt(FX),
      close: true,
      nonce: (nonce += 1n),
      deadline: BigInt(Math.floor(now() / 1_000) + seconds),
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
  const attempt = async (work: Promise<unknown>): Promise<string> => {
    try {
      await world.during(work, 1_000)
      return 'taken'
    } catch (error) {
      return `refused: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  /** Every request to the node that the open API made. */
  const asked = (): number => {
    let sum = 0
    for (const count of (world.chain.rpcCounts.get('api') ?? new Map<string, number>()).values())
      sum += count
    return sum
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    api = apiOf(world.stack)
    stopLevels = api.watchLevels()
    base = world.stack.simulator.market.dayOf(FX, 0).openPx
    await world.goTo(world.at(0, 0.2))
  }, 300_000)

  afterAll(async () => {
    stopLevels?.()
    await world.stop()
  })

  it('U: asks the chain, and refuses a request that settlement has taken, where no levels are held', async () => {
    const alice = await world.client('client: alice')
    await world.chain.fundEth(alice.address)
    await buy(alice)
    await world.chain.scheduler.advanceBy(20_000)
    const first = await signed(alice, 86_000)
    const call = world.stack.calls.requestCloseFor(first.request, first.signature)
    await world.chain.wallet(alice.account).sendTransaction({
      to: call.to,
      data: call.data,
      gas: 400_000n,
      chain: null,
      account: alice.account,
    })
    // The desk answers her request and closes the position. She opens another and sets no levels.
    await world.chain.scheduler.advanceBy(120_000)
    expect((await alice.position(FX)).size).toBe(0n)
    await buy(alice)
    await world.chain.scheduler.advanceBy(20_000)
    await api.account(alice.address)
    const before = asked()
    const answer = await attempt(api.setLevels(bodyOf(first, bps(base, 500n), null), MALLORY))
    expect(asked() - before, 'the node was asked more than twice').toBeLessThanOrEqual(2)
    expect(answer).toMatch(/^refused: .*taken this close request already/)
    expect(world.stack.engine.levels.of(alice.address, FX)).toBeUndefined()
  }, 300_000)

  it("L: has nobody but its owner replace a position's levels, whatever the two requests' deadlines", async () => {
    const bob = await world.client('client: bob')
    await buy(bob)
    await world.chain.scheduler.advanceBy(20_000)
    // Signed first, for a day: public and unused, as after a send that reverted in its block.
    const long = await signed(bob, 86_000)
    await world.chain.scheduler.advanceBy(60_000)
    // Signed later, for an hour: his stop loss.
    const short = await signed(bob, 3_600)
    const stop = bps(base, -30n)
    expect(await attempt(api.setLevels(bodyOf(short, null, stop), '203.0.113.5'))).toBe('taken')
    const answer = await attempt(api.setLevels(bodyOf(long, bps(base, 500n), null), MALLORY))
    const held = world.stack.engine.levels.of(bob.address, FX)
    expect(answer, 'a stranger replaced his levels').toMatch(/^refused/)
    expect(held?.request.nonce).toBe(short.request.nonce)
  }, 300_000)

  it('S: counts copies of a used request against their sender alone, and leaves its signer her share', async () => {
    const carol = await world.client('client: carol')
    await world.chain.fundEth(carol.address)
    await buy(carol)
    await world.chain.scheduler.advanceBy(20_000)
    const first = await signed(carol, 86_000)
    const call = world.stack.calls.requestCloseFor(first.request, first.signature)
    await world.chain.wallet(carol.account).sendTransaction({
      to: call.to,
      data: call.data,
      gas: 400_000n,
      chain: null,
      account: carol.account,
    })
    await world.chain.scheduler.advanceBy(120_000)
    expect((await carol.position(FX)).size).toBe(0n)
    await buy(carol)
    // Past the minutes that her own work is counted over.
    await world.chain.scheduler.advanceBy(660_000)
    await api.account(carol.address)
    const before = asked()
    const answers = new Map<string, number>()
    const until = now() + MINUTES * 60_000
    while (now() < until) {
      for (let index = 0; index < ADDRESSES; index += 1) {
        const answer = await attempt(
          api.setLevels(bodyOf(first, bps(base, 500n), null), `198.51.100.${String(40 + index)}`),
        )
        const short = answer.slice(0, 96)
        answers.set(short, (answers.get(short) ?? 0) + 1)
      }
      await world.chain.scheduler.advanceBy(Math.max(0, 2_000 - ADDRESSES * 1_000))
    }
    const askedForCopies = asked() - before
    // Carol sells a part, with an order that only reduces, from an address of her own.
    const config = api.config()
    const quote = (await api.quotes({ symbolId: FX })).quotes[0]?.quote
    const order: Order = {
      trader: carol.address,
      symbolId: BigInt(FX),
      isBuy: false,
      size: 500n,
      worstPrice: ((quote?.bid ?? 0n) * 9_940n) / 10_000n,
      marginBps: 0n,
      reduceOnly: true,
      expiry: BigInt(Math.floor((now() + config.orderValidityMs) / 1_000) + 1),
      nonce: (nonce += 1n),
      originId: keccak256(toHex('copies of a used request')),
    }
    const signature = await carol.account.sign({
      hash: hashOrder(config.domains.settlement, order),
    })
    const result = await world.during(
      api.order(JSON.parse(toJson({ order, signature })) as unknown, '203.0.113.77'),
      2_500,
    )
    for (const answer of answers.keys()) expect(answer, 'a copy was taken').toMatch(/^refused/)
    expect(result.status, 'copies of her used request used up her share').toBe('filled')
    expect(askedForCopies, 'every copy had the node asked').toBeLessThanOrEqual(2 * ADDRESSES)
  }, 900_000)
})
