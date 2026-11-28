import { localAccount } from '@desk/localchain'
import { STARTING_VALUES } from '@desk/params'
import {
  hashCloseRequest,
  hashOrder,
  hashWithdraw,
  InvalidRequestError,
  type Order,
} from '@desk/sdk'
import { DEFAULT_VOLATILITY, LPS } from '@desk/sim'
import { keccak256, toHex, zeroHash, type Hex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi, type DeskClient } from '../src/index.ts'
import { TurnedAwayError } from '../src/api/visitors.ts'
import { startWorld, type World } from './world.ts'

/**
 * An order and its signature are public once its fill is in a block: they are in the
 * settlement's calldata. The open API takes an order from anybody. Here a client's order is
 * filled whole, and the same order with the same signature is sent a second time while it is
 * still valid. Whoever sends it needs no key and no collateral.
 *
 * The contract fills an order up to its size and no further, so a second fill would be
 * refused there, after the hedge, at the desk's cost. The second sending is therefore refused
 * before anything is hedged: by the engine, which works an order once, and by the risk
 * kernel, which counts what the chain has filled of an order and what it has signed for it.
 */
const STOCK = 3

describe('an order that is sent again', () => {
  let world: World
  let alice: DeskClient

  beforeAll(async () => {
    world = await startWorld()
    // Collateral for many such orders: a lack of it is not what should stop the second sending.
    alice = await world.client('alice', 60_000n)
    await world.chain.scheduler.advanceTo(world.stack.clock.epochMs + 90_400)
  })

  afterAll(async () => {
    await world.stop()
  })

  const providersCashPx = (): bigint =>
    LPS.reduce((sum, lp) => sum + world.stack.simulator.venue.accountOf(lp.id).cashPx, 0n)

  const signedOrder = async (nonce: bigint): Promise<{ order: Order; signature: Hex }> => {
    const { engine, domains, scheduler } = world.stack
    const indicated = engine.indicate(STOCK, true, 600n) ?? 0n
    const order: Order = {
      trader: alice.address,
      symbolId: BigInt(STOCK),
      isBuy: true,
      size: 600n,
      worstPrice: (indicated * 10_060n) / 10_000n,
      marginBps: 3_000n,
      reduceOnly: false,
      expiry: BigInt(Math.floor(scheduler.now() / 1_000) + 5),
      nonce,
      originId: zeroHash,
    }
    const signature = await alice.account.sign({ hash: hashOrder(domains.settlement, order) })
    return { order, signature }
  }

  it('is refused before a hedge, at no cost to the desk', async () => {
    let lostInAll = 0n
    for (let round = 0; round < 3; round += 1) {
      const { order, signature } = await signedOrder(BigInt(300 + round))
      const start = world.chain.scheduler.now()
      const first = await world.during(world.stack.engine.submitOrder(order, signature), 2_000)
      expect(first.status).toBe('filled')
      const sizeAfterFirst = (await alice.position(STOCK)).size
      const cashBefore = providersCashPx()
      const hedgedBefore = world.hedged(STOCK)

      // Anybody, two seconds after the first: the order is valid for five.
      expect(world.chain.scheduler.now() - start).toBeLessThan(5_000)
      const second = await world.during(world.stack.engine.submitOrder(order, signature), 4_000)
      await world.chain.scheduler.advanceTo(world.chain.scheduler.now() + 35_000)

      lostInAll += cashBefore - providersCashPx()
      expect(second).toMatchObject({ status: 'rejected', reason: 'ORDER_USED' })
      expect((await alice.position(STOCK)).size).toBe(sizeAfterFirst)
      expect(world.hedged(STOCK)).toBe(hedgedBefore)
      // The client closes what the first sending bought, so that each round starts alike.
      const closed = await world.during(
        alice.order({
          symbolId: STOCK,
          isBuy: false,
          size: 600n,
          reduceOnly: true,
          slippageBps: 60n,
        }),
        2_500,
      )
      expect(closed.status).toBe('filled')
    }
    expect(lostInAll).toBe(0n)
  })

  it('is refused by the risk kernel too, which an engine that starts again cannot make forget', async () => {
    const { engine, kernel } = world.stack
    const { order, signature } = await signedOrder(400n)
    const first = await world.during(engine.submitOrder(order, signature), 2_000)
    if (first.status !== 'filled') throw new Error(`the order is filled: ${first.detail}`)
    const fill = first.fills[0]
    if (!fill) throw new Error('a filled order has a fill')
    // Asked as an engine would ask that had forgotten the order: at once, when the fill may still be on
    // its way, and again when the chain has it for certain.
    const ask = () =>
      world.during(
        kernel.preTrade({
          order,
          clientSig: signature,
          size: 600n,
          price: fill.price,
          fxRate: fill.fxRate,
        }),
        300,
      )
    expect(await ask()).toMatchObject({ ok: false, reason: 'ORDER_USED' })
    await world.chain.scheduler.advanceTo(world.chain.scheduler.now() + 1_000)
    expect(
      await world.stack.reader.orderFilled(hashOrder(world.stack.domains.settlement, order)),
    ).toBe(600n)
    expect(await ask()).toMatchObject({ ok: false, reason: 'ORDER_USED' })
  })
})

/**
 * Through the open API the same holds of who pays for a second sending. Five refusals in a minute turn
 * an address away for a minute. Counted against the trader, five sendings of a client's filled order by
 * somebody else would turn the client away instead, an order of the client's that only reduces among the
 * rest, after every fill the client makes. So a refusal of an order that was used already, and what it is
 * reckoned to have cost the node, are held against the network address it came from, and nothing else.
 */
describe('an order that somebody else sends again through the open API', () => {
  let world: World
  let api: DeskApi
  let alice: DeskClient
  let nonce = 50_000n
  const FX = 1

  const asJson = (value: unknown): unknown => JSON.parse(toJson(value))
  /** An order of the pair, with room of 1% for the price, as a front end sends it. */
  async function orderOf(
    account: PrivateKeyAccount,
    isBuy: boolean,
    reduceOnly = false,
  ): Promise<unknown> {
    const config = api.config()
    const quote = (await api.quotes({ symbolId: FX })).quotes[0]?.quote
    const quoted = (isBuy ? quote?.ask : quote?.bid) ?? 0n
    const order: Order = {
      trader: account.address,
      symbolId: BigInt(FX),
      isBuy,
      size: 1_000n,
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
    return asJson({ order, signature })
  }
  /** What the work of a trader's address is counted at against its share of the node's budget. */
  const shareOf = (trader: string): number | undefined =>
    api
      .visitors()
      .heaviest.find((one) => one.whose === 'trader' && one.address === trader.toLowerCase())
      ?.requests

  beforeAll(async () => {
    // A market that stands still: no refusal here is a price that moved by itself.
    world = await startWorld({
      volatility: { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 },
    })
    alice = await world.client('trader: alice, whose filled order somebody sends again')
    api = apiOf(world.stack)
    await world.goTo(world.at(0, 0.1))
    await api.symbols()
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('is held against the address it came from and not against the trader, who closes at once', async () => {
    const aliceFrom = '192.0.2.10'
    const strangerFrom = '203.0.113.99'
    const body = await orderOf(alice.account, true)
    const opened = await world.during(api.order(body, aliceFrom), 3_000)
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    const counted = shareOf(alice.address)
    expect(counted).toBeGreaterThan(0)
    // The very same body, from another network address, five times while the order is still valid.
    for (let one = 0; one < STARTING_VALUES.refusalsAMinute; one += 1) {
      expect(await world.during(api.order(body, strangerFrom), 300)).toMatchObject({
        status: 'rejected',
        reason: 'ORDER_USED',
      })
    }
    // The address it came from is turned away for a minute, as any that is refused five times.
    expect(await api.order(body, strangerFrom)).toMatchObject({
      status: 'rejected',
      reason: 'RATE_LIMIT',
      detail: expect.stringMatching(
        /^The address this came from was refused 5 times within a minute and is taken again in \d+ s\. The last refusal: This order was worked already\./,
      ) as string,
    })
    // What the five are reckoned to have cost is not the trader's: her share stands where her own fill left it.
    expect(shareOf(alice.address)).toBe(counted)
    // Alice is not turned away. She closes by order at once, and opens again.
    const out = await world.during(
      api.order(await orderOf(alice.account, false, true), aliceFrom),
      3_000,
    )
    expect(out.status, out.status === 'rejected' ? out.detail : '').toBe('filled')
    const again = await world.during(
      api.order(await orderOf(alice.account, true), aliceFrom),
      3_000,
    )
    expect(again.status, again.status === 'rejected' ? again.detail : '').toBe('filled')
  })

  it('is held against the address it came from when the fill it was took the position away, and the client opens again', async () => {
    await world.chain.scheduler.advanceBy(STARTING_VALUES.refusalCooldownMs + 1_000)
    const aliceFrom = '192.0.2.10'
    const strangerFrom = '203.0.113.98'
    // She closes what she holds. Her closing order and its signature are in the settlement's calldata a block later.
    const closing = await orderOf(alice.account, false, true)
    const closed = await world.during(api.order(closing, aliceFrom), 3_000)
    expect(closed.status, closed.status === 'rejected' ? closed.detail : '').toBe('filled')
    expect((await world.stack.reader.position(alice.address, BigInt(FX))).size).toBe(0n)
    // Sent again, it is a replay, and not a reduce-only order with nothing to reduce: that was held against her.
    for (let one = 0; one < STARTING_VALUES.refusalsAMinute; one += 1) {
      expect(await world.during(api.order(closing, strangerFrom), 300)).toMatchObject({
        status: 'rejected',
        reason: 'ORDER_USED',
      })
    }
    const next = await world.during(api.order(await orderOf(alice.account, true), aliceFrom), 3_000)
    expect(next.status, next.status === 'rejected' ? next.detail : '').toBe('filled')
  })
})

/**
 * A network address is turned away for a minute after five refusals, and an order sent again counts against the
 * address it came from: everybody behind a network address that one of them shares with a sender of replays is
 * turned away with it. What gets a client out is taken from such an address all the same: a withdrawal, the payment
 * of one, a request to close and the taking back of one. Their own limits hold them instead, and what they refuse
 * costs the node nothing.
 */
describe('what gets a client out, from a network address that is turned away for a minute', () => {
  let world: World
  let api: DeskApi
  let alice: DeskClient
  let bob: DeskClient
  let nonce = 70_000n
  const FX = 1
  const shared = '192.0.2.77'

  const asJson = (value: unknown): unknown => JSON.parse(toJson(value))
  /** Every request to the node that the desk made: its services, and the open API. Not the test's own. */
  const asked = (): number => {
    let sum = 0
    for (const [who, methods] of world.chain.rpcCounts) {
      if (who === 'test' || who === 'clients') continue
      for (const count of methods.values()) sum += count
    }
    return sum
  }
  async function orderOf(account: PrivateKeyAccount, isBuy: boolean): Promise<unknown> {
    const config = api.config()
    const quote = (await api.quotes({ symbolId: FX })).quotes[0]?.quote
    const quoted = (isBuy ? quote?.ask : quote?.bid) ?? 0n
    const order: Order = {
      trader: account.address,
      symbolId: BigInt(FX),
      isBuy,
      size: 1_000n,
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
    return asJson({ order, signature })
  }
  /** A stranger behind the shared address sends a filled order of alice's again, five times: the address is turned away. */
  async function coolTheSharedAddress(): Promise<void> {
    const body = await orderOf(alice.account, true)
    const opened = await world.during(api.order(body, '192.0.2.10'), 3_000)
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    for (let one = 0; one < STARTING_VALUES.refusalsAMinute; one += 1) {
      await world.during(api.order(body, shared), 300)
    }
    const bobs = await world.during(api.order(await orderOf(bob.account, true), shared), 3_000)
    expect(bobs).toMatchObject({
      status: 'rejected',
      reason: 'RATE_LIMIT',
      detail: expect.stringMatching(/^The address this came from was refused 5 times/) as string,
    })
  }
  const deadline = (): bigint => BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + 600)
  async function withdrawalOf(amount: bigint, until = deadline()): Promise<unknown> {
    const request = { trader: bob.address, amount, nonce: (nonce += 1n), deadline: until }
    const signature = await bob.account.sign({
      hash: hashWithdraw(world.stack.domains.vault, request),
    })
    return asJson({ request, signature })
  }
  async function closeRequestOf(symbolId: number, close: boolean): Promise<unknown> {
    const request = {
      trader: bob.address,
      symbolId: BigInt(symbolId),
      close,
      nonce: (nonce += 1n),
      deadline: deadline(),
    }
    const signature = await bob.account.sign({
      hash: hashCloseRequest(world.stack.domains.settlement, request),
    })
    return asJson({ request, signature })
  }

  beforeAll(async () => {
    world = await startWorld({
      volatility: { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 },
    })
    alice = await world.client('trader: alice, whose filled orders somebody sends again', 20_000n)
    bob = await world.client('trader: bob, behind the shared address')
    api = apiOf(world.stack)
    await world.goTo(world.at(0, 0.1))
    await api.symbols()
    const opened = await world.during(api.order(await orderOf(bob.account, true), shared), 3_000)
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it("takes a client's signed way out from an address in its minute, and holds the rest of what comes from it, at no cost", async () => {
    await coolTheSharedAddress()
    // Bob holds a position: his withdrawal and his request to close are his own way out, signed by him, and what others
    // behind the shared address sent does not hold them. The minute of his own account would.
    const withdrawal = await world.during(
      api.requestWithdraw(await withdrawalOf(1_000_000n), shared),
      3_000,
    )
    expect(withdrawal.status).toBe('success')
    const asks = await world.during(api.requestClose(await closeRequestOf(FX, true), shared), 3_000)
    expect(asks.status).toBe('success')
    // What is no way out waits for the minute, at no cost: taking his request back, which keeps the position, an order
    // of his that opens, and whatever anybody else sends from the address, as a newcomer's grant of the faucet.
    const before = asked()
    await expect(api.requestClose(await closeRequestOf(FX, false), shared)).rejects.toThrow(
      /^The address this came from was refused 5 times within a minute/,
    )
    expect(await api.order(await orderOf(bob.account, true), shared)).toMatchObject({
      reason: 'RATE_LIMIT',
    })
    await expect(
      api.faucet({ address: localAccount('a newcomer behind the shared address').address }, shared),
    ).rejects.toThrow(TurnedAwayError)
    expect(asked()).toBe(before)
    // From another network address he takes his request back at once.
    const back = await world.during(
      api.requestClose(await closeRequestOf(FX, false), '192.0.2.78'),
      3_000,
    )
    expect(back.status).toBe('success')
    // After the minute the payment of his withdrawal, which nobody signs, is taken from the shared address too.
    await world.chain.scheduler.advanceBy(61_000)
    const paid = await world.during(api.executeWithdraw({ trader: bob.address }, shared), 3_000)
    expect(paid.status).toBe('success')
  })

  it('refuses at no cost what the contracts would refuse: a request sent again, one that has expired, a close where nothing is held, a taking back where nothing stands, a payment before it is ready', async () => {
    // Ten minutes on, the shared address has its four of what gets anybody out again: those are looked at first.
    await world.chain.scheduler.advanceBy(10 * 60_000)
    const sent = await withdrawalOf(2_000_000n)
    expect((await world.during(api.requestWithdraw(sent, shared), 3_000)).status).toBe('success')
    const nothingHeld = 2
    // Read once, so that what follows is judged by what is kept.
    await api.account(bob.address)
    const before = asked()
    const refusals: string[] = []
    for (const work of [
      () => api.requestWithdraw(sent, shared),
      async () =>
        api.requestWithdraw(
          await withdrawalOf(1n, BigInt(Math.floor(world.chain.scheduler.now() / 1_000) - 1)),
          shared,
        ),
      async () => api.requestClose(await closeRequestOf(nothingHeld, true), shared),
      async () => api.requestClose(await closeRequestOf(FX, false), shared),
      () => api.executeWithdraw({ trader: bob.address }, shared),
    ]) {
      // No time passes: what the desk does by itself meanwhile is not in the count.
      await work().then(
        () => refusals.push('taken'),
        (error: unknown) =>
          refusals.push(error instanceof InvalidRequestError ? error.message : String(error)),
      )
    }
    expect(refusals).toEqual([
      'this request was taken already: a request is taken once, sign a new one',
      'the request has expired: sign a new one',
      'there is no position in this symbol, as the desk last read the account',
      'no request to close stands for this position, as the desk last read the account',
      expect.stringMatching(/^the withdrawal of this account can be paid from /) as string,
    ])
    expect(asked()).toBe(before)
  })
})
