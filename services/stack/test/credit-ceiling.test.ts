import { tickSize, yen } from '@desk/params'
import type { RelayApi } from '@desk/relayer'
import { hashCloseRequest, hashWithdraw, TxSender } from '@desk/sdk'
import type { Volatility } from '@desk/sim'
import { zeroHash } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, deskStatus, type DeskApi, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const TOYOTA = 3
const SYMBOL = BigInt(TOYOTA)
const USD = 1_000_000n
/** A market in which no price moves by itself, so that what a test sees is what the test did. */
const STILL: Volatility = {
  stockSessionBps: 0,
  stockNightBps: 0,
  indexBps: 0,
  fxBps: 0,
  stockMarketShare: 0.5,
}

/**
 * The ceiling on what desk capital may become clients' profit in an hour.
 *
 * Profit is paid out of desk capital, and the desk signer's and the risk signer's keys together
 * can pay profit to accounts of their own. So the vault pays no more than a ceiling in any hour,
 * which only the timelock sets: 100,000 on a deployment, 150 here. A fill that would pass it does
 * not settle.
 *
 * The services know of it in three places. The operator is told when an hour has paid half of it.
 * An order that the ceiling has no room for is refused before its hedge, by its lock. And the
 * engine closes no hedge for a reduction of its own that the contract would then refuse: the
 * kernel would order the same again every five seconds, at a round trip each.
 */
describe('the ceiling on profit in an hour', () => {
  let world: World
  let api: DeskApi
  let bob: DeskClient
  let carol: DeskClient
  let dave: DeskClient
  let nonce = 1n

  const said = (event: string) => world.lines.filter((line) => line.event === event)
  const alarms = async () =>
    (await deskStatus(world.stack)).alarms.filter((alarm) => alarm.includes('of profit'))
  const sell = (client: DeskClient, size: bigint) =>
    world.during(
      client.order({ symbolId: TOYOTA, isBuy: false, size, slippageBps: 60n, reduceOnly: true }),
      5_000,
    )
  /** Asks the desk to close through the open API, as the web app does. */
  const ask = async (client: DeskClient) => {
    const request = {
      trader: client.address,
      symbolId: SYMBOL,
      close: true,
      nonce: (nonce += 1n),
      deadline: BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + 600),
    }
    const signature = await client.account.sign({
      hash: hashCloseRequest(world.stack.domains.settlement, request),
    })
    const body = {
      request: {
        trader: request.trader,
        symbolId: String(request.symbolId),
        close: true,
        nonce: String(request.nonce),
        deadline: String(request.deadline),
      },
      signature,
    }
    return world.during(api.requestClose(body), 2_500)
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL, creditCeiling: 150n * USD })
    api = apiOf(world.stack)
    bob = await world.client('trader: bob')
    carol = await world.client('trader: carol')
    dave = await world.client('trader: dave')
    // On day 1 the stock rises by 70 yen in a minute, about 2%, and stays there: 200 shares bought before
    // the rise are then worth about 88 more than they cost.
    const { market } = world.stack.simulator
    const base = market.dayOf(TOYOTA, 0).closePx
    const higher = base + yen(70)
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: TOYOTA,
      day: 1,
      waypoints: [
        { at: 0, px: market.dayOf(TOYOTA, 0).nextOpenPx },
        { at: 0.1, px: base },
        { at: 0.11, px: base },
        { at: 0.145, px: higher - (higher % tickSize(higher, 'narrow')) },
      ],
      quiet: true,
    })
    await world.goTo(world.at(1, 0.1))
    for (const client of [carol, dave]) {
      const result = await world.during(
        client.order({ symbolId: TOYOTA, isBuy: true, size: 200n, slippageBps: 60n }),
        4_000,
      )
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    await world.goTo(world.at(1, 0.15))
  }, 180_000)

  afterAll(async () => {
    await world.stop()
  })

  it('says nothing while an hour has paid little', async () => {
    expect(await world.stack.reader.creditCeiling()).toBe(150n * USD)
    expect(await world.stack.reader.creditedLastHour()).toBe(0n)
    expect(await alarms()).toEqual([])
  })

  it('tells the operator when an hour has paid half of it', async () => {
    const closed = await sell(carol, 200n)
    expect(closed.status, closed.status === 'rejected' ? closed.detail : '').toBe('filled')
    await world.chain.scheduler.advanceBy(2_000)
    const paid = await world.stack.reader.creditedLastHour()
    expect(paid).toBeGreaterThanOrEqual(75n * USD)
    expect(paid).toBeLessThan(100n * USD)
    // The risk page shows both figures.
    expect((await api.risk()).profit).toEqual({ ceiling: 150n * USD, lastHour: paid })
    expect(await alarms()).toEqual([
      `Clients were paid ${paid / USD} of profit out of desk capital in the last hour, of the 150 an hour may pay. Past that no fill that pays a profit settles until the hour has room again. If no move of the market explains it, pause the desk.`,
    ])
  })

  it('refuses an order that would pass it before anything is hedged, with a reason that says to wait', async () => {
    const hedged = world.hedged(TOYOTA)
    const refused = await sell(dave, 200n)
    expect(refused).toMatchObject({ status: 'rejected', reason: 'RATE_LIMIT' })
    expect(refused.status === 'rejected' && refused.detail).toContain('CreditCeilingReached')
    // The lock decided it: no provider was asked, and nothing of Dave's is held.
    expect(world.hedged(TOYOTA)).toBe(hedged)
    expect((await world.stack.reader.lockOf(dave.address, SYMBOL)).lockHash).toBe(zeroHash)
    expect((await dave.position(TOYOTA)).size).toBe(200n)
  })

  it('closes no hedge for a close of its own that the ceiling has no room for', async () => {
    const hedged = world.hedged(TOYOTA)
    const asked = await ask(dave)
    expect(asked.status).toBe('success')
    // The kernel orders the close at every look for as long as the request stands.
    await world.chain.scheduler.advanceBy(60_000)
    const held = said("a reduction would pay more profit than the hour's ceiling has room for")
    expect(held.length).toBeGreaterThan(1)
    expect(held.at(-1)?.fields).toMatchObject({ account: dave.address, why: 'request' })
    // Nothing was sold at a provider, nothing went through the error book, and Dave's position stands.
    expect(world.hedged(TOYOTA)).toBe(hedged)
    expect(world.stack.engine.books.of(TOYOTA).own.error).toBe(0n)
    expect(said('a hedge went to the error book')).toEqual([])
    expect((await dave.position(TOYOTA)).size).toBe(200n)
    expect(await world.booksBalance()).toBe(true)
  })

  it('holds nothing back that pays no profit', async () => {
    // Bob buys after the rise: closing his position pays him nothing, and counts nothing.
    const paid = await world.stack.reader.creditedLastHour()
    const opened = await world.during(
      bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 60n }),
      4_000,
    )
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    await world.chain.scheduler.advanceBy(2_000)
    const asked = await ask(bob)
    expect(asked.status).toBe('success')
    await world.chain.scheduler.advanceBy(45_000)
    expect((await bob.position(TOYOTA)).size).toBe(0n)
    expect(await world.stack.reader.creditedLastHour()).toBe(paid)
    expect(await world.booksBalance()).toBe(true)
  })

  it('shows profit that a withdrawal was refused as held, with the moment it leaves without the desk', async () => {
    const { stack, chain } = world
    // Carol deposited the faucet's grant and made a profit. She asks for all of it.
    const free = await carol.free()
    const own = await stack.reader.netDeposits(carol.address)
    const profit = free - own
    expect(profit).toBeGreaterThan(75n * USD)
    expect(await api.account(carol.address)).toMatchObject({ ownDeposits: own, heldProfit: null })
    const request = {
      trader: carol.address,
      amount: free,
      nonce: (nonce += 1n),
      deadline: BigInt(Math.floor(chain.scheduler.now() / 1_000) + 600),
    }
    const signature = await carol.account.sign({ hash: hashWithdraw(stack.domains.vault, request) })
    const asked = await world.during(
      api.requestWithdraw({
        request: {
          trader: request.trader,
          amount: String(request.amount),
          nonce: String(request.nonce),
          deadline: String(request.deadline),
        },
        signature,
      }),
      2_500,
    )
    expect(asked.status).toBe('success')
    await chain.scheduler.advanceBy(61_000)

    // The desk is paused before she takes it out. A pause holds profit, and nobody's own money.
    const guardian = new TxSender({
      public: chain.public,
      account: chain.operators.guardian,
      chain: chain.chain,
      scheduler: chain.scheduler,
      logger: stack.logger,
    })
    const paused = await world.during(guardian.sendAndWait(stack.calls.pause()), 2_500)
    expect(paused.status).toBe('success')
    const taken = await world.during(api.executeWithdraw({ trader: carol.address }), 2_500)
    expect(taken.status).toBe('success')

    // What she deposited is in her wallet. The profit is still in the vault, held from this moment.
    expect(await stack.reader.balanceOf(carol.address)).toBe(own)
    expect(await carol.free()).toBe(profit)
    const held = await stack.reader.heldProfit(carol.address)
    expect(held.amount).toBe(profit)
    const account = await api.account(carol.address)
    expect(account).toMatchObject({ free: profit, ownDeposits: 0n })
    const freeFromMs = (Number(held.since) + 2 * stack.clock.daySeconds) * 1_000
    expect(account.heldProfit).toEqual({
      amount: profit,
      sinceMs: Number(held.since) * 1_000,
      withoutTheDeskFromMs: freeFromMs,
      parts: [
        { amount: profit, sinceMs: Number(held.since) * 1_000, withoutTheDeskFromMs: freeFromMs },
      ],
    })
    // The risk page says what may leave in an hour, and that nothing has: a pause is not the allowance.
    expect((await api.risk()).profitLeaving).toMatchObject({ lastHour: 0n })
  })
})

/**
 * F-45 of the second review, from the reviewer's test of it. The engine looked at the hour's ceiling
 * before it closed the hedge of a close on request and held nothing of it: an account that took a profit
 * between that look and the fill made the fill fail after the hedge, the desk paid a round trip, and the
 * position stayed. Now the close is locked onchain before its hedge, and the lock holds the profit its
 * fill can pay: the profit in between is what meets the full hour, before anything is hedged for it.
 */
describe('the ceiling on profit between the hedge of a close on request and its fill', () => {
  let world: World
  let carol: DeskClient
  let dave: DeskClient
  let beforeClose: (() => Promise<void>) | undefined
  const labels: string[] = []
  const said = (event: string) => world.lines.filter((line) => line.event === event)

  beforeAll(async () => {
    world = await startWorld({
      volatility: STILL,
      creditCeiling: 150n * USD,
      engineRelay: (inner): RelayApi => ({
        ...inner,
        submit: async (request) => {
          labels.push(request.label)
          const act = request.label === 'closeOnRequest' ? beforeClose : undefined
          if (act) beforeClose = undefined
          await act?.()
          return inner.submit(request)
        },
      }),
    })
    carol = await world.client('trader: carol')
    dave = await world.client('trader: dave')
    const { market } = world.stack.simulator
    const base = market.dayOf(TOYOTA, 0).closePx
    const higher = base + yen(70)
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: TOYOTA,
      day: 1,
      waypoints: [
        { at: 0, px: market.dayOf(TOYOTA, 0).nextOpenPx },
        { at: 0.1, px: base },
        { at: 0.11, px: base },
        { at: 0.145, px: higher - (higher % tickSize(higher, 'narrow')) },
      ],
      quiet: true,
    })
    await world.goTo(world.at(1, 0.1))
    for (const client of [carol, dave]) {
      const result = await world.during(
        client.order({ symbolId: TOYOTA, isBuy: true, size: 200n, slippageBps: 60n }),
        4_000,
      )
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    await world.goTo(world.at(1, 0.15))
  }, 180_000)

  afterAll(async () => {
    await world.stop()
  })

  it('closes on request what it locked, and the profit in between meets the full hour', async () => {
    expect(await world.stack.reader.creditedLastHour()).toBe(0n)
    let carolSold: string | undefined
    beforeClose = async () => {
      // The desk has sold Dave's 200 at a provider. Carol sells her own 200, at a profit as large.
      const sold = await carol.order({
        symbolId: TOYOTA,
        isBuy: false,
        size: 200n,
        slippageBps: 60n,
        reduceOnly: true,
      })
      carolSold = sold.status
      await world.chain.scheduler.sleep(1_500)
    }
    const asked = await world.during(dave.requestClose(TOYOTA), 2_500)
    expect(asked.status).toBe('success')
    await world.chain.scheduler.advanceBy(30_000)

    // The close was locked before its hedge and settled under its lock.
    expect(labels.filter((label) => label === 'lockCloseOnRequest')).toHaveLength(1)
    expect(labels.filter((label) => label === 'closeOnRequest')).toHaveLength(1)
    expect((await dave.position(TOYOTA)).size).toBe(0n)
    expect(said('a forced action did not settle')).toEqual([])
    expect(said('a hedge went to the error book')).toEqual([])
    // Carol's sale is the one that found the hour full.
    expect(carolSold).toBe('rejected')
    expect((await carol.position(TOYOTA)).size).toBe(200n)
    const credited = await world.stack.reader.creditedLastHour()
    expect(credited).toBeGreaterThan(0n)
    expect(credited).toBeLessThanOrEqual(150n * USD)
  }, 120_000)
})
