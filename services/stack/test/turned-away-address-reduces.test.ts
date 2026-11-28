// What the fix of F-43 (584e8fe) left, at 003825b. On Claude Fable 5.2.
// Copy to services/stack/test/ of a tree at that commit and run
//   node_modules/.bin/vitest run --silent=false test/turned-away-address-reduces.test.ts
// The second case FAILS while the defect is there; the first is the control.
//
// The operator turns a network address away for a day. `docs/API.md` says of it: "what only reduces or
// protects a position is still taken, and so are a withdrawal, its payment and the taking back of a
// request to close." But the desk reads no account for a caller it turned away: what it keeps is shown as
// it is. A client behind that address whose position the desk has not read since its fill is judged on
// the read from before: her order that only reduces "needs a position to reduce", and her request to
// close finds "no position in this symbol".

import { hashCloseRequest, hashOrder, type Order } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }

describe('a client behind a network address', () => {
  let world: World
  let api: DeskApi
  let nonce = 81_000n

  async function orderOf(
    account: PrivateKeyAccount,
    isBuy: boolean,
    size: bigint,
    reduceOnly: boolean,
  ) {
    const config = api.config()
    const quote = (await api.quotes({ symbolId: FX })).quotes[0]?.quote
    const quoted = (isBuy ? quote?.ask : quote?.bid) ?? 0n
    const order: Order = {
      trader: account.address,
      symbolId: BigInt(FX),
      isBuy,
      size,
      worstPrice: (quoted * (isBuy ? 10_100n : 9_900n)) / 10_000n,
      marginBps: 400n,
      reduceOnly,
      expiry: BigInt(
        Math.floor((world.chain.scheduler.now() + config.orderValidityMs) / 1_000) + 1,
      ),
      nonce: (nonce += 1n),
      originId: keccak256(toHex('a front end of the test')),
    }
    const signature = await account.sign({ hash: hashOrder(config.domains.settlement, order) })
    return JSON.parse(toJson({ order, signature })) as unknown
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    api = apiOf(world.stack)
    await world.goTo(world.at(0, 0.05))
    await api.symbols()
  }, 240_000)

  afterAll(async () => {
    await world.stop()
  })

  /** A client opens from `address`, the operator may turn the address away, and she tries to get out from it. */
  async function getsOut(name: string, address: string, turnedAway: boolean): Promise<string[]> {
    const client = await world.client(name, 20_000n)
    const opened = await world.during(
      api.order(await orderOf(client.account, true, 20_000n, false), address),
      3_000,
    )
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    if (turnedAway) api.turnAway([address])
    // A minute later: nothing of the opening is still being worked.
    await world.chain.scheduler.advanceBy(60_000)
    const told: string[] = []
    try {
      const out = await world.during(
        api.order(await orderOf(client.account, false, 1_000n, true), address),
        3_000,
      )
      told.push(
        `her order that only reduces: ${out.status === 'rejected' ? out.detail : out.status}`,
      )
    } catch (error) {
      told.push(`her order that only reduces: ${(error as Error).message}`)
    }
    const { domains, scheduler } = world.stack
    const deadline = BigInt(Math.floor(scheduler.now() / 1_000) + 600)
    const ask = {
      trader: client.address,
      symbolId: BigInt(FX),
      close: true,
      nonce: 991_000n + nonce,
      deadline,
    }
    const askSig = await client.account.sign({ hash: hashCloseRequest(domains.settlement, ask) })
    try {
      await world.during(
        api.requestClose(
          JSON.parse(toJson({ request: ask, signature: askSig })) as unknown,
          address,
        ),
        3_000,
      )
      told.push('her request to close: taken')
    } catch (error) {
      told.push(`her request to close: ${(error as Error).message}`)
    }
    const position = await client.position(FX)
    told.push(`her position onchain: ${String(position.size)}`)
    return told
  }

  it('gets out by order and by request (the control: nobody is turned away)', async () => {
    const told = await getsOut('trader: bob', '203.0.113.21', false)
    console.log('not turned away |', told.join(' | '))
    expect(told[0]).toBe('her order that only reduces: filled')
    expect(told[1]).toBe('her request to close: taken')
  })

  it('gets out by order and by request when the operator has turned the address away', async () => {
    const told = await getsOut('trader: carol', '203.0.113.22', true)
    console.log('turned away |', told.join(' | '))
    expect(told[0]).toBe('her order that only reduces: filled')
    expect(told[1]).toBe('her request to close: taken')
  })
})
