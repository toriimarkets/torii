import { band, STOCKS, type Px } from '@desk/params'
import {
  FORCED_ACTION,
  hashCloseRequest,
  hashFill,
  hashForced,
  hedgeRefOf,
  LOCK,
  PATH,
  SYMBOL_STATE,
  TxSender,
  type Fill,
  type Forced,
} from '@desk/sdk'
import { CLOSE_REQUESTED } from '@desk/risk'
import type { Volatility } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, type DeskApi, type DeskClient } from '../src/index.ts'
import { lagging, startWorld, type World } from './world.ts'

const FX = 1
const TOYOTA = 3
const SYMBOL = BigInt(TOYOTA)
/** A market in which no price moves by itself, so that what a test sees is what the test did. */
const STILL: Volatility = {
  stockSessionBps: 0,
  stockNightBps: 0,
  indexBps: 0,
  fxBps: 0,
  stockMarketShare: 0.5,
}

/**
 * The request to close.
 *
 * A client closes a position with an order. Where an order cannot do it, because the symbol is
 * frozen or the desk takes none, the client asks the desk to close: a signed request that the
 * relayer sends. The desk answers with a fill of its own, hedge first, at the price of the hedge
 * and without a fee, in every state of the symbol but a pause. The risk kernel orders it and
 * signs it, for a position whose owner asked and for no other.
 *
 * If the position still stands two simulated days after the request, its owner closes it
 * without the desk. That part is the contracts' and is tested there.
 */
describe('a request to close', () => {
  let world: World
  let api: DeskApi
  let alice: DeskClient
  let bob: DeskClient
  let carol: DeskClient

  const said = (event: string) => world.lines.filter((line) => line.event === event)
  const signedFor = (client: DeskClient) =>
    said('forced action signed').filter((line) => line.fields.account === client.address)
  const positionOf = async (client: DeskClient, symbolId: number) =>
    (await api.account(client.address)).positions.find((one) => one.symbolId === symbolId)
  let nonce = 1n
  /** Asks the desk to close through the open API, as the web app does, or takes the request back. */
  const ask = async (client: DeskClient, symbolId: number, close = true) => {
    const request = {
      trader: client.address,
      symbolId: BigInt(symbolId),
      close,
      nonce: (nonce += 1n),
      deadline: BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + 600),
    }
    const signature = await client.account.sign({
      hash: hashCloseRequest(world.stack.domains.settlement, request),
    })
    // The open API takes every whole number as a decimal string.
    const body = {
      request: {
        trader: request.trader,
        symbolId: String(request.symbolId),
        close,
        nonce: String(request.nonce),
        deadline: String(request.deadline),
      },
      signature,
    }
    return world.during(api.requestClose(body), 2_500)
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    api = apiOf(world.stack)
    alice = await world.client('trader: alice')
    bob = await world.client('trader: bob')
    carol = await world.client('trader: carol')
    // On day 1 the stock climbs to its upper limit and stays there: the kernel freezes it onchain.
    const { market } = world.stack.simulator
    const base = market.dayOf(TOYOTA, 0).closePx
    const table = STOCKS.find((stock) => stock.id === TOYOTA)?.tickTable ?? 'narrow'
    const high: Px = band(base, table).highPx
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: TOYOTA,
      day: 1,
      waypoints: [
        { at: 0, px: market.dayOf(TOYOTA, 0).nextOpenPx },
        { at: 0.1, px: base },
        { at: 0.2, px: high },
      ],
      quiet: true,
    })
    await world.goTo(world.at(1, 0.1))
    for (const [client, order] of [
      [alice, { symbolId: TOYOTA, isBuy: true, size: 300n }],
      [carol, { symbolId: TOYOTA, isBuy: true, size: 100n }],
      [bob, { symbolId: FX, isBuy: true, size: 2_000n }],
    ] as const) {
      const result = await world.during(client.order({ ...order, slippageBps: 80n }), 4_000)
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    await world.goTo(world.at(1, 0.2) + 20_000)
  }, 180_000)

  afterAll(async () => {
    await world.stop()
  })

  it('is what is left to a client in a frozen symbol: an order does not close there', async () => {
    const terms = await world.stack.reader.terms(SYMBOL)
    expect(terms).toMatchObject({ state: SYMBOL_STATE.frozen, lock: LOCK.up })
    const order = await world.during(
      alice.order({
        symbolId: TOYOTA,
        isBuy: false,
        size: 300n,
        reduceOnly: true,
        slippageBps: 80n,
      }),
      2_500,
    )
    expect(order).toMatchObject({ status: 'rejected', reason: 'FROZEN' })
    // The open API says so of the symbol, and shows no request on the position.
    const symbol = (await api.symbols()).symbols.find((one) => one.id === TOYOTA)
    expect(symbol?.closing).toMatchObject({ open: false, why: 'The symbol is frozen.' })
    expect((await positionOf(alice, TOYOTA))?.closeRequest).toBeNull()
  })

  it('is answered by the desk: hedge first, at the price of the hedge, and without a fee', async () => {
    const { stack, chain } = world
    const before = {
      hedged: world.hedged(TOYOTA),
      insurance: await stack.reader.insuranceFund(),
      free: await alice.free(),
      margin: (await alice.position(TOYOTA)).margin,
      entry: (await alice.position(TOYOTA)).entryPrice,
    }
    const asked = await ask(alice, TOYOTA)
    expect(asked.status).toBe('success')
    const askedAt = (await alice.position(TOYOTA)).closeRequestedAt
    expect(askedAt).toBeGreaterThan(0)
    // The position says so, with the moment from which its owner could close it without the desk.
    expect((await positionOf(alice, TOYOTA))?.closeRequest).toEqual({
      atMs: askedAt * 1_000,
      withoutTheDeskFromMs: (askedAt + 2 * stack.clock.daySeconds) * 1_000,
    })

    // The kernel hears of the request with its next look at the chain's events, and has the engine close.
    await chain.scheduler.advanceBy(45_000)
    expect((await alice.position(TOYOTA)).size).toBe(0n)
    expect(world.hedged(TOYOTA)).toBe(before.hedged - 300n)
    const signed = signedFor(alice).at(-1)?.fields
    expect(signed).toMatchObject({ action: 5, size: 300n })
    // No fee: the insurance fund took nothing. Alice has her margin back, and the profit of a stock at its
    // upper limit, at the price the desk sold its hedge at.
    expect(await stack.reader.insuranceFund()).toBe(before.insurance)
    const terms = await stack.reader.terms(SYMBOL)
    expect(signed?.price).toBeGreaterThan(before.entry)
    expect(signed?.price).toBeLessThanOrEqual(terms.high)
    expect(await alice.free()).toBeGreaterThan(before.free + before.margin)
    // Her history names it for what it was.
    const account = await api.account(alice.address)
    expect(account.positions.find((one) => one.symbolId === TOYOTA)).toBeUndefined()
    expect(account.history[0]).toMatchObject({
      kind: 'request',
      symbolId: TOYOTA,
      isBuy: false,
      size: 300n,
      price: signed?.price,
    })
    expect(await world.booksBalance()).toBe(true)
  })

  it('can be taken back: the desk then closes nothing', async () => {
    const { chain } = world
    const asked = await ask(carol, TOYOTA)
    expect(asked.status).toBe('success')
    const taken = await ask(carol, TOYOTA, false)
    expect(taken.status).toBe('success')
    await chain.scheduler.advanceBy(45_000)
    expect((await carol.position(TOYOTA)).size).toBe(100n)
    expect((await positionOf(carol, TOYOTA))?.closeRequest).toBeNull()
    expect(signedFor(carol)).toEqual([])
  })

  it("is the client's to make: neither the engine nor the kernel closes a position whose owner did not ask", async () => {
    const { stack, chain } = world
    const { kernel, domains } = stack
    const hedged = world.hedged(TOYOTA)
    // The engine closes no hedge for a request that does not stand.
    await world.during(stack.engine.closeOnRequest(carol.address, SYMBOL, 100n), 4_000)
    expect(world.hedged(TOYOTA)).toBe(hedged)
    expect(said('the risk kernel did not sign a forced action')).toEqual([])

    // And an engine that says somebody asked is not taken at its word: the kernel reads the position.
    const terms = await stack.reader.terms(SYMBOL)
    const fxRate = stack.engine.markOf(FX).px ?? 0n
    const issuedAt = BigInt(Math.floor(chain.scheduler.now() / 1_000))
    const forced: Forced = {
      action: FORCED_ACTION.closeOnRequest,
      account: carol.address,
      symbolId: SYMBOL,
      nonce: 77n,
    }
    const fill: Fill = {
      orderHash: hashForced(domains.settlement, forced),
      price: terms.high,
      size: 100n,
      fxRate,
      path: PATH.hedgeFirst,
      hedgeRef: hedgeRefOf([]),
      issuedAt,
      deadline: issuedAt + 30n,
    }
    const deskSig = await chain.operators.deskSigner.sign({
      hash: hashFill(domains.settlement, fill),
    })
    const signed = await world.during(
      kernel.cosignForced({ forced, fill, deskSig, hedge: [] }),
      1_500,
    )
    expect(signed).toMatchObject({
      ok: false,
      detail: 'The owner of the position has not asked for that much of it to be closed.',
    })
    expect(signedFor(carol)).toEqual([])
    expect((await carol.position(TOYOTA)).size).toBe(100n)
    expect(await world.booksBalance()).toBe(true)
  })

  it('is taken in a pause too, and answered once the pause is over or never: the desk does nothing while it lasts', async () => {
    const { stack, chain } = world
    const guardian = new TxSender({
      public: chain.public,
      account: chain.operators.guardian,
      chain: chain.chain,
      scheduler: chain.scheduler,
      logger: stack.logger,
    })
    const paused = await world.during(guardian.sendAndWait(stack.calls.pause()), 2_500)
    expect(paused.status).toBe('success')

    const asked = await ask(bob, FX)
    expect(asked.status).toBe('success')
    expect((await bob.position(FX)).closeRequestedAt).toBeGreaterThan(0)
    await chain.scheduler.advanceBy(60_000)
    // Nothing settles in a pause, a close on request included. The request stands, and its two days run.
    expect((await bob.position(FX)).size).toBe(2_000n)
    expect(signedFor(bob)).toEqual([])
    expect((await positionOf(bob, FX))?.closeRequest).not.toBeNull()
  })
})

/**
 * A request to close that was taken back, and an engine whose node is behind.
 *
 * The engine dates a close on request with its reading of the chain, and the contract settles a fill
 * dated no later than the request was taken back: the desk closes its hedge before its fill is sent.
 * An engine whose reading came from a node some blocks behind saw a request that its owner had taken
 * back seconds ago, closed its hedge, dated the fill with the old block, and the kernel and the
 * contract both took it: the position was closed against its owner's will. Here the engine's reads
 * of the latest block are answered from an older block while `lag.block` is set, and the engine is
 * told to close as the kernel would from an index that has not heard of the taking back yet.
 */
describe('a request to close that was taken back, and an engine whose node is behind', () => {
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

  /** A client with a position of 1,000 in the currency pair, who asks the desk to close it and takes that back. */
  async function askedAndTakenBack(label: string) {
    const { stack, chain } = world
    const client = await world.client(label)
    const opened = await world.during(
      client.order({ symbolId: FX, isBuy: true, size: 1_000n, slippageBps: 100n }),
      3_000,
    )
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    await chain.scheduler.advanceBy(2_000)
    // Nobody answers the request while its owner makes up her mind: the kernel is away for a moment.
    stack.kill('kernel')
    const asked = await world.during(client.requestClose(FX), 1_500)
    await chain.scheduler.advanceBy(3_000)
    const back = await world.during(client.requestClose(FX, false), 1_500)
    expect(back.blockNumber).toBeGreaterThan(asked.blockNumber)
    await world.during(stack.start('kernel'), 3_000)
    await chain.scheduler.advanceBy(3_000)
    const position = await stack.reader.position(client.address, BigInt(FX))
    expect(position).toMatchObject({ size: 1_000n, closeRequestedAt: 0 })
    return { client, asked: asked.blockNumber, back: back.blockNumber }
  }

  it('closes nothing on a reading older than the taking back: the engine reads the events first', async () => {
    const { stack } = world
    const { client, asked, back } = await askedAndTakenBack('trader: alice')
    const hedged = world.hedged(FX)
    // An order to close from an index that had not heard of the taking back, and the engine's reading of the
    // position answered from the block in which the request stood.
    lag.block = asked
    await world.during(stack.engine.closeOnRequest(client.address, BigInt(FX), 1_000n), 6_000)
    lag.block = undefined
    await world.chain.scheduler.advanceBy(2_000)
    // The position stands, no hedge was closed, and nothing was signed.
    expect((await client.position(FX)).size).toBe(1_000n)
    expect(world.hedged(FX)).toBe(hedged)
    expect(
      said('forced action signed').filter((line) => line.fields.account === client.address),
    ).toEqual([])
    // The engine heard of the taking back before it read, and its reading is older than that.
    expect(
      said(
        'a reading of a position is older than an event of it that the engine has heard: no close on request is made on it',
      ).at(-1)?.fields,
    ).toMatchObject({ readBlock: asked, heard: back })
    expect(await world.booksBalance()).toBe(true)
  })

  it('and nothing on a current reading either: the request does not stand', async () => {
    const { stack } = world
    const { client } = await askedAndTakenBack('trader: bob')
    const hedged = world.hedged(FX)
    await world.during(stack.engine.closeOnRequest(client.address, BigInt(FX), 1_000n), 6_000)
    await world.chain.scheduler.advanceBy(2_000)
    expect(world.hedged(FX)).toBe(hedged)
    expect((await client.position(FX)).size).toBe(1_000n)
    expect(await world.booksBalance()).toBe(true)
  })
})

/**
 * F-36 of the second review, from the reviewer's test of the services' part. A request to close stood on
 * a position, and the risk kernel signed an order that added to it: two simulated days after the request
 * the escape hatch is open for the position at the last mark, and a position grown behind the request
 * leaves there, at a price the market may have left. The contract refuses such an opening now, and the
 * kernel refuses it before anything is hedged. Taken back, the request no longer stands.
 */
describe('an order that adds to a position whose owner asked the desk to close it', () => {
  const INDEX = 2
  let world: World
  let alice: DeskClient

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    alice = await world.client('client: alice', 20_000n)
    await world.goTo(world.at(0, 0.1))
    const first = await world.during(
      alice.order({ symbolId: INDEX, isBuy: true, size: 1n, marginBps: 2_000n }),
      2_500,
    )
    expect(first.status, first.status === 'rejected' ? first.detail : '').toBe('filled')
    await world.chain.scheduler.advanceBy(3_000)
  }, 240_000)

  afterAll(async () => {
    await world.stop()
  })

  it('is refused by the kernel while the request stands, before anything is locked or hedged', async () => {
    // The request, and in the same second an order for ten more.
    const asked = await world.during(alice.requestClose(INDEX), 1_000)
    expect(asked.status).toBe('success')
    expect((await alice.position(INDEX)).closeRequestedAt).not.toBe(0)
    const more = await world.during(
      alice.order({ symbolId: INDEX, isBuy: true, size: 10n, marginBps: 2_000n }),
      2_500,
    )
    expect(more.status, 'the desk added to a position that it was asked to close').toBe('rejected')
    if (more.status === 'rejected')
      expect(more).toMatchObject({ reason: 'CLOSE_ONLY', detail: CLOSE_REQUESTED })
    expect(world.lines.filter((line) => line.event === 'a hedge went to the error book')).toEqual(
      [],
    )
  })
})
