import type { Px } from '@desk/params'
import { hashCloseRequest, InvalidRequestError, levelsTakenBackDigest } from '@desk/sdk'
import type { Volatility } from '@desk/sim'
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, type DeskApi, type DeskClient } from '../src/index.ts'
import { startWorld, withoutEvents, type World } from './world.ts'

const TOYOTA = 3
const FX = 1
/** A market in which no price moves by itself, so that what a test sees is what the script says. */
const STILL: Volatility = {
  stockSessionBps: 0,
  stockNightBps: 0,
  indexBps: 0,
  fxBps: 0,
  stockMarketShare: 0.5,
}
/** Day 1 of the script: still until this share of the day, then up 4% by `PEAK`. */
const FLAT_UNTIL = 0.2
const PEAK = 0.4
const PEAK_BPS = 400n

/**
 * Take profit and stop loss.
 *
 * A position's levels hold one request to close it, which the wallet itself signs for a day at the most. When the
 * desk's reference price reaches either level, the open API sends that request, as the account would: the desk then
 * closes the whole position at its own price, in the risk kernel's line of requests to close. The levels go the moment
 * the position they were set for is no longer the same, so nothing is ever sent for a position opened after the
 * request was signed.
 */
describe('take profit and stop loss', () => {
  let world: World
  let api: DeskApi
  let stopLevels: () => void
  let base: Px
  const empty = { now: false }
  let nonce = 1n
  const clients = new Map<string, DeskClient>()
  /** The client of a case, by name. */
  const client = (name: string): DeskClient => {
    const one = clients.get(name)
    if (!one) throw new Error(`no client called ${name}`)
    return one
  }

  const said = (event: string) => world.lines.filter((line) => line.event === event)
  /** What the desk said of levels lately, the mark and the time: for a case that fails. */
  const story = (): string =>
    JSON.stringify(
      {
        nowMs: world.chain.scheduler.now(),
        mark: world.stack.engine.markOf(TOYOTA).px,
        held: world.stack.engine.levels
          .all()
          .map((one) => [one.account.slice(0, 8), one.takeProfit, one.stopLoss]),
        lines: world.lines
          .filter((line) => /take profit|stop loss|levels/.test(line.event))
          .slice(-12)
          .map((line) => [line.event, line.fields]),
      },
      (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
    )
  /** Why the last levels that were taken away went. */
  const lastDropWhy = () =>
    said('the take profit and stop loss of a position were taken away').at(-1)?.fields.why
  /** Every request to the node that the desk made: its services, and the open API. Not the test's own. */
  const asked = (): number => {
    let sum = 0
    for (const [who, methods] of world.chain.rpcCounts) {
      if (who === 'test' || who === 'clients') continue
      for (const count of methods.values()) sum += count
    }
    return sum
  }
  /** A price that many basis points from day 1's base. */
  const off = (bps: bigint): Px => (base * (10_000n + bps)) / 10_000n
  /** When the script's rise passes a price that many basis points above the base. */
  const risesPast = (bps: bigint): number =>
    world.at(1, FLAT_UNTIL + ((PEAK - FLAT_UNTIL) * Number(bps)) / Number(PEAK_BPS))

  /** A close request that the wallet signs, and the body that sets levels with it, as the web app sends them. */
  const levels = async (
    client: DeskClient,
    set: { readonly takeProfit?: Px; readonly stopLoss?: Px },
    options: {
      readonly seconds?: number
      readonly signer?: PrivateKeyAccount
      readonly symbolId?: number
    } = {},
  ) => {
    const request = {
      trader: client.address,
      symbolId: BigInt(options.symbolId ?? TOYOTA),
      close: true,
      nonce: (nonce += 1n),
      deadline: BigInt(
        Math.floor(world.chain.scheduler.now() / 1_000) + (options.seconds ?? 86_000),
      ),
    }
    const signature = await (options.signer ?? client.account).sign({
      hash: hashCloseRequest(world.stack.domains.settlement, request),
    })
    return {
      nonce: request.nonce,
      body: {
        request: {
          trader: request.trader,
          symbolId: String(request.symbolId),
          close: true,
          nonce: String(request.nonce),
          deadline: String(request.deadline),
        },
        signature,
        takeProfit: set.takeProfit === undefined ? null : String(set.takeProfit),
        stopLoss: set.stopLoss === undefined ? null : String(set.stopLoss),
      },
    }
  }
  const setLevels = async (
    client: DeskClient,
    set: { readonly takeProfit?: Px; readonly stopLoss?: Px },
    options: { readonly seconds?: number } = {},
  ) => {
    const { body, nonce: used } = await levels(client, set, options)
    const view = await world.during(api.setLevels(body), 1_000)
    return { view, nonce: used }
  }
  const order = async (client: DeskClient, isBuy: boolean, size: bigint, reduceOnly = false) => {
    const result = await world.during(
      client.order({ symbolId: TOYOTA, isBuy, size, reduceOnly, slippageBps: 80n }),
      4_000,
    )
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
  }

  beforeAll(async () => {
    world = await startWorld({
      volatility: STILL,
      // The risk kernel's connection goes by the name `risk`: one case has it hear no events.
      reached: (chain) => withoutEvents(chain, 'risk', empty),
    })
    api = apiOf(world.stack)
    stopLevels = api.watchLevels()
    const { market } = world.stack.simulator
    base = market.dayOf(TOYOTA, 0).closePx
    world.stack.simulator.addEvent({
      kind: 'scriptedDay',
      symbolId: TOYOTA,
      day: 1,
      waypoints: [
        { at: 0, px: market.dayOf(TOYOTA, 0).nextOpenPx },
        { at: 0.1, px: base },
        { at: FLAT_UNTIL, px: base },
        { at: PEAK, px: off(PEAK_BPS) },
        { at: 0.55, px: base },
      ],
      quiet: true,
    })
    for (const name of [
      'alice',
      'bob',
      'carol',
      'dave',
      'ella',
      'erin',
      'frank',
      'gina',
      'hana',
      'ivy',
    ]) {
      clients.set(name, await world.client(`client: ${name}`))
    }
    await world.goTo(world.at(1, 0.1))
    for (const name of ['alice', 'bob', 'carol', 'dave', 'ella', 'erin', 'frank', 'gina', 'ivy']) {
      await order(client(name), true, 100n)
    }
    await order(client('hana'), false, 100n)
    expect(world.chain.scheduler.now()).toBeLessThan(world.at(1, FLAT_UNTIL - 0.005))
  }, 300_000)

  afterAll(async () => {
    stopLevels()
    await world.stop()
  })

  it('refuses at no cost what the wallet did not sign, what runs too long or too short, and levels on the wrong side', async () => {
    const bob = client('bob')
    // The desk keeps a read of the account from here on: what is refused below asks the node nothing.
    await api.account(bob.address)
    const before = asked()
    const refused = async (body: unknown, words: RegExp) => {
      await expect(api.setLevels(body)).rejects.toThrow(InvalidRequestError)
      await expect(api.setLevels(body)).rejects.toThrow(words)
    }
    const session = privateKeyToAccount(generatePrivateKey())
    await refused(
      (await levels(bob, { takeProfit: off(100n) }, { signer: session })).body,
      /own key/,
    )
    await refused(
      (await levels(bob, { takeProfit: off(100n) }, { seconds: 2 * 86_400 })).body,
      /a day/,
    )
    await refused((await levels(bob, { takeProfit: off(100n) }, { seconds: 30 })).body, /a minute/)
    await refused((await levels(bob, {})).body, /take profit, a stop loss or both/)
    await refused((await levels(bob, { takeProfit: off(-100n) })).body, /above the reference price/)
    await refused((await levels(bob, { stopLoss: off(100n) })).body, /below the reference price/)
    await refused((await levels(bob, { takeProfit: off(5_000n) })).body, /inside the day/)
    await refused(
      (await levels(bob, { takeProfit: off(100n) }, { symbolId: FX })).body,
      /no position/,
    )
    expect(asked()).toBe(before)
    expect(world.stack.engine.levels.of(bob.address, TOYOTA)).toBeUndefined()
  })

  it('takes levels that the wallet signed for a day, and the account shows them, one pair a position however often they are set', async () => {
    const now = world.chain.scheduler.now()
    const set = await setLevels(client('alice'), {
      takeProfit: off(50n),
      stopLoss: off(-300n),
    })
    expect(set.view).toMatchObject({ takeProfit: off(50n), stopLoss: off(-300n), nonce: set.nonce })
    expect(set.view.expiresAtMs).toBeGreaterThan(now + 85_000_000)
    const position = (await api.account(client('alice').address)).positions.find(
      (one) => one.symbolId === TOYOTA,
    )
    expect(position?.levels).toEqual(set.view)
    // The other cases' levels. A short's stop loss is above the price.
    await setLevels(client('carol'), { stopLoss: off(-300n) })
    await setLevels(client('dave'), { takeProfit: off(50n) })
    await setLevels(client('ella'), { takeProfit: off(50n) })
    await setLevels(client('erin'), { takeProfit: off(250n) })
    await setLevels(client('frank'), { takeProfit: off(250n) })
    await setLevels(client('gina'), { takeProfit: off(380n) }, { seconds: 120 })
    await setLevels(client('hana'), { stopLoss: off(100n) })
    await setLevels(client('ivy'), { takeProfit: off(320n) })
    // However often one position's levels are set, they are one pair, the last.
    const bob = client('bob')
    const held = world.stack.engine.levels.size
    let last = 0n
    for (let index = 0; index < 20; index += 1) {
      last = (await setLevels(bob, { takeProfit: off(150n + BigInt(index)) })).nonce
    }
    expect(world.stack.engine.levels.size).toBe(held + 1)
    expect(world.stack.engine.levels.of(bob.address, TOYOTA)?.request.nonce).toBe(last)
  })

  it('takes them back at the word of a key of the account that names their request, and at no other', async () => {
    const frank = client('frank')
    const held = world.stack.engine.levels.of(frank.address, TOYOTA)
    expect(held).toBeDefined()
    const takeBack = async (signer: PrivateKeyAccount, named: bigint) =>
      api.takeBackLevels({
        account: frank.address,
        symbolId: String(TOYOTA),
        nonce: String(named),
        signature: await signer.sign({
          hash: levelsTakenBackDigest(
            frank.address,
            BigInt(TOYOTA),
            named,
            world.stack.chain.deployment.chainId,
          ),
        }),
      })
    const stranger = privateKeyToAccount(generatePrivateKey())
    await expect(takeBack(stranger, held?.request.nonce ?? 0n)).rejects.toThrow(/own key/)
    await expect(takeBack(frank.account, (held?.request.nonce ?? 0n) + 1n)).rejects.toThrow(
      /holds that close request/,
    )
    expect(await takeBack(frank.account, held?.request.nonce ?? 0n)).toEqual({
      account: frank.address,
      symbolId: TOYOTA,
      takenBack: true,
    })
    expect(world.stack.engine.levels.of(frank.address, TOYOTA)).toBeUndefined()
  })

  it('go when a fill adds to the position, when it is closed, and when it is opened again', async () => {
    const { engine } = world.stack
    // Carol adds to her position: the levels were set for it as it was.
    const carol = client('carol')
    await order(carol, true, 100n)
    expect(engine.levels.of(carol.address, TOYOTA)).toBeUndefined()
    expect(lastDropWhy()).toMatch(/opened or added/)
    // Dave closes his: once the risk kernel no longer counts it, the levels go.
    const dave = client('dave')
    await order(dave, false, 100n, true)
    await world.chain.scheduler.advanceBy(45_000)
    expect(engine.levels.of(dave.address, TOYOTA)).toBeUndefined()
    // Ella closes hers and opens another at once: the fill that opens it takes the levels away.
    const ella = client('ella')
    await order(ella, false, 100n, true)
    await order(ella, true, 100n)
    expect(engine.levels.of(ella.address, TOYOTA)).toBeUndefined()
    await order(dave, true, 100n)
  })

  it('go when their request runs out', async () => {
    const gina = client('gina')
    expect(world.stack.engine.levels.of(gina.address, TOYOTA)).toBeDefined()
    await world.chain.scheduler.advanceBy(125_000)
    expect(world.stack.engine.levels.of(gina.address, TOYOTA)).toBeUndefined()
    expect(
      said('the take profit and stop loss of a position were taken away').map(
        (one) => one.fields.why,
      ),
    ).toContain('the close request they hold ran out')
  })

  it('send their request when the price reaches the take profit, and the desk closes the whole position', async () => {
    const alice = client('alice')
    await world.goTo(risesPast(50n) + 3_000)
    expect(world.stack.engine.levels.of(alice.address, TOYOTA), story()).toBeUndefined()
    const sent = said("a position's take profit was reached: its request to close was sent").find(
      (line) => line.fields.level === String(off(50n)),
    )
    expect(sent?.fields, story()).toMatchObject({ symbolId: TOYOTA, which: 'takeProfit' })
    // The kernel hears of the request with its next look at the chain's events, and has the engine close it all.
    await world.goTo(risesPast(50n) + 50_000)
    expect((await alice.position(TOYOTA)).size).toBe(0n)
    const closed = (await api.account(alice.address)).history.find(
      (entry) => entry.kind === 'request',
    )
    expect(closed).toMatchObject({ symbolId: TOYOTA, isBuy: false, size: 100n })
    // Dave and Ella hold positions opened after their requests were signed: nothing was sent for them.
    for (const one of [client('dave'), client('ella')]) {
      const position = await one.position(TOYOTA)
      expect(position.size).toBe(100n)
      expect(position.closeRequestedAt).toBe(0)
    }
  })

  it('send a short’s request when the price rises to its stop loss', async () => {
    const hana = client('hana')
    await world.goTo(risesPast(100n) + 3_000)
    expect((await hana.position(TOYOTA)).closeRequestedAt).toBeGreaterThan(0)
    await world.chain.scheduler.advanceBy(45_000)
    expect((await hana.position(TOYOTA)).size).toBe(0n)
  })

  it('are held through a restart of the engine, and sent after it', async () => {
    const { stack } = world
    const erin = client('erin')
    const old = stack.engine
    stack.kill('engine')
    await world.chain.scheduler.advanceBy(2_000)
    await stack.start('engine')
    await world.chain.scheduler.advanceBy(1_000)
    expect(stack.engine).not.toBe(old)
    expect(stack.engine.levels.of(erin.address, TOYOTA)).toEqual(
      old.levels.of(erin.address, TOYOTA),
    )
    await world.goTo(risesPast(250n) + 3_000)
    expect((await erin.position(TOYOTA)).closeRequestedAt).toBeGreaterThan(0)
  })

  it('send their request while the risk kernel hears no events', async () => {
    const ivy = client('ivy')
    empty.now = true
    try {
      await world.goTo(risesPast(320n) + 3_000)
      expect((await ivy.position(TOYOTA)).closeRequestedAt).toBeGreaterThan(0)
      expect(world.stack.engine.levels.of(ivy.address, TOYOTA)).toBeUndefined()
    } finally {
      empty.now = false
    }
  })
})
