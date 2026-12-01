import { localAccount } from '@desk/localchain'
import {
  band,
  INSTRUMENTS,
  ONCHAIN,
  scenarioPrices,
  STOCKS,
  tickSize,
  USD_UNITS,
  type Px,
} from '@desk/params'
import type { RelayApi } from '@desk/relayer'
import { declarationText, LOCK, NoLongerKeptError, settlementAbi, SYMBOL_STATE } from '@desk/sdk'
import { memoryStore, type Store } from '@desk/runtime'
import { limitLockDrill, LPS, type Volatility } from '@desk/sim'
import { zeroHash } from 'viem'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { lagging, startWorld, withoutEvents, type World } from './world.ts'

/** The least margin a position carries: deposits that come to it have the record vouch for an account. */
const LEAST = ONCHAIN.minPositionMarginUsd * USD_UNITS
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

/** What the providers hold for the desk in a symbol. */
const heldAtProviders = (world: World, symbolId: number): bigint =>
  LPS.reduce((sum, lp) => sum + world.stack.simulator.venue.positionOf(lp.id, symbolId), 0n)

/** The identity, for every symbol, against the chain and the providers. */
async function booksBalance(world: World): Promise<void> {
  const { engine, reader } = world.stack
  for (const instrument of INSTRUMENTS) {
    const clientNet = await reader.clientNet(BigInt(instrument.id))
    const providers = heldAtProviders(world, instrument.id)
    expect(
      engine.books.balances(instrument.id, clientNet, providers),
      `${instrument.name}: the books say clients ${engine.books.of(instrument.id).client} and providers ${engine.books.hedgeTotal(instrument.id)}, the chain says ${clientNet}, the providers say ${providers}`,
    ).toBe(true)
  }
}

/**
 * What reconciliation says of a day that is over: every line of the providers' statements
 * was held against the desk's records, the chain's count, the desk's books and the
 * providers' accounts agree, and they still agree now.
 */
async function reconciles(world: World, day: number): Promise<void> {
  const { recon, kernel } = world.stack
  const report = recon.reportOf(day)
  expect(report, `the statement of day ${day}`).toBeDefined()
  expect(report?.breaks, `the breaks of day ${day}`).toEqual([])
  expect(report?.checked).toBe(true)
  expect(report?.statementLines).toBeGreaterThan(0)
  expect(await world.during(recon.recheck(), 6_000)).toEqual([])
  expect(kernel.broken).toEqual([])
}

/** The state of every symbol onchain. */
async function statesOf(world: World): Promise<number[]> {
  const all: number[] = []
  for (const instrument of INSTRUMENTS) {
    all.push((await world.stack.reader.terms(BigInt(instrument.id))).state)
  }
  return all
}

/**
 * A restart loses nothing.
 *
 * Every service keeps its working state in memory, and a hosted desk restarts on every
 * deployment and on every fault of its host. Here each service is killed in the middle of
 * a simulated day, the way a crash kills it: in the middle of whatever it was doing, with
 * nothing coming back to it and nothing more written down. Then it is started again, with
 * nothing in memory, on what the one before it wrote down and on the chain.
 *
 * Afterwards the books must say what the chain and the liquidity providers say, symbol by
 * symbol, and nothing that was closed may be open again.
 */
describe('a restart loses nothing', () => {
  let world: World
  let alice: DeskClient
  let bob: DeskClient
  /**
   * When the engine is killed: the moment the relayer has taken its next lock or its next fill, or just
   * before that transaction would have left it. An order that is hedged first is two transactions: the
   * lock before the hedge, and the fill after it.
   */
  let killEngine: {
    readonly at: 'lock' | 'fill'
    readonly when: 'afterSubmit' | 'beforeSubmit'
  } | null = null
  /** Killed the moment its next order to a provider has left it. */
  let killAtHedge = false
  /** Whether the providers fill nothing of what the engine sends them. */
  let noFills = false
  /** The calls of the engine's, by their label, to which the relayer gives no answer. */
  const unanswered = new Set<string>()

  const atProviders = (symbolId: number): bigint => heldAtProviders(world, symbolId)
  const lockOf = async (client: DeskClient, symbolId: number) =>
    (await world.stack.reader.lockOf(client.address, BigInt(symbolId))).lockHash
  const said = (event: string) => world.lines.filter((line) => line.event === event)
  const states = (): Promise<number[]> => statesOf(world)
  const expectBooksToBalance = (): Promise<void> => booksBalance(world)

  beforeAll(async () => {
    world = await startWorld({
      volatility: STILL,
      engineRelay: (inner): RelayApi => ({
        ...inner,
        submit: async (request) => {
          if (unanswered.has(request.label)) throw new Error('the relayer did not answer')
          const isLock = request.label === 'lock'
          const isFill = request.label === 'settle' || request.label === 'settleLocked'
          const kill = killEngine
          if (!kill || (kill.at === 'lock' ? !isLock : !isFill)) return inner.submit(request)
          killEngine = null
          if (kill.when === 'beforeSubmit') {
            world.stack.kill('engine')
            return new Promise(() => undefined)
          }
          const sent = await inner.submit(request)
          world.stack.kill('engine')
          return sent
        },
      }),
      engineVenue: (inner) => ({
        ...inner,
        execute: (order) => {
          if (noFills) return Promise.resolve({ record: null, commissionPx: 0n, reason: 'no fill' })
          const answer = inner.execute(order)
          if (killAtHedge) {
            killAtHedge = false
            // Twenty milliseconds later: the order has reached its provider, and no answer is back.
            world.chain.scheduler.spawn(async () => {
              await world.chain.scheduler.sleep(20)
              world.stack.kill('engine')
            })
          }
          return answer
        },
      }),
    })
    alice = await world.client('trader: alice')
    bob = await world.client('trader: bob')
    await world.goTo(world.at(0, 0.1))
    // Positions of every kind are open before anything is killed: hedged at a provider, and on the desk's own book.
    for (const order of [
      { symbolId: FX, isBuy: true, size: 3_000n },
      { symbolId: TOYOTA, isBuy: true, size: 200n },
      { symbolId: SONY, isBuy: false, size: 20n },
    ]) {
      const result = await world.during(alice.order({ ...order, slippageBps: 80n }), 2_500)
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    // What the desk took on its own book is hedged within 30 s. After that nothing of the engine's is on its
    // way to a provider, and what a case finds there is what the case did.
    await world.chain.scheduler.advanceBy(35_000)
    await expectBooksToBalance()
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  afterEach(() => {
    // What one case armed is not left for the next.
    noFills = false
    unanswered.clear()
  })

  describe('the engine', () => {
    it('comes back with its books, its own lots and its figures as they were', async () => {
      const { stack } = world
      // The operator turned an address and an account away for a day, and the desk one for an hour by itself:
      // they stay away through the restart, each said to be of whoever turned it away.
      const turnedAway = [
        ...stack.engine.turnedAway.add(
          [localAccount('somebody the desk turned away').address],
          3_600_000,
          'desk',
        ),
        ...stack.engine.turnedAway.add([
          '203.0.113.50',
          localAccount('somebody the operator turned away').address,
        ]),
      ]
      // The faucet's grants of the hour are counted through it, with the network address each came from:
      // a restart gives neither the hour nor an address a grant back.
      const limits = { anHour: 2, ofOneSource: 1 }
      expect(stack.engine.faucetHour.take(limits, '203.0.113.60').ok).toBe(true)
      expect(stack.engine.faucetHour.take(limits, '203.0.113.61').ok).toBe(true)
      const faucetHour = stack.engine.faucetHour.view(2)
      expect(faucetHour.nextAtMs).not.toBeNull()
      expect(faucetHour.ranOutAtMs).not.toBeNull()
      // The accounts whose deposits it heard of in the chain's events: the events are behind its cursor, and an
      // account the desk knows nothing of holds nothing, so an engine that forgot them would refuse their orders.
      const nobody = localAccount('somebody who never deposited').address
      expect([alice, bob].map((one) => stack.engine.depositors.has(one.address))).toEqual([
        true,
        true,
      ])
      expect(stack.engine.depositors.has(nobody)).toBe(false)
      // An account the faucet paid that neither deposited nor traded: nothing else that outlives a restart knows it, and
      // an engine that forgot it would have the open API answer it as new.
      const paidOnly = localAccount('somebody the faucet paid, who never deposited').address
      stack.engine.remembered.note(paidOnly)
      // What the record of depositors learned besides deposits: money paid out of one account, which ends its vouching
      // and not its knowing, and a read of another that showed it holding nothing, which refuses its orders with nothing
      // read. An engine that forgot either would vouch for both again.
      const paidOut = localAccount('somebody who took out what they put in').address
      const readEmpty = localAccount('somebody read as holding nothing').address
      for (const one of [paidOut, readEmpty]) stack.engine.depositors.note(one, LEAST)
      stack.engine.depositors.paidOut(paidOut)
      stack.engine.depositors.read(readEmpty, 'nothing', 1n)
      // A declaration that the open API took: an engine that forgot it would refuse the account's openings again.
      const message = declarationText(alice.address, world.chain.deployment.chainId)
      const declaredAtMs = stack.engine.declarations.note(
        alice.address,
        alice.address,
        await alice.account.signMessage({ message }),
        world.chain.scheduler.now(),
      )
      // A position's take profit and stop loss, with the request to close its wallet signed: an engine that forgot them
      // would never send it.
      const levels = {
        account: alice.address.toLowerCase(),
        symbolId: TOYOTA,
        isLong: true,
        takeProfit: 40_000_000n,
        stopLoss: 30_000_000n,
        request: {
          trader: alice.address,
          symbolId: BigInt(TOYOTA),
          close: true,
          nonce: 7n,
          deadline: BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + 3_600),
        },
        signature: '0x0123' as const,
        from: '203.0.113.70',
        setAtMs: world.chain.scheduler.now(),
      }
      stack.engine.levels.set(levels)
      const before = {
        journal: stack.engine.books.journal.length,
        toyota: stack.engine.books.of(TOYOTA),
        fxInventory: stack.engine.inventory.sizeOf(FX),
        sonyInventory: stack.engine.inventory.sizeOf(SONY),
        slippage: stack.engine.slippage.figures(0),
      }
      expect(before.journal).toBeGreaterThan(2)
      const old = stack.engine
      stack.kill('engine')
      expect(stack.up('engine')).toBe(false)
      await world.chain.scheduler.advanceBy(2_000)
      await stack.start('engine')
      await world.chain.scheduler.advanceBy(1_000)

      expect(stack.engine).not.toBe(old)
      expect(stack.engine.recovering).toBe(false)
      expect(stack.engine.books.journal).toHaveLength(before.journal)
      expect(stack.engine.books.journal).toEqual(old.books.journal)
      expect(stack.engine.books.of(TOYOTA).client).toBe(before.toyota.client)
      expect(stack.engine.inventory.sizeOf(FX)).toBe(before.fxInventory)
      expect(stack.engine.inventory.sizeOf(SONY)).toBe(before.sonyInventory)
      expect(stack.engine.slippage.figures(0)).toEqual(before.slippage)
      expect(stack.engine.turnedAway.now()).toEqual(turnedAway)
      expect([alice, bob].map((one) => stack.engine.depositors.has(one.address))).toEqual([
        true,
        true,
      ])
      expect(stack.engine.depositors.has(nobody)).toBe(false)
      expect(stack.engine.remembered.has(paidOnly)).toBe(true)
      expect(stack.engine.remembered.has(nobody)).toBe(false)
      expect([
        stack.engine.depositors.has(paidOut),
        stack.engine.depositors.isOut(paidOut),
        stack.engine.depositors.has(readEmpty),
        stack.engine.depositors.heldNothing(readEmpty),
      ]).toEqual([false, true, false, true])
      expect(stack.engine.declarations.at(alice.address)).toBe(declaredAtMs)
      expect(stack.engine.levels.of(alice.address, TOYOTA)).toEqual(levels)
      expect(stack.engine.declarations.at(bob.address)).toBeUndefined()
      expect(stack.engine.faucetHour.view(2)).toEqual(faucetHour)
      expect(stack.engine.faucetHour.take(limits)).toMatchObject({ ok: false, by: 'hour' })
      expect(
        stack.engine.faucetHour.refusal({ anHour: 30, ofOneSource: 1 }, '203.0.113.60'),
      ).toMatchObject({ ok: false, by: 'source' })
      await expectBooksToBalance()
      expect(said('the engine has finished what was left, and its books balance')).toHaveLength(1)
    })

    it('takes orders again, and gives none of its orders an id it gave before', async () => {
      const result = await world.during(
        bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n }),
        2_500,
      )
      if (result.status !== 'filled') throw new Error(result.detail)
      expect(result.fills[0]?.hedge?.venues).toEqual(['LP-S1'])
      await world.chain.scheduler.advanceBy(2_000)
      expect((await bob.position(TOYOTA)).size).toBe(100n)
      await expectBooksToBalance()
    })

    it('killed before a lock has left it: the chain never has it, and nothing is hedged', async () => {
      const { stack, chain } = world
      const before = atProviders(TOYOTA)
      const posted = stack.engine.books.journal.length
      const free = await bob.free()
      // A board lot is hedged first, and locked before that. The lock is written down and never sent.
      killEngine = { at: 'lock', when: 'beforeSubmit' }
      const order = bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n })
      order.catch(() => undefined)
      await chain.scheduler.advanceBy(2_000)
      expect(stack.up('engine')).toBe(false)
      expect(atProviders(TOYOTA)).toBe(before)
      expect(await lockOf(bob, TOYOTA)).toBe(zeroHash)

      await stack.start('engine')
      await chain.scheduler.advanceBy(2_000)
      expect(said('the engine starts on what an earlier one left').at(-1)?.fields).toMatchObject({
        ordersNotAnswered: 0,
        fillsNotClosed: 0,
        locksNotEnded: 1,
      })
      // The engine cannot know that the lock never left: the chain may still take it while its order is
      // valid. It opens nothing until that time is over.
      expect(stack.engine.recovering).toBe(true)
      await chain.scheduler.advanceBy(12_000)
      expect(stack.engine.recovering).toBe(false)
      expect(await lockOf(bob, TOYOTA)).toBe(zeroHash)
      expect(await bob.free()).toBe(free)
      expect(stack.engine.books.journal).toHaveLength(posted)
      await expectBooksToBalance()
      // The order is gone with its time. Bob signs a new one, and it is filled.
      const again = await world.during(
        bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n }),
        2_500,
      )
      expect(again.status, again.status === 'rejected' ? again.detail : '').toBe('filled')
      await chain.scheduler.advanceBy(2_000)
      expect((await bob.position(TOYOTA)).size).toBe(200n)
      const closed = await world.during(
        bob.order({
          symbolId: TOYOTA,
          isBuy: false,
          size: 100n,
          reduceOnly: true,
          slippageBps: 80n,
        }),
        2_500,
      )
      expect(closed.status, closed.status === 'rejected' ? closed.detail : '').toBe('filled')
      await chain.scheduler.advanceBy(2_000)
      await expectBooksToBalance()
    })

    it('killed with a lock sent and nothing hedged yet: the lock is released, and the margin is free again', async () => {
      const { stack, chain } = world
      const before = atProviders(TOYOTA)
      const posted = stack.engine.books.journal.length
      const free = await bob.free()
      killEngine = { at: 'lock', when: 'afterSubmit' }
      const order = bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n })
      order.catch(() => undefined)
      await chain.scheduler.advanceBy(3_000)
      expect(stack.up('engine')).toBe(false)
      // The chain took the lock: the most margin a fill of the order can need has left Bob's free collateral.
      expect(await lockOf(bob, TOYOTA)).not.toBe(zeroHash)
      expect(await bob.free()).toBeLessThan(free)
      expect(atProviders(TOYOTA)).toBe(before)

      await stack.start('engine')
      await chain.scheduler.advanceBy(3_000)
      expect(said('the engine starts on what an earlier one left').at(-1)?.fields).toMatchObject({
        ordersNotAnswered: 0,
        fillsNotClosed: 0,
        locksNotEnded: 1,
      })
      // Released with the desk's signature, seconds after the start, and not at the end of the lock's time.
      expect(await lockOf(bob, TOYOTA)).toBe(zeroHash)
      expect(await bob.free()).toBe(free)
      expect(atProviders(TOYOTA)).toBe(before)
      expect(stack.engine.books.journal).toHaveLength(posted)
      expect(stack.engine.recovering).toBe(false)
      await expectBooksToBalance()
    })

    it('killed with a lock whose release got no answer: the engine that starts releases it once its time is over', async () => {
      const { stack, chain } = world
      const posted = stack.engine.books.journal.length
      const free = await bob.free()
      const released = (): number =>
        said('transaction sent').filter((line) => line.fields.label === 'releaseLock').length
      const before = released()
      // The providers fill nothing, and the relayer does not answer the release with the desk's signature, before
      // the restart or after it.
      noFills = true
      unanswered.add('releaseLockEarly')
      const result = await world.during(
        bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n }),
        4_000,
      )
      expect(result).toMatchObject({ status: 'rejected', reason: 'HEDGE_UNAVAILABLE' })
      noFills = false
      const standing = await stack.reader.lockOf(bob.address, BigInt(TOYOTA))
      expect(standing.lockHash).not.toBe(zeroHash)
      stack.kill('engine')
      await chain.scheduler.advanceBy(2_000)

      await stack.start('engine')
      await chain.scheduler.advanceBy(2_000)
      // The engine that went had not written the lock down as ended: the chain still shows it.
      expect(said('the engine starts on what an earlier one left').at(-1)?.fields).toMatchObject({
        ordersNotAnswered: 0,
        fillsNotClosed: 0,
        locksNotEnded: 1,
      })
      expect(stack.engine.recovering).toBe(false)
      // Once the lock's time is over it is released with nobody's signature, and the margin is Bob's again.
      await world.goTo((standing.deadline + 4) * 1_000)
      expect(await lockOf(bob, TOYOTA)).toBe(zeroHash)
      expect(released()).toBe(before + 1)
      expect(await bob.free()).toBe(free)
      expect(stack.engine.books.journal).toHaveLength(posted)
      await expectBooksToBalance()
    })

    it('killed with a hedge on its way: the provider says what became of it, it is undone, and the lock is released', async () => {
      const { stack, chain } = world
      const before = atProviders(TOYOTA)
      const posted = stack.engine.books.journal.length
      const free = await bob.free()
      // The order is locked, and then hedged. The provider that fills at the exchange answers after 45 ms.
      killAtHedge = true
      const order = bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n })
      order.catch(() => undefined)
      await chain.scheduler.advanceBy(4_000)
      expect(stack.up('engine')).toBe(false)
      // The order was on its way when the engine went: the provider executed it. No fill was made for it.
      expect(atProviders(TOYOTA)).toBe(before + 100n)
      expect((await bob.position(TOYOTA)).size).toBe(100n)
      expect(await lockOf(bob, TOYOTA)).not.toBe(zeroHash)

      await stack.start('engine')
      await chain.scheduler.advanceBy(3_000)
      expect(said('the engine starts on what an earlier one left').at(-1)?.fields).toMatchObject({
        ordersNotAnswered: 1,
        executionsNotPosted: 0,
        fillsNotClosed: 0,
        locksNotEnded: 1,
      })
      // The hedge nobody needed went to the error book and was closed where it was done.
      expect(atProviders(TOYOTA)).toBe(before)
      expect(
        stack.engine.books.journal.slice(posted).map((entry) => [entry.kind, entry.hedge]),
      ).toEqual([
        ['error', 100n],
        ['error', -100n],
      ])
      expect(stack.engine.books.of(TOYOTA).own.error).toBe(0n)
      // And the lock that no fill followed holds nothing of Bob's any more.
      expect(await lockOf(bob, TOYOTA)).toBe(zeroHash)
      expect(await bob.free()).toBe(free)
      expect(stack.engine.recovering).toBe(false)
      await expectBooksToBalance()
    })

    it('killed with a fill sent and not yet in its books: the chain says it took it, and the books take it too', async () => {
      const { stack, chain } = world
      const before = { bob: (await bob.position(TOYOTA)).size, providers: atProviders(TOYOTA) }
      const posted = stack.engine.books.journal.length
      killEngine = { at: 'fill', when: 'afterSubmit' }
      const order = bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n })
      order.catch(() => undefined)
      await chain.scheduler.advanceBy(4_000)
      expect(stack.up('engine')).toBe(false)
      // The hedge was done and the fill reached the chain. The engine that knew of both is gone.
      expect((await bob.position(TOYOTA)).size).toBe(before.bob + 100n)
      expect(atProviders(TOYOTA)).toBe(before.providers + 100n)
      // The fill ended its lock.
      expect(await lockOf(bob, TOYOTA)).toBe(zeroHash)

      await stack.start('engine')
      await chain.scheduler.advanceBy(2_000)
      expect(said('the engine starts on what an earlier one left').at(-1)?.fields).toMatchObject({
        fillsNotClosed: 1,
        locksNotEnded: 0,
      })
      expect(
        stack.engine.books.journal
          .slice(posted)
          .map((entry) => [entry.kind, entry.client, entry.hedge]),
      ).toEqual([['clientHedged', 100n, 100n]])
      expect(stack.engine.recovering).toBe(false)
      await expectBooksToBalance()
    })

    it('killed with a fill in its books and not yet in a block: the chain says it took it', async () => {
      const { stack, chain } = world
      const result = await world.during(
        bob.order({ symbolId: FX, isBuy: true, size: 2_000n, slippageBps: 80n }),
        200,
      )
      expect(result.status).toBe('filled')
      // Told to the client, on its way to the chain, and the engine goes.
      expect((await bob.position(FX)).size).toBe(0n)
      stack.kill('engine')
      await chain.scheduler.advanceBy(3_000)
      expect((await bob.position(FX)).size).toBe(2_000n)
      await stack.start('engine')
      await chain.scheduler.advanceBy(2_000)
      expect(said('the engine starts on what an earlier one left').at(-1)?.fields).toMatchObject({
        fillsNotClosed: 1,
      })
      expect(stack.engine.recovering).toBe(false)
      await expectBooksToBalance()
    })

    it('opens nothing while it is still finishing what was left, and reduces all the same', async () => {
      const { stack, chain } = world
      const before = atProviders(TOYOTA)
      const free = await bob.free()
      // The order is locked, the hedge is done, the fill is signed and written down, and the engine goes
      // before the fill has left it. The fill never reaches the chain. But the chain can only be taken to
      // have said no once the fill's time is up, and that is the lock's: twenty seconds.
      killEngine = { at: 'fill', when: 'beforeSubmit' }
      const order = bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n })
      order.catch(() => undefined)
      await chain.scheduler.advanceBy(3_000)
      expect(stack.up('engine')).toBe(false)
      expect(atProviders(TOYOTA)).toBe(before + 100n)
      expect(await lockOf(bob, TOYOTA)).not.toBe(zeroHash)

      await stack.start('engine')
      await chain.scheduler.advanceBy(2_000)
      expect(stack.engine.recovering).toBe(true)
      // Bob holds no Sony: an order of his there can only open.
      const opening = await world.during(
        bob.order({ symbolId: SONY, isBuy: true, size: 100n, slippageBps: 80n }),
        1_000,
      )
      expect(opening).toMatchObject({ status: 'rejected', reason: 'CLOSE_ONLY' })
      expect(opening.status === 'rejected' ? opening.detail : '').toBe(
        'The desk is starting up. For a moment positions can only be reduced.',
      )
      // An order that turns a position around is filled as far as it closes, and no further.
      const turning = await world.during(
        alice.order({ symbolId: FX, isBuy: false, size: 5_000n, slippageBps: 80n }),
        2_500,
      )
      if (turning.status !== 'filled') throw new Error(turning.detail)
      expect(turning.fills.every((fill) => !fill.opening)).toBe(true)
      expect(turning.fills.reduce((sum, fill) => sum + fill.size, 0n)).toBe(3_000n)
      expect(turning).toMatchObject({ unfilled: 2_000n, rest: { reason: 'CLOSE_ONLY' } })

      // Once the fill's time is up the hedge has no fill, and is undone. The lock held Bob's margin for a
      // fill that did not come: it is released, and the margin is his again.
      await chain.scheduler.advanceBy(40_000)
      expect(stack.engine.recovering).toBe(false)
      expect(atProviders(TOYOTA)).toBe(before)
      expect(stack.engine.books.of(TOYOTA).own.error).toBe(0n)
      expect(await lockOf(bob, TOYOTA)).toBe(zeroHash)
      expect(await bob.free()).toBe(free)
      await expectBooksToBalance()
      const reopened = await world.during(
        alice.order({ symbolId: FX, isBuy: true, size: 1_000n, slippageBps: 80n }),
        2_500,
      )
      expect(reopened.status).toBe('filled')
    })

    it('reopens nothing that was closed while it was away', async () => {
      const { stack, chain } = world
      stack.kill('engine')
      // Half a minute without the engine: the risk kernel has said so, and has closed nothing.
      await chain.scheduler.advanceBy(30_000)
      expect(await states()).toEqual(INSTRUMENTS.map(() => SYMBOL_STATE.open))
      expect(stack.kernel.health().engine.silent).toBe(true)
      // Two minutes without it: every symbol is closed to new positions, onchain.
      await chain.scheduler.advanceBy(100_000)
      expect(await states()).toEqual(INSTRUMENTS.map(() => SYMBOL_STATE.closeOnly))
      await stack.start('engine')
      await chain.scheduler.advanceBy(10_000)
      expect(stack.engine.recovering).toBe(false)
      // The engine is back, and they are still closed: only a person opens them again.
      expect(await states()).toEqual(INSTRUMENTS.map(() => SYMBOL_STATE.closeOnly))
      const closing = await world.during(
        bob.order({ symbolId: FX, isBuy: false, size: 2_000n, reduceOnly: true, slippageBps: 80n }),
        2_500,
      )
      expect(closing.status).toBe('filled')
      await chain.scheduler.advanceBy(2_000)
      await expectBooksToBalance()
    })

    it("after all of it, the providers' statements agree with its records line by line", async () => {
      await world.goTo(world.at(1, 0.01))
      await reconciles(world, 0)
    })
  })
})

/**
 * The risk kernel signs every fill and keeps the day. What it knows that is neither on the
 * chain nor in the market, it writes down: the fills it signed that the chain may still
 * take, and how each stock's day has gone. The rest it reads again, and until it has, it
 * signs nothing that opens.
 */
// What the kernel writes down of a side that stands over its budget, the time its clients were promised
// and what each position owed, has its restart in `over-budget.test.ts`: the scenario is played there with
// a kernel that is killed in the middle.
describe('a restart of the risk kernel loses nothing', () => {
  let world: World
  let alice: DeskClient
  let bob: DeskClient
  /** How long the relayer sits on the engine's next fill before it sends it. */
  let holdMs = 0
  /** The same for its next lock: an order that is hedged first is locked onchain before its hedge. */
  let holdLockMs = 0
  /** How long the engine's next order to a provider takes to leave it. */
  let holdHedgeMs = 0
  const said = (event: string) => world.lines.filter((line) => line.event === event)
  const sony = STOCKS.find((stock) => stock.id === SONY)
  /** The share of day 1 at which Sony has used `used` of its upper limit, on the way up. */
  const whenUsed = (used: number): number => 0.1 + 0.05 * used

  beforeAll(async () => {
    world = await startWorld({
      volatility: STILL,
      engineRelay: (inner): RelayApi => ({
        ...inner,
        submit: async (request) => {
          const isLock = request.label === 'lock'
          const isFill = request.label === 'settle' || request.label === 'settleLocked'
          const ms = isLock ? holdLockMs : isFill ? holdMs : 0
          if (isLock) holdLockMs = 0
          if (isFill) holdMs = 0
          if (ms > 0) await world.chain.scheduler.sleep(ms)
          return inner.submit(request)
        },
      }),
      engineVenue: (inner) => ({
        ...inner,
        execute: async (order) => {
          const ms = holdHedgeMs
          holdHedgeMs = 0
          if (ms > 0) await world.chain.scheduler.sleep(ms)
          return inner.execute(order)
        },
      }),
    })
    alice = await world.client('trader: alice')
    bob = await world.client('trader: bob')
    // On day 1 Sony rises in a straight line to 86% of its upper limit, and stays there.
    const { market } = world.stack.simulator
    const base = market.dayOf(SONY, 0).closePx
    const table = sony?.tickTable ?? 'narrow'
    const target: Px = base + ((band(base, table).highPx - base) * 86n) / 100n
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: SONY,
      day: 1,
      waypoints: [
        { at: 0, px: market.dayOf(SONY, 0).nextOpenPx },
        { at: whenUsed(0), px: base },
        { at: whenUsed(0.86), px: target - (target % tickSize(target, table)) },
      ],
      quiet: true,
    })
    await world.goTo(world.at(0, 0.1))
    for (const order of [
      { symbolId: FX, isBuy: true, size: 3_000n },
      { symbolId: TOYOTA, isBuy: true, size: 200n },
      { symbolId: SONY, isBuy: false, size: 20n },
    ]) {
      const result = await world.during(alice.order({ ...order, slippageBps: 80n }), 2_500)
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    await world.chain.scheduler.advanceBy(5_000)
    await booksBalance(world)
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('still counts a fill it signed that the chain does not have yet', async () => {
    const { stack, chain } = world
    const before = heldAtProviders(world, TOYOTA)
    // The order is locked, the hedge is done and the fill is signed. The relayer sits on the fill for six seconds.
    holdMs = 6_000
    const order = bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n })
    await chain.scheduler.advanceBy(2_500)
    expect(heldAtProviders(world, TOYOTA)).toBe(before + 100n)
    expect((await bob.position(TOYOTA)).size).toBe(0n)
    const counted = await stack.kernel.budgets()

    const old = stack.kernel
    stack.kill('kernel')
    await stack.start('kernel')
    expect(stack.kernel).not.toBe(old)
    // On their way for all it knows: this fill, and those of a moment ago that it has yet to ask the chain about.
    const started = said('risk kernel started').at(-1)?.fields
    expect(started).toMatchObject({ startsBefore: 1 })
    expect(started?.fillsOnTheirWay).toBeGreaterThanOrEqual(1)
    // A kernel that had forgotten the fill would see a hundred shares at a provider with no client behind
    // them, and count them as the desk's own.
    const recounted = await stack.kernel.budgets()
    expect(recounted.figures).toEqual(counted.figures)
    expect(recounted.atScenario).toEqual(counted.atScenario)

    const result = await world.during(order, 8_000)
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    await chain.scheduler.advanceBy(2_000)
    expect((await bob.position(TOYOTA)).size).toBe(100n)
    // The chain has the fill, and the kernel counts the position where it counted the fill.
    const settled = await stack.kernel.budgets()
    expect(settled.figures.bySymbol.get(TOYOTA)?.down.single).toBeGreaterThan(
      counted.figures.bySymbol.get(TOYOTA)?.down.single ?? 0n,
    )
    await booksBalance(world)
  })

  it('still holds a lock it signed that the chain does not have yet, and signs the fill under it', async () => {
    const { stack, chain } = world
    const before = {
      providers: heldAtProviders(world, TOYOTA),
      bob: (await bob.position(TOYOTA)).size,
    }
    // The lock is signed, and the relayer sits on it for two seconds. Nothing is hedged before the chain has it.
    holdLockMs = 2_000
    const order = bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n })
    await chain.scheduler.advanceBy(1_000)
    expect(heldAtProviders(world, TOYOTA)).toBe(before.providers)
    expect((await stack.reader.lockOf(bob.address, BigInt(TOYOTA))).lockHash).toBe(zeroHash)
    const counted = await stack.kernel.budgets()

    stack.kill('kernel')
    await stack.start('kernel')
    expect(said('risk kernel started').at(-1)?.fields.fillsOnTheirWay).toBeGreaterThanOrEqual(1)
    // What the lock would cost in each scenario is the kernel's to count until a fill has made a position
    // of it. A kernel that had forgotten the lock would count the side as that much lighter.
    const recounted = await stack.kernel.budgets()
    expect(recounted.figures).toEqual(counted.figures)
    expect(recounted.atScenario).toEqual(counted.atScenario)

    // The lock reaches the chain and the desk hedges. The kernel signs one fill under a lock that it holds
    // as its own: the one that came after holds it, from what the one before wrote down.
    const result = await world.during(order, 5_000)
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    await chain.scheduler.advanceBy(2_000)
    expect((await bob.position(TOYOTA)).size).toBe(before.bob + 100n)
    expect(heldAtProviders(world, TOYOTA)).toBe(before.providers + 100n)
    await booksBalance(world)
  })

  it('killed with a lock standing and its hedge on the way: the fill under it is signed all the same', async () => {
    const { stack, chain } = world
    const before = {
      providers: heldAtProviders(world, TOYOTA),
      bob: (await bob.position(TOYOTA)).size,
    }
    // The chain has the lock. The order to the provider takes three seconds to leave the engine.
    holdHedgeMs = 3_000
    const order = bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n })
    await chain.scheduler.advanceBy(2_500)
    expect(heldAtProviders(world, TOYOTA)).toBe(before.providers)
    expect((await stack.reader.lockOf(bob.address, BigInt(TOYOTA))).lockHash).not.toBe(zeroHash)

    stack.kill('kernel')
    await stack.start('kernel')
    const result = await world.during(order, 5_000)
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    await chain.scheduler.advanceBy(2_000)
    expect((await bob.position(TOYOTA)).size).toBe(before.bob + 100n)
    expect((await stack.reader.lockOf(bob.address, BigInt(TOYOTA))).lockHash).toBe(zeroHash)
    await booksBalance(world)
  })

  it('killed again while it is still starting: the next one starts all the same', async () => {
    const { stack, chain } = world
    // Killed with its first reads of the chain on their way, twice over. Nothing waits for their answers.
    stack.kill('kernel')
    await stack.start('kernel')
    stack.kill('kernel')
    await stack.start('kernel')
    stack.kill('kernel')
    await chain.scheduler.advanceBy(1_000)
    await stack.start('kernel')
    await chain.scheduler.advanceBy(2_000)
    expect(stack.kernel.day.warm).toBe(true)
    expect(said('risk kernel started').at(-1)?.fields).toMatchObject({ startsBefore: 6 })
    await booksBalance(world)
  })

  it('away: no order is filled. Back: orders fill again, and for a minute every symbol is on alert', async () => {
    const { stack, chain } = world
    stack.kill('kernel')
    const refused = await world.during(
      bob.order({ symbolId: FX, isBuy: true, size: 1_000n, slippageBps: 80n }),
      1_500,
    )
    expect(refused).toMatchObject({ status: 'rejected', reason: 'RISK_KERNEL_UNAVAILABLE' })
    expect((await bob.position(FX)).size).toBe(0n)

    await stack.start('kernel')
    // It has not watched the market for a while: it calls nothing calm yet.
    expect(stack.kernel.stress(FX)).toMatchObject({ level: 1, why: 'kernel restarted' })
    expect(stack.kernel.stress(TOYOTA)).toMatchObject({ level: 1, why: 'kernel restarted' })
    await chain.scheduler.advanceBy(2_000)
    expect(stack.kernel.day.warm).toBe(true)
    const filled = await world.during(
      bob.order({ symbolId: FX, isBuy: true, size: 1_000n, slippageBps: 80n }),
      2_500,
    )
    expect(filled.status, filled.status === 'rejected' ? filled.detail : '').toBe('filled')
    await chain.scheduler.advanceBy(61_000)
    expect(stack.kernel.stress(FX)).toMatchObject({ level: 0, why: null })
    expect((await bob.position(FX)).size).toBe(1_000n)
    await booksBalance(world)
  })

  it('away over the start of a day: it rolls the day when it is back, and positions open again', async () => {
    const { stack, chain } = world
    await world.goTo(world.at(0, 0.97))
    stack.kill('kernel')
    await world.goTo(world.at(1, 0.03))
    // Nobody else sets the bands: the chain is still on yesterday's.
    const stale = await stack.reader.terms(BigInt(TOYOTA))
    expect(stale.bandDay).toBe(stale.today - 1n)

    await stack.start('kernel')
    await chain.scheduler.advanceBy(5_000)
    for (const instrument of INSTRUMENTS) {
      const terms = await stack.reader.terms(BigInt(instrument.id))
      expect(terms.bandDay, instrument.name).toBe(terms.today)
    }
    expect(said('a stretch of the session went unwatched')).toEqual([])
    const opened = await world.during(
      bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n }),
      2_500,
    )
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
  }, 60_000)

  it('opens nothing in a stock that was near its limit before the restart', async () => {
    const { stack, chain } = world
    await world.goTo(world.at(1, whenUsed(0.86)) + 6_000)
    expect(stack.kernel.day.watchOf(SONY)).toMatchObject({ stressLevel: 2, side: 'up' })
    expect(stack.kernel.day.nextDayCheckDue(SONY)).toBe(true)
    const opening = { symbolId: SONY, isBuy: true, size: 10n, slippageBps: 80n }
    const before = await world.during(bob.order(opening), 1_500)
    expect(before).toMatchObject({ status: 'rejected', reason: 'NEAR_LIMIT' })

    stack.kill('kernel')
    await stack.start('kernel')
    // What it wrote down it knows at once: the check against tomorrow's band came early for this stock.
    expect(stack.kernel.day.nextDayCheckDue(SONY)).toBe(true)
    expect(stack.kernel.day.nextDayCheckDue(TOYOTA)).toBe(false)
    // How near the stock is to its limit it must see for itself. Until it has, it signs nothing that opens.
    const during = await world.during(bob.order(opening), 1_500)
    expect(during.status).toBe('rejected')
    expect(['CLOSE_ONLY', 'NEAR_LIMIT']).toContain(during.status === 'rejected' && during.reason)

    await chain.scheduler.advanceBy(6_000)
    expect(stack.kernel.day.watchOf(SONY)).toMatchObject({ stressLevel: 2, side: 'up' })
    const after = await world.during(bob.order(opening), 1_500)
    expect(after).toMatchObject({ status: 'rejected', reason: 'NEAR_LIMIT' })
    expect((await bob.position(SONY)).size).toBe(0n)
    await booksBalance(world)
  }, 60_000)

  it('started over lunch, holds what the last look of the morning found', async () => {
    const { stack, chain } = world
    // Lunch of day 1: the exchange does not trade, and the kernel does not look at the stocks.
    await world.goTo(world.at(1, 0.275))
    expect(stack.kernel.day.watchOf(SONY)).toMatchObject({
      stressLevel: 2,
      side: 'up',
      known: true,
    })
    stack.kill('kernel')
    await stack.start('kernel')
    await chain.scheduler.advanceBy(3_000)
    expect(stack.kernel.day.warm).toBe(true)
    // What the morning's last look found was written down, and holds until the afternoon looks again.
    expect(stack.kernel.day.watchOf(SONY)).toMatchObject({
      stressLevel: 2,
      side: 'up',
      known: true,
    })
    expect(stack.kernel.day.watchOf(TOYOTA)).toMatchObject({ stressLevel: 0, known: true })
    const opening = { symbolId: SONY, isBuy: true, size: 10n, slippageBps: 80n }
    const refused = await world.during(bob.order(opening), 1_500)
    expect(refused).toMatchObject({ status: 'rejected', reason: 'NEAR_LIMIT' })
    expect((await bob.position(SONY)).size).toBe(0n)
    await booksBalance(world)
  }, 60_000)

  it('has closed nothing by restarting, and reopened nothing', async () => {
    expect(await statesOf(world)).toEqual(INSTRUMENTS.map(() => SYMBOL_STATE.open))
  })

  it("after all of it, the providers' statements agree with the desk's records line by line", async () => {
    await world.goTo(world.at(2, 0.01))
    await reconciles(world, 0)
    await reconciles(world, 1)
  }, 60_000)
})

/**
 * When the kernel last found a position changed on the chain that none of the chain's events told it of
 * is written down: a kernel that starts again opens nothing either until ten minutes after it.
 */
describe('a risk kernel that found a change no event told of', () => {
  const INDEX = 2
  let world: World
  let alice: DeskClient
  let bob: DeskClient
  const empty = { now: false }
  const buy = (client: DeskClient) =>
    world.during(client.order({ symbolId: INDEX, isBuy: true, size: 1n, marginBps: 2_000n }), 2_500)

  beforeAll(async () => {
    world = await startWorld({
      volatility: STILL,
      reached: (chain) => withoutEvents(chain, 'risk', empty),
    })
    alice = await world.client('trader: alice', 20_000n)
    bob = await world.client('trader: bob', 20_000n)
    await world.goTo(world.at(0, 0.1))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('opens nothing after a restart until the ten minutes are over', async () => {
    const { chain, stack } = world
    const first = await buy(alice)
    expect(first.status, first.status === 'rejected' ? first.detail : '').toBe('filled')
    await chain.scheduler.advanceBy(60_000)
    empty.now = true
    await chain.fundEth(alice.address, '1')
    const hash = await chain.wallet(alice.account).writeContract({
      address: chain.deployment.contracts.settlement,
      abi: settlementAbi,
      functionName: 'requestClose',
      args: [BigInt(INDEX)],
      account: alice.account,
      chain: null,
    })
    await world.during(chain.public.waitForTransactionReceipt({ hash }), 2_000)
    await chain.scheduler.advanceBy(150_000)
    const found = stack.kernel.glance().eventsMissedAtMs
    expect(found).not.toBeNull()
    empty.now = false

    stack.kill('kernel')
    await stack.start('kernel')
    expect(stack.kernel.glance().eventsMissedAtMs).toBe(found)
    await chain.scheduler.advanceBy(10_000)
    const during = await buy(bob)
    expect(during).toMatchObject({ status: 'rejected', reason: 'CLOSE_ONLY' })
    if (during.status === 'rejected') {
      expect(during.detail).toContain("the chain's events did not tell it of")
    }

    await world.goTo((found ?? 0) + 600_000 + 1_000)
    const after = await buy(bob)
    expect(after.status, after.status === 'rejected' ? after.detail : '').toBe('filled')
  }, 120_000)
})

/**
 * The exchange's rule of the two days: a stock that sits at the same limit for two days with
 * no trade has a limit four times as wide on the third. The kernel counts those days, and the
 * count is nowhere but in the kernel.
 */
describe('a risk kernel that restarts in the middle of a limit lock', () => {
  let world: World
  let base: Px
  const said = (event: string) => world.lines.filter((line) => line.event === event)

  /** A restart as a deployment makes it: twenty seconds without the kernel. */
  async function restart(): Promise<void> {
    world.stack.kill('kernel')
    await world.chain.scheduler.advanceBy(20_000)
    await world.stack.start('kernel')
    await world.chain.scheduler.advanceBy(2_000)
  }

  beforeAll(async () => {
    world = await startWorld()
    const { market } = world.stack.simulator
    base = market.dayOf(TOYOTA, 0).closePx
    // Day 1 is flat at the close of day 0. Days 2 and 3 are locked at the upper limit. Day 4 opens with the gap.
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: TOYOTA,
      day: 1,
      waypoints: [{ at: 0, px: base }],
      quiet: true,
    })
    for (const event of limitLockDrill(market, TOYOTA, 2, 'up')) {
      world.stack.simulator.addEvent(event)
    }
  }, 60_000)

  afterAll(async () => {
    await world.stop()
  })

  it('still knows on the third day that the limit is four times as wide', async () => {
    const { stack } = world
    // The first locked day: in the session, and again at night.
    await world.goTo(world.at(2, 0.05))
    expect(await stack.reader.terms(BigInt(TOYOTA))).toMatchObject({
      state: SYMBOL_STATE.frozen,
      lock: LOCK.up,
    })
    await restart()
    await world.goTo(world.at(2, 0.8))
    await restart()
    // The second locked day, in the session.
    await world.goTo(world.at(3, 0.3))
    await restart()

    await world.goTo(world.at(4, 0.05))
    const terms = await stack.reader.terms(BigInt(TOYOTA))
    const scenario = scenarioPrices(base, 'narrow', 'tick')
    expect(terms.high).toBeGreaterThan(scenario.single.up)
    expect(stack.simulator.market.dayOf(TOYOTA, 4).openPx).toBe(scenario.single.up)
    expect(said('limit expanded')).toHaveLength(1)
    // Twenty seconds without a look is a restart, not a stretch that nobody watched.
    expect(said('a stretch of the session went unwatched')).toEqual([])
    // Frozen once, by the first kernel. The ones after it knew.
    expect(said('stock frozen at its limit')).toHaveLength(1)
  }, 120_000)
})

/**
 * The simulator stands for the world outside the desk: the market, the exchange, the
 * liquidity providers. A real provider does not forget the desk's account when a process
 * restarts, so the simulated ones may not either.
 */
describe('a restart of the simulator loses nothing', () => {
  let world: World
  let alice: DeskClient
  let bob: DeskClient
  /** Whether the providers go away right after they have executed the engine's next order, before their answer is back. */
  let killAfterExecution = false
  /** Whether they go away while the engine's next order is on its way to them. */
  let killOnTheWay = false
  const said = (event: string) => world.lines.filter((line) => line.event === event)
  const accounts = () => LPS.map((lp) => world.stack.simulator.venue.accountOf(lp.id))
  const lockOf = async (client: DeskClient, symbolId: number) =>
    (await world.stack.reader.lockOf(client.address, BigInt(symbolId))).lockHash

  beforeAll(async () => {
    world = await startWorld({
      volatility: STILL,
      engineVenue: (inner) => ({
        ...inner,
        execute: async (order) => {
          const kill = killAfterExecution
          killAfterExecution = false
          if (killOnTheWay) {
            killOnTheWay = false
            // Twenty milliseconds after the order has left: the provider that fills at the exchange would
            // have answered after 45.
            world.chain.scheduler.spawn(async () => {
              await world.chain.scheduler.sleep(20)
              world.stack.kill('simulator')
            })
          }
          const done = await inner.execute(order)
          if (!kill) return done
          world.stack.kill('simulator')
          throw new Error('the connection was lost before an answer came')
        },
      }),
    })
    alice = await world.client('trader: alice')
    bob = await world.client('trader: bob')
    await world.goTo(world.at(0, 0.1))
    for (const order of [
      { symbolId: FX, isBuy: true, size: 3_000n },
      { symbolId: TOYOTA, isBuy: true, size: 200n },
      { symbolId: SONY, isBuy: false, size: 20n },
    ]) {
      const result = await world.during(alice.order({ ...order, slippageBps: 80n }), 2_500)
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    await world.chain.scheduler.advanceBy(5_000)
    await booksBalance(world)
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it("comes back with the desk's accounts at every provider, and with the same market", async () => {
    const { stack, chain } = world
    const later = chain.scheduler.now() + 600_000
    const before = {
      accounts: accounts(),
      toyota: stack.simulator.market.priceAt(TOYOTA, later),
      report: stack.simulator.venue.reportOfOrder('LP-S1', 'h1'),
    }
    expect(heldAtProviders(world, TOYOTA)).toBe(200n)
    const old = stack.simulator
    stack.kill('simulator')
    await chain.scheduler.advanceBy(3_000)
    await stack.start('simulator')
    await chain.scheduler.advanceBy(2_000)

    expect(stack.simulator).not.toBe(old)
    expect(accounts()).toEqual(before.accounts)
    expect(stack.simulator.market.priceAt(TOYOTA, later)).toBe(before.toyota)
    expect(stack.simulator.venue.reportOfOrder('LP-S1', 'h1')).toEqual(before.report)
    await booksBalance(world)
    // A few seconds without a market are inside what the kernel waits: nothing was closed.
    expect(await statesOf(world)).toEqual(INSTRUMENTS.map(() => SYMBOL_STATE.open))
    const result = await world.during(
      bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n }),
      2_500,
    )
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    await chain.scheduler.advanceBy(2_000)
    await booksBalance(world)
  })

  it('killed with an order on its way: the provider never executed it, and says so when asked', async () => {
    const { stack, chain } = world
    const before = {
      providers: heldAtProviders(world, TOYOTA),
      bob: (await bob.position(TOYOTA)).size,
    }
    const free = await bob.free()
    // The order is locked onchain, and then a board lot goes to the provider that fills at the exchange,
    // which answers after 45 ms.
    killOnTheWay = true
    const order = bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n })
    order.catch(() => undefined)
    await chain.scheduler.advanceBy(4_000)
    expect(stack.up('simulator')).toBe(false)
    expect(await order).toMatchObject({ status: 'rejected', reason: 'HEDGE_UNAVAILABLE' })
    // No hedge, no fill: the lock is given back at once, and with it Bob's margin.
    expect(await lockOf(bob, TOYOTA)).toBe(zeroHash)
    expect(await bob.free()).toBe(free)

    await stack.start('simulator')
    await chain.scheduler.advanceBy(7_000)
    expect(heldAtProviders(world, TOYOTA)).toBe(before.providers)
    expect((await bob.position(TOYOTA)).size).toBe(before.bob)
    expect(stack.engine.books.of(TOYOTA).own.error).toBe(0n)
    await booksBalance(world)
  })

  it('killed after a provider executed an order and before its answer was back: the provider still says so, and the hedge is undone', async () => {
    const { stack, chain } = world
    const before = {
      providers: heldAtProviders(world, TOYOTA),
      bob: (await bob.position(TOYOTA)).size,
    }
    const posted = stack.engine.books.journal.length
    const free = await bob.free()
    killAfterExecution = true
    const order = bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n })
    order.catch(() => undefined)
    await chain.scheduler.advanceBy(4_000)
    expect(stack.up('simulator')).toBe(false)
    expect(await order).toMatchObject({ status: 'rejected', reason: 'HEDGE_UNAVAILABLE' })
    // The engine has no hedge that it knows of: the lock is given back.
    expect(await lockOf(bob, TOYOTA)).toBe(zeroHash)
    expect(await bob.free()).toBe(free)

    await stack.start('simulator')
    // The engine never heard of it, and no fill was made for it. The provider knows what it did.
    expect(heldAtProviders(world, TOYOTA)).toBe(before.providers + 100n)
    await chain.scheduler.advanceBy(8_000)
    // The engine asked, heard that the order was executed, and closed what covers nobody.
    expect(heldAtProviders(world, TOYOTA)).toBe(before.providers)
    expect(
      stack.engine.books.journal
        .slice(posted)
        .filter((entry) => entry.symbolId === TOYOTA)
        .map((entry) => [entry.kind, entry.hedge]),
    ).toEqual([
      ['error', 100n],
      ['error', -100n],
    ])
    expect((await bob.position(TOYOTA)).size).toBe(before.bob)
    await booksBalance(world)
  })

  it('away for longer than the kernel waits: every symbol is closed, and stays closed when the market is back', async () => {
    const { stack, chain } = world
    const before = accounts()
    stack.kill('simulator')
    // A quarter of a minute without a price: nothing is closed yet.
    await chain.scheduler.advanceBy(17_000)
    expect(await statesOf(world)).toEqual(INSTRUMENTS.map(() => SYMBOL_STATE.open))
    expect(stack.kernel.health().symbols[0]).toMatchObject({ missing: 'no price', closedFor: null })
    // A minute without one: every symbol is closed onchain.
    await chain.scheduler.advanceBy(53_000)
    expect(await statesOf(world)).toEqual(INSTRUMENTS.map(() => SYMBOL_STATE.closeOnly))
    // The kernel could not ask the providers what the desk holds with them, twice in that minute.
    // It said so and went on: a kernel that stopped there would never have closed anything.
    expect(said('capital could not be checked against the chain').length).toBeGreaterThanOrEqual(1)
    expect(said('symbol closed to new positions').at(-1)?.fields).toMatchObject({ why: 'no price' })

    await stack.start('simulator')
    await chain.scheduler.advanceBy(10_000)
    expect(accounts()).toEqual(before)
    expect(await statesOf(world)).toEqual(INSTRUMENTS.map(() => SYMBOL_STATE.closeOnly))
    const opening = await world.during(
      bob.order({ symbolId: FX, isBuy: true, size: 1_000n, slippageBps: 80n }),
      1_500,
    )
    expect(opening).toMatchObject({ status: 'rejected', reason: 'CLOSE_ONLY' })
    const closing = await world.during(
      alice.order({ symbolId: FX, isBuy: false, size: 1_000n, reduceOnly: true, slippageBps: 80n }),
      2_500,
    )
    expect(closing.status, closing.status === 'rejected' ? closing.detail : '').toBe('filled')
    await chain.scheduler.advanceBy(2_000)
    await booksBalance(world)
  })

  it("after all of it, the statements it writes agree with the desk's records line by line", async () => {
    await world.goTo(world.at(1, 0.01))
    await reconciles(world, 0)
    // Every execution of the day is on a statement: those of before each restart, and those after.
    const lines = LPS.reduce(
      (sum, lp) => sum + world.stack.simulator.venue.statementOf(lp.id, 0).trades.length,
      0,
    )
    expect(world.stack.recon.reportOf(0)?.statementLines).toBe(lines)
  })
})

/**
 * Reconciliation holds the providers' statements against the desk's records and posts the
 * statement of each day. The statements it posted are its own to keep. So are the
 * differences that stand: nothing new is opened in their symbols, whoever restarts.
 */
describe('a restart of reconciliation loses nothing', () => {
  let world: World
  let alice: DeskClient
  let bob: DeskClient
  /** What reconciliation is shown of the stock provider's statements: as they are, or with the first line missing. */
  let statements: 'as they are' | 'a line missing' = 'as they are'
  const said = (event: string) => world.lines.filter((line) => line.event === event)

  beforeAll(async () => {
    world = await startWorld({
      volatility: STILL,
      reconProviders: (inner) => ({
        ...inner,
        statement: async (lpId, day) => {
          const statement = await inner.statement(lpId, day)
          return statements === 'as they are' || lpId !== 'LP-S1'
            ? statement
            : { ...statement, trades: statement.trades.slice(1) }
        },
      }),
    })
    alice = await world.client('trader: alice')
    bob = await world.client('trader: bob')
    await world.goTo(world.at(0, 0.1))
    for (const order of [
      { symbolId: FX, isBuy: true, size: 3_000n },
      { symbolId: TOYOTA, isBuy: true, size: 200n },
      { symbolId: SONY, isBuy: false, size: 20n },
    ]) {
      const result = await world.during(alice.order({ ...order, slippageBps: 80n }), 2_500)
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    await world.chain.scheduler.advanceBy(5_000)
    await booksBalance(world)
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('comes back with every statement it posted', async () => {
    const { stack, chain } = world
    await world.goTo(world.at(1, 0.02))
    const posted = stack.recon.reportOf(0)
    expect(posted).toMatchObject({ day: 0, checked: true, breaks: [] })
    expect(posted?.statementLines).toBeGreaterThan(2)

    const old = stack.recon
    stack.kill('recon')
    await chain.scheduler.advanceBy(3_000)
    await stack.start('recon')
    await chain.scheduler.advanceBy(2_000)
    expect(stack.recon).not.toBe(old)
    expect(stack.recon.reportOf(0)).toEqual(posted)
    expect((await stack.reader.attestationOf(0n)).reportHash).toBe(posted?.reportHash)
    await reconciles(world, 0)
  })

  it('away over the turn of a day: nothing new opens until it is back and the statement is in', async () => {
    const { stack, chain } = world
    await world.goTo(world.at(1, 0.9))
    stack.kill('recon')
    await world.goTo(world.at(2, 0.05))
    expect(await stack.reader.upToDate()).toBe(false)
    const refused = await world.during(
      bob.order({ symbolId: FX, isBuy: true, size: 1_000n, slippageBps: 80n }),
      1_500,
    )
    expect(refused).toMatchObject({ status: 'rejected', reason: 'CLOSE_ONLY' })

    await stack.start('recon')
    await chain.scheduler.advanceBy(4_000)
    expect(await stack.reader.upToDate()).toBe(true)
    expect(stack.recon.reportOf(1)).toMatchObject({ day: 1, checked: true, breaks: [] })
    const filled = await world.during(
      bob.order({ symbolId: FX, isBuy: true, size: 1_000n, slippageBps: 80n }),
      2_500,
    )
    expect(filled.status, filled.status === 'rejected' ? filled.detail : '').toBe('filled')
  }, 60_000)

  it('a statement that lacks an execution the desk has: nothing new opens in that stock, whoever restarts', async () => {
    const { stack, chain } = world
    // Bob buys a board lot of Toyota on day 2. The provider's statement of the day will not show it.
    const bought = await world.during(
      bob.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n }),
      2_500,
    )
    expect(bought.status, bought.status === 'rejected' ? bought.detail : '').toBe('filled')
    statements = 'a line missing'
    await world.goTo(world.at(3, 0.02))

    const report = stack.recon.reportOf(2)
    expect(report?.breaks).toMatchObject([{ kind: 'desk only', symbolId: TOYOTA, venue: 'LP-S1' }])
    expect(stack.recon.breaks).toEqual(report?.breaks)
    expect(stack.kernel.broken).toEqual([TOYOTA])
    expect(said('reconciliation found a difference')).toHaveLength(1)
    // The statement of the day went out all the same: the chain waits for it, and the break is in it.
    expect(await stack.reader.upToDate()).toBe(true)

    const opening = { symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n }
    const refused = await world.during(alice.order(opening), 1_500)
    expect(refused).toMatchObject({ status: 'rejected', reason: 'CLOSE_ONLY' })
    expect(refused.status === 'rejected' ? refused.detail : '').toBe(
      'Reconciliation found a difference in this symbol. Until it is cleared, positions can only be reduced.',
    )
    // What is open in it can still be reduced, and every other symbol trades as before.
    const closing = await world.during(
      bob.order({ symbolId: TOYOTA, isBuy: false, size: 100n, reduceOnly: true, slippageBps: 80n }),
      2_500,
    )
    expect(closing.status, closing.status === 'rejected' ? closing.detail : '').toBe('filled')
    const elsewhere = await world.during(
      bob.order({ symbolId: FX, isBuy: true, size: 1_000n, slippageBps: 80n }),
      2_500,
    )
    expect(elsewhere.status, elsewhere.status === 'rejected' ? elsewhere.detail : '').toBe('filled')

    // The kernel is killed, and reconciliation is. Neither comes back with the stock open.
    stack.kill('kernel')
    stack.kill('recon')
    await chain.scheduler.advanceBy(3_000)
    await stack.start('kernel')
    await stack.start('recon')
    expect(stack.kernel.broken).toEqual([TOYOTA])
    expect(stack.recon.breaks).toEqual(report?.breaks)
    await chain.scheduler.advanceBy(5_000)
    expect(await world.during(alice.order(opening), 1_500)).toMatchObject({
      status: 'rejected',
      reason: 'CLOSE_ONLY',
    })
  }, 60_000)

  it('the provider corrects its statement: the break is cleared at the next look, and the stock opens again', async () => {
    const { stack, chain } = world
    statements = 'as they are'
    await chain.scheduler.advanceBy(70_000)
    expect(stack.recon.breaks).toEqual([])
    expect(stack.kernel.broken).toEqual([])
    expect(said('a difference is cleared')).toHaveLength(1)
    const opened = await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n }),
      2_500,
    )
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    await chain.scheduler.advanceBy(2_000)
    await booksBalance(world)
  }, 60_000)
})

/**
 * Reconciliation keeps when it first saw each piece that the desk names as on its way, and since when
 * what is on its way has explained each difference. One that starts again and forgot them would give an
 * engine that explains a difference away at every look minutes more before the difference stands.
 */
describe('a restart of reconciliation keeps the time of a difference that is explained away', () => {
  let world: World
  /**
   * Whether reconciliation is shown the books of an engine in other hands: 100 more of the stock at its
   * provider than the provider holds, and at every look a new order that would explain it.
   */
  let lying = false
  let orders = 0

  beforeAll(async () => {
    world = await startWorld({
      volatility: STILL,
      reconDesk: (inner) => ({
        ...inner,
        books: async () => {
          const books = await inner.books()
          if (!lying) return books
          return books.map((book) =>
            book.symbolId !== TOYOTA
              ? book
              : {
                  ...book,
                  hedge: new Map([
                    ...book.hedge,
                    ['LP-S1', (book.hedge.get('LP-S1') ?? 0n) + 100n],
                  ]),
                  hedges: [
                    ...(book.hedges ?? []),
                    {
                      venue: 'LP-S1',
                      size: -100n,
                      upTo: true,
                      id: `made up ${String((orders += 1))}`,
                    },
                  ],
                },
          )
        },
      }),
    })
    await world.goTo(world.at(0, 0.3))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('stands at the time it would have, though reconciliation was killed and started again', async () => {
    const { stack, chain } = world
    lying = true
    // The first look at which the order the engine names explains the difference, and two more a minute apart.
    expect(await world.during(stack.recon.recheck(), 6_000)).toEqual([])
    await chain.scheduler.advanceBy(120_000)
    expect(stack.recon.breaks).toEqual([])
    expect(stack.kernel.broken).toEqual([])
    stack.kill('recon')
    await chain.scheduler.advanceBy(10_000)
    await stack.start('recon')
    // The first look after it is back is three minutes after the first: the difference stands. Had the time
    // been lost, it would stand three minutes after that look.
    await chain.scheduler.advanceBy(70_000)
    expect(stack.recon.breaks).toMatchObject([
      { kind: 'position', symbolId: TOYOTA, venue: 'LP-S1' },
    ])
    expect(stack.recon.breaks[0]?.detail).toContain('has explained it at every look since')
    expect(stack.kernel.broken).toEqual([TOYOTA])
  }, 60_000)
})

/**
 * The relayer keeps what it sent and no block took, and a start of it hands that in again. The
 * rest is on the chain or on its way there, the number of its next transaction is the chain's
 * to say, and the faucet's one grant per address is the token's own rule.
 */
describe('a restart of the relayer loses nothing', () => {
  let world: World
  let alice: DeskClient
  let bob: DeskClient

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    alice = await world.client('trader: alice')
    bob = await world.client('trader: bob')
    await world.goTo(world.at(0, 0.1))
    const result = await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 200n, slippageBps: 80n }),
      2_500,
    )
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    await world.chain.scheduler.advanceBy(3_000)
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('killed with a fill it had sent and no block yet: the block takes the fill, and the engine asks the chain', async () => {
    const { stack, chain } = world
    const result = await world.during(
      bob.order({ symbolId: FX, isBuy: true, size: 2_000n, slippageBps: 80n }),
      200,
    )
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    // Sent, and the relayer goes before the block that takes it.
    expect((await bob.position(FX)).size).toBe(0n)
    stack.kill('relayer')
    await chain.scheduler.advanceBy(4_000)
    expect((await bob.position(FX)).size).toBe(2_000n)
    // Nobody told the engine of the block. It asked the chain, and its books have the fill.
    expect(stack.engine.books.of(FX).client).toBe(2_000n)
    await booksBalance(world)
  })

  it('away: nothing is sent and the client is told. Back: it sends again, with the number the chain gives it', async () => {
    const { stack, chain } = world
    const refused = await world.during(
      bob.order({ symbolId: FX, isBuy: true, size: 1_000n, slippageBps: 80n }),
      1_500,
    )
    expect(refused).toMatchObject({ status: 'rejected', reason: 'FROZEN' })
    expect((await bob.position(FX)).size).toBe(2_000n)

    await stack.start('relayer')
    for (const size of [1_000n, 500n]) {
      const filled = await world.during(
        bob.order({ symbolId: FX, isBuy: true, size, slippageBps: 80n }),
        2_500,
      )
      expect(filled.status, filled.status === 'rejected' ? filled.detail : '').toBe('filled')
    }
    await chain.scheduler.advanceBy(2_000)
    expect((await bob.position(FX)).size).toBe(3_500n)
    // A new client gets the faucet's grant through the new relayer.
    const carol = await world.client('trader: carol')
    expect(await carol.free()).toBeGreaterThan(0n)
    await booksBalance(world)
  })

  it('killed with a fill that the node then forgot: the relayer that starts again hands it in once more, and it settles', async () => {
    const { stack, chain } = world
    const before = (await bob.position(FX)).size
    const result = await world.during(
      bob.order({ symbolId: FX, isBuy: true, size: 700n, slippageBps: 80n }),
      200,
    )
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    const hash = result.status === 'filled' ? result.fills[0]?.txHash : undefined
    expect(hash).toBeDefined()
    // The relayer goes before a block takes the fill, and the node forgets it.
    stack.kill('relayer')
    await chain.test.dropTransaction({ hash: hash ?? '0x' })
    await stack.start('relayer')
    // The new relayer found the fill written down, with no block that took it, and handed it in again.
    await chain.scheduler.advanceBy(4_000)
    expect((await bob.position(FX)).size).toBe(before + 700n)
    expect(stack.engine.books.of(FX).client).toBe(before + 700n)
    await booksBalance(world)
  })

  it("after all of it, the providers' statements agree with the desk's records line by line", async () => {
    await world.goTo(world.at(1, 0.01))
    await reconciles(world, 0)
    expect(await statesOf(world)).toEqual(INSTRUMENTS.map(() => SYMBOL_STATE.open))
  })
})

/**
 * What a service wrote down can be lost as a whole: a volume that is gone, a host that was
 * replaced. Then the service does not know what it knew, and the least it must do is notice.
 */
describe('an engine that has lost its record', () => {
  let world: World
  let alice: DeskClient
  let bob: DeskClient
  let kept = memoryStore()
  /** The engine's store, which the test can take away. */
  const volume: Store = {
    journal: (name) => kept.journal(name),
    slot: (name) => kept.slot(name),
    segments: (name) => kept.segments(name),
  }
  const said = (event: string) => world.lines.filter((line) => line.event === event)

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL, stores: { engine: volume } })
    alice = await world.client('trader: alice')
    bob = await world.client('trader: bob')
    await world.goTo(world.at(0, 0.1))
    // Bob trades with a session key, registered through the desk: the engine's record is where it is known.
    const session = await world.during(
      bob.startSession(localAccount('session key of bob'), 60_000_000_000n),
      1_500,
    )
    expect(session.status).toBe('success')
    for (const order of [
      { symbolId: FX, isBuy: true, size: 3_000n },
      { symbolId: TOYOTA, isBuy: true, size: 200n },
    ]) {
      const result = await world.during(alice.order({ ...order, slippageBps: 80n }), 2_500)
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    await world.chain.scheduler.advanceBy(5_000)
    await booksBalance(world)
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('finds that its books do not know what the chain and the providers hold, and opens nothing', async () => {
    const { stack, chain } = world
    expect(stack.engine.recovering).toBe(false)
    stack.kill('engine')
    kept = memoryStore()
    await stack.start('engine')
    await chain.scheduler.advanceBy(20_000)

    expect(stack.engine.books.journal).toHaveLength(0)
    expect(stack.engine.recovering).toBe(true)
    expect(
      said('the books do not balance: nothing is opened until they do').at(-1)?.fields,
    ).toEqual({ service: 'engine', symbols: [FX, TOYOTA] })
    // Bob's order is signed by his session key. The engine that lost its record has read the chain's
    // events from the deployment on, and knows the key again: the order is answered for what the engine
    // is doing, and not refused as signed by nobody. The contract registers a key once, so a key that the
    // engine forgot for good could never sign again.
    const opening = await world.during(
      bob.order({ symbolId: SONY, isBuy: true, size: 100n, slippageBps: 80n }),
      1_500,
    )
    expect(opening).toMatchObject({ status: 'rejected', reason: 'CLOSE_ONLY' })
    // It stays that way: nothing here mends books by itself.
    await chain.scheduler.advanceBy(120_000)
    expect(stack.engine.recovering).toBe(true)
    expect((await bob.position(SONY)).size).toBe(0n)
  })
})

/**
 * A restart reads what happened since the state was last written down, and no more.
 *
 * From a finding of the independent review. The engine's journal was its books and only grew:
 * 2,344 bytes an order. At 60,000 orders a start took more memory than the process may have,
 * and from then on no engine could start. Now the engine writes its books, its lots, its
 * figures and its scores down whole at the turn of every simulated day and begins a new part
 * of its journal. A start reads that state and the part since.
 */
describe('an engine whose journal has parts', () => {
  let world: World
  let alice: DeskClient
  const kept = memoryStore()
  const said = (event: string) => world.lines.filter((line) => line.event === event)
  const parts = (): number[] => kept.segments('engine').list()
  const buy = async (symbolId: number, size: bigint): Promise<void> => {
    const result = await world.during(
      alice.order({ symbolId, isBuy: true, size, slippageBps: 80n }),
      2_500,
    )
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
  }
  /** Stops the engine as a crash does and starts another on what the first wrote down. */
  const startAgain = async (): Promise<void> => {
    world.stack.kill('engine')
    await world.chain.scheduler.advanceBy(2_000)
    await world.stack.start('engine')
    await world.chain.scheduler.advanceBy(2_000)
    expect(world.stack.engine.recovering).toBe(false)
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL, stores: { engine: kept } })
    alice = await world.client('trader: alice')
    await world.goTo(world.at(0, 0.1))
    await buy(FX, 3_000n)
    await buy(TOYOTA, 200n)
    await world.chain.scheduler.advanceBy(35_000)
    await booksBalance(world)
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('writes its state down at the turn of the day and begins a new part of its journal', async () => {
    const { stack } = world
    expect(parts()).toEqual([0])
    const entries = stack.engine.books.journal.length
    expect(entries).toBeGreaterThan(1)
    await world.goTo(world.at(1, 0.1))
    expect(
      said('the engine wrote its state down and began a new part of its journal'),
    ).toHaveLength(1)
    expect(parts()).toEqual([0, 1])
    // The entries of day 0 are in the figures now, and no longer in memory.
    expect(stack.engine.books.journal.length).toBeLessThan(entries)
    expect(stack.engine.books.of(TOYOTA).client).toBe(200n)
    await buy(TOYOTA, 100n)
    await world.chain.scheduler.advanceBy(5_000)
    await booksBalance(world)
  })

  it('comes back from the written state and the part since, with the executions of the day before', async () => {
    const { stack } = world
    const old = stack.engine
    const before = {
      toyota: old.books.of(TOYOTA),
      fx: old.books.of(FX),
      fxInventory: old.inventory.sizeOf(FX),
      dayZero: old.executions(world.at(0, 0), world.at(1, 0)),
      dayOne: old.executions(world.at(1, 0), world.at(2, 0)),
    }
    expect(before.dayZero.length).toBeGreaterThan(0)
    expect(before.dayOne.length).toBeGreaterThan(0)
    await startAgain()

    expect(stack.engine).not.toBe(old)
    expect(stack.engine.books.journal).toEqual(old.books.journal)
    expect(stack.engine.books.of(TOYOTA).client).toBe(300n)
    expect(stack.engine.books.of(TOYOTA).hedge).toEqual(before.toyota.hedge)
    expect(stack.engine.books.of(FX).own).toEqual(before.fx.own)
    expect(stack.engine.inventory.sizeOf(FX)).toBe(before.fxInventory)
    // What reconciliation asks the engine for: the day that is over, and the one that runs.
    expect(stack.engine.executions(world.at(0, 0), world.at(1, 0))).toEqual(before.dayZero)
    expect(stack.engine.executions(world.at(1, 0), world.at(2, 0))).toEqual(before.dayOne)
    await booksBalance(world)
    // And it trades on: the next entry is in the books of the engine that started.
    await buy(TOYOTA, 100n)
    await world.chain.scheduler.advanceBy(5_000)
    expect(stack.engine.books.of(TOYOTA).client).toBe(400n)
    await booksBalance(world)
  })

  it('needs no part from before the written state, and says so when it is asked for what was in one', async () => {
    const { stack } = world
    // The first part of the journal is gone, as it will be once it is older than the engine keeps parts.
    kept.segments('engine').dropBelow(1)
    expect(parts()).toEqual([1])
    await startAgain()
    expect(stack.engine.books.of(TOYOTA).client).toBe(400n)
    expect(stack.engine.books.of(FX).client).toBe(3_000n)
    await booksBalance(world)
    // An empty answer would read as "the desk traded nothing that day". The engine says that it does not know.
    expect(() => stack.engine.executions(world.at(0, 0), world.at(1, 0))).toThrow(NoLongerKeptError)
    expect(stack.engine.executions(world.at(1, 0), world.at(2, 0)).length).toBeGreaterThan(0)
  })

  it('keeps writing its state down, a part a day, and drops the parts it no longer keeps', async () => {
    // Twelve more simulated days with a fill each: more days than the engine keeps parts for. A day on
    // which nothing is written into the journal begins no part.
    for (let day = 2; day <= 13; day += 1) {
      await world.goTo(world.at(day, 0.02))
      await buy(FX, 1_000n)
    }
    const there = parts()
    expect(there.at(-1)).toBe(13)
    expect(there).toHaveLength(9)
    expect(world.stack.engine.books.of(FX).client).toBe(15_000n)
    await world.chain.scheduler.advanceBy(35_000)
    await startAgain()
    expect(world.stack.engine.books.of(TOYOTA).client).toBe(400n)
    expect(world.stack.engine.books.of(FX).client).toBe(15_000n)
    await booksBalance(world)
  }, 240_000)
})

/**
 * The simulated providers answer every hedge order, and the orders are anybody's to send. So
 * the venue's records are in parts too, with the accounts written down whole between them: a
 * simulator that starts reads the accounts and the part since, however long the desk has run.
 */
describe("a simulator whose venue's journal has parts", () => {
  let world: World
  let alice: DeskClient
  const kept = memoryStore()
  const parts = (): number[] => kept.segments('venue').list()
  const accounts = () => LPS.map((lp) => world.stack.simulator.venue.accountOf(lp.id))
  const statements = (day: number) =>
    LPS.map((lp) => world.stack.simulator.venue.statementOf(lp.id, day))
  const buy = async (symbolId: number, size: bigint): Promise<void> => {
    const result = await world.during(
      alice.order({ symbolId, isBuy: true, size, slippageBps: 80n }),
      2_500,
    )
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
  }
  /** Stops the simulator as a crash does and starts another on what the first wrote down. */
  const startAgain = async (): Promise<void> => {
    const old = world.stack.simulator
    world.stack.kill('simulator')
    await world.chain.scheduler.advanceBy(2_000)
    await world.stack.start('simulator')
    await world.chain.scheduler.advanceBy(2_000)
    expect(world.stack.simulator).not.toBe(old)
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL, stores: { simulator: kept } })
    alice = await world.client('trader: alice')
    await world.goTo(world.at(0, 0.1))
    await buy(FX, 3_000n)
    await buy(TOYOTA, 200n)
    await world.chain.scheduler.advanceBy(35_000)
    await booksBalance(world)
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('writes the accounts down once the day is over and begins a new part of its journal', async () => {
    expect(parts()).toEqual([0])
    expect(kept.slot('venue-state').read()).toBeUndefined()
    await world.goTo(world.at(1, 0.1))
    // The first look at an account on the new day closed day 0, and the accounts were written down then.
    expect(parts()).toEqual([0, 1])
    expect(kept.slot<{ part: number }>('venue-state').read()?.part).toBe(1)
    await buy(TOYOTA, 100n)
    await world.chain.scheduler.advanceBy(5_000)
    await booksBalance(world)
    await reconciles(world, 0)
  })

  it('comes back from the accounts as written and the part since, with what it made of every order', async () => {
    const before = {
      accounts: accounts(),
      dayZero: statements(0),
      first: world.stack.simulator.venue.reportOfOrder('LP-S1', 'h2'),
    }
    expect(before.first?.status).toBe('filled')
    await startAgain()

    expect(accounts()).toEqual(before.accounts)
    expect(statements(0)).toEqual(before.dayZero)
    // An order of the day before is in a part that is kept: the provider still says what it made of it.
    expect(world.stack.simulator.venue.reportOfOrder('LP-S1', 'h2')).toEqual(before.first)
    expect(heldAtProviders(world, TOYOTA)).toBe(300n)
    await booksBalance(world)
    expect(await statesOf(world)).toEqual(INSTRUMENTS.map(() => SYMBOL_STATE.open))
    // And it trades on. The day's statement is written by the simulator that started in the middle of it.
    await buy(TOYOTA, 100n)
    await world.chain.scheduler.advanceBy(5_000)
    await booksBalance(world)
    await world.goTo(world.at(2, 0.05))
    await reconciles(world, 1)
  })

  it('needs no part from before the written accounts', async () => {
    // The parts before the current one are gone, as they will be once they are older than the venue keeps.
    const current = parts().at(-1) ?? 0
    kept.segments('venue').dropBelow(current)
    expect(parts()).toEqual([current])
    const before = accounts()
    await startAgain()
    expect(accounts()).toEqual(before)
    expect(heldAtProviders(world, TOYOTA)).toBe(400n)
    expect(heldAtProviders(world, FX)).toBe(3_000n)
    await booksBalance(world)
    await buy(FX, 1_000n)
    await world.chain.scheduler.advanceBy(5_000)
    await booksBalance(world)
    await world.goTo(world.at(3, 0.05))
    await reconciles(world, 2)
  })

  it('keeps writing the accounts down, a part a day, and drops the parts it no longer keeps', async () => {
    // Twelve more simulated days with a fill each: more days than the venue keeps parts for.
    for (let day = 3; day <= 14; day += 1) {
      await world.goTo(world.at(day, 0.02))
      await buy(FX, 1_000n)
    }
    const there = parts()
    expect(there).toHaveLength(9)
    await world.chain.scheduler.advanceBy(35_000)
    await startAgain()
    expect(heldAtProviders(world, TOYOTA)).toBe(400n)
    expect(heldAtProviders(world, FX)).toBe(16_000n)
    await booksBalance(world)
    // The statement of a day long over is no longer kept, and the provider says so: an empty answer
    // would read as a day without a trade.
    expect(() => world.stack.simulator.venue.statementOf('LP-S1', 0)).toThrow('no longer keeps')
    await world.goTo(world.at(15, 0.05))
    await reconciles(world, 14)
  }, 240_000)
})

/**
 * A provider keeps what it made of an order for some days. An engine that asks about an order
 * that got no answer, later than that, is told so: "it never took such an order" would not be
 * what the provider knows. The engine cannot learn from the order what became of it. The
 * provider's account still shows it.
 */
describe('a provider that no longer keeps what it made of an order the engine asks about', () => {
  let world: World
  let alice: DeskClient
  /** Whether the answer to the engine's next order is lost on its way back. */
  let loseAnswer = false
  /** Whether the providers answer a question about an order as one that is older than they keep. */
  let forgotten = false
  /** What the provider executed of the order whose answer was lost. */
  let lost = 0n
  const said = (event: string) => world.lines.filter((line) => line.event === event)

  beforeAll(async () => {
    world = await startWorld({
      volatility: STILL,
      engineVenue: (inner) => ({
        ...inner,
        execute: async (order) => {
          const done = await inner.execute(order)
          if (!loseAnswer || !done.record) return done
          loseAnswer = false
          lost = done.record.size
          throw new Error('the connection was lost before an answer came')
        },
        orderOf: (venue, orderId, sentAtMs) => {
          if (!forgotten) return inner.orderOf(venue, orderId, sentAtMs)
          const gone = new Error(`${venue} no longer keeps what it made of the orders of that time`)
          gone.name = 'NoLongerKeptError'
          return Promise.reject(gone)
        },
      }),
    })
    alice = await world.client('trader: alice')
    await world.goTo(world.at(0, 0.1))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('writes the order down as one that nothing is known of, and reconciliation finds what the provider holds', async () => {
    const { stack, chain } = world
    loseAnswer = true
    forgotten = true
    // Five board lots: an order of that size is hedged before it is filled. The answer of the first
    // provider that executes is lost, and the engine goes on with what it knows: the next provider, or no fill.
    await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 500n, slippageBps: 80n }),
      4_000,
    )
    expect(lost).toBeGreaterThan(0n)
    await chain.scheduler.advanceBy(3_000)
    // The engine asked once, was told, and asks no more: asking again would find the same.
    const told = said(
      'a provider no longer keeps what it made of a hedge order that got no answer: its account shows whether it was executed',
    )
    expect(told).toHaveLength(1)
    expect(told[0]?.fields).toMatchObject({ symbolId: TOYOTA })
    await chain.scheduler.advanceBy(5_000)
    expect(told).toHaveLength(1)

    // The provider did execute it. Its account holds shares that the desk's books do not.
    expect(heldAtProviders(world, TOYOTA) - stack.engine.books.hedgeTotal(TOYOTA)).toBe(lost)
    // Reconciliation holds the books against the providers at its next look, ten minutes later at the
    // most. A difference that is found twice closes the stock in the kernel, and a person looks at the
    // provider's account.
    const found = await world.during(stack.recon.recheck(), 8_000)
    expect(found.map((one) => one.symbolId)).toEqual([TOYOTA])
    expect(stack.kernel.broken).toEqual([TOYOTA])
    const refused = await world.during(
      alice.order({ symbolId: TOYOTA, isBuy: true, size: 100n, slippageBps: 80n }),
      3_000,
    )
    expect(refused.status).toBe('rejected')
  })
})

/**
 * A lock of an order that only reduces, and that the market left unfilled, is counted against its
 * account apart from the misses that close an account to opening, and its position takes no new lock
 * for ten seconds. The kernel writes both down, so a kernel that starts in those seconds holds the
 * position as the one before it did.
 */
describe('a restart of the risk kernel, and a position whose reducing lock missed', () => {
  let world: World
  let alice: DeskClient

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    alice = await world.client('trader: alice', 20_000n)
    // On day 1 Sony falls five ticks a second for twelve seconds.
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

  it('still counts the miss after the restart, and the position still takes no new lock for those seconds', async () => {
    const { stack, chain } = world
    await world.goTo(world.at(1, 0.1) + 1_100)
    // A worst price three basis points under the price, while the stock falls faster than that.
    const sell = { symbolId: SONY, isBuy: false, size: 100n, slippageBps: 3n, reduceOnly: true }
    const missed = await world.during(alice.order(sell), 2_800)
    expect(missed).toMatchObject({ status: 'rejected', reason: 'PRICE_MOVED' })

    stack.kill('kernel')
    await stack.start('kernel')
    await chain.scheduler.advanceBy(1_000)
    // The kernel that started holds the position as the one before it did, and has the miss counted.
    const paused = await world.during(alice.order(sell), 2_000)
    expect(paused).toMatchObject({ status: 'rejected', reason: 'RATE_LIMIT' })
    expect(paused.status === 'rejected' ? paused.detail : '').toContain(
      'The position takes no new lock for',
    )
    expect(stack.kernel.lockMisses(alice.address)).toEqual({ opening: 0, reducing: 1 })
    // The seconds are over, and the stock stands still again: the next order is locked and filled.
    await world.goTo(world.at(1, 0.1) + 20_000)
    const filled = await world.during(alice.order(sell), 4_000)
    expect(filled.status, filled.status === 'rejected' ? filled.detail : '').toBe('filled')
    await chain.scheduler.advanceBy(2_000)
    expect((await alice.position(SONY)).size).toBe(500n)
    await booksBalance(world)
  }, 60_000)
})

/**
 * Requests to close are answered two at a time and four in any minute, in turns. The kernel
 * writes down when it began each answer of the last minute, so a kernel that starts again in the
 * middle of a burst of requests holds the same pace: it does not begin another four at once.
 */
describe('a restart of the risk kernel in the middle of a burst of requests to close', () => {
  let world: World
  let clients: DeskClient[]
  /** The moment at which the engine handed the relayer each answer to a request. */
  const answers: number[] = []

  beforeAll(async () => {
    world = await startWorld({
      volatility: STILL,
      engineRelay: (inner): RelayApi => ({
        ...inner,
        submit: (request) => {
          if (request.label === 'closeOnRequest') answers.push(world.chain.scheduler.now())
          return inner.submit(request)
        },
      }),
    })
    clients = []
    for (let index = 0; index < 8; index += 1) {
      const client = await world.client(`trader: asks ${index}`)
      await world.chain.fundEth(client.address, '1')
      clients.push(client)
    }
    await world.goTo(world.at(0, 0.1))
    for (const client of clients) {
      const opened = await world.during(
        client.order({ symbolId: FX, isBuy: true, size: 1_000n, slippageBps: 80n }),
        3_000,
      )
      expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    }
    await world.chain.scheduler.advanceBy(5_000)
  }, 240_000)

  afterAll(async () => {
    await world.stop()
  })

  it('begins no more answers in the minute than the kernel before it had left', async () => {
    const { stack, chain } = world
    // Every one of them asks the contract itself, in the same second, with its own gas.
    await Promise.all(
      clients.map((client) =>
        chain.wallet(client.account).writeContract({
          address: chain.deployment.contracts.settlement,
          abi: settlementAbi,
          functionName: 'requestClose',
          args: [BigInt(FX)],
          account: client.account,
          chain: null,
        }),
      ),
    )
    // The kernel hears of them within half a minute, and begins four in its first seconds.
    for (let waited = 0; answers.length < 4 && waited < 60; waited += 1) {
      await chain.scheduler.advanceBy(1_000)
    }
    expect(answers).toHaveLength(4)
    const first = answers[0] ?? 0
    stack.kill('kernel')
    await stack.start('kernel')
    // Until a minute after the first answer was begun, the kernel that started begins none.
    await world.goTo(first + 55_000)
    expect(answers).toHaveLength(4)
    // After that, the rest, at the same pace.
    await world.goTo(first + 75_000)
    expect(answers.length).toBeGreaterThan(4)
    expect(answers.length).toBeLessThanOrEqual(8)
    await world.goTo(first + 150_000)
    for (const client of clients) expect((await client.position(FX)).size).toBe(0n)
    await booksBalance(world)
  }, 120_000)
})

/**
 * What the engine has heard of a position, and a node that is behind.
 *
 * The engine closes its hedge for a request to close only on a reading of the position that is no
 * older than the newest event of it that the engine has heard. What an engine heard is not heard again
 * by the one that starts after it: the watch carries on from where it had read. So an engine that
 * starts holds every reading to the newest block that the one before it had heard.
 */
describe('an engine that starts again, and a node that is behind', () => {
  let world: World
  const lag: { block: bigint | undefined } = { block: undefined }
  const said = (event: string) => world.lines.filter((line) => line.event === event)

  beforeAll(async () => {
    world = await startWorld({
      volatility: STILL,
      reached: (chain) => lagging(chain, 'engine', lag),
    })
    await world.goTo(world.at(0, 0.1))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('closes nothing on a reading older than what the engine before it had heard', async () => {
    const { stack, chain } = world
    const alice = await world.client('trader: alice')
    const opened = await world.during(
      alice.order({ symbolId: FX, isBuy: true, size: 1_000n, slippageBps: 100n }),
      3_000,
    )
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    await chain.scheduler.advanceBy(2_000)
    // Alice asks the desk to close and takes it back while the kernel is away.
    stack.kill('kernel')
    const asked = await world.during(alice.requestClose(FX), 1_500)
    await chain.scheduler.advanceBy(3_000)
    const back = await world.during(alice.requestClose(FX, false), 1_500)
    // The engine reads the chain's events, as it does every ten minutes, and hears of both. Then it goes.
    await world.during(stack.engine.lookForExits(), 1_000)
    stack.kill('engine')
    await chain.scheduler.advanceBy(2_000)
    await world.during(stack.start('engine'), 3_000)
    await world.during(stack.start('kernel'), 3_000)
    await chain.scheduler.advanceBy(3_000)
    expect(stack.engine.recovering).toBe(false)

    // The engine that started has heard nothing of Alice's position itself. Its reading comes from the
    // block in which the request stood.
    const hedged = world.hedged(FX)
    lag.block = asked.blockNumber
    await world.during(stack.engine.closeOnRequest(alice.address, BigInt(FX), 1_000n), 6_000)
    lag.block = undefined
    await chain.scheduler.advanceBy(2_000)
    // The position stands, and no hedge was closed for it.
    expect((await alice.position(FX)).size).toBe(1_000n)
    expect(world.hedged(FX)).toBe(hedged)
    // The reading was older than the newest block whose events the engine before had heard.
    const refused = said(
      'a reading of a position is older than an event of it that the engine has heard: no close on request is made on it',
    ).at(-1)?.fields
    expect(refused).toMatchObject({ readBlock: asked.blockNumber })
    expect(refused?.heard).toBeGreaterThanOrEqual(back.blockNumber)
    await booksBalance(world)
  })
})
