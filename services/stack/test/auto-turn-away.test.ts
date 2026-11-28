import { localAccount } from '@desk/localchain'
import { DEMO, STARTING_VALUES } from '@desk/params'
import { hashOrder, type Order } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi, type DeskClient } from '../src/index.ts'
import { turnedAwayAlarm } from '../src/status.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const TOYOTA = 3
/** A market that stands still: no refusal of these tests is a price that moved by itself. */
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }

/**
 * The desk turns an address away for an hour by itself: one whose orders in the last ten minutes were
 * worked twenty times or more, never filled, and were refused for a reason of their own at least four
 * times in five. Such an address costs the node two requests an order and trades nothing. An address
 * whose orders fill is never turned away by itself, however many of its orders are refused.
 */
describe('the desk turns an address away for an hour by itself', () => {
  let world: World
  let api: DeskApi
  let alice: DeskClient
  let nonce = 90_000n

  /** Every request to the node that the desk made: its services, and the open API. Not the test's own. */
  const asked = (): number => {
    let sum = 0
    for (const [who, methods] of world.chain.rpcCounts) {
      if (who === 'test' || who === 'clients') continue
      for (const count of methods.values()) sum += count
    }
    return sum
  }
  const asJson = (value: unknown): unknown => JSON.parse(toJson(value))
  /**
   * A buy, signed: of the pair unless told otherwise. `past`: a worst price a twentieth under the market,
   * which the market is past. It is inside the band, so the engine works the order, asks the node, and
   * refuses it: one beyond the band no fill can reach, and the open API refuses it from what it keeps.
   */
  async function orderOf(
    account: PrivateKeyAccount,
    worst?: bigint | 'past',
    of: { readonly symbolId: number; readonly size: bigint; readonly marginBps: bigint } = {
      symbolId: FX,
      size: 1_000n,
      marginBps: 400n,
    },
  ): Promise<unknown> {
    const config = api.config()
    const quote = (await api.quotes({ symbolId: of.symbolId })).quotes[0]?.quote
    const order: Order = {
      trader: account.address,
      symbolId: BigInt(of.symbolId),
      isBuy: true,
      size: of.size,
      worstPrice:
        worst === 'past'
          ? ((quote?.ask ?? 0n) * 9_500n) / 10_000n
          : (worst ?? ((quote?.ask ?? 0n) * 10_100n) / 10_000n),
      marginBps: of.marginBps,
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
  /** Sends orders in fives, each five within a minute, and lets the minute that turns the address away pass. */
  async function inFives(
    send: () => Promise<{ status: string; reason?: string }>,
    orders: number,
  ): Promise<void> {
    for (let sent = 0; sent < orders; sent += 1) {
      const result = await send()
      expect(result.status).toBe('rejected')
      if (sent % 5 === 4 && sent < orders - 1) {
        await world.chain.scheduler.advanceBy(STARTING_VALUES.refusalCooldownMs + 1_000)
      }
    }
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    alice = await world.client('trader: alice')
    api = apiOf(world.stack)
    await world.goTo(world.at(0, 0.1))
    await api.symbols()
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('turns away an account whose orders the engine refuses for a reason of their own and never fills, and the network address they come from', async () => {
    const erin = await world.client('trader: erin, whose orders never fill')
    const from = '198.51.100.70'
    const most = STARTING_VALUES.autoTurnAwayOrders
    /** An order whose worst price the market is past: the engine refuses it, after it has asked the node. */
    const priceMoved = async () => {
      const result = await world.during(api.order(await orderOf(erin.account, 'past'), from), 1_000)
      expect(result).toMatchObject({ reason: 'PRICE_MOVED' })
      return result
    }
    // One order short of the rule: nothing is turned away yet.
    await inFives(priceMoved, most - 1)
    expect(api.visitors().turnedAway).toEqual([])
    await priceMoved()
    const untilMs = world.chain.scheduler.now() + STARTING_VALUES.autoTurnAwayMs
    const turned = api.visitors().turnedAway
    expect(turned.map((one) => [one.address, one.by])).toEqual([
      [erin.address.toLowerCase(), 'desk'],
      [from, 'desk'],
    ])
    // Turned away when the twentieth was refused: an hour from then, within the second the engine took for it.
    for (const one of turned) {
      expect(one.untilMs).toBeLessThanOrEqual(untilMs)
      expect(one.untilMs).toBeGreaterThan(untilMs - 1_000)
    }
    const away = turned[0]?.untilMs ?? 0
    // The operator's log names them as the list does, with what their orders came to.
    const said = world.lines.filter(
      (line) => line.event === 'the desk turned addresses away for an hour by itself',
    )
    expect(said).toHaveLength(1)
    expect(said[0]?.fields).toEqual({
      away: [
        { address: erin.address.toLowerCase(), orders: { worked: most, filled: 0, own: most } },
        { address: from, orders: { worked: most, filled: 0, own: most } },
      ],
    })

    // Whatever opens is refused at no cost from now on, and told why and until when.
    const before = asked()
    expect(await api.order(await orderOf(erin.account), from)).toMatchObject({
      status: 'rejected',
      reason: 'RATE_LIMIT',
      detail: `This account is turned away by the desk until ${new Date(away).toISOString()}: none of the orders from it in 10 minutes filled, and at least 80% of them were refused for a reason of their own. What ends the business with the desk of an account that has deposited is still taken: a request to close for each position, a withdrawal of its whole free balance, and the payment of a withdrawal that is ready, one account and one network address at a time when the desk is busy. Behind an address that is turned away, what only reduces or protects a position of an account that is not turned away is taken as well, within a tenth of what the desk may ask its node.`,
    })
    // And so is another account's order from the same network address.
    const carol = localAccount('trader: carol, behind the same address')
    expect(await api.order(await orderOf(carol), from)).toMatchObject({
      status: 'rejected',
      reason: 'RATE_LIMIT',
      detail: expect.stringMatching(
        /^The address this came from is turned away by the desk until /,
      ) as string,
    })
    expect(asked()).toBe(before)

    // The operator is told: the status counts them, and names none. It is kept for five seconds.
    await world.chain.scheduler.advanceBy(5_500)
    const status = await api.status()
    expect(status.turnedAwayByDesk).toBe(2)
    expect(status.alarms).toContain(turnedAwayAlarm(2))
    expect(toJson(status)).not.toContain(from)

    // The operator's word for one of them is a day, and the operator's from then on.
    const [day] = api.turnAway([from])
    expect(day?.by).toBe('operator')
    expect(day?.untilMs).toBeGreaterThan(away)
  })

  it('never turns away an address whose orders fill, however many of them are refused for a reason of their own', async () => {
    const from = '198.51.100.71'
    const filled = await world.during(api.order(await orderOf(alice.account), from), 3_000)
    expect(filled.status, filled.status === 'rejected' ? filled.detail : '').toBe('filled')
    // Twenty-four that the engine refuses because the price is past their worst price.
    await inFives(async () => {
      const result = await world.during(
        api.order(await orderOf(alice.account, 'past'), from),
        1_000,
      )
      expect(result).toMatchObject({ reason: 'PRICE_MOVED' })
      return result
    }, STARTING_VALUES.autoTurnAwayOrders + 4)
    const away = api.visitors().turnedAway.map((one) => one.address)
    expect(away).not.toContain(alice.address.toLowerCase())
    expect(away).not.toContain(from)
  })

  it("never turns away for orders that a budget has no room for: that is the desk's state, and counts for the minute only", async () => {
    const dora = await world.client('trader: dora, who asks for more than a budget holds', 200_000n)
    const from = '198.51.100.73'
    const tooMuch = { symbolId: TOYOTA, size: 3_000n, marginBps: 2_500n }
    const send = async () => {
      const result = await world.during(
        api.order(await orderOf(dora.account, undefined, tooMuch), from),
        2_000,
      )
      expect(result).toMatchObject({ reason: 'BUDGET_FULL' })
      return result
    }
    // Five within a minute turn the address away for a minute, as before.
    for (let sent = 0; sent < 5; sent += 1) await send()
    expect(await api.order(await orderOf(dora.account, undefined, tooMuch), from)).toMatchObject({
      reason: 'RATE_LIMIT',
      detail: expect.stringMatching(
        /^The trader's address was refused 5 times within a minute/,
      ) as string,
    })
    await world.chain.scheduler.advanceBy(STARTING_VALUES.refusalCooldownMs + 1_000)
    // Twenty more, none filled: for the hour they are no reason of the address's own.
    await inFives(send, STARTING_VALUES.autoTurnAwayOrders)
    const away = api.visitors().turnedAway.map((one) => one.address)
    expect(away).not.toContain(dora.address.toLowerCase())
    expect(away).not.toContain(from)
  })

  it('turns nobody away for orders refused from what the desk keeps, which cost the node nothing, and holds them for the minute', async () => {
    const bob = localAccount('trader: bob, who holds nothing')
    const from = '198.51.100.74'
    // What each order had the desk ask its node.
    const costs: number[] = []
    const send = async () => {
      const before = asked()
      const result = await api.order(await orderOf(bob), from)
      costs.push(asked() - before)
      return result
    }
    // Five within a minute turn it away for a minute, as before. The first had the desk read the account and
    // look at the kernel, which it does at most once a second for everybody; the four after it cost nothing.
    for (let sent = 0; sent < STARTING_VALUES.refusalsAMinute; sent += 1) {
      expect(await send()).toMatchObject({ reason: 'MARGIN_INSUFFICIENT' })
    }
    expect(costs.slice(1)).toEqual([0, 0, 0, 0])
    expect(await send()).toMatchObject({ reason: 'RATE_LIMIT' })
    await world.chain.scheduler.advanceBy(STARTING_VALUES.refusalCooldownMs + 1_000)
    await inFives(async () => {
      const result = await send()
      expect(result).toMatchObject({ reason: 'MARGIN_INSUFFICIENT' })
      return result
    }, STARTING_VALUES.autoTurnAwayOrders)
    const away = api.visitors().turnedAway.map((one) => one.address)
    expect(away).not.toContain(bob.address.toLowerCase())
    expect(away).not.toContain(from)
    // After each minute's wait only the first of five may cost anything: the look of that second.
    for (let five = 6; five < costs.length; five += 5) {
      expect(costs.slice(five + 1, five + 5).every((cost) => cost === 0)).toBe(true)
    }
  })

  it('counts no order refused from what the desk keeps, so that such orders cannot thin out the count', async () => {
    const frank = await world.client('trader: frank, who mixes his orders')
    const from = '198.51.100.75'
    const drill = { symbolId: DEMO.drillStockId, size: 100n, marginBps: 3_000n }
    // Five that the engine refuses for their own reason, then three that what the desk keeps refuses for
    // the desk's: the stock set aside for the drills opens nothing for a visitor.
    for (let round = 0; round < STARTING_VALUES.autoTurnAwayOrders / 5; round += 1) {
      for (let one = 0; one < 3; one += 1) {
        expect(await api.order(await orderOf(frank.account, undefined, drill), from)).toMatchObject(
          { reason: 'CLOSE_ONLY' },
        )
      }
      for (let one = 0; one < 5; one += 1) {
        const result = await world.during(
          api.order(await orderOf(frank.account, 'past'), from),
          1_000,
        )
        expect(result).toMatchObject({ reason: 'PRICE_MOVED' })
      }
      if (round < STARTING_VALUES.autoTurnAwayOrders / 5 - 1) {
        await world.chain.scheduler.advanceBy(STARTING_VALUES.refusalCooldownMs + 1_000)
      }
    }
    expect(api.visitors().turnedAway.map((one) => one.address)).toContain(
      frank.address.toLowerCase(),
    )
  })
})
