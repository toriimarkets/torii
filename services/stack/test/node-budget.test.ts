import { localAccount } from '@desk/localchain'
import { STARTING_VALUES, USD_UNITS } from '@desk/params'
import {
  hashMarginAdd,
  hashOrder,
  hashPermit,
  hashSession,
  InvalidRequestError,
  type Order,
} from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, DeskClient, serveApi, toJson, type ApiServer, type DeskApi } from '../src/index.ts'
import { NO_DEPOSIT_SEEN } from '../src/api/desk-api.ts'
import { TooBusyError } from '../src/api/kept.ts'
import { TurnedAwayError } from '../src/api/visitors.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const TOYOTA = 3
/** A market that stands still: no refusal of these tests is a price that moved by itself. */
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }
const NO_COLLATERAL = 'There is not enough free collateral. A pending withdrawal counts as gone.'
/** What an order is told of an account that the desk has seen no deposit of. */
const NO_DEPOSIT = NO_DEPOSIT_SEEN

/**
 * What a visitor can make the desk ask its node.
 *
 * A request to a node costs money, and anybody can make a key and sign an order with it. Before
 * these rules an order that its trader signed was worked whatever it was, which is two requests for
 * one that is refused, and the only limit was five orders a second from one caller: 864,000 requests
 * a day from one address that is refused all day. Now an order that can be refused without the chain
 * is refused without the chain, an address that is refused five times in a minute is turned away for
 * a minute, and the desk as a whole takes no more work from visitors than its node's plan carries.
 */
describe('what a visitor can make the desk ask its node', () => {
  let world: World
  let api: DeskApi
  let alice: DeskClient
  let bob: DeskClient
  let carol: DeskClient
  let bot: DeskClient
  let labels: { bots: Set<string>; team: Set<string> }
  let nonce = 9_000n

  /**
   * Every request to the node that the desk made: its services, and the open API. Not the test's own.
   * With a name, the requests of that one.
   */
  const asked = (one?: string): number => {
    let sum = 0
    for (const [who, methods] of world.chain.rpcCounts) {
      if (who === 'test' || who === 'clients' || (one !== undefined && who !== one)) continue
      for (const count of methods.values()) sum += count
    }
    return sum
  }
  const asJson = (value: unknown): unknown => JSON.parse(toJson(value))
  const askOf = async (symbolId: number): Promise<bigint> =>
    (await api.quotes({ symbolId })).quotes[0]?.quote.ask ?? 0n
  const bidOf = async (symbolId: number): Promise<bigint> =>
    (await api.quotes({ symbolId })).quotes[0]?.quote.bid ?? 0n

  /** An order as a front end sends it: signed by the wallet, as JSON. */
  async function orderOf(
    account: PrivateKeyAccount,
    params: {
      symbolId: number
      isBuy: boolean
      size: bigint
      worstPrice?: bigint
      marginBps?: bigint
      reduceOnly?: boolean
    },
  ): Promise<unknown> {
    const config = api.config()
    const quoted = params.isBuy ? await askOf(params.symbolId) : await bidOf(params.symbolId)
    const order: Order = {
      trader: account.address,
      symbolId: BigInt(params.symbolId),
      isBuy: params.isBuy,
      size: params.size,
      // Room of 1% either way unless the test names a price.
      worstPrice: params.worstPrice ?? (quoted * (params.isBuy ? 10_100n : 9_900n)) / 10_000n,
      marginBps: params.marginBps ?? (params.symbolId === FX ? 400n : 3_400n),
      reduceOnly: params.reduceOnly ?? false,
      expiry: BigInt(
        Math.floor((world.chain.scheduler.now() + config.orderValidityMs) / 1_000) + 1,
      ),
      nonce: (nonce += 1n),
      originId: keccak256(toHex('a front end of the test')),
    }
    const signature = await account.sign({ hash: hashOrder(config.domains.settlement, order) })
    return asJson({ order, signature })
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    alice = await world.client('trader: alice')
    bob = await world.client('trader: bob')
    carol = await world.client('trader: carol')
    bot = await world.client('bot: one')
    labels = { bots: new Set([bot.address.toLowerCase()]), team: new Set() }
    api = apiOf(world.stack, labels)
    await world.goTo(world.at(0, 0.1))
    // What is kept of the limits is read once a minute whoever asks. It is read now, so that what
    // follows counts what an order costs and nothing else.
    await api.symbols()
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  describe('an order that can be refused without the chain', () => {
    it('is refused for want of collateral with nothing read of an account the desk has seen no deposit of', async () => {
      const dave = localAccount('a key that somebody made and never funded')
      const before = asked()
      const first = await api.order(
        await orderOf(dave, { symbolId: FX, isBuy: true, size: 1_000n }),
      )
      expect(first).toMatchObject({
        status: 'rejected',
        reason: 'MARGIN_INSUFFICIENT',
        detail: NO_DEPOSIT,
      })
      // Nothing was read: collateral comes into the vault by a deposit, and the desk has heard of none of dave's.
      // Neither the engine nor the risk kernel was asked to work the order.
      expect(asked() - before).toBe(0)
      for (const size of [1_000n, 20_000n, 3_000n]) {
        const again = await api.order(await orderOf(dave, { symbolId: FX, isBuy: true, size }))
        expect(again).toMatchObject({ status: 'rejected', reason: 'MARGIN_INSUFFICIENT' })
      }
      expect(asked() - before).toBe(0)
      // And the account stays one the desk knows nothing of: a look at it reads nothing either.
      expect((await api.account(dave.address)).free).toBe(0n)
      expect(asked() - before).toBe(0)
    })

    it('is refused for want of collateral with one read of an account the desk knows, and after that with none', async () => {
      // Erin had the grant of the faucet through the open API, and holds it in her wallet: nothing is in the vault.
      const erin = localAccount('a key that took the grant and deposited nothing')
      await world.during(api.faucet({ address: erin.address }, '198.51.100.9'), 1_500)
      const before = asked()
      const first = await api.order(
        await orderOf(erin, { symbolId: FX, isBuy: true, size: 1_000n }),
      )
      expect(first).toMatchObject({
        status: 'rejected',
        reason: 'MARGIN_INSUFFICIENT',
        detail: NO_COLLATERAL,
      })
      expect(asked() - before).toBe(1)
      const again = await api.order(
        await orderOf(erin, { symbolId: FX, isBuy: true, size: 3_000n }),
      )
      expect(again).toMatchObject({ status: 'rejected', reason: 'MARGIN_INSUFFICIENT' })
      expect(asked() - before).toBe(1)
    })

    it('is worked when the account holds what a position needs at the least', async () => {
      const before = asked()
      const filled = await world.during(
        api.order(await orderOf(alice.account, { symbolId: FX, isBuy: true, size: 1_000n })),
        3_000,
      )
      expect(filled.status, filled.status === 'rejected' ? filled.detail : '').toBe('filled')
      expect(asked() - before).toBeGreaterThan(5)
      const stock = await world.during(
        api.order(await orderOf(alice.account, { symbolId: TOYOTA, isBuy: true, size: 100n })),
        4_000,
      )
      expect(stock.status, stock.status === 'rejected' ? stock.detail : '').toBe('filled')
    })

    it('is refused in a stock at night, in the words of the risk kernel, and asks nothing', async () => {
      await world.goTo(world.at(0, 0.7))
      const { symbols } = await api.symbols()
      expect(symbols.find((symbol) => symbol.id === TOYOTA)?.opening).toEqual({
        open: false,
        why: 'Stocks open in the day session only.',
      })
      // Bob's account was never read: that is the one request.
      const before = asked()
      const refused = await api.order(
        await orderOf(bob.account, { symbolId: TOYOTA, isBuy: true, size: 100n }),
      )
      expect(refused).toMatchObject({
        status: 'rejected',
        reason: 'CLOSE_ONLY',
        detail: 'Stocks open in the day session only.',
      })
      expect(asked() - before).toBe(1)
      const again = await api.order(
        await orderOf(bob.account, { symbolId: TOYOTA, isBuy: false, size: 100n }),
      )
      expect(again).toMatchObject({ status: 'rejected', reason: 'CLOSE_ONLY' })
      expect(asked() - before).toBe(1)
    })

    it('is refused as malformed when it is reduce-only and there is nothing to reduce, and asks nothing', async () => {
      const before = asked()
      await expect(
        api.order(
          await orderOf(bob.account, {
            symbolId: TOYOTA,
            isBuy: false,
            size: 100n,
            reduceOnly: true,
          }),
        ),
      ).rejects.toThrow(new InvalidRequestError('a reduce-only order needs a position to reduce'))
      expect(asked() - before).toBe(0)
    })

    it('is worked at night when it reduces: what is kept refuses only what can do nothing but open', async () => {
      // Alice holds 100 shares since the day. Selling them is the engine's to work, at night too.
      const sold = await world.during(
        api.order(await orderOf(alice.account, { symbolId: TOYOTA, isBuy: false, size: 100n })),
        4_000,
      )
      expect(sold.status, sold.status === 'rejected' ? sold.detail : '').toBe('filled')
      expect((await api.account(alice.address)).positions.map((one) => one.symbolId)).toEqual([FX])
    })
  })

  describe('an address that is refused five times in a minute', () => {
    it('is turned away for a minute, told so with the reason, and costs the node nothing meanwhile', async () => {
      const erin = localAccount('a second key that nobody funded')
      const order = async () =>
        api.order(await orderOf(erin, { symbolId: FX, isBuy: true, size: 1_000n }))
      for (let times = 0; times < 5; times += 1) {
        expect(await order()).toMatchObject({ status: 'rejected', reason: 'MARGIN_INSUFFICIENT' })
        await world.chain.scheduler.advanceBy(2_000)
      }
      const before = asked()
      const sixth = await order()
      expect(sixth).toMatchObject({ status: 'rejected', reason: 'RATE_LIMIT' })
      expect(sixth.status === 'rejected' ? sixth.detail : '').toMatch(
        /^The trader's address was refused 5 times within a minute and is taken again in \d+ s\. The last refusal: There is not enough free collateral: the desk has seen no deposit of this account\./,
      )
      expect(asked() - before).toBe(0)
      // Being told so is not a sixth refusal: a minute after the fifth the address is taken again.
      await world.chain.scheduler.advanceBy(50_000)
      expect(await order()).toMatchObject({ status: 'rejected', reason: 'RATE_LIMIT' })
      await world.chain.scheduler.advanceBy(9_000)
      expect(await order()).toMatchObject({ status: 'rejected', reason: 'MARGIN_INSUFFICIENT' })
    })

    it('is so too when each refusal cost the node a request: a worst price that the market never had', async () => {
      // Carol has collateral, and the pair trades all night. A twentieth under the market is inside the band, so
      // nothing kept refuses her order: the engine reads her position and finds the price past the order's worst.
      const far = async () =>
        api.order(
          await orderOf(carol.account, {
            symbolId: FX,
            isBuy: true,
            size: 1_000n,
            worstPrice: ((await askOf(FX)) * 9_500n) / 10_000n,
          }),
        )
      const [engine, openApi] = [asked('engine'), asked('api')]
      for (let times = 0; times < 5; times += 1) {
        expect(await world.during(far(), 1_000)).toMatchObject({
          status: 'rejected',
          reason: 'PRICE_MOVED',
        })
      }
      // Her account once, and the engine's read of her position for each of the five.
      expect(asked('api') - openApi).toBe(1)
      expect(asked('engine') - engine).toBe(5)
      const before = asked()
      for (let times = 0; times < 2; times += 1) {
        const told = await far()
        expect(told).toMatchObject({ status: 'rejected', reason: 'RATE_LIMIT' })
        expect(told.status === 'rejected' ? told.detail : '').toContain(
          'The last refusal: The price has moved past the worst price of the order.',
        )
      }
      expect(asked() - before).toBe(0)
    })

    it('is the address a caller calls from as well, whichever keys it signs with', async () => {
      const from = 'a network address'
      for (let key = 0; key < 5; key += 1) {
        const unfunded = localAccount(`one of many keys ${key}`)
        expect(
          await api.order(
            await orderOf(unfunded, { symbolId: FX, isBuy: true, size: 1_000n }),
            from,
          ),
        ).toMatchObject({ status: 'rejected', reason: 'MARGIN_INSUFFICIENT' })
      }
      const next = localAccount('one of many keys 5')
      const before = asked()
      const sixth = await api.order(
        await orderOf(next, { symbolId: FX, isBuy: true, size: 1_000n }),
        from,
      )
      expect(sixth.status === 'rejected' ? sixth.detail : '').toMatch(
        /^The address this came from was refused 5 times within a minute and is taken again in \d+ s\. The last refusal: There is not enough free collateral: the desk has seen no deposit of this account\./,
      )
      expect(asked() - before).toBe(0)
      // The same key from another address is judged by itself.
      expect(
        await api.order(
          await orderOf(next, { symbolId: FX, isBuy: true, size: 1_000n }),
          'another network address',
        ),
      ).toMatchObject({ status: 'rejected', reason: 'MARGIN_INSUFFICIENT' })
    })

    it('is the caller whose requests to the relayer are refused, at no cost where the desk can tell', async () => {
      const from = 'a caller of the relayer'
      const nobody = localAccount('an account that asked for no withdrawal').address
      // The payment of a withdrawal that the desk's own record does not show is refused before anything is asked.
      const before = asked()
      for (let times = 0; times < 5; times += 1) {
        await expect(api.executeWithdraw({ trader: nobody }, from)).rejects.toThrow(
          /^no withdrawal of this account is waiting, as the desk last read the account/,
        )
      }
      const newcomer = { address: localAccount('a newcomer behind the caller').address }
      await expect(api.faucet(newcomer, from)).rejects.toThrow(TurnedAwayError)
      await expect(api.faucet(newcomer, from)).rejects.toThrow(
        /^The address this came from was refused 5 times within a minute and is taken again in \d+ s\. The last refusal: No withdrawal of this account is waiting, as the desk last read the account: one asked for on the vault directly shows once the account is looked at again\.$/,
      )
      expect(asked() - before).toBe(0)
      // What gets a client out is still judged from it, by the desk's own record: refused again, and at no cost.
      await expect(api.executeWithdraw({ trader: nobody }, from)).rejects.toThrow(
        /^no withdrawal of this account is waiting, as the desk last read the account/,
      )
      expect(asked() - before).toBe(0)
    })

    it('holds every order of the account and of its address for the minute after five refusals, what only reduces among them, and takes them after it', async () => {
      const kim = await world.client('trader: kim, whose orders the market never reaches')
      const from = '198.51.100.50'
      const opened = await world.during(
        api.order(await orderOf(kim.account, { symbolId: FX, isBuy: true, size: 1_000n }), from),
        3_000,
      )
      expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
      // Five buys at a price the market never had turn kim's address, and the one she calls from, away.
      const far = async () =>
        api.order(
          await orderOf(kim.account, {
            symbolId: FX,
            isBuy: true,
            size: 1_000n,
            worstPrice: ((await askOf(FX)) * 9_000n) / 10_000n,
          }),
          from,
        )
      for (let times = 0; times < 5; times += 1) {
        expect(await world.during(far(), 1_000)).toMatchObject({ reason: 'PRICE_MOVED' })
      }
      expect(await far()).toMatchObject({
        reason: 'RATE_LIMIT',
        detail: expect.stringMatching(/^The trader's address was refused 5 times/) as string,
      })
      // The minute holds every kind of order: one that only reduces waits for it too, at no cost.
      const sale = async () =>
        api.order(
          await orderOf(kim.account, {
            symbolId: FX,
            isBuy: false,
            size: 1_000n,
            reduceOnly: true,
          }),
          from,
        )
      const before = asked()
      expect(await sale()).toMatchObject({
        reason: 'RATE_LIMIT',
        detail: expect.stringMatching(/^The trader's address was refused 5 times/) as string,
      })
      expect(asked() - before).toBe(0)
      // A minute later she closes what she holds.
      await world.chain.scheduler.advanceBy(60_000)
      const closed = await world.during(sale(), 3_000)
      expect(closed.status, closed.status === 'rejected' ? closed.detail : '').toBe('filled')
    })

    it("is never one of the desk's own labelled bots, which play its drills", async () => {
      const far = async () =>
        api.order(
          await orderOf(bot.account, {
            symbolId: FX,
            isBuy: true,
            size: 1_000n,
            worstPrice: ((await askOf(FX)) * 9_000n) / 10_000n,
          }),
        )
      for (let times = 0; times < 7; times += 1) {
        expect(await world.during(far(), 1_000)).toMatchObject({
          status: 'rejected',
          reason: 'PRICE_MOVED',
        })
      }
    })

    it('is not one that was told what the symbol is in: a stock at night is closed to everybody, and saying so costs nothing', async () => {
      const before = asked()
      for (let times = 0; times < 8; times += 1) {
        expect(
          await api.order(
            await orderOf(bob.account, { symbolId: TOYOTA, isBuy: true, size: 100n }),
          ),
        ).toMatchObject({
          status: 'rejected',
          reason: 'CLOSE_ONLY',
          detail: 'Stocks open in the day session only.',
        })
      }
      expect(asked() - before).toBe(0)
    })

    it('does not hold against anybody what was the desk itself: a risk kernel that is away', async () => {
      const frank = await world.client('trader: frank')
      world.stack.kill('kernel')
      for (let times = 0; times < 6; times += 1) {
        expect(
          await api.order(
            await orderOf(frank.account, { symbolId: FX, isBuy: true, size: 1_000n }),
          ),
        ).toMatchObject({ status: 'rejected', reason: 'RISK_KERNEL_UNAVAILABLE' })
      }
      await world.stack.start('kernel')
      await world.chain.scheduler.advanceBy(5_000)
      const filled = await world.during(
        api.order(await orderOf(frank.account, { symbolId: FX, isBuy: true, size: 1_000n })),
        3_000,
      )
      expect(filled.status, filled.status === 'rejected' ? filled.detail : '').toBe('filled')
    })
  })

  describe('what the whole desk may ask its node', () => {
    /** The status is kept for five seconds. */
    const statusOf = async (desk: DeskApi) => {
      await world.chain.scheduler.advanceBy(5_500)
      return desk.status()
    }

    it('is shown in the status, and is no alarm on a day like this one', async () => {
      const status = await statusOf(api)
      expect(status.node).toMatchObject({
        budget: 600,
        alarmAt: 480,
        share: 150,
        callerShare: 300,
        overMinutes: 10,
        turnedAway: 0,
        underWay: 0,
      })
      expect(status.node?.used).toBeGreaterThan(20)
      expect(status.node?.used).toBeLessThan(480)
      expect(status.alarms.filter((alarm) => alarm.includes('its node'))).toEqual([])
    })

    it('stops what opens at four fifths of it, goes on taking what reduces, and tells the operator', async () => {
      const gina = await world.client('trader: gina')
      const hugo = await world.client('trader: hugo')
      const opened = await world.during(
        api.order(await orderOf(gina.account, { symbolId: FX, isBuy: true, size: 1_000n })),
        3_000,
      )
      expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')

      const used = (await statusOf(api)).node?.used ?? 0
      expect(used).toBeGreaterThan(40)
      // A desk whose node carries so little that its alarm stands between nine and sixteen requests above
      // what it has asked in the last ten minutes. An order may ask sixteen, after the one read of its
      // account: none that opens has room, and one that reduces has, in the fifth above the alarm.
      const aMinute = Math.floor((used + 16) / 8)
      const small = apiOf(world.stack, labels, { nodeRequestsAMinute: aMinute })
      // What it keeps of the limits is the desk's own to read, once a minute, whoever asks.
      await small.symbols()

      // Hugo's account is read, which is one request. His order is not worked.
      const before = asked()
      const refused = await small.order(
        await orderOf(hugo.account, { symbolId: FX, isBuy: true, size: 1_000n }),
      )
      expect(refused).toEqual({
        status: 'rejected',
        ok: false,
        reason: 'RATE_LIMIT',
        detail:
          'The desk has asked its node nearly as much as it may in 10 minutes. Until there is room again it takes only what reduces a position or protects one, and what gets a client out.',
      })
      expect(asked() - before).toBe(1)
      // It is not held against him: he is told the same again, and not that he is turned away.
      for (let times = 0; times < 6; times += 1) {
        const again = await small.order(
          await orderOf(hugo.account, { symbolId: FX, isBuy: true, size: 1_000n }),
        )
        expect(again.status === 'rejected' ? again.detail : '').toContain('nearly as much')
      }
      expect(asked() - before).toBe(1)

      // What reduces is taken: Gina closes what she opened.
      const closed = await world.during(
        small.order(
          await orderOf(gina.account, {
            symbolId: FX,
            isBuy: false,
            size: 1_000n,
            reduceOnly: true,
          }),
        ),
        3_000,
      )
      expect(closed.status, closed.status === 'rejected' ? closed.detail : '').toBe('filled')

      const status = await statusOf(small)
      const node = status.node
      expect(node).toMatchObject({ budget: aMinute * 10, alarmAt: aMinute * 8, turnedAway: 7 })
      expect(status.alarms.filter((alarm) => alarm.includes('its node'))).toEqual([
        `The desk asked its node for ${node?.used ?? 0} requests in the last 10 minutes, of the ${aMinute * 10} it may ask. From ${aMinute * 8} it takes from visitors only what reduces a position, protects one or gets a client out, and from ${node?.exitsAt ?? 0} only what gets a client out, one account and one network address at a time. Work of visitors refused for it in those minutes: 7.`,
      ])
      // The desk whose node carries the starting value saw the same requests and has room.
      expect((await statusOf(api)).alarms.filter((alarm) => alarm.includes('its node'))).toEqual([])
    })

    it('holds back nothing of the desk itself: the day rolls while visitors are turned away', async () => {
      // A desk that may ask its node nothing at all takes no work from a visitor.
      const none = apiOf(world.stack, labels, { nodeRequestsAMinute: 0 })
      const day = (await none.status()).day
      const ivan = await world.client('trader: ivan')
      await world.goTo(world.at(day + 1, 0.05))
      const refused = await none.order(
        await orderOf(ivan.account, { symbolId: FX, isBuy: true, size: 1_000n }),
      )
      // Not even his account is read: he is told to come back.
      expect(refused).toMatchObject({ status: 'rejected', reason: 'RATE_LIMIT' })
      const status = await statusOf(none)
      expect(status).toMatchObject({
        day: day + 1,
        bands: { day: day + 1, current: true },
        statement: { lastDay: day, upToDate: true },
      })
      expect(status.alarms.filter((alarm) => !alarm.includes('its node'))).toEqual([])
      expect(await world.booksBalance()).toBe(true)
    })
  })

  describe('over HTTP', () => {
    let server: ApiServer
    const post = (path: string, body: unknown): Promise<Response> =>
      fetch(`http://127.0.0.1:${server.port}${path}`, {
        method: 'POST',
        body: JSON.stringify(body),
      })

    beforeAll(async () => {
      server = await serveApi({
        api,
        onHistory: (listener) => {
          world.stack.engine.history.on(listener)
        },
        port: 0,
        host: '127.0.0.1',
        scheduler: world.chain.scheduler,
        logger: world.stack.logger,
      })
    })

    afterAll(async () => {
      await server.close()
    })

    it('the caller is the address the request came from: its refusals are counted, and it is answered 429 when it is turned away', async () => {
      const nobody = localAccount('an account that asked for no withdrawal either').address
      for (let times = 0; times < 5; times += 1) {
        // Nothing waits for it, as the desk's own record shows: refused at no cost, and counted.
        const refused = await post('/v1/withdrawals/execute', { trader: nobody })
        expect(refused.status).toBe(400)
        // The server takes five of these in ten seconds from one address.
        await world.chain.scheduler.advanceBy(2_100)
      }
      const turnedAway = await post('/v1/faucet', {
        address: localAccount('a newcomer behind the same address').address,
      })
      expect(turnedAway.status).toBe(429)
      const said = (await turnedAway.json()) as { error: { code: string; message: string } }
      expect(said.error.code).toBe('RATE_LIMIT')
      expect(said.error.message).toMatch(
        /^The address this came from was refused 5 times within a minute and is taken again in \d+ s\. The last refusal: No withdrawal of this account is waiting, as the desk last read the account: one asked for on the vault directly shows once the account is looked at again\.$/,
      )
      // What gets a client out is still judged from it: the payment of a withdrawal, which nothing waits for.
      expect((await post('/v1/withdrawals/execute', { trader: nobody })).status).toBe(400)
      // An order from the same address is told the same, as an order is told everything: with status 200.
      const order = await post(
        '/v1/orders',
        await orderOf(alice.account, { symbolId: FX, isBuy: true, size: 1_000n }),
      )
      expect(order.status).toBe(200)
      expect(await order.json()).toMatchObject({ status: 'rejected', reason: 'RATE_LIMIT' })
    })
  })
})

/**
 * Work of addresses that have never deposited has a fixed share of the budget together, 30%, from
 * however many network addresses. The rest is kept for the desk's own requests and for accounts that
 * have deposited. Before this rule fifty network addresses could hold the desk at the point where it
 * stops opening, and nobody could open.
 */
describe('what fifty addresses that have never deposited can make the desk ask', () => {
  let world: World
  let api: DeskApi
  let alice: DeskClient
  let nonce = 50_000n

  const asJson = (value: unknown): unknown => JSON.parse(toJson(value))
  const askOf = async (symbolId: number): Promise<bigint> =>
    (await api.quotes({ symbolId })).quotes[0]?.quote.ask ?? 0n
  async function orderOf(account: PrivateKeyAccount, size: bigint): Promise<unknown> {
    const config = api.config()
    const order: Order = {
      trader: account.address,
      symbolId: BigInt(FX),
      isBuy: true,
      size,
      worstPrice: ((await askOf(FX)) * 10_100n) / 10_000n,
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
  /** A margin top-up of alice's position in the pair, signed by `signer`. */
  async function topUpOf(signer: PrivateKeyAccount): Promise<unknown> {
    const request = {
      trader: alice.address,
      symbolId: BigInt(FX),
      amount: 1_000_000n,
      nonce: (nonce += 1n),
      deadline: BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + 600),
    }
    const signature = await signer.sign({
      hash: hashMarginAdd(api.config().domains.settlement, request),
    })
    return asJson({ request, signature })
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    alice = await world.client('trader: alice')
    api = apiOf(world.stack)
    await world.goTo(world.at(0, 0.1))
    await api.symbols()
    // Alice has deposited, around the open API: the desk knows of it from the chain's events. Her first order has
    // her account read, and with it the desk knows that she has deposited at least the least margin.
    const first = await world.during(
      api.order(await orderOf(alice.account, 1_000n), '192.0.2.10'),
      3_000,
    )
    expect(first.status, first.status === 'rejected' ? first.detail : '').toBe('filled')
    expect((await api.account(alice.address)).free).toBeGreaterThan(0n)
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('use up their share together, and no more: the desk stays far from the point where it stops opening', async () => {
    // Fifty network addresses, each with keys that hold nothing. Their orders cost the node nothing: the desk has
    // seen no deposit of theirs, and refuses them with nothing read.
    const before = api.nodeUse.strangers.used
    for (let caller = 0; caller < 50; caller += 1) {
      const key = localAccount(`a key of network address ${caller} that orders`)
      expect(await api.order(await orderOf(key, 1_000n), `203.0.113.${caller}`)).toMatchObject({
        status: 'rejected',
        reason: 'MARGIN_INSUFFICIENT',
        detail: NO_DEPOSIT,
      })
    }
    expect(api.nodeUse.strangers.used).toBe(before)
    // What they can have the desk try is what such a key signs for an account that is not its own: a top-up of
    // alice's position, which the contracts refuse in its trial, one request each. Thirty-six a minute, so that no
    // address is refused more than once in a minute.
    let tried = 0
    let next: Error | undefined
    for (let minute = 0; minute < 6 && next === undefined; minute += 1) {
      for (let one = 0; one < 36; one += 1) {
        const caller = (minute * 36 + one) % 50
        const key = localAccount(`a key of network address ${caller}, minute ${minute}`)
        try {
          await world.during(api.addMargin(await topUpOf(key), `203.0.113.${caller}`), 200)
        } catch (error) {
          if (error instanceof TurnedAwayError) {
            next = error
            break
          }
          expect((error as Error).message).toMatch(/would revert/)
        }
        tried += 1
      }
      await world.chain.scheduler.advanceBy(61_000)
    }
    // 180 requests are 30% of the 600 that ten minutes may ask. The read of alice's account for her first order is
    // not among them: the chain's events had shown her deposit. A top-up that the trader did not sign has the
    // trader's code asked before its trial: it is held at the six requests of a transaction and of that question
    // while it is tried, and counted at two once its trial is refused. After 88 the share has no room for the six
    // of the next, which waits for room. None of it is held against alice's own share: she did not sign it.
    expect(tried).toBe(88)
    expect(next?.message).toBe(
      'Requests of accounts that hold nothing at the desk, such as addresses that never deposited, and requests whose signer the desk cannot tell, have had the desk ask its node for as much as they may together in 10 minutes. Try again in a few minutes.',
    )
    await world.chain.scheduler.advanceBy(5_500)
    const status = await api.status()
    expect(status.node?.strangers).toEqual({ used: 176, share: 180, turnedAway: 1 })
    expect(status.node?.used).toBeLessThan(status.node?.alarmAt ?? 0)
    expect(status.alarms.filter((alarm) => alarm.includes('its node'))).toEqual([
      'Accounts that hold nothing at the desk, such as addresses that never deposited, and requests whose signer the desk cannot tell had the desk ask its node for 176 of the 180 requests they may have together in the last 10 minutes, and 1 of their requests waited for room. Until there is room, a first deposit of a wallet the desk cannot vouch for and the first look at a new account wait. The faucet has its own hour, and an account that holds a position or collateral at the desk is not held back by it, nor is what gets an account out that holds anything there.',
    ])
  })

  it('keep waiting while it lasts a request that names a depositor without her signature, and not a newcomer at the faucet, which has its own hour', async () => {
    const newcomer = localAccount('somebody new who wants the grant').address
    await expect(
      world.during(api.faucet({ address: newcomer }, '198.51.100.1'), 1_500),
    ).resolves.toMatchObject({ status: 'success' })
    // A top-up of alice's position signed by a key that is not hers is nobody's the desk can tell.
    const stranger = localAccount('a key that is not alice and not a session of hers')
    await expect(
      world.during(api.addMargin(await topUpOf(stranger), '198.51.100.2'), 1_500),
    ).rejects.toThrow(TurnedAwayError)
  })

  it('hold back nothing of an account that has deposited: alice opens, and tops up what she opened', async () => {
    const filled = await world.during(
      api.order(await orderOf(alice.account, 1_000n), '192.0.2.10'),
      3_000,
    )
    expect(filled.status, filled.status === 'rejected' ? filled.detail : '').toBe('filled')
    const added = await world.during(
      api.addMargin(await topUpOf(alice.account), '192.0.2.10'),
      1_500,
    )
    expect(added.status).toBe('success')
  })

  it('have their share back once the ten minutes are over', async () => {
    await world.chain.scheduler.advanceBy(600_000)
    const newcomer = localAccount('somebody new who waited ten minutes')
    await expect(
      world.during(api.faucet({ address: newcomer.address }, '198.51.100.3'), 1_500),
    ).resolves.toMatchObject({ status: 'success' })
  })

  it('count an account with them while it holds less than the least margin of 1,000 at the desk, and no position', async () => {
    const strangers = (): number => api.nodeUse.strangers.used
    /** A deposit through the open API, with the permit the wallet signs. */
    const depositOf = async (client: DeskClient, usd: bigint): Promise<unknown> => {
      const amount = usd * 1_000_000n
      const deadline = BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + 600)
      const permit = {
        owner: client.address,
        spender: world.chain.deployment.contracts.vault,
        value: amount,
        nonce: await world.stack.reader.permitNonce(client.address),
        deadline,
      }
      const signature = await client.account.sign({
        hash: hashPermit(world.stack.domains.collateral, permit),
      })
      return asJson({ owner: client.address, amount, deadline, signature })
    }
    const small = new DeskClient(world.stack, localAccount('somebody who deposits 999'), 'terminal')
    await world.during(
      world.stack.relayer.faucet(small.address).then((sent) => sent.wait()),
      1_500,
    )
    let before = strangers()
    // The grant went around the open API: a look reads nothing of an account the desk knows nothing of.
    await world.during(api.account(small.address), 1_500)
    // 999 is a stranger's deposit, with the read of the wallet it names, and so is the account's next read: 999 is
    // less than a position needs.
    await world.during(api.deposit(await depositOf(small, 999n), '198.51.100.20'), 1_500)
    await world.during(api.account(small.address), 1_500)
    expect(strangers() - before).toBe(1 + 5 + 1)
    // One more takes what it holds at the desk to the least margin: that deposit is its own already, judged by the
    // read of the look just before. From then on the account's own work is not a stranger's.
    before = strangers()
    await world.during(api.deposit(await depositOf(small, 1n), '198.51.100.20'), 1_500)
    expect(strangers() - before).toBe(0)
    before = strangers()
    await world.during(api.account(small.address), 1_500)
    await world.during(api.deposit(await depositOf(small, 1n), '198.51.100.20'), 1_500)
    expect(strangers() - before).toBe(0)
  })

  it('count an account that traded and then took all but 500 out with them, whatever the record says: it holds no position, and less than the least margin', async () => {
    const strangers = (): number => api.nodeUse.strangers.used
    // Five thousand deposited, a round trip in the pair, and all but 500 of the deposits taken out again.
    const leaves = await world.client('trader: trades, then takes the money out')
    const opened = await world.during(
      leaves.order({ symbolId: FX, isBuy: true, size: 1_000n }),
      3_000,
    )
    expect(opened.status).toBe('filled')
    const closed = await world.during(
      leaves.order({ symbolId: FX, isBuy: false, size: 1_000n, reduceOnly: true }),
      3_000,
    )
    expect(closed.status).toBe('filled')
    await world.during(leaves.requestWithdraw(4_500n * 1_000_000n), 1_500)
    await world.chain.scheduler.advanceBy(61_000)
    await world.during(leaves.executeWithdraw(), 1_500)
    // Read once, it shows 500: its next deposit is a stranger's, though the engine's record has its trades.
    await world.during(api.account(leaves.address), 1_500)
    const before = strangers()
    const amount = 100n * 1_000_000n
    const deadline = BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + 600)
    const permit = {
      owner: leaves.address,
      spender: world.chain.deployment.contracts.vault,
      value: amount,
      nonce: await world.stack.reader.permitNonce(leaves.address),
      deadline,
    }
    const signature = await leaves.account.sign({
      hash: hashPermit(world.stack.domains.collateral, permit),
    })
    await world.during(
      api.deposit(asJson({ owner: leaves.address, amount, deadline, signature }), '198.51.100.21'),
      1_500,
    )
    expect(strangers() - before).toBe(5)
  })

  it("take an account that the engine's record shows to have traded for one that has deposited, until it is read", async () => {
    // An open API that has read nobody, as after a restart of the engine's process. Alice traded above.
    const fresh = apiOf(world.stack)
    const filled = await world.during(
      fresh.order(await orderOf(alice.account, 1_000n), '192.0.2.11'),
      3_000,
    )
    expect(filled.status, filled.status === 'rejected' ? filled.detail : '').toBe('filled')
    expect(fresh.nodeUse.strangers.used).toBe(0)
  })
})

/**
 * One trader's address can have the desk ask its node for a quarter of the budget for its orders: 150
 * requests in ten minutes, at fourteen an order that is filled. An order that only reduces is outside
 * that share. Held to it, a client who had ten orders filled in a minute could not close by order for up
 * to ten minutes. It is held to the share of the address it comes from, and to the whole budget.
 */
describe("a trader's share of the budget", () => {
  let world: World
  let api: DeskApi
  let alice: DeskClient
  let nonce = 60_000n

  const asJson = (value: unknown): unknown => JSON.parse(toJson(value))
  /**
   * An order of the pair, with room of 1% for the price.
   * @param worstBps The worst price, in basis points of the quoted one, if not that.
   */
  async function orderOf(isBuy: boolean, reduceOnly = false, worstBps?: bigint): Promise<unknown> {
    const config = api.config()
    const quote = (await api.quotes({ symbolId: FX })).quotes[0]?.quote
    const quoted = (isBuy ? quote?.ask : quote?.bid) ?? 0n
    const order: Order = {
      trader: alice.address,
      symbolId: BigInt(FX),
      isBuy,
      size: 1_000n,
      worstPrice: (quoted * (worstBps ?? (isBuy ? 10_100n : 9_900n))) / 10_000n,
      marginBps: 400n,
      reduceOnly,
      expiry: BigInt(
        Math.floor((world.chain.scheduler.now() + config.orderValidityMs) / 1_000) + 1,
      ),
      nonce: (nonce += 1n),
      originId: keccak256(toHex('a front end of the test')),
    }
    const signature = await alice.account.sign({
      hash: hashOrder(config.domains.settlement, order),
    })
    return asJson({ order, signature })
  }
  /** What the work of alice's address is counted at against her share. */
  const counted = (): number | undefined =>
    api
      .visitors()
      .heaviest.find((one) => one.whose === 'trader' && one.address === alice.address.toLowerCase())
      ?.requests

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    alice = await world.client('trader: alice, whose orders all fill', 50_000n)
    api = apiOf(world.stack)
    await world.goTo(world.at(0, 0.1))
    await api.symbols()
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('holds what opens to it, and what only reduces', async () => {
    const from = '192.0.2.20'
    let fills = 0
    let refused: Awaited<ReturnType<DeskApi['order']>> | undefined
    // Buys only, each filled, two seconds apart: they add to one long position.
    for (let one = 0; one < 12 && refused === undefined; one += 1) {
      const result = await world.during(api.order(await orderOf(true), from), 3_000)
      if (result.status === 'filled') fills += 1
      else refused = result
      await world.chain.scheduler.advanceBy(2_000)
    }
    // Ten fills are 140 of the 150. The eleventh may ask sixteen, and that is more than is left.
    expect(fills).toBe(10)
    expect(counted()).toBe(140)
    expect(refused).toMatchObject({
      status: 'rejected',
      reason: 'RATE_LIMIT',
      detail:
        "The trader's address has had the desk ask its node as much as one address may in 10 minutes. Try again in a few minutes.",
    })
    // An order that only reduces is held by her share as well, all of her work counted, and taken while the share is
    // not used up: a client who sells once a minute always has the next sale taken. Past it the next is refused. What
    // gets her out is held by its own allowances, not by her share: her request to close, below, is taken all the same.
    const sale = await world.during(api.order(await orderOf(false, true), from), 3_000)
    expect(sale.status).toBe('filled')
    expect(counted()).toBe(154)
    const out = await world.during(api.order(await orderOf(false, true), from), 3_000)
    expect(out).toMatchObject({
      status: 'rejected',
      reason: 'RATE_LIMIT',
      detail:
        "The trader's address has had the desk ask its node as much as one address may in 10 minutes. Try again in a few minutes.",
    })
    expect(counted()).toBe(154)
  })

  it('holds what only reduces to an allowance for the account, 20 orders in ten minutes, and takes her request to close beyond both', async () => {
    const most = STARTING_VALUES.reduceOnlyOrdersAnAccount
    expect(most).toBe(20)
    const from = '192.0.2.21'
    // Ten minutes on, her share is hers again.
    await world.chain.scheduler.advanceBy(STARTING_VALUES.nodeRequestsOverMinutes * 60_000)
    // One sale that only reduces fills at the market. Nineteen a twentieth above it are inside the band, so the
    // engine works each, and none fills. With one that fills, nobody is turned away for an hour by the desk. They come
    // eighteen seconds apart: five refusals within a minute would hold her next for the minute, whatever its kind.
    const first = await world.during(api.order(await orderOf(false, true), from), 3_000)
    expect(first.status, first.status === 'rejected' ? first.detail : '').toBe('filled')
    const outcomes: string[] = []
    for (let one = 1; one < most; one += 1) {
      const result = await world.during(api.order(await orderOf(false, true, 10_500n), from), 3_000)
      outcomes.push(result.status === 'rejected' ? result.reason : result.status)
      await world.chain.scheduler.advanceBy(15_000)
    }
    // Nineteen were worked and refused for their price. With the one that filled, that is twenty: the next is past
    // her allowance, refused before anything is asked of anybody.
    expect(outcomes.every((one) => one === 'PRICE_MOVED')).toBe(true)
    const past = await world.during(api.order(await orderOf(false, true, 10_500n), from), 3_000)
    expect(past).toMatchObject({ status: 'rejected', reason: 'RATE_LIMIT' })
    if (past.status === 'rejected') {
      expect(past.detail).toContain(
        'orders that only reduce taken in 10 minutes that one account may have.',
      )
    }
    // Ten minutes on, she has her twenty again. Thirty sent at once, from four network addresses, find twenty
    // places: the look and the count are one step, and none passes the look before the others are counted.
    await world.chain.scheduler.advanceBy(STARTING_VALUES.nodeRequestsOverMinutes * 60_000)
    const burst = await world.during(
      Promise.all(
        Array.from({ length: 30 }, async (_, one) =>
          api.order(await orderOf(false, true, 10_500n), `192.0.2.${30 + (one % 4)}`),
        ),
      ),
      20_000,
    )
    const beyond = burst.filter(
      (one) => one.status === 'rejected' && one.detail.includes('that one account may have.'),
    )
    expect(beyond).toHaveLength(10)
    // A request to close is held by neither: asked to close, the desk closes her position with a fill of its own.
    const asked = await world.during(alice.requestClose(FX), 2_000)
    expect(asked.status).toBe('success')
    await world.chain.scheduler.advanceBy(45_000)
    expect((await alice.position(FX)).size).toBe(0n)
  })
})

/**
 * Anybody may ask about any address, and an address costs nothing to make. A look at an account that the
 * desk knows nothing of, one it has never read, has sent nothing to the chain for and keeps no history
 * of, reads nothing: the desk shows it as an account that holds nothing. Before, each such look was one
 * read of the chain out of the share that all work of strangers has together, and looks at made-up
 * accounts from two network addresses used that share up for good: from then on no newcomer had its
 * grant, its first deposit or its session key taken.
 */
describe('a look at an account the desk knows nothing of', () => {
  let world: World
  let api: DeskApi

  /** The requests of the open API to the node, which it reads the chain through on a connection of its own. */
  const askedByApi = (): number =>
    [...(world.chain.rpcCounts.get('api')?.values() ?? [])].reduce((sum, one) => sum + one, 0)

  beforeAll(async () => {
    world = await startWorld()
    api = apiOf(world.stack)
    await world.goTo(world.at(0, 0.1))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it("reads nothing, and costs the strangers' share nothing: after five minutes of such looks from four network addresses a newcomer has its grant", async () => {
    const callers = ['203.0.113.1', '203.0.113.2', '203.0.113.3', '203.0.113.4']
    const before = askedByApi()
    let looks = 0
    let busy = 0
    for (let second = 0; second < 300; second += 5) {
      for (const caller of callers) {
        // One look every five seconds from each: twelve a minute, as many as one caller may have read.
        looks += 1
        const address = localAccount(`a made-up address ${looks}`).address
        const shown = await world
          .during(api.account(address, caller), 200)
          .catch((error: unknown) => error)
        if (shown instanceof Error) busy += 1
        else expect(shown).toMatchObject({ address, free: 0n, wallet: 0n, positions: [] })
      }
      await world.chain.scheduler.advanceBy(4_200)
    }
    expect(looks).toBe(240)
    expect(busy).toBe(0)
    expect(askedByApi() - before).toBe(0)
    expect(api.nodeUse.strangers.used).toBe(0)
    const newcomer = localAccount('a newcomer after the looks').address
    const granted = await world.during(api.faucet({ address: newcomer }, '198.51.100.9'), 3_000)
    expect(granted.status).toBe('success')
    // The grant went to the chain through the desk: the newcomer's next look reads it.
    const shown = await world.during(api.account(newcomer, '198.51.100.9'), 1_500)
    expect(shown.wallet).toBe(api.config().faucetAmount)
  })

  it('keeps no newcomer out while four callers look at made-up accounts, and shows an account it knows as it is', async () => {
    const callers = ['198.51.100.61', '198.51.100.62', '198.51.100.63', '198.51.100.64']
    const amount = 2_000n * USD_UNITS
    // Alice traded through the desk, which reads her account again when its read is five minutes old.
    const alice = await world.client('trader: alice, whose page stays open')
    const opened = await world.during(
      alice.order({ symbolId: FX, isBuy: true, size: 1_000n }),
      3_000,
    )
    expect(opened.status).toBe('filled')
    const freeAtFirst = (await world.during(api.account(alice.address, '192.0.2.40'), 1_000)).free
    // A newcomer whose collateral came around the desk: the desk knows nothing of it yet. It is the first of
    // the newcomers that look.
    const funded = localAccount('a newcomer with collateral of its own')
    await world.during(world.operator.fundTeamAccount(funded.address, amount), 1_500)
    let made = 0
    let newcomers = 0
    let busy = 0
    let registered: unknown
    for (let second = 1; second <= 360; second += 1) {
      // Each of the four looks at a made-up account every second, and every three seconds a newcomer looks
      // at its own, from an address of its own, after them.
      const looks: Promise<unknown>[] = callers.map((caller) =>
        api
          .account(localAccount(`made up while newcomers look ${(made += 1)}`).address, caller)
          .catch(() => undefined),
      )
      if (second % 3 === 0) {
        newcomers += 1
        const [address, from] =
          second === 3
            ? [funded.address, '192.0.2.41']
            : [
                localAccount(`a newcomer that looks at second ${second}`).address,
                `192.0.2.${100 + (second % 100)}`,
              ]
        looks.push(
          api.account(address, from).catch((error: unknown) => {
            if (!(error instanceof TooBusyError)) throw error
            busy += 1
          }),
        )
      }
      // Alice adds to her collateral around the desk, as a client with test ETH of its own can.
      if (second === 60) {
        await world.during(world.operator.fundTeamAccount(alice.address, amount), 1_500)
        await world.during(alice.deposit(amount), 1_500)
      }
      if (second % 3 === 0) looks.push(api.account(alice.address, '192.0.2.40'))
      // The funded newcomer deposits through the desk with a permit, and then registers its session key, as
      // the Trade page does: the desk registers a key only for a wallet that has had a grant or holds a deposit.
      if (second === 300) {
        const config = api.config()
        const deadline = BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + 600)
        const permit = {
          owner: funded.address,
          spender: config.contracts.vault,
          value: amount,
          nonce: await world.stack.reader.permitNonce(funded.address),
          deadline,
        }
        const deposited = await world.during(
          api.deposit(
            JSON.parse(
              toJson({
                owner: funded.address,
                amount,
                deadline,
                signature: await funded.sign({
                  hash: hashPermit(config.domains.collateral, permit),
                }),
              }),
            ),
            '192.0.2.41',
          ),
          1_500,
        )
        expect(deposited.status).toBe('success')
        const session = {
          trader: funded.address,
          key: localAccount('the session key of the funded newcomer').address,
          validUntil: BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + 3_600),
          maxNotionalPerOrder: 1_000n * USD_UNITS,
        }
        const signature = await funded.sign({
          hash: hashSession(world.stack.domains.settlement, session),
        })
        registered = await world
          .during(api.session(JSON.parse(toJson({ session, signature })), '192.0.2.41'), 1_500)
          .catch((error: unknown) => error)
      }
      await world.during(Promise.all(looks), 1_000)
    }
    expect(made).toBe(1_440)
    expect(newcomers).toBe(120)
    expect(busy).toBe(0)
    // Alice's page shows what she added around the desk: her read was five minutes old, and was made again.
    expect((await api.account(alice.address, '192.0.2.40')).free).toBe(freeAtFirst + amount)
    // The newcomer's deposit and session key were taken, and its account read once the desk had sent them: it
    // shows its collateral in the vault.
    expect(registered).toMatchObject({ status: 'success' })
    expect((await api.account(funded.address, '192.0.2.41')).free).toBe(amount)
  })
})
