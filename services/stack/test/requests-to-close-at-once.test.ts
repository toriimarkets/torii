import { clockAt, daySchedule, STARTING_VALUES } from '@desk/params'
import type { RelayApi } from '@desk/relayer'
import { hashCloseRequest, hashOrder, settlementAbi, type Order } from '@desk/sdk'
import type { Volatility } from '@desk/sim'
import { keccak256, toHex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const INDEX = 2
/**
 * As many accounts as had the desk ask its node for more than it may in ten minutes before the pace, but one: with
 * somebody else's position, as many positions as the desk holds at once.
 */
const ACCOUNTS = STARTING_VALUES.positionsAtOnce - 1
/** The first few ask a little before the others: they are answered first. */
const EARLY = 3
const STILL: Volatility = {
  stockSessionBps: 0,
  stockNightBps: 0,
  indexBps: 0,
  fxBps: 0,
  stockMarketShare: 0.5,
}

/**
 * Requests to close that come all at once.
 *
 * A client can send its request to close to the contract itself, with its own gas, and the open API
 * counts none of it. The risk kernel ordered a close for every position with a request at its next
 * look, all at once. A hundred and twenty requests sent in one second had the desk ask its node for
 * 777 requests of the 600 it may ask in ten minutes, and for the rest of those minutes the open API
 * took nothing from anybody, not even an order that only reduces. And every answer went into the
 * relayer's line in the same instant, where the fill of somebody else's locked order, which has
 * seconds to settle, waited behind all of them.
 *
 * Now the kernel answers two at a time, four in any minute, and in any ten minutes as many as the answers' share of
 * the node budget has room for, a quarter of it at fifteen requests an answer, or as many as the requests standing
 * need to be begun within 85% of the two simulated days after which a request opens the hatch, up to three fifths of
 * the budget. In turns across the accounts, and in the line an answer to a request waits behind the desk's other
 * transactions. Here every account holds one request, so the turns are the order of asking. The review's eighth pass
 * had forty requests at four a minute take the desk past its whole budget while one client traded; its ninth had a
 * request of a client wait past the hatch behind a burst.
 */
describe('requests to close that come all at once', () => {
  let world: World
  let api: DeskApi
  let many: DeskClient[]
  let somebody: DeskClient
  let nonce = 80_000n
  /** The moment at which the engine handed the relayer each answer to a request. */
  const answers: number[] = []
  /** When the first of them asked. */
  let askedAtMs = 0

  const asJson = (value: unknown): unknown => JSON.parse(toJson(value))
  /** An order as a front end sends it to the open API: signed by the wallet, as JSON. */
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
    return asJson({ order, signature })
  }
  /** A request to close that a client sends to the contract itself, with its own gas. */
  const askedWithOwnGas = (client: DeskClient) =>
    world.chain.wallet(client.account).writeContract({
      address: world.chain.deployment.contracts.settlement,
      abi: settlementAbi,
      functionName: 'requestClose',
      args: [BigInt(INDEX)],
      account: client.account,
      chain: null,
    })
  const closed = async (): Promise<DeskClient[]> => {
    const done: DeskClient[] = []
    for (const client of many) if ((await client.position(INDEX)).size === 0n) done.push(client)
    return done
  }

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
    api = apiOf(world.stack)
    many = []
    for (let index = 0; index < ACCOUNTS; index += 1) {
      const client = await world.client(`trader: one of many ${index}`)
      await world.chain.fundEth(client.address, '1')
      many.push(client)
    }
    somebody = await world.client('trader: somebody else', 20_000n)
    await world.goTo(world.at(0, 0.02))
    await api.symbols()
    // Somebody else's position first, opened with the engine directly: nothing of this set-up depends on
    // what the desk asked its node while so many accounts took their grants.
    const held = await world.during(
      somebody.order({ symbolId: FX, isBuy: true, size: 10_000n, marginBps: 1_000n }),
      3_000,
    )
    expect(held.status, held.status === 'rejected' ? held.detail : '').toBe('filled')
    for (const client of many) {
      const opened = await world.during(
        client.order({ symbolId: INDEX, isBuy: true, size: 1n, marginBps: 2_000n }),
        3_000,
      )
      expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    }
    // Eleven quiet minutes: what the desk asked its node for all this is out of the ten minutes that count.
    await world.chain.scheduler.advanceBy(11 * 60_000)
  }, 900_000)

  afterAll(async () => {
    await world.stop()
  })

  it('are answered two at a time and four a minute, the oldest first', async () => {
    const { chain } = world
    // A few ask first, and a block later all the others, in the same second, each with its own gas.
    askedAtMs = chain.scheduler.now()
    const first = await Promise.all(many.slice(0, EARLY).map(askedWithOwnGas))
    await chain.scheduler.advanceBy(1_000)
    const rest = await Promise.all(many.slice(EARLY).map(askedWithOwnGas))
    expect(first.length + rest.length).toBe(ACCOUNTS)
    // A minute for the desk to answer them.
    await chain.scheduler.advanceBy(60_000)
    const done = await closed()
    // Four in that minute, and never more than two handed to the relayer at one instant.
    expect(done.length).toBeGreaterThan(0)
    expect(done.length).toBeLessThanOrEqual(4)
    expect(answers.length).toBe(done.length)
    const atOnce = new Map<number, number>()
    for (const atMs of answers) atOnce.set(atMs, (atOnce.get(atMs) ?? 0) + 1)
    expect(Math.max(...atOnce.values())).toBeLessThanOrEqual(2)
    // Those who asked first were answered first.
    for (const client of many.slice(0, EARLY)) expect(done).toContain(client)
  }, 300_000)

  it('leave the open API taking a reduction and a request to close from somebody else', async () => {
    const { stack } = world
    const out = await world.during(
      api.order(await orderOf(somebody.account, false, 5_000n, true), '192.0.2.60'),
      3_000,
    )
    const use = api.nodeUse
    expect(out.status, out.status === 'rejected' ? out.detail : '').toBe('filled')
    expect(use.used).toBeLessThan(use.alarmAt)
    const ask = {
      trader: somebody.address,
      symbolId: BigInt(FX),
      close: true,
      nonce: 920_001n,
      deadline: BigInt(Math.floor(stack.scheduler.now() / 1_000) + 600),
    }
    const signature = await somebody.account.sign({
      hash: hashCloseRequest(stack.domains.settlement, ask),
    })
    const taken = await world.during(
      api.requestClose(asJson({ request: ask, signature }), '192.0.2.60'),
      3_000,
    )
    expect(taken.status).toBe('success')
  }, 300_000)

  it('are all answered before two simulated days, and the books balance', async () => {
    const { chain, stack } = world
    // A hundred and nineteen need twenty answers in ten minutes to be begun within 85% of the two days, more than the
    // share: the kernel begins as many as they need. Before two days, an hour here, nobody's request opens the hatch.
    const twoDaysMs = 2 * stack.clock.daySeconds * 1_000
    await chain.scheduler.advanceBy(twoDaysMs - (chain.scheduler.now() - askedAtMs) - 60_000)
    expect(await closed()).toHaveLength(ACCOUNTS)
    expect(await world.booksBalance()).toBe(true)
  }, 900_000)
})

/**
 * F-49 of the third pass, from the reviewer's test of it (ra4-f49). Requests to close were answered in the
 * order they were asked, over all accounts, four a minute: whoever asked after a burst waited behind every
 * request of it, half an hour behind 120. Now the turns are one line across the accounts: each account stands
 * in it by its oldest request, and again from when a close of its own was begun. A request of an account waits
 * for at most one close of each other account that stood in the line before it, however many requests each holds.
 */
describe('requests to close of a few accounts that hold many positions each', () => {
  /** Four symbols of each account, as many as one account holds at once: the currency pair, the index and two stocks. */
  const SYMBOLS = [FX, INDEX, 3, 4]
  const FEW = 4
  let world: World
  let few: DeskClient[]
  let somebody: DeskClient
  const sizeIn = (symbolId: number): bigint =>
    symbolId === FX ? 10_000n : symbolId === INDEX ? 1n : 100n
  /** A request to close that a client sends to the contract itself, with its own gas. */
  const askedWithOwnGas = (client: DeskClient, symbolId: number) =>
    world.chain.wallet(client.account).writeContract({
      address: world.chain.deployment.contracts.settlement,
      abi: settlementAbi,
      functionName: 'requestClose',
      args: [BigInt(symbolId)],
      account: client.account,
      chain: null,
    })

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    few = []
    for (let index = 0; index < FEW; index += 1) {
      const client = await world.client(`trader: one of a few ${index}`, 30_000n)
      await world.chain.fundEth(client.address, '1')
      few.push(client)
    }
    somebody = await world.client('trader: somebody else', 20_000n)
    await world.chain.fundEth(somebody.address, '1')
    await world.goTo(world.at(0, 0.02))
    const held = await world.during(
      somebody.order({ symbolId: FX, isBuy: true, size: 10_000n, slippageBps: 80n }),
      3_000,
    )
    expect(held.status, held.status === 'rejected' ? held.detail : '').toBe('filled')
    for (const client of few) {
      for (const symbolId of SYMBOLS) {
        const opened = await world.during(
          client.order({ symbolId, isBuy: true, size: sizeIn(symbolId), slippageBps: 80n }),
          3_000,
        )
        expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
      }
    }
  }, 600_000)

  afterAll(async () => {
    await world.stop()
  })

  it('answer an account that asks after them within one turn of the accounts', async () => {
    const { chain } = world
    // Each of the few asks for every one of its positions, in the same second, with its own gas.
    for (const client of few) {
      for (const symbolId of SYMBOLS) await askedWithOwnGas(client, symbolId)
    }
    // Somebody else asks half a minute later, once.
    await chain.scheduler.advanceBy(30_000)
    await askedWithOwnGas(somebody, FX)
    let waitedS: number | null = null
    for (let seconds = 5; seconds <= 600; seconds += 5) {
      await chain.scheduler.advanceBy(5_000)
      if ((await somebody.position(FX)).size === 0n) {
        waitedS = seconds
        break
      }
    }
    let standing = 0
    for (const client of few) {
      for (const symbolId of SYMBOLS) {
        if ((await client.position(symbolId)).size !== 0n) standing += 1
      }
    }
    console.log(
      `answered ${String(waitedS)} s after it asked, behind ${FEW * SYMBOLS.length} requests of ${FEW} accounts, of which ${standing} still stood`,
    )
    // In the order of asking it would wait for all sixteen, four minutes. In turns it waits for one close of each of the
    // four, which had a close begun before it asked, at four a minute: two minutes at the most.
    expect(waitedS).not.toBeNull()
    expect(waitedS ?? Infinity).toBeLessThanOrEqual(120)
    expect(standing).toBeGreaterThan(FEW * SYMBOLS.length - 12)
  }, 900_000)
})

/**
 * The ninth pass of the review: the kernel forgot the turn of each account whenever none of its requests could be
 * answered for a moment, as in the half minute in which the index and the pair pause each night and nobody shows a
 * price to hedge at. After the pause every account of a burst stood again by its oldest request, and a client who
 * asked a minute after the burst was answered last, past the two simulated days after which her request opens the
 * hatch. An account keeps its turn while a request of its stands on the chain.
 */
describe('a burst of accounts that hold two positions each, with the nightly pause between their answers', () => {
  const MANY = 12
  let world: World
  let many: DeskClient[]
  let somebody: DeskClient
  const answers: number[] = []
  /** A request to close that a client sends to the contract itself, with its own gas. */
  const askedWithOwnGas = (client: DeskClient, symbolId: number) =>
    world.chain.wallet(client.account).writeContract({
      address: world.chain.deployment.contracts.settlement,
      abi: settlementAbi,
      functionName: 'requestClose',
      args: [BigInt(symbolId)],
      account: client.account,
      chain: null,
    })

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
    many = []
    for (let index = 0; index < MANY; index += 1) {
      const client = await world.client(`trader: one of a burst that holds two, ${index}`, 20_000n)
      await world.chain.fundEth(client.address, '1')
      many.push(client)
    }
    somebody = await world.client('trader: somebody who asks after the burst', 20_000n)
    await world.chain.fundEth(somebody.address, '1')
    await world.goTo(world.at(0, 0.02))
    const opens: (readonly [DeskClient, number, bigint])[] = [
      [somebody, FX, 10_000n],
      ...many.flatMap((client) => [[client, FX, 10_000n] as const, [client, INDEX, 1n] as const]),
    ]
    for (const [client, symbolId, size] of opens) {
      const opened = await world.during(
        client.order({ symbolId, isBuy: true, size, slippageBps: 80n }),
        3_000,
      )
      expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    }
  }, 900_000)

  afterAll(async () => {
    await world.stop()
  })

  it('answers somebody who asked a minute after the burst in her turn, and all of them before two simulated days', async () => {
    const { chain, stack } = world
    // The burst asks a little under six minutes before the index and the pair pause, in the late night: by then the
    // share's ten answers of the first ten minutes are begun, and the next are begun after the pause.
    const today = clockAt(chain.scheduler.now(), stack.clock).day
    let pause = daySchedule(today, stack.clock).indexFxPause
    if (pause.startMs - 340_000 < chain.scheduler.now()) {
      pause = daySchedule(today + 1, stack.clock).indexFxPause
    }
    await world.goTo(pause.startMs - 340_000)
    const askedAtMs = chain.scheduler.now()
    for (const client of many) {
      await askedWithOwnGas(client, FX)
      await askedWithOwnGas(client, INDEX)
    }
    await chain.scheduler.advanceBy(60_000)
    await askedWithOwnGas(somebody, FX)
    const herAskMs = chain.scheduler.now()
    let answeredMs: number | null = null
    while (answeredMs === null && chain.scheduler.now() - herAskMs < 30 * 60_000) {
      await chain.scheduler.advanceBy(5_000)
      if ((await somebody.position(FX)).size === 0n) answeredMs = chain.scheduler.now()
    }
    const ahead = answers.filter((atMs) => atMs < (answeredMs ?? 0) - 5_000).length
    console.log(
      `somebody was answered ${String(((answeredMs ?? 0) - herAskMs) / 1_000)} s after she asked, behind ${String(ahead)} answers to the burst's ${String(2 * MANY)} requests`,
    )
    // In her turn she waits for the first request of each account of the burst, and the second of the four that had a
    // close begun before she asked: sixteen answers, in the second ten minutes. With the turns forgotten in the pause,
    // she waited behind all twenty-four, in the third.
    expect(answeredMs).not.toBeNull()
    expect(ahead).toBeLessThanOrEqual(MANY + 6)
    expect((answeredMs ?? 0) - herAskMs).toBeLessThan(15 * 60_000)
    // And all of them before two simulated days from their asking: nobody's request opens the hatch.
    await world.goTo(askedAtMs + 2 * stack.clock.daySeconds * 1_000 - 60_000)
    for (const client of many) {
      expect((await client.position(FX)).size).toBe(0n)
      expect((await client.position(INDEX)).size).toBe(0n)
    }
    expect(await world.booksBalance()).toBe(true)
  }, 900_000)
})
