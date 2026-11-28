import { hashOrder, type Order } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
/** A market that stands still: no refusal of this test is a price that moved by itself. */
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }

/**
 * A client who sells right after buying.
 *
 * The open API refuses at no cost a reduce-only order of an account that holds nothing, by what it keeps of the account.
 * A fill marks what it keeps as changed, and the next order reads the account again: but where no read is to be had,
 * for want of room at the node or among the minute's reads, it is shown as it was. On Base Sepolia a labelled bot sold
 * seconds after its purchase while the node had no room, and was told that it held nothing to reduce: 400, held against
 * it and the address it came from. A reduce-only order is now judged here only by a read that nothing has changed since.
 */
describe('an order that reduces right after a fill of its account', () => {
  let world: World
  let nonce = 7_000n

  /** An order as a front end sends it: signed by the wallet, as JSON. */
  async function orderOf(
    api: DeskApi,
    account: PrivateKeyAccount,
    params: { isBuy: boolean; reduceOnly: boolean },
  ): Promise<unknown> {
    const config = api.config()
    const quote = (await api.quotes({ symbolId: FX })).quotes[0]?.quote
    const shown = (params.isBuy ? quote?.ask : quote?.bid) ?? 0n
    const order: Order = {
      trader: account.address,
      symbolId: BigInt(FX),
      isBuy: params.isBuy,
      size: 1_000n,
      worstPrice: (shown * (params.isBuy ? 10_100n : 9_900n)) / 10_000n,
      marginBps: 400n,
      reduceOnly: params.reduceOnly,
      expiry: BigInt(
        Math.floor((world.chain.scheduler.now() + config.orderValidityMs) / 1_000) + 1,
      ),
      nonce: (nonce += 1n),
      originId: keccak256(toHex('a front end of the test')),
    }
    const signature = await account.sign({ hash: hashOrder(config.domains.settlement, order) })
    return JSON.parse(toJson({ order, signature }))
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    await world.goTo(world.at(0, 0.1))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('is not refused from a read of before the fill while the account cannot be read again yet', async () => {
    const labels = { bots: new Set<string>(), team: new Set<string>() }
    // A desk that reads one account a minute, and keeps none of the minute for what it marked changed itself: the read
    // of the purchase is that minute's one.
    const once = apiOf(world.stack, labels, { readsAMinute: 1, keptForChanged: 0 })
    const jana = await world.client('trader: jana, who sells right after buying')
    // Whatever was read of her account when it was funded is older than a read is kept for by now.
    await world.chain.scheduler.advanceBy(301_000)
    await once.symbols()
    const bought = await world.during(
      once.order(await orderOf(once, jana.account, { isBuy: true, reduceOnly: false })),
      3_000,
    )
    expect(bought.status, bought.status === 'rejected' ? bought.detail : '').toBe('filled')
    // The fill marked her account as changed, and the minute has no read left: what is kept is of before the fill.
    const sold = await world.during(
      once.order(await orderOf(once, jana.account, { isBuy: false, reduceOnly: true })),
      3_000,
    )
    expect(sold.status, sold.status === 'rejected' ? sold.detail : '').toBe('filled')
    expect(await world.booksBalance()).toBe(true)
  }, 120_000)
})
