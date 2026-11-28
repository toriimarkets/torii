import { localAccount } from '@desk/localchain'
import { STARTING_VALUES, tickSize } from '@desk/params'
import type { RelayApi } from '@desk/relayer'
import { hashOrder, hashOrderLock, type Order, type OrderLock } from '@desk/sdk'
import { LPS, type Volatility } from '@desk/sim'
import { zeroHash } from 'viem'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, type DeskApi, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const TOYOTA = 3
const SONY = 4
/** A market in which no price moves by itself, so that what a test sees is what the test did. */
const STILL: Volatility = {
  stockSessionBps: 0,
  stockNightBps: 0,
  indexBps: 0,
  fxBps: 0,
  stockMarketShare: 0.5,
}

/**
 * The lock before the hedge.
 *
 * An order that the desk hedges first is locked onchain before the hedge is sent. The lock
 * takes the most margin a fill of the order can need out of the client's free collateral, holds
 * the room on the side and spends its size of the order. From then on nothing in the client's
 * hands can make the fill fail, and the fill needs no signature of the client's any more.
 *
 * Before the lock a client could let the desk hedge and then take the margin away: the fill
 * was refused, and the desk closed the hedge at its own cost, round after round. The first
 * cases here are that attack, at both moments at which it can be tried.
 */
describe('the lock before the hedge', () => {
  let world: World
  let api: DeskApi
  let alice: DeskClient
  let bob: DeskClient
  /** What a client does just before the engine hands its next lock to the relayer. */
  let beforeLock: (() => Promise<void>) | undefined
  /** The same just before its next fill: the order is locked and the hedge is done. */
  let beforeFill: (() => Promise<void>) | undefined
  /** Whether the providers fill nothing of what the engine sends them. */
  let noFills = false
  /** The calls of the engine's, by their label, to which the relayer gives no answer. */
  const unanswered = new Set<string>()
  /** How many orders the engine has sent to a provider. */
  let ordersToProviders = 0

  const said = (event: string) => world.lines.filter((line) => line.event === event)
  const sent = (label: string): number =>
    said('transaction sent').filter((line) => line.fields.label === label).length
  const lockOf = async (client: DeskClient, symbolId: number) =>
    (await world.stack.reader.lockOf(client.address, BigInt(symbolId))).lockHash
  const cashAtProviders = (): bigint =>
    LPS.reduce((sum, lp) => sum + world.stack.simulator.venue.accountOf(lp.id).cashPx, 0n)
  /** The next instant just after a block: a transaction sent then waits most of a second for the next. */
  const afterABlock = async (): Promise<void> => {
    const now = world.chain.scheduler.now()
    await world.chain.scheduler.advanceTo(Math.floor(now / 1_000) * 1_000 + 1_100)
  }

  beforeAll(async () => {
    world = await startWorld({
      volatility: STILL,
      engineRelay: (inner): RelayApi => ({
        ...inner,
        submit: async (request) => {
          if (unanswered.has(request.label)) throw new Error('the relayer did not answer')
          const act = request.label === 'lock' ? beforeLock : undefined
          if (act) beforeLock = undefined
          const then = request.label === 'settleLocked' ? beforeFill : undefined
          if (then) beforeFill = undefined
          await (act ?? then)?.()
          return inner.submit(request)
        },
      }),
      engineVenue: (inner) => ({
        ...inner,
        execute: (order) => {
          ordersToProviders += 1
          return noFills
            ? Promise.resolve({ record: null, commissionPx: 0n, reason: 'no fill' })
            : inner.execute(order)
        },
      }),
    })
    api = apiOf(world.stack)
    alice = await world.client('trader: alice')
    bob = await world.client('trader: bob')
    // On day 1 Sony climbs five ticks a second for twelve seconds, and stays where that takes it.
    const { market } = world.stack.simulator
    const base = market.dayOf(SONY, 0).closePx
    const tick = tickSize(base, 'narrow')
    const climb = 12_000 / (world.stack.clock.daySeconds * 1_000)
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: SONY,
      day: 1,
      waypoints: [
        { at: 0, px: market.dayOf(SONY, 0).nextOpenPx },
        { at: 0.1, px: base },
        { at: 0.1 + climb, px: base + 60n * tick },
      ],
      quiet: true,
    })
    await world.goTo(world.at(0, 0.1))
    // A small position in the currency pair: somewhere for free collateral to go.
    for (const client of [alice, bob]) {
      const small = await world.during(
        client.order({ symbolId: FX, isBuy: true, size: 100n }),
        2_500,
      )
      expect(small.status, small.status === 'rejected' ? small.detail : '').toBe('filled')
    }
    await world.chain.scheduler.advanceBy(35_000)
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  afterEach(() => {
    // What one case armed and did not use is not left for the next.
    beforeLock = undefined
    beforeFill = undefined
    noFills = false
    unanswered.clear()
  })

  /** Closes the small position in the currency pair and opens it again: its margin is free once more. */
  const takeMarginBack = async (client: DeskClient): Promise<void> => {
    for (const isBuy of [false, true]) {
      const small = await world.during(client.order({ symbolId: FX, isBuy, size: 100n }), 2_500)
      expect(small.status, small.status === 'rejected' ? small.detail : '').toBe('filled')
    }
    await world.chain.scheduler.advanceBy(2_000)
  }

  it('holds the margin, the room and the order from the lock to the fill, and gives back what the fill did not need', async () => {
    const free = await alice.free()
    const places = (await world.stack.reader.side(BigInt(TOYOTA), true)).lockedSlots
    // The open API shows an account as it last read it, and nothing is locked for an order of Alice's.
    expect((await api.account(alice.address)).lockedForOrders).toEqual([])
    let between:
      | {
          free: bigint
          lock: string
          deadline: bigint
          hedged: bigint
          places: number
          shown: Awaited<ReturnType<DeskApi['account']>>
        }
      | undefined
    beforeFill = async () => {
      const standing = await world.stack.reader.lockOf(alice.address, BigInt(TOYOTA))
      between = {
        free: await alice.free(),
        lock: standing.lockHash,
        deadline: BigInt(standing.deadline),
        hedged: world.hedged(TOYOTA),
        places: (await world.stack.reader.side(BigInt(TOYOTA), true)).lockedSlots,
        shown: await api.account(alice.address),
      }
    }
    const result = await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 300n, slippageBps: 60n }),
      4_000,
    )
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    await world.chain.scheduler.advanceBy(2_000)
    const position = await alice.position(TOYOTA)
    expect(position.size).toBe(300n)
    if (!between) throw new Error('the fill was not sent under a lock')

    // Between the two transactions the lock stood, the hedge was done, and the lock held a place on the side
    // and more of Alice's collateral than the fill then took: a fill at the order's worst price needs most.
    expect(between.lock).not.toBe(zeroHash)
    expect(between.hedged).toBe(300n)
    expect(between.places).toBe(places + 1)
    const held = free - between.free
    expect(held).toBeGreaterThan(position.margin)
    // The open API said so while it lasted: how much is set aside, for which symbol, and until when at the latest.
    expect(between.shown.lockedForOrders).toEqual([
      { symbolId: TOYOTA, amount: held, releasedBy: between.deadline },
    ])
    expect(between.shown.free).toBe(between.free)
    // The fill ended the lock: the rest is free again, and the place is the position's.
    expect(await lockOf(alice, TOYOTA)).toBe(zeroHash)
    expect(await alice.free()).toBe(free - position.margin)
    expect((await world.stack.reader.side(BigInt(TOYOTA), true)).lockedSlots).toBe(places)
    const after = await api.account(alice.address)
    expect(after.lockedForOrders).toEqual([])
    expect(after.free).toBe(free - position.margin)
    expect(await world.booksBalance()).toBe(true)
  })

  it('a client who takes the margin away after the hedge cannot make the fill fail', async () => {
    const free = await bob.free()
    let tried: { all: unknown; rest: string; left: bigint } | undefined
    beforeFill = async () => {
      // The hedge is done. Bob moves all he had free before the order into the margin of his other
      // position: the contract refuses, because part of it is locked for the fill.
      const all = await bob.addMargin(FX, free).then(
        (outcome) => outcome.status,
        (error: unknown) => error,
      )
      // What is still free is his to move, and he moves all of it.
      const rest = await bob.addMargin(FX, await bob.free())
      tried = { all, rest: rest.status, left: await bob.free() }
    }
    const refusedBefore = said('the contracts would refuse a fill').length
    const result = await world.during(
      bob.order({ symbolId: TOYOTA, isBuy: true, size: 600n, slippageBps: 60n }),
      8_000,
    )
    expect(tried?.all).toMatchObject({ refusal: { name: 'InsufficientFree' } })
    expect(tried).toMatchObject({ rest: 'success', left: 0n })
    // The fill settled all the same: its margin was the lock's, not the free collateral's.
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    await world.chain.scheduler.advanceBy(2_000)
    expect((await bob.position(TOYOTA)).size).toBe(600n)
    expect(said('the contracts would refuse a fill')).toHaveLength(refusedBefore)
    expect(world.stack.engine.books.of(TOYOTA).own.error).toBe(0n)
    expect(await world.booksBalance()).toBe(true)
  })

  it('nor one who retires the key that signed the order', async () => {
    const before = (await bob.position(TOYOTA)).size
    // A session key signs Bob's orders from here on.
    const session = await world.during(
      bob.startSession(localAccount('session key of bob'), 60_000_000_000n),
      1_500,
    )
    expect(session.status).toBe('success')
    let retired: string | undefined
    beforeFill = async () => {
      retired = (await bob.endSession()).status
    }
    const result = await world.during(
      bob.order({ symbolId: TOYOTA, isBuy: false, size: 600n, slippageBps: 60n, reduceOnly: true }),
      8_000,
    )
    expect(retired).toBe('success')
    // A fill under a lock carries no signature of the client's: the lock carried it, while the key was good.
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    await world.chain.scheduler.advanceBy(2_000)
    expect((await bob.position(TOYOTA)).size).toBe(before - 600n)
    expect(await world.booksBalance()).toBe(true)
    // The retired key signs nothing more. Bob registers another.
    const next = await world.during(
      bob.startSession(localAccount('second session key of bob'), 60_000_000_000n),
      1_500,
    )
    expect(next.status).toBe('success')
  })

  it('a client who takes the margin away before the lock is refused before anything is hedged, round after round', async () => {
    // What Bob moved into the small position a moment ago is free again first.
    await takeMarginBack(bob)
    const hedged = world.hedged(TOYOTA)
    for (let round = 0; round < 3; round += 1) {
      const free = await bob.free()
      // The kernel has signed the lock. Before the chain has it, everything free goes elsewhere.
      beforeLock = async () => {
        const moved = await bob.addMargin(FX, free)
        expect(moved.status).toBe('success')
      }
      const cash = cashAtProviders()
      const orders = ordersToProviders
      const result = await world.during(
        bob.order({ symbolId: TOYOTA, isBuy: true, size: 600n, slippageBps: 60n }),
        6_000,
      )
      expect(result).toMatchObject({ status: 'rejected', reason: 'MARGIN_INSUFFICIENT' })
      expect(said('the contracts would refuse a lock').at(-1)?.fields).toMatchObject({
        refusal: 'InsufficientFree',
      })
      // No lock, no hedge: no provider saw an order, and the desk has paid nobody.
      expect(await lockOf(bob, TOYOTA)).toBe(zeroHash)
      expect(ordersToProviders).toBe(orders)
      expect(cashAtProviders()).toBe(cash)
      expect(world.hedged(TOYOTA)).toBe(hedged)

      // Bob takes the collateral back out, and tries again.
      await takeMarginBack(bob)
    }
    expect(world.stack.engine.books.of(TOYOTA).own.error).toBe(0n)
    expect(await world.booksBalance()).toBe(true)
  })

  it('gives the lock back at once when the providers fill nothing, and holds that against nobody', async () => {
    const free = await alice.free()
    const releases = sent('releaseLockEarly')
    noFills = true
    // More often than an account may miss in a day: a provider that does not fill is not the order's doing.
    for (let attempt = 0; attempt <= STARTING_VALUES.lockMissesADay; attempt += 1) {
      const result = await world.during(
        alice.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 60n }),
        5_000,
      )
      expect(result).toMatchObject({ status: 'rejected', reason: 'HEDGE_UNAVAILABLE' })
      // Released with the desk's signature in the next block, and not at the end of the lock's time.
      expect(await lockOf(alice, TOYOTA)).toBe(zeroHash)
      expect(await alice.free()).toBe(free)
      // The open API reads the account again when a lock is given back: nothing is shown as set aside.
      expect(await api.account(alice.address)).toMatchObject({ free, lockedForOrders: [] })
    }
    expect(sent('releaseLockEarly')).toBe(releases + STARTING_VALUES.lockMissesADay + 1)
    noFills = false
    const result = await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 60n }),
      4_000,
    )
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    await world.chain.scheduler.advanceBy(2_000)
    expect((await alice.position(TOYOTA)).size).toBe(400n)
    expect(await world.booksBalance()).toBe(true)
  })

  it('a lock whose release does not go through is released once its time is over, by the desk and without a signature', async () => {
    const free = await alice.free()
    const held = (await alice.position(TOYOTA)).size
    const releases = sent('releaseLock')
    // The providers fill nothing, and the relayer does not answer the transaction that gives the lock back at
    // once, nor at first the one that gives it back once its time is over.
    noFills = true
    unanswered.add('releaseLockEarly').add('releaseLock')
    const result = await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 60n }),
      5_000,
    )
    expect(result).toMatchObject({ status: 'rejected', reason: 'HEDGE_UNAVAILABLE' })
    noFills = false
    const standing = await world.stack.reader.lockOf(alice.address, BigInt(TOYOTA))
    expect(standing.lockHash).not.toBe(zeroHash)
    expect(await alice.free()).toBeLessThan(free)
    // The lock's twenty seconds are over, and the desk's release got no answer: the lock still stands, and
    // the engine has not written it down as ended.
    await world.goTo((standing.deadline + 3) * 1_000)
    expect(await lockOf(alice, TOYOTA)).toBe(standing.lockHash)
    expect(sent('releaseLock')).toBe(releases)
    // The relayer answers again. The engine tries again, and the chain ends the lock with `releaseLock`.
    unanswered.clear()
    await world.chain.scheduler.advanceBy(12_000)
    expect(await lockOf(alice, TOYOTA)).toBe(zeroHash)
    expect(sent('releaseLock')).toBe(releases + 1)
    expect(await alice.free()).toBe(free)
    // The open API reads the account again: nothing is shown as set aside.
    expect(await api.account(alice.address)).toMatchObject({ free, lockedForOrders: [] })
    // Nothing is sent again for a lock that is gone.
    await world.chain.scheduler.advanceBy(30_000)
    expect(sent('releaseLock')).toBe(releases + 1)
    expect((await alice.position(TOYOTA)).size).toBe(held)
    expect(await world.booksBalance()).toBe(true)
  })

  it('counts an order whose own worst price the market left while it was locked: three in a day, and the account opens nothing more that day', async () => {
    await world.goTo(world.at(1, 0.1))
    const locks = sent('lock')
    // An order with no room at all, in a stock that climbs five ticks a second: by the time the chain has
    // the lock, no provider sells inside the order's worst price.
    for (let miss = 0; miss < STARTING_VALUES.lockMissesADay; miss += 1) {
      await afterABlock()
      const result = await world.during(
        alice.order({ symbolId: SONY, isBuy: true, size: 100n, slippageBps: 0n }),
        2_800,
      )
      expect(result).toMatchObject({ status: 'rejected', reason: 'PRICE_MOVED' })
      expect(await lockOf(alice, SONY)).toBe(zeroHash)
    }
    expect(sent('lock')).toBe(locks + STARTING_VALUES.lockMissesADay)
    expect(world.hedged(SONY)).toBe(0n)

    // The fourth is turned down before a lock is made for it, with room or without, in any symbol.
    await world.chain.scheduler.advanceBy(15_000)
    const fourth = await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 60n }),
      2_500,
    )
    expect(fourth).toMatchObject({ status: 'rejected', reason: 'RATE_LIMIT' })
    expect(fourth.status === 'rejected' && fourth.detail).toContain('It can open again tomorrow.')
    expect(sent('lock')).toBe(locks + STARTING_VALUES.lockMissesADay)
    // Another account is not concerned, and neither is reducing.
    const other = await world.during(
      bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 60n }),
      4_000,
    )
    expect(other.status, other.status === 'rejected' ? other.detail : '').toBe('filled')
    const reducing = await world.during(
      alice.order({
        symbolId: TOYOTA,
        isBuy: false,
        size: 100n,
        slippageBps: 60n,
        reduceOnly: true,
      }),
      4_000,
    )
    expect(reducing.status, reducing.status === 'rejected' ? reducing.detail : '').toBe('filled')
    await world.chain.scheduler.advanceBy(2_000)
    expect(await world.booksBalance()).toBe(true)
  })

  it('still knows of the three after a restart of the risk kernel, and lets the account open again the next day', async () => {
    const { stack, chain } = world
    stack.kill('kernel')
    await stack.start('kernel')
    await chain.scheduler.advanceBy(3_000)
    const today = await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 60n }),
      2_500,
    )
    expect(today).toMatchObject({ status: 'rejected', reason: 'RATE_LIMIT' })

    await world.goTo(world.at(2, 0.1))
    const tomorrow = await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 60n }),
      4_000,
    )
    expect(tomorrow.status, tomorrow.status === 'rejected' ? tomorrow.detail : '').toBe('filled')
    await chain.scheduler.advanceBy(2_000)
    expect(await world.booksBalance()).toBe(true)
  }, 60_000)
})

/**
 * Locks that cost the desk for nothing.
 *
 * A lock and its early release are two transactions of the desk's. Three locks a day of orders that
 * open and miss their own worst price close the account to opening; a lock of an order that only
 * reduces was counted nowhere, so an account could have the desk lock and release at every block
 * while the market ran away from its worst price. Now such a lock is counted apart, and its position
 * takes no new lock for ten seconds: a reduction is never closed off for the day. And an order with
 * too little time left is not locked at all: the chain would refuse the lock for its time a block
 * later, after the desk had paid for it.
 */
describe('locks that cost the desk for nothing', () => {
  let world: World
  let alice: DeskClient
  let nonce = 70_000n

  const said = (event: string) => world.lines.filter((line) => line.event === event)
  const sent = (label: string): number =>
    said('transaction sent').filter((line) => line.fields.label === label).length
  /** The next instant just after a block: a transaction sent then waits most of a second for the next. */
  const afterABlock = async (): Promise<void> => {
    const now = world.chain.scheduler.now()
    await world.chain.scheduler.advanceTo(Math.floor(now / 1_000) * 1_000 + 1_100)
  }
  /** The next instant at which a second begins. */
  const atASecond = async (): Promise<void> => {
    const now = world.chain.scheduler.now()
    await world.chain.scheduler.advanceTo(Math.floor(now / 1_000) * 1_000 + 1_000)
  }
  /** An order of Alice's that runs out in the second that begins now, signed by her. */
  async function runningOut(
    isBuy: boolean,
    size: bigint,
  ): Promise<{ order: Order; sig: `0x${string}` }> {
    const { engine, domains, scheduler } = world.stack
    const indicated = engine.indicate(TOYOTA, isBuy, size)
    if (indicated === null) throw new Error('no price')
    const order: Order = {
      trader: alice.address,
      symbolId: BigInt(TOYOTA),
      isBuy,
      size,
      worstPrice: (indicated * (isBuy ? 10_060n : 9_940n)) / 10_000n,
      marginBps: 3_000n,
      reduceOnly: false,
      expiry: BigInt(Math.floor(scheduler.now() / 1_000)),
      nonce: (nonce += 1n),
      originId: zeroHash,
    }
    return { order, sig: await alice.account.sign({ hash: hashOrder(domains.settlement, order) }) }
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    alice = await world.client('trader: alice', 20_000n)
    // On day 1 Sony falls five ticks a second for twelve seconds, and stays where that takes it.
    const { market } = world.stack.simulator
    const base = market.dayOf(SONY, 0).closePx
    const tick = tickSize(base, 'narrow')
    const fall = 12_000 / (world.stack.clock.daySeconds * 1_000)
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: SONY,
      day: 1,
      waypoints: [
        { at: 0, px: market.dayOf(SONY, 0).nextOpenPx },
        { at: 0.1, px: base },
        { at: 0.1 + fall, px: base - 60n * tick },
      ],
      quiet: true,
    })
    await world.goTo(world.at(0, 0.1))
    const long = await world.during(
      alice.order({ symbolId: SONY, isBuy: true, size: 600n, slippageBps: 60n }),
      5_000,
    )
    expect(long.status, long.status === 'rejected' ? long.detail : '').toBe('filled')
    await world.chain.scheduler.advanceBy(5_000)
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('a lock of an order that only reduces and that the market leaves is counted apart, and its position takes no new lock for ten seconds', async () => {
    const { kernel } = world.stack
    await world.goTo(world.at(1, 0.1))
    const locks = sent('lock')
    const releases = sent('releaseLockEarly')
    const tries: { outcome: string; locked: boolean }[] = []
    // Eight orders to sell a board lot of the position, a block apart, each with a worst price three basis
    // points under the price, while the stock falls faster than that.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await afterABlock()
      const before = sent('lock')
      const result = await world.during(
        alice.order({
          symbolId: SONY,
          isBuy: false,
          size: 100n,
          slippageBps: 3n,
          reduceOnly: true,
        }),
        2_800,
      )
      tries.push({
        outcome:
          result.status === 'rejected' ? `${result.reason}: ${result.detail}` : result.status,
        locked: sent('lock') > before,
      })
    }
    const missed = sent('releaseLockEarly') - releases
    // Each lock that the market left was given back, and its position took no lock for ten seconds after it:
    // the orders in between were refused before a lock was made for them.
    expect(sent('lock') - locks).toBeLessThan(tries.length)
    expect(missed).toBeGreaterThan(0)
    const paused = tries.filter((one) => one.outcome.startsWith('RATE_LIMIT'))
    expect(paused.length).toBeGreaterThan(0)
    for (const one of paused) {
      expect(one.locked).toBe(false)
      expect(one.outcome).toContain('The position takes no new lock for')
      expect(one.outcome).toContain('Try again in a moment.')
    }
    expect(tries.filter((one) => one.outcome.startsWith('PRICE_MOVED') && one.locked)).toHaveLength(
      missed,
    )
    // Once the stock stands still the orders that come after a pause are filled.
    expect(tries.at(-1)?.outcome).toBe('filled')
    // Counted apart from the misses that close an account to opening.
    expect(kernel.lockMisses(alice.address)).toEqual({ opening: 0, reducing: missed })
    // And the same account still opens.
    await world.chain.scheduler.advanceBy(15_000)
    const opening = await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 60n }),
      4_000,
    )
    expect(opening.status, opening.status === 'rejected' ? opening.detail : '').toBe('filled')
    await world.chain.scheduler.advanceBy(2_000)
    expect(await world.booksBalance()).toBe(true)
  }, 120_000)

  it('an order with too little time left is not locked: the engine sends no lock that the chain would refuse for its time', async () => {
    const { engine } = world.stack
    const locks = sent('lock')
    const reverted = said('a lock reverted').length
    for (let attempt = 0; attempt < 4; attempt += 1) {
      // The order runs out in the second that begins now: a lock sent now would reach the block after it.
      await atASecond()
      const { order, sig } = await runningOut(true, 100n)
      const result = await world.during(engine.submitOrder(order, sig), 3_000)
      expect(result).toMatchObject({
        status: 'rejected',
        reason: 'ORDER_USED',
        detail: 'The order has too little time left to be locked before its hedge. Sign a new one.',
      })
      await world.chain.scheduler.advanceBy(2_000)
    }
    expect(sent('lock')).toBe(locks)
    expect(said('a lock reverted')).toHaveLength(reverted)
    // An order with its time left is locked and filled.
    const filled = await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 60n }),
      4_000,
    )
    expect(filled.status, filled.status === 'rejected' ? filled.detail : '').toBe('filled')
    await world.chain.scheduler.advanceBy(2_000)
    expect(await world.booksBalance()).toBe(true)
  })

  it('nor does the risk kernel sign one, whatever the engine asks', async () => {
    const { engine, kernel, domains } = world.stack
    await atASecond()
    const { order, sig } = await runningOut(true, 100n)
    const price = engine.indicate(TOYOTA, true, 100n)
    const fxRate = engine.markOf(FX).px
    if (price === null || fxRate === null) throw new Error('no price')
    // The kernel holds room for a piece of the order, as it would for an engine that had not looked at its
    // time. Both are asked in the second in which the order runs out: no time passes but the requests'.
    const reserved = await world.during(
      kernel.preTrade({ order, clientSig: sig, size: 100n, price, fxRate, locked: true }),
      0,
    )
    if (!reserved.ok) throw new Error(reserved.detail)
    const issuedAt = BigInt(Math.floor(world.chain.scheduler.now() / 1_000))
    expect(issuedAt).toBe(order.expiry)
    const lock: OrderLock = {
      orderHash: hashOrder(domains.settlement, order),
      size: 100n,
      price,
      fxRate,
      issuedAt,
      deadline: issuedAt + 20n,
    }
    const deskSig = await world.chain.operators.deskSigner.sign({
      hash: hashOrderLock(domains.settlement, lock),
    })
    const signed = await world.during(
      kernel.cosignLock({
        reservationId: reserved.reservationId,
        order,
        clientSig: sig,
        lock,
        deskSig,
      }),
      0,
    )
    expect(signed).toMatchObject({
      ok: false,
      reason: 'ORDER_USED',
      detail: 'The order has too little time left to be locked before its hedge. Sign a new one.',
    })
  })
})

/**
 * A fee that rises between the hedge and the fill.
 *
 * A transaction of the desk's offers no more than a cap for a unit of gas, and an ordinary one a
 * tenth of what a forced action may offer. A fill under a lock was ordinary, and so was the desk's
 * answer to a request to close. If the network's fee passed that cap after the desk had hedged,
 * the fill could not be sent, and the desk closed its hedge again at a spread: a round trip for
 * nothing. Both may pay the higher cap now, and they keep their place in the line.
 */
describe('a fee that rises between the hedge and the fill', () => {
  let world: World
  let alice: DeskClient
  /** The call before which a block asks more, once. */
  let risesBefore: 'settleLocked' | 'closeOnRequest' | undefined = 'settleLocked'
  /** Whether a fill has been held back for a block that asks more. */
  let risen = false

  const said = (event: string) => world.lines.filter((line) => line.event === event)
  /** The one transaction of a name that was sent, as the chain has it. */
  const sentOnce = async (label: string) => {
    const fills = said('transaction sent').filter((line) => line.fields.label === label)
    expect(fills).toHaveLength(1)
    const hash = fills[0]?.fields.hash
    if (typeof hash !== 'string') throw new Error(`no ${label} was sent`)
    const of = { hash: hash as `0x${string}` }
    return {
      maxFeePerGas: (await world.chain.public.getTransaction(of)).maxFeePerGas,
      status: (await world.chain.public.getTransactionReceipt(of)).status,
    }
  }

  beforeAll(async () => {
    world = await startWorld({
      volatility: STILL,
      engineRelay: (inner): RelayApi => ({
        ...inner,
        submit: async (request) => {
          // The desk has hedged, and both keys have signed its fill. Before the fill is handed over, a
          // block asks three times what an ordinary transaction may pay, and the blocks after it an
          // eighth less each: more than that cap for some seconds.
          if (request.label === risesBefore) {
            risesBefore = undefined
            risen = true
            await world.chain.scheduler.track(
              world.chain.test.setNextBlockBaseFeePerGas({
                baseFeePerGas: STARTING_VALUES.feeCapWei.ordinary * 3n,
              }),
            )
            await world.chain.scheduler.sleep(1_100)
          }
          return inner.submit(request)
        },
      }),
    })
    alice = await world.client('trader: alice')
    await world.goTo(world.at(0, 0.1))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('does not stop the fill, which may pay what a forced action may, and nothing is hedged twice', async () => {
    const { ordinary, urgent } = STARTING_VALUES.feeCapWei
    const { stack, chain } = world
    const result = await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 300n, slippageBps: 60n }),
      6_000,
    )
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    expect(risen).toBe(true)
    await chain.scheduler.advanceBy(2_000)

    // The fill was priced when gas was cheap, a quarter of a minute ago at the most. Its trial said that the
    // network asks more, the fee was read again, and the fill went out for more than an ordinary transaction
    // may pay and no more than the higher cap.
    const sent = await sentOnce('settleLocked')
    expect(sent.maxFeePerGas).toBeGreaterThan(ordinary)
    expect(sent.maxFeePerGas).toBeLessThanOrEqual(urgent)
    expect(sent.status).toBe('success')
    expect((await alice.position(TOYOTA)).size).toBe(300n)

    // The hedge stands as it was made, once: nothing was closed again and nothing is in the error book.
    expect(world.hedged(TOYOTA)).toBe(300n)
    expect(stack.engine.books.of(TOYOTA).own.error).toBe(0n)

    // Meanwhile no order is locked: a lock is an ordinary transaction, and nothing is hedged for an order
    // that cannot be locked.
    const refused = await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 300n, slippageBps: 60n }),
      4_000,
    )
    expect(refused.status).toBe('rejected')
    expect(world.hedged(TOYOTA)).toBe(300n)

    // Gas is cheap again, and the books agree.
    await chain.test.setNextBlockBaseFeePerGas({ baseFeePerGas: 7_000_000n })
    await chain.scheduler.advanceBy(3_000)
    expect(await world.booksBalance()).toBe(true)
  }, 60_000)

  it("nor the desk's answer to a request to close, whose hedge is closed before it too", async () => {
    const { ordinary, urgent } = STARTING_VALUES.feeCapWei
    const { stack, chain } = world
    expect(world.hedged(TOYOTA)).toBe(300n)
    // Gas is cheap again. The relayer keeps what it read of the fee for a quarter of a minute: until that
    // is over it still holds back what may pay the lower cap only.
    await chain.scheduler.advanceBy(20_000)
    // Alice asks the desk to close her position. The kernel finds the request at its next look, the engine
    // closes its hedge, and before its fill is handed over a block asks more again.
    risen = false
    risesBefore = 'closeOnRequest'
    const asked = await world.during(alice.requestClose(TOYOTA), 2_500)
    expect(asked.status).toBe('success')
    await chain.scheduler.advanceBy(45_000)
    expect(risen).toBe(true)

    // The fill went out for more than an ordinary transaction may pay, once, and settled.
    const sent = await sentOnce('closeOnRequest')
    expect(sent.maxFeePerGas).toBeGreaterThan(ordinary)
    expect(sent.maxFeePerGas).toBeLessThanOrEqual(urgent)
    expect(sent.status).toBe('success')
    expect((await alice.position(TOYOTA)).size).toBe(0n)
    // The hedge was closed once and not put back: no forced action failed, and nothing is in the error book.
    expect(said('a forced action did not settle')).toEqual([])
    expect(world.hedged(TOYOTA)).toBe(0n)
    expect(stack.engine.books.of(TOYOTA).own.error).toBe(0n)

    await chain.test.setNextBlockBaseFeePerGas({ baseFeePerGas: 7_000_000n })
    await chain.scheduler.advanceBy(3_000)
    expect(await world.booksBalance()).toBe(true)
  }, 90_000)
})
