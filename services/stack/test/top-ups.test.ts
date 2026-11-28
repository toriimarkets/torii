import { STARTING_VALUES, USD_UNITS } from '@desk/params'
import {
  hashCloseRequest,
  hashMarginAdd,
  hashOrder,
  InvalidRequestError,
  type Order,
} from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi, type DeskClient } from '../src/index.ts'
import { TurnedAwayError } from '../src/api/visitors.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }

/**
 * F-52 of the independent review, its fourth pass: margin top-ups of a millionth of a unit, signed by the
 * account, every two seconds from two network addresses, held the desk at its budget of node requests, and
 * nothing stopped them: they cost no position, no allowance counted them, a turn-away let them through, and the
 * relayer paid for each. Now a top-up the desk relays is at least the least size, an account has so many relayed
 * in the minutes the budget is held over, its share holds them, and a turn-away of the account stops them.
 */
describe('margin top-ups through the desk', () => {
  let world: World
  let api: DeskApi
  let nonce = 40_000n
  let ann: DeskClient
  /** Every request to the node that the desk made: its services, and the open API. Not the test's own. */
  const asked = (): number => {
    let sum = 0
    for (const [who, methods] of world.chain.rpcCounts) {
      if (who === 'test' || who === 'clients') continue
      for (const count of methods.values()) sum += count
    }
    return sum
  }

  async function orderOf(
    account: PrivateKeyAccount,
    isBuy: boolean,
    size: bigint,
  ): Promise<unknown> {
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
      reduceOnly: false,
      expiry: BigInt(
        Math.floor((world.chain.scheduler.now() + config.orderValidityMs) / 1_000) + 1,
      ),
      nonce: (nonce += 1n),
      originId: keccak256(toHex('a front end of the test')),
    }
    const signature = await account.sign({ hash: hashOrder(config.domains.settlement, order) })
    return JSON.parse(toJson({ order, signature })) as unknown
  }

  async function topUpOf(client: DeskClient, amount: bigint): Promise<unknown> {
    const request = {
      trader: client.address,
      symbolId: BigInt(FX),
      amount,
      nonce: (nonce += 1n),
      deadline: BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + 600),
    }
    const signature = await client.account.sign({
      hash: hashMarginAdd(world.stack.domains.settlement, request),
    })
    return JSON.parse(toJson({ request, signature })) as unknown
  }

  async function closeRequestOf(client: DeskClient): Promise<unknown> {
    const request = {
      trader: client.address,
      symbolId: BigInt(FX),
      close: true,
      nonce: (nonce += 1n),
      deadline: BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + 600),
    }
    const signature = await client.account.sign({
      hash: hashCloseRequest(world.stack.domains.settlement, request),
    })
    return JSON.parse(toJson({ request, signature })) as unknown
  }

  /** A client who has deposited and holds a position in the currency pair, opened from `from`. */
  async function holder(name: string, from: string): Promise<DeskClient> {
    const client = await world.client(name, 20_000n)
    const opened = await world.during(
      api.order(await orderOf(client.account, true, 20_000n), from),
      3_000,
    )
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    return client
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    api = apiOf(world.stack)
    await world.goTo(world.at(0, 0.05))
    await api.symbols()
    ann = await holder('trader: ann, who tops up', '192.0.2.40')
  }, 240_000)

  afterAll(async () => {
    await world.stop()
  })

  it('refuses a top-up smaller than the least, at no cost', async () => {
    const least = STARTING_VALUES.leastMarginTopUpUsd * USD_UNITS
    expect(api.config().leastMarginTopUp).toBe(least)
    const before = asked()
    await expect(api.addMargin(await topUpOf(ann, 1n), '192.0.2.40')).rejects.toThrow(
      new InvalidRequestError(
        'a margin top-up through the desk is at least 1.00 of the test collateral: add more, or send it to the settlement contract yourself',
      ),
    )
    expect(asked()).toBe(before)
  })

  it('relays so many top-ups of an account in ten minutes, and refuses the next before anything is asked', async () => {
    const most = STARTING_VALUES.marginTopUpsAnAccount
    expect(most).toBe(10)
    for (let one = 0; one < most; one += 1) {
      const added = await world.during(
        api.addMargin(await topUpOf(ann, USD_UNITS), `192.0.2.${41 + one}`),
        1_500,
      )
      expect(added.status).toBe('success')
    }
    const before = asked()
    await expect(api.addMargin(await topUpOf(ann, USD_UNITS), '192.0.2.60')).rejects.toThrow(
      /^This account has had the 10 margin top-ups that the desk relays for one account in 10 minutes\. The next can be relayed from .*; until then send one to the settlement contract itself, with gas of its own\.$/,
    )
    expect(asked()).toBe(before)
  })

  it('stops the top-ups of an account that is turned away, and takes its request to close', async () => {
    const bo = await holder('trader: bo, whom the operator turns away', '192.0.2.70')
    api.turnAway([bo.address])
    await expect(api.addMargin(await topUpOf(bo, USD_UNITS), '192.0.2.70')).rejects.toThrow(
      TurnedAwayError,
    )
    const closing = await world.during(
      api.requestClose(await closeRequestOf(bo), '192.0.2.70'),
      2_000,
    )
    expect(closing.status).toBe('success')
  })

  it('takes the top-up of an account behind an address that is turned away, if the account is not', async () => {
    const cy = await holder(
      'trader: cy, behind an address the operator turns away',
      '198.51.100.70',
    )
    api.turnAway(['198.51.100.70'])
    const added = await world.during(
      api.addMargin(await topUpOf(cy, USD_UNITS), '198.51.100.70'),
      1_500,
    )
    expect(added.status).toBe('success')
  })
})
