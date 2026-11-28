import { STARTING_VALUES } from '@desk/params'
import { hashOrder, type Order } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }

/**
 * F-52 of the independent review, its fifth pass: five or six accounts that each hold a position, nobody turned away,
 * selling one size step at a time as fast as their shares let them, refused 15 and 20 of another client's 30 sales.
 * Now past the alarm level what only reduces is shared equally among the accounts that reduce, an account is taken
 * while it is below its own share, and one that sends orders that only reduce past what is its own, five within a
 * minute, waits a minute for its next. The flood itself is the reviewer's test (`reduce-only-flood.test.ts` here).
 */
describe('orders that only reduce, sent past what is the account’s own', () => {
  let world: World
  let api: DeskApi
  let nonce = 80_000n

  async function saleOf(account: PrivateKeyAccount, size: bigint): Promise<unknown> {
    const config = api.config()
    const quote = (await api.quotes({ symbolId: FX })).quotes[0]?.quote
    const order: Order = {
      trader: account.address,
      symbolId: BigInt(FX),
      isBuy: false,
      size,
      worstPrice: ((quote?.bid ?? 0n) * 9_900n) / 10_000n,
      marginBps: 400n,
      reduceOnly: true,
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

  it('turns an account away from them for a minute after five sent past its own share, and takes its request to close', async () => {
    const eve = await world.client('trader: eve, who sells one step at a time', 20_000n)
    const config = api.config()
    const quote = (await api.quotes({ symbolId: FX })).quotes[0]?.quote
    const buy: Order = {
      trader: eve.address,
      symbolId: BigInt(FX),
      isBuy: true,
      size: 20_000n,
      worstPrice: ((quote?.ask ?? 0n) * 10_100n) / 10_000n,
      marginBps: 400n,
      reduceOnly: false,
      expiry: BigInt(
        Math.floor((world.chain.scheduler.now() + config.orderValidityMs) / 1_000) + 1,
      ),
      nonce: (nonce += 1n),
      originId: keccak256(toHex('a front end of the test')),
    }
    const signature = await eve.account.sign({ hash: hashOrder(config.domains.settlement, buy) })
    const opened = await world.during(
      api.order(JSON.parse(toJson({ order: buy, signature })) as unknown, '192.0.2.90'),
      3_000,
    )
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    // Ten minutes later, so that the opening is no longer in what her share counts.
    await world.chain.scheduler.advanceBy(11 * 60_000)
    const told: string[] = []
    for (let one = 0; one < 20 && told.length < 6; one += 1) {
      const out = await world.during(
        api.order(await saleOf(eve.account, 100n), '192.0.2.90'),
        2_000,
      )
      if (out.status === 'filled') continue
      told.push(out.detail)
    }
    // The first refusals are for her own share; the sixth tells her to wait.
    expect(
      told
        .slice(0, 5)
        .every((one) => one.startsWith("The trader's address has had the desk ask its node")),
    ).toBe(true)
    expect(told[5]).toMatch(
      new RegExp(
        `^This account sent ${String(STARTING_VALUES.refusalsAMinute)} orders that only reduce within a minute past what is its own, and its orders that only reduce are taken again in \\d+ s\\. Meanwhile the desk takes its request to close a position\\.`,
      ),
    )
  })
})
