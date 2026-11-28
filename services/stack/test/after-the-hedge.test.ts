import { budgetShareUnits, STOCKS, tickSize, type Px } from '@desk/params'
import type { RelayApi } from '@desk/relayer'
import {
  FORCED_ACTION,
  hashFill,
  hashForced,
  hedgeRefOf,
  PATH,
  REDUCTION_LOCK,
  settlementAbi,
  type Fill,
  type Forced,
  type ForcedActionId,
} from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { decodeFunctionData, keccak256 } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient, StackOptions } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const TOYOTA = 3
const SYMBOL = BigInt(TOYOTA)
const USD = 1_000_000n
const TICKS = STOCKS[0]?.tickTable ?? 'narrow'
const onTick = (px: Px): Px => px - (px % tickSize(px, TICKS))
const YEN = 10_000n
/** The calls of the desk's own that name the account they act on first. */
const ON_AN_ACCOUNT = new Set([
  'lockReduction',
  'forceReduce',
  'lockBudgetReduction',
  'reduceForBudget',
  'lockCloseOnRequest',
  'closeOnRequest',
])

/**
 * The two moments between the desk's hedge and its fill at which a test can act as a client.
 *
 * `just` acts right before the engine hands a call of a name, for an account, to the relayer: for
 * a fill, both keys have signed it by then. `during` acts while the engine's next order in a symbol
 * is with a provider: it is executed, and the engine has no answer yet, so nothing is signed. Each
 * acts once.
 */
function between(): {
  readonly just: (label: string, client: DeskClient, act: () => Promise<void>) => void
  readonly during: Map<number, () => Promise<void>>
  readonly options: Pick<StackOptions, 'engineVenue' | 'engineRelay'>
} {
  const before = new Map<string, () => Promise<void>>()
  const during = new Map<number, () => Promise<void>>()
  return {
    just: (label, client, act) => {
      before.set(`${label}:${client.address.toLowerCase()}`, act)
    },
    during,
    options: {
      engineVenue: (inner) => ({
        ...inner,
        execute: async (order) => {
          const done = await inner.execute(order)
          const act = during.get(Number(order.symbolId))
          if (act) {
            during.delete(Number(order.symbolId))
            await act()
          }
          return done
        },
      }),
      engineRelay: (inner): RelayApi => ({
        ...inner,
        submit: async (request) => {
          if (ON_AN_ACCOUNT.has(request.label)) {
            const { args } = decodeFunctionData({ abi: settlementAbi, data: request.data })
            const account: unknown = args[0]
            const key =
              typeof account === 'string' ? `${request.label}:${account.toLowerCase()}` : ''
            const act = before.get(key)
            if (act) {
              before.delete(key)
              await act()
            }
          }
          return inner.submit(request)
        },
      }),
    },
  }
}

/**
 * What a client can do between the desk's hedge and its fill.
 *
 * Where the desk acts on a position without an order, it closes its hedge before its fill
 * reaches the chain. Whatever the position's owner could do in between to make that fill fail
 * cost the desk a round trip at its providers, and the owner could do it again. The lock of an
 * order closed the first such move. Three were left:
 *
 * - taking a request to close back after the desk had closed its hedge for it;
 * - adding margin after the desk had closed its hedge for a forced reduction;
 * - adding margin after the desk had closed its hedge for a reduction for the budget, which is
 *   played further down, on a desk of its own.
 *
 * Each is played here at the moment it works: the client's transaction is in a block after the
 * hedge and before the fill. A client with test ETH of its own can send it there.
 */
describe('between the hedge and the fill of what the desk does without an order', () => {
  let world: World
  let alice: DeskClient
  let bob: DeskClient
  let carol: DeskClient
  let dave: DeskClient
  /** The close of the stock's day session on day 1. */
  let close: number
  const { just, during, options } = between()
  /** The symbols that the risk kernel has no price of its own for, while the engine has one. */
  const unseen = new Set<number>()

  const said = (event: string) => world.lines.filter((line) => line.event === event)
  const sent = (label: string): number =>
    said('transaction sent').filter((line) => line.fields.label === label).length
  const forcedOf = async (client: DeskClient) =>
    (await world.forced()).filter((one) => one.account === client.address)

  beforeAll(async () => {
    world = await startWorld({
      kernelView: (inner) =>
        new Proxy(inner, {
          get: (target, name) => {
            if (name === 'mark') {
              return (symbolId: number) => {
                const mark = target.mark(symbolId)
                return unseen.has(symbolId) ? { ...mark, px: null } : mark
              }
            }
            const value: unknown = Reflect.get(target, name, target)
            return typeof value === 'function'
              ? (value as (...args: never[]) => unknown).bind(target)
              : value
          },
        }),
      ...options,
    })
    const { market } = world.stack.simulator
    alice = await world.client('trader: alice')
    bob = await world.client('trader: bob')
    carol = await world.client('trader: carol')
    dave = await world.client('trader: dave')
    close = world.at(1, 0.6)
    // Day 1: the stock is back at the close of day 0 soon after its open and falls 4% in a straight line
    // through the day session. A long at full leverage will not reach tomorrow's band.
    const base = market.dayOf(TOYOTA, 0).closePx
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: TOYOTA,
      day: 1,
      waypoints: [
        { at: 0, px: market.dayOf(TOYOTA, 0).nextOpenPx },
        { at: 0.02, px: base },
        { at: 0.5, px: onTick((base * 96n) / 100n) },
      ],
      quiet: true,
    })
    await world.goTo(world.at(1, 0.03))
    for (const [client, order] of [
      [alice, { symbolId: TOYOTA, isBuy: true, size: 100n }],
      [bob, { symbolId: TOYOTA, isBuy: true, size: 100n }],
      [carol, { symbolId: TOYOTA, isBuy: true, size: 100n }],
      [dave, { symbolId: FX, isBuy: true, size: 20_000n }],
    ] as const) {
      const result = await world.during(client.order({ ...order, slippageBps: 80n }), 4_000)
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    await world.chain.scheduler.advanceBy(35_000)
    expect(await world.booksBalance()).toBe(true)
  }, 180_000)

  afterAll(async () => {
    await world.stop()
  })

  it('a request to close that is taken back while the desk closes its hedge: the fill settles all the same', async () => {
    const { chain, stack } = world
    const hedged = world.hedged(FX)
    const asked = await world.during(dave.requestClose(FX), 2_500)
    expect(asked.status).toBe('success')
    let between: { requestedAt: number; takenBackAt: number; hedged: bigint } | undefined
    during.set(FX, async () => {
      // The provider has executed the desk's order. Dave's taking back is in a block before the engine has
      // the answer, and two more seconds go by: by its own clock the engine would date its fill after it.
      const taken = await dave.requestClose(FX, false)
      expect(taken.status).toBe('success')
      await chain.scheduler.sleep(2_000)
      const position = await stack.reader.position(dave.address, BigInt(FX))
      between = {
        requestedAt: position.closeRequestedAt,
        takenBackAt: position.closeTakenBackAt,
        hedged: world.hedged(FX),
      }
    })
    // The kernel hears of the request with its next look at the chain's events, and has the engine close.
    await chain.scheduler.advanceBy(45_000)
    if (!between) throw new Error('the desk did not answer the request')
    // In between no request stood, the contract knew when it was taken back, and the hedge was closed.
    expect(between.requestedAt).toBe(0)
    expect(between.takenBackAt).toBeGreaterThan(0)
    expect(between.hedged).toBe(hedged - 20_000n)

    // The close was locked while the request stood, before its hedge, and its fill settled under the lock.
    expect((await dave.position(FX)).size).toBe(0n)
    expect(said('a forced action did not settle')).toEqual([])
    expect(said('the risk kernel did not sign a forced action')).toEqual([])
    // Nothing was put back at the providers: the books, the chain and the providers agree.
    expect(world.hedged(FX)).toBe(hedged - 20_000n)
    expect(stack.engine.books.of(FX).own.error).toBe(0n)
    expect(await world.booksBalance()).toBe(true)
    // And the desk closes nothing more for a request that no longer stands: the lock and its fill, once each.
    const signed = said('forced action signed').filter(
      (line) => line.fields.account === dave.address,
    )
    expect(signed.map((line) => line.fields.action)).toEqual([
      FORCED_ACTION.lockCloseOnRequest,
      FORCED_ACTION.closeOnRequest,
    ])
  })

  it("no lock is signed on the engine's word: the risk kernel holds it to its own rule, its own price and its own clock", async () => {
    const { stack, chain } = world
    const { kernel, domains } = stack
    const price = stack.engine.markOf(TOYOTA).px
    const fxRate = stack.engine.markOf(FX).px
    if (price === null || fxRate === null) throw new Error('the engine has no price')
    const signedBefore = said('forced action signed').length
    let nonce = 900n
    /** What an engine could hand the kernel for alice's position, which meets the rule: tomorrow's band is not announced yet. */
    const ask = async (action: ForcedActionId, change: Partial<Fill> = {}) => {
      const forced: Forced = {
        action,
        account: alice.address,
        symbolId: SYMBOL,
        nonce: (nonce += 1n),
      }
      const issuedAt = BigInt(Math.floor(chain.scheduler.now() / 1_000))
      const fill: Fill = {
        orderHash: hashForced(domains.settlement, forced),
        price,
        size: 10n,
        fxRate,
        path: 0,
        hedgeRef: hedgeRefOf([]),
        issuedAt,
        deadline: issuedAt + 30n,
        ...change,
      }
      const deskSig = await chain.operators.deskSigner.sign({
        hash: hashFill(domains.settlement, fill),
      })
      return world.during(kernel.cosignForced({ forced, fill, deskSig, hedge: [] }), 1_500)
    }
    const now = (): bigint => BigInt(Math.floor(chain.scheduler.now() / 1_000))
    const notCalledFor = {
      ok: false,
      detail: 'The reduction is larger than the position calls for.',
    }
    const notInTime = { ok: false, detail: 'The fill was not issued in time.' }

    // Its own rule: the position is not under-margined, so there is nothing to lock.
    expect(await ask(FORCED_ACTION.lockReduction)).toMatchObject(notCalledFor)
    // Its own clock. A lock is dated with the engine's reading of the chain and may be some seconds old,
    // as long as its time is not over. The fill of a reduction is dated when it is made.
    expect(
      await ask(FORCED_ACTION.lockReduction, { issuedAt: now() - 5n, deadline: now() + 25n }),
    ).toMatchObject(notCalledFor)
    expect(
      await ask(FORCED_ACTION.lockReduction, { issuedAt: now() - 31n, deadline: now() - 1n }),
    ).toMatchObject(notInTime)
    expect(
      await ask(FORCED_ACTION.forceReduce, {
        path: PATH.hedgeFirst,
        issuedAt: now() - 5n,
        deadline: now() + 25n,
      }),
    ).toMatchObject(notInTime)
    // A lock rests on no execution, and says so.
    await expect(ask(FORCED_ACTION.lockReduction, { hedgeRef: keccak256('0x01') })).rejects.toThrow(
      'the lock of a reduction has no hedge',
    )
    // Its own price. A lock's price is held against the kernel's mark and against nothing else, so a
    // kernel that has no mark signs no lock: under a lock a reduction goes ahead whatever the margin is.
    unseen.add(TOYOTA)
    expect(await ask(FORCED_ACTION.lockReduction)).toMatchObject({
      ok: false,
      detail: 'The risk kernel has no price of its own to lock a reduction at.',
    })
    unseen.delete(TOYOTA)
    // The same without a price for the rate that the loss converts at.
    unseen.add(FX)
    expect(await ask(FORCED_ACTION.lockReduction)).toMatchObject({
      ok: false,
      detail: 'The risk kernel has no price of its own to lock a reduction at.',
    })
    unseen.delete(FX)

    expect(said('forced action signed')).toHaveLength(signedBefore)
    expect(sent('lockReduction')).toBe(0)
    expect((await alice.position(TOYOTA)).size).toBe(100n)
  })

  it('margin that lands before the lock of a reduction stops it, and margin that lands after it does not', async () => {
    const { chain, stack } = world
    // The band is announced a minute and a half before the close: all three longs are short of it.
    await world.goTo(close - 75_000)
    for (const client of [alice, bob, carol]) {
      expect(await world.shortOf(client, TOYOTA, 'next')).toBeGreaterThan(0n)
    }
    expect(await world.forced()).toEqual([])
    const margin = (await bob.position(TOYOTA)).margin
    const hedged = world.hedged(TOYOTA)

    // Alice adds margin as the desk is about to lock her reduction: in time, if only just.
    just('lockReduction', alice, async () => {
      expect((await alice.addMargin(TOYOTA, 300n * USD)).status).toBe('success')
    })
    // Bob adds his after the lock, when the desk has closed its hedge for him and is about to send the fill.
    let between: { units: bigint; until: number; hedged: bigint; short: bigint } | undefined
    just('forceReduce', bob, async () => {
      expect((await bob.addMargin(TOYOTA, 300n * USD)).status).toBe('success')
      const position = await stack.reader.position(bob.address, SYMBOL)
      between = {
        units: position.reduceUnits,
        until: position.reduceUntil,
        hedged: world.hedged(TOYOTA),
        short: await world.shortOf(bob, TOYOTA, 'next'),
      }
    })
    // Carol does nothing.
    await world.goTo(close + 5_000)

    // Alice: the lock was refused, nothing was hedged for her, and her position is whole.
    expect((await alice.position(TOYOTA)).size).toBe(100n)
    expect(await forcedOf(alice)).toEqual([])
    expect(
      said('a reduction was not locked').filter((line) => line.fields.account === alice.address),
    ).toMatchObject([{ fields: { why: 'NotReducible' } }])

    // Bob: when his margin landed the lock stood, the hedge was closed, and his margin reached the band again.
    if (!between) throw new Error("the desk did not send a fill of bob's reduction")
    expect(between.units).toBeGreaterThan(0n)
    expect(between.until).toBeGreaterThan(Math.floor(chain.scheduler.now() / 1_000) - 60)
    expect(between.short).toBeLessThanOrEqual(0n)
    // The reduction went ahead as it was locked: bob gave up what carol gave up, who did nothing.
    const [ofBob, ofCarol] = [await forcedOf(bob), await forcedOf(carol)]
    expect(ofBob).toHaveLength(1)
    expect(ofCarol).toHaveLength(1)
    expect(ofBob[0]?.size).toBe(ofCarol[0]?.size)
    expect(between.hedged).toBeLessThanOrEqual(hedged - (ofBob[0]?.size ?? 0n))
    const [bobs, carols] = [await bob.position(TOYOTA), await carol.position(TOYOTA)]
    expect(bobs.size).toBe(carols.size)
    expect(bobs.size).toBeLessThan(100n)
    // What he added stays with what is left of his position.
    expect(bobs.margin - carols.margin).toBeGreaterThan(298n * USD)
    expect(bobs.margin - carols.margin).toBeLessThan(302n * USD)
    expect(bobs.margin).toBeGreaterThan(margin)
    // The lock is spent: one fill ends it.
    expect((await stack.reader.position(bob.address, SYMBOL)).reduceUntil).toBe(0)

    // Two locks reached the chain and two reductions, and no hedge was put back at a provider.
    expect(sent('lockReduction')).toBe(2)
    expect(sent('forceReduce')).toBe(2)
    expect(said('a forced action did not settle')).toEqual([])
    expect(stack.engine.books.of(TOYOTA).own.error).toBe(0n)
    expect(world.hedged(TOYOTA)).toBe(hedged - (ofBob[0]?.size ?? 0n) - (ofCarol[0]?.size ?? 0n))
    expect(await world.booksBalance()).toBe(true)
    expect(await world.badDebts()).toEqual([])
  })
})

/**
 * The same for a reduction for the budget.
 *
 * A side that stands over its budget comes back by each position's share, and its clients have 75
 * seconds first: whoever adds the margin the desk names is left alone. After that the desk reduces
 * who still owes, and it closes its hedge before the fill reaches the chain. The contract takes such
 * a fill only while the side stands over, so margin that brought the side back inside between the
 * hedge and the fill made the fill fail, and the desk put its hedge back at its own cost.
 *
 * Here the shorts of a stock fill their side in the morning, the stock rises 80 yen, and the
 * announcement before the close leaves the side over. Ten of eleven add their margin in time. The
 * eleventh adds it while the provider has executed the desk's order for its reduction.
 */
describe('between the hedge and the fill of a reduction for the budget', () => {
  let world: World
  /** Nine accounts short 600 shares each, one short 100, and one that takes what is left. */
  let shorts: DeskClient[]
  let late: DeskClient
  let close: number
  const { during, options } = between()

  const said = (event: string) => world.lines.filter((line) => line.event === event)
  const sent = (label: string): number =>
    said('transaction sent').filter((line) => line.fields.label === label).length
  const used = () => world.stack.reader.budgetUsed(SYMBOL, 'short')
  const over = () => world.stack.kernel.glance().over.find((one) => one.symbolId === TOYOTA)
  /** The desk's reductions for the budget: they carry no fee. */
  const forBudget = async () => (await world.forced()).filter((one) => one.fee === 0n)

  beforeAll(async () => {
    world = await startWorld({
      volatility: { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 },
      ...options,
    })
    const { market } = world.stack.simulator
    shorts = []
    for (let index = 0; index < 11; index += 1) {
      shorts.push(await world.client(`bot: short ${index + 1}`, 10_000n))
    }
    const [first] = shorts
    if (!first) throw new Error('no account')
    late = first
    close = world.at(1, 0.6)
    // Day 1 stands at the base until the afternoon, rises 80 yen in two minutes, and stays there from
    // five and a half minutes before the close.
    const base = market.dayOf(TOYOTA, 0).closePx
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: TOYOTA,
      day: 1,
      waypoints: [
        { at: 0, px: base },
        { at: 0.35, px: base },
        { at: 0.415, px: base + 80n * YEN },
      ],
      quiet: true,
    })
    // The side is filled in the morning: board lots at full leverage, and a last one at the leverage
    // the desk says still fits.
    await world.goTo(world.at(1, 0.04))
    const sell = (client: DeskClient, size: bigint, marginBps?: bigint) =>
      world.during(
        client.order({
          symbolId: TOYOTA,
          isBuy: false,
          size,
          slippageBps: 60n,
          ...(marginBps === undefined ? {} : { marginBps }),
        }),
        2_500,
      )
    // One account's share of the budget is held against the scenario from the far end of the day's band: at
    // full leverage that is six board lots.
    for (const [index, client] of shorts.slice(0, 10).entries()) {
      const result = await sell(client, index < 9 ? 600n : 100n)
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    const last = shorts[10]
    if (!last) throw new Error('no eleventh account')
    let refused = await sell(last, 100n)
    for (let lots = 0; lots < 5 && refused.status === 'filled'; lots += 1) {
      refused = await sell(last, 100n)
    }
    if (refused.status !== 'rejected' || refused.minMarginBps === undefined) {
      throw new Error('the desk named no leverage that fits')
    }
    const fitted = await sell(last, 100n, refused.minMarginBps + 20n)
    expect(fitted.status, fitted.status === 'rejected' ? fitted.detail : '').toBe('filled')
  }, 240_000)

  afterAll(async () => {
    await world.stop()
  })

  it("margin that lands in the clients' time stops a reduction, and margin that lands after the hedge does not", async () => {
    const { stack } = world
    // Five minutes before the close the kernel announces tomorrow's band, and the side stands over.
    await world.goTo(close - 280_000)
    const terms = await stack.reader.terms(SYMBOL)
    const found = over()
    if (!found) throw new Error('the kernel does not show the side as over')
    expect(await used()).toBeGreaterThan(terms.budget)
    const cutOf = (client: DeskClient) => {
      const cut = found.cuts.find((one) => one.account === client.address)
      if (cut?.margin === undefined || cut.margin === null)
        throw new Error('no cut for the account')
      return { units: cut.units, margin: cut.margin }
    }

    // Ten of the eleven add the margin the desk names while they have their time. The side still stands
    // over, by what the eleventh owes.
    for (const client of shorts.slice(1)) {
      const added = await world.during(client.addMargin(TOYOTA, cutOf(client).margin), 1_500)
      expect(added.status).toBe('success')
    }
    expect(await used()).toBeGreaterThan(terms.budget)
    expect(await forBudget()).toEqual([])
    const before = {
      size: -(await late.position(TOYOTA)).size,
      margin: (await late.position(TOYOTA)).margin,
      hedged: world.hedged(TOYOTA),
    }
    const owed = cutOf(late)
    expect(owed.units).toBe(budgetShareUnits(before.size, found.giveUpBps))

    // The eleventh adds its margin while the provider has executed the desk's order for its reduction and
    // the engine has no answer yet. Nothing is signed for the fill at that moment.
    let then: { lockedFor: number; units: bigint; used: bigint; hedged: bigint } | undefined
    during.set(TOYOTA, async () => {
      const added = await late.addMargin(TOYOTA, owed.margin + 50n * USD)
      expect(added.status).toBe('success')
      const position = await stack.reader.position(late.address, SYMBOL)
      then = {
        lockedFor: position.lockedFor,
        units: position.reduceUnits,
        used: await used(),
        hedged: world.hedged(TOYOTA),
      }
    })
    await world.goTo(found.reducesAtMs + 60_000)

    // When the margin landed the reduction was locked and its hedge was closed, and the side stood
    // inside its budget again: without the lock the contract refuses the fill that follows.
    if (!then) throw new Error('the desk closed no hedge for the reduction')
    expect(then.lockedFor).toBe(REDUCTION_LOCK.forTheBudget)
    expect(then.units).toBeGreaterThan(0n)
    expect(then.units).toBeLessThanOrEqual(owed.units)
    expect(then.used).toBeLessThanOrEqual(terms.budget)
    expect(then.hedged).toBeGreaterThan(before.hedged)

    // The reduction went ahead as it was locked: once, without a fee, by no more than the share.
    const reduced = await forBudget()
    expect(reduced).toHaveLength(1)
    expect(reduced[0]).toMatchObject({ account: late.address, size: then.units })
    const after = await stack.reader.position(late.address, SYMBOL)
    expect(-after.size).toBe(before.size - then.units)
    // What was added stays with what is left of the position, and the lock is spent.
    expect(after.margin).toBeGreaterThan(before.margin)
    expect(after.reduceUntil).toBe(0)
    expect(after.lockedFor).toBe(REDUCTION_LOCK.byForce)

    // One lock and one reduction reached the chain, for the one account that had not cured in time. The
    // ten who had were not locked, not hedged for and not reduced, and no hedge was put back.
    expect(sent('lockBudgetReduction')).toBe(1)
    expect(sent('reduceForBudget')).toBe(1)
    for (const client of shorts.slice(1)) {
      expect((await stack.reader.position(client.address, SYMBOL)).budgetReduced).toBe(false)
    }
    expect(said('a forced action did not settle')).toEqual([])
    expect(said('the risk kernel did not sign a forced action')).toEqual([])
    expect(stack.engine.books.of(TOYOTA).own.error).toBe(0n)
    expect(world.hedged(TOYOTA)).toBe(before.hedged + then.units)
    expect(await world.booksBalance()).toBe(true)
    expect(await used()).toBeLessThanOrEqual(terms.budget)
    expect(over()).toBeUndefined()
  })
})
