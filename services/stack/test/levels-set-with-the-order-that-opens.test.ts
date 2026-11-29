// The web app's ticket takes optional levels with an order. `Trade.tsx` sends the order, and when the desk answers
// "filled" it asks for the account again, has the wallet sign the request to close, and posts the levels. The desk
// answers "filled" when the fill is handed in to the chain, not when the chain has taken it. So levels that follow the
// answer closely may meet a fill that is not in a block yet, or one whose receipt the engine has not heard: the open
// API waits for the position's fills on their way before it judges the levels, and judges them for the position as it
// then stands.
//
// Five clients each buy 2,000 of the currency pair through the open API, 300 ms before a whole second, and post levels
// so long after the desk's answer: 0, 100, 400, 800 and 1,200 ms. The local chain takes a transaction into a block at
// the next whole second. Levels posted after the desk answered "filled" are taken, and still held three seconds later.

import { hashCloseRequest, hashOrder, type Order } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, indexBps: 0, stockSessionBps: 0, stockNightBps: 0 }
/** How long after the desk's answer each client posts its levels. */
const DELAYS = [0, 100, 400, 800, 1_200]
const SIZE = 2_000n

describe('levels set with the order that opens the position', () => {
  let world: World
  let api: DeskApi
  let stopLevels: (() => void) | undefined
  let nonce = 23_300n

  const now = (): number => world.chain.scheduler.now()
  const stepTo = async (untilMs: number): Promise<void> => {
    while (now() < untilMs) await world.chain.scheduler.advanceBy(Math.min(10, untilMs - now()))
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

  it('are taken once the desk has answered "filled", and kept', async () => {
    const clients: DeskClient[] = []
    for (const delay of DELAYS) clients.push(await world.client(`client: ${String(delay)}`))
    await world.goTo(world.at(0, 0.2))
    await api.symbols()
    const config = api.config()
    const kept: boolean[] = []
    const answers: string[] = []
    for (const [index, delay] of DELAYS.entries()) {
      const client = clients[index]
      if (!client) continue
      const from = `203.0.113.${String(20 + index)}`
      // 300 ms before a whole second.
      await stepTo((Math.floor(now() / 1_000) + 3) * 1_000 - 300)
      const quote = (await api.quotes({ symbolId: FX })).quotes[0]?.quote
      const order: Order = {
        trader: client.address,
        symbolId: BigInt(FX),
        isBuy: true,
        size: SIZE,
        worstPrice: ((quote?.ask ?? 0n) * 10_060n) / 10_000n,
        marginBps: 5_000n,
        reduceOnly: false,
        expiry: BigInt(Math.floor((now() + config.orderValidityMs) / 1_000) + 1),
        nonce: (nonce += 1n),
        originId: keccak256(toHex('levels with the order')),
      }
      const signature = await client.account.sign({
        hash: hashOrder(config.domains.settlement, order),
      })
      const sentAt = now()
      let answer: { status: string } | undefined
      const ordering = api
        .order(JSON.parse(toJson({ order, signature })) as unknown, from)
        .then((result) => (answer = result))
      while (answer === undefined && now() < sentAt + 3_000) await stepTo(now() + 10)
      await ordering
      const answeredAt = now()
      // As the web app does: the account again, then the wallet's signature, then the levels.
      await api.account(client.address, from)
      await stepTo(answeredAt + delay)
      const mark = world.stack.engine.markOf(FX).px ?? 0n
      const request = {
        trader: client.address,
        symbolId: BigInt(FX),
        close: true,
        nonce: (nonce += 1n),
        deadline: BigInt(Math.floor(now() / 1_000) + 86_000),
      }
      const body = {
        request: {
          trader: request.trader,
          symbolId: String(request.symbolId),
          close: true,
          nonce: String(request.nonce),
          deadline: String(request.deadline),
        },
        signature: await client.account.sign({
          hash: hashCloseRequest(world.stack.domains.settlement, request),
        }),
        takeProfit: String((mark * 10_300n) / 10_000n),
        stopLoss: String((mark * 9_700n) / 10_000n),
      }
      let taken = 'taken'
      const setting = api.setLevels(body, from).then(
        () => undefined,
        (error: unknown) => {
          taken = `refused: ${error instanceof Error ? error.message : String(error)}`
        },
      )
      await stepTo(now() + 3_000)
      await setting
      const held = world.stack.engine.levels.of(client.address, FX)
      kept.push(held?.request.nonce === request.nonce)
      answers.push(taken)
    }
    for (const [index, delay] of DELAYS.entries()) {
      expect(
        kept[index],
        `levels posted ${String(delay)} ms after the answer are not held (${String(answers[index])})`,
      ).toBe(true)
    }
  }, 600_000)
})
