import { localAccount } from '@desk/localchain'
import { DEMO } from '@desk/params'
import { systemScheduler, memoryLogger } from '@desk/runtime'
import {
  hashCloseRequest,
  hashOrder,
  hashWithdraw,
  InvalidRequestError,
  type Order,
} from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { credentialHash, rpcClient, serveRpc, type RpcServer } from '@desk/wire'
import { keccak256, toHex, type Hex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi, type DeskClient } from '../src/index.ts'
import { TurnedAwayError } from '../src/api/visitors.ts'
import { describeError } from '../src/wire/errors.ts'
import { operatorRoutes } from '../src/wire/ports.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const DAY_MS = 86_400_000
/** A market that stands still: no refusal of these tests is a price that moved by itself. */
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }

/**
 * The operator's word against addresses that cost the node too much: `pnpm turn-away`.
 *
 * The desk's limits slow every address down and keep a part of the node's budget for those who
 * have deposited. Accounts that hold the least margin are cheap to make on a testnet, though, and
 * a few of them can keep the desk at the four fifths of its budget at which it stops opening. The
 * operator is told, sees who asked the most, and turns those addresses away for a day.
 */
describe('the operator turns named addresses away for a day', () => {
  let world: World
  let api: DeskApi
  let alice: DeskClient
  let nonce = 70_000n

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
  const untilText = (untilMs: number): string => new Date(untilMs).toISOString()
  /** What an address that is turned away is told it can still have done. */
  const STILL_TAKEN =
    'What ends the business with the desk of an account that has deposited is still taken: a request to close for each position, a withdrawal of its whole free balance, and the payment of a withdrawal that is ready, one account and one network address at a time when the desk is busy. Behind an address that is turned away, what only reduces or protects a position of an account that is not turned away is taken as well, within a tenth of what the desk may ask its node.'

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    alice = await world.client('trader: alice')
    api = apiOf(world.stack)
    await world.goTo(world.at(0, 0.1))
    await api.symbols()
    const opened = await world.during(
      api.order(await orderOf(alice.account, true), '192.0.2.1'),
      3_000,
    )
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it("refuses an account's orders for a day, at no cost, those that only reduce among them", async () => {
    const [entry] = api.turnAway([alice.address])
    expect(entry).toEqual({
      address: alice.address.toLowerCase(),
      untilMs: world.chain.scheduler.now() + DAY_MS,
      by: 'operator',
    })
    const before = asked()
    const refused = await api.order(await orderOf(alice.account, true), '192.0.2.1')
    expect(refused).toMatchObject({
      status: 'rejected',
      reason: 'RATE_LIMIT',
      detail: `This account is turned away by the desk's operator until ${untilText(entry?.untilMs ?? 0)}. ${STILL_TAKEN}`,
    })
    // The faucet's grant to it too, from any address.
    await expect(
      world.during(api.faucet({ address: alice.address }, '192.0.2.99'), 1_500),
    ).rejects.toThrow(/^This account is turned away by the desk's operator/)
    expect(asked()).toBe(before)
    // What only reduces is stopped as well: a turned-away account gets out by a request to close, or a withdrawal.
    const reduced = await api.order(await orderOf(alice.account, false, true), '192.0.2.1')
    expect(reduced).toMatchObject({
      status: 'rejected',
      reason: 'RATE_LIMIT',
      detail: `This account is turned away by the desk's operator until ${untilText(entry?.untilMs ?? 0)}. ${STILL_TAKEN}`,
    })
    expect(asked()).toBe(before)
  })

  it('refuses all that comes from a network address but what reduces, and reads no account for it', async () => {
    const [entry] = api.turnAway(['203.0.113.9'])
    const told = `The address this came from is turned away by the desk's operator until ${untilText(entry?.untilMs ?? 0)}. ${STILL_TAKEN}`
    const newcomer = localAccount('somebody behind an address the operator turned away')
    // Each is refused before anything is awaited: no time passes, so whatever the desk asks meanwhile is its own.
    const before = asked()
    await expect(api.faucet({ address: newcomer.address }, '203.0.113.9')).rejects.toThrow(
      new TurnedAwayError(told),
    )
    // An account the desk knows nothing of is shown as one that holds nothing, with nothing read for it.
    expect(await api.account(newcomer.address, '203.0.113.9')).toMatchObject({
      free: 0n,
      positions: [],
    })
    expect(await api.order(await orderOf(newcomer, true), '203.0.113.9')).toMatchObject({
      status: 'rejected',
      reason: 'RATE_LIMIT',
      detail: told,
    })
    expect(asked()).toBe(before)
  })

  it('makes the day end later when it is told again, and never sooner', async () => {
    const first = api.turnAway(['198.51.100.30'])[0]?.untilMs ?? 0
    await world.chain.scheduler.advanceBy(60_000)
    const again = api.turnAway(['198.51.100.30'])[0]?.untilMs ?? 0
    expect(again - first).toBe(60_000)
    expect(api.visitors().turnedAway.map((one) => one.address)).toEqual([
      alice.address.toLowerCase(),
      '203.0.113.9',
      '198.51.100.30',
    ])
  })

  it('turns nobody away for a list that names something other than an address', () => {
    const before = api.visitors().turnedAway
    expect(() => api.turnAway(['198.51.100.31', 'somebody'])).toThrow(InvalidRequestError)
    expect(() => api.turnAway([])).toThrow(InvalidRequestError)
    expect(() => api.turnAway('198.51.100.31')).toThrow(InvalidRequestError)
    expect(api.visitors().turnedAway).toEqual(before)
  })

  it('takes from an account that is turned away what ends its business: a request to close, a withdrawal of all that is free, and its payment', async () => {
    const bea = await world.client('trader: bea, who wants to leave')
    const from = '192.0.2.2'
    const opened = await world.during(api.order(await orderOf(bea.account, true), from), 3_000)
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    // Read once, so that what follows is judged by what is kept of the account.
    await api.account(bea.address, from)
    api.turnAway([bea.address])
    const { domains, scheduler } = world.stack
    const deadline = BigInt(Math.floor(scheduler.now() / 1_000) + 600)
    const signed = async (request: object, hash: Hex): Promise<unknown> =>
      asJson({ request, signature: await bea.account.sign({ hash }) })
    // What opens is refused, as for any account that is turned away.
    expect(await api.order(await orderOf(bea.account, true), from)).toMatchObject({
      reason: 'RATE_LIMIT',
    })
    // A request to close is taken: it ends the account's business in the symbol.
    const ask = { trader: bea.address, symbolId: BigInt(FX), close: true, nonce: 1n, deadline }
    const closing = await world.during(
      api.requestClose(await signed(ask, hashCloseRequest(domains.settlement, ask)), from),
      1_500,
    )
    expect(closing.status).toBe('success')
    const before = asked()
    // Taking it back keeps the position, and is not taken from an account that is turned away.
    const back = { ...ask, close: false, nonce: 2n }
    await expect(
      api.requestClose(await signed(back, hashCloseRequest(domains.settlement, back)), from),
    ).rejects.toThrow(/^This account is turned away by the desk's operator until /)
    // Nor is a withdrawal of part of what is free, which could be asked for again and again.
    const part = { trader: bea.address, amount: 1_000_000n, nonce: 3n, deadline }
    await expect(
      api.requestWithdraw(await signed(part, hashWithdraw(domains.vault, part)), from),
    ).rejects.toThrow(
      /^This account is turned away by the desk's operator until .+ Of the withdrawals of an account the desk takes one a day, of its whole free balance, [\d,]+\.\d{2} as the desk last read the account, and none of part of it\./,
    )
    expect(asked()).toBe(before)
    // A withdrawal of all that is free is taken: the vault pays what is free, and an amount of at least that is all.
    const all = { trader: bea.address, amount: 10n ** 12n, nonce: 4n, deadline }
    const requested = await world.during(
      api.requestWithdraw(await signed(all, hashWithdraw(domains.vault, all)), from),
      1_500,
    )
    expect(requested.status).toBe('success')
    // One a day: a second is refused at no cost, whatever it asks for, while the account is turned away.
    await world.during(api.account(bea.address, from), 500)
    const again = { ...all, nonce: 5n }
    const beforeAgain = asked()
    await expect(
      api.requestWithdraw(await signed(again, hashWithdraw(domains.vault, again)), from),
    ).rejects.toThrow(
      /The desk tried the withdrawal of this account's whole free balance at .+, and tries one a day while it is turned away/,
    )
    expect(asked()).toBe(beforeAgain)
    // It is paid after the vault's delay, and nothing is left free.
    await world.chain.scheduler.advanceBy(DEMO.withdrawDelaySeconds * 1_000 + 1_000)
    const free = await world.stack.reader.free(bea.address)
    expect(free).toBeGreaterThan(0n)
    const wallet = await world.stack.reader.balanceOf(bea.address)
    const paid = await world.during(api.executeWithdraw({ trader: bea.address }, from), 1_500)
    expect(paid.status).toBe('success')
    expect(await world.stack.reader.balanceOf(bea.address)).toBe(wallet + free)
    expect(await world.stack.reader.free(bea.address)).toBe(0n)
  })

  it('keeps for each account behind a turned-away network address what a turned-away account keeps of its withdrawals', async () => {
    const cy = await world.client('trader: cy, behind an address the operator turns away')
    const from = '198.51.100.120'
    // Read once, so that what follows is judged by what is kept of the account.
    await world.during(api.account(cy.address, from), 500)
    api.turnAway([from])
    const { domains, scheduler } = world.stack
    const deadline = BigInt(Math.floor(scheduler.now() / 1_000) + 600)
    const signed = async (request: object, hash: Hex): Promise<unknown> =>
      asJson({ request, signature: await cy.account.sign({ hash }) })
    // A withdrawal of part, which could be asked for again and again, is refused at no cost.
    const before = asked()
    const part = { trader: cy.address, amount: 1_000_000n, nonce: 11n, deadline }
    await expect(
      api.requestWithdraw(await signed(part, hashWithdraw(domains.vault, part)), from),
    ).rejects.toThrow(
      /^The address this came from is turned away by the desk's operator until .+ Of the withdrawals of an account the desk takes one a day, of the account's whole free balance, [\d,]+\.\d{2} as the desk last read the account, and none of part of it\./,
    )
    expect(asked()).toBe(before)
    // One of all that is free is taken, and one a day.
    const all = { trader: cy.address, amount: 10n ** 12n, nonce: 12n, deadline }
    const taken = await world.during(
      api.requestWithdraw(await signed(all, hashWithdraw(domains.vault, all)), from),
      1_500,
    )
    expect(taken.status).toBe('success')
    // At once another is refused by the address's one request that gets anybody out in ten minutes, at no cost.
    const again = { ...all, nonce: 13n }
    const meanwhile = asked()
    await expect(
      api.requestWithdraw(await signed(again, hashWithdraw(domains.vault, again)), from),
    ).rejects.toThrow(
      /^The network address this came from is turned away, and has had what such an address may have/,
    )
    expect(asked()).toBe(meanwhile)
    // From another network address that is turned away, which has its one, the account's day refuses it.
    const other = '198.51.100.121'
    api.turnAway([other])
    const day = { ...all, nonce: 15n }
    await expect(
      api.requestWithdraw(await signed(day, hashWithdraw(domains.vault, day)), other),
    ).rejects.toThrow(/tries one a day while it is turned away/)
    // From a network address that is not turned away, the account is as any other.
    const elsewhere = { trader: cy.address, amount: 1_000_000n, nonce: 14n, deadline }
    const there = await world.during(
      api.requestWithdraw(
        await signed(elsewhere, hashWithdraw(domains.vault, elsewhere)),
        '192.0.2.121',
      ),
      1_500,
    )
    expect(there.status).toBe('success')
  })

  it('turns the /64 of an IPv6 address away, however the address is written', async () => {
    const [entry] = api.turnAway(['2001:db8:1:2::1'])
    expect(entry?.address).toBe('2001:db8:1:2::/64')
    const { turnedAway } = world.stack.engine
    expect(turnedAway.of('2001:db8:1:2::2')).not.toBeNull()
    expect(turnedAway.of('2001:db8:1:2:0:0:0:1')).not.toBeNull()
    expect(turnedAway.of('2001:db8:1:3::1')).toBeNull()
    const someone = localAccount('somebody behind another address of that /64')
    for (const from of ['2001:db8:1:2::abcd', '2001:DB8:1:2:0:0:0:1']) {
      expect(await api.order(await orderOf(someone, true), from)).toMatchObject({
        status: 'rejected',
        reason: 'RATE_LIMIT',
        detail: `The address this came from is turned away by the desk's operator until ${untilText(entry?.untilMs ?? 0)}. ${STILL_TAKEN}`,
      })
    }
    expect(api.visitors().turnedAway.map((one) => one.address)).toContain('2001:db8:1:2::/64')
  })

  it('names for the operator whose work asked the node for the most, and whether a trader has deposited', () => {
    const { heaviest } = api.visitors()
    expect(heaviest).toContainEqual({
      whose: 'trader',
      address: alice.address.toLowerCase(),
      requests: expect.any(Number) as number,
      deposited: true,
    })
    expect(heaviest.some((one) => one.whose === 'caller' && one.address === '192.0.2.1')).toBe(true)
  })

  describe('over the wire', () => {
    let server: RpcServer
    beforeAll(async () => {
      server = await serveRpc({
        port: 0,
        host: '127.0.0.1',
        callers: {
          operator: credentialHash('operator-token', 'engine'),
          kernel: credentialHash('kernel-token', 'engine'),
        },
        routes: operatorRoutes(api),
        logger: memoryLogger().logger,
        describe: describeError,
      })
    })
    afterAll(async () => {
      await server.close()
    })
    const as = (token: string) =>
      rpcClient({
        baseUrl: `http://127.0.0.1:${server.port}`,
        token,
        callee: 'engine',
        scheduler: systemScheduler,
      })

    it("is the operator's alone", async () => {
      const done = await as('operator-token').call<{ address: string }[]>('operator.turnAway', [
        ['198.51.100.40'],
      ])
      expect(done.map((one) => one.address)).toEqual(['198.51.100.40'])
      await expect(
        as('kernel-token').call('operator.turnAway', [['198.51.100.41']]),
      ).rejects.toThrow()
      await expect(as('kernel-token').call('operator.visitors', [])).rejects.toThrow()
      expect(api.visitors().turnedAway.some((one) => one.address === '198.51.100.41')).toBe(false)
    })
  })
})
