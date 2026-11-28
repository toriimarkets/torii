import { localAccount } from '@desk/localchain'
import { USD_UNITS } from '@desk/params'
import {
  hashMarginAdd,
  hashOrder,
  hashSession,
  hashSessionRevoke,
  InvalidRequestError,
  type Order,
} from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }

/**
 * F-54 of the independent review, its sixth pass: a retirement of a session key, or a margin top-up, that a client
 * signed once could be sent again by anybody, from the calldata of the transaction that carried it. It counted as the
 * client's own work and used up her quarter of the node budget, and a retirement, which the contract takes every time,
 * was relayed and paid for every time. Now a signed request that the desk's record shows taken already is refused at
 * no cost, as a refusal of whoever sent it: a retirement of a key the desk does not know as live, a registration of a
 * key it knows, and a top-up the chain took through the desk. A copy that the desk cannot know of, of a request sent to
 * the contract directly, is refused in its trial as used: that is counted against its sender, never against the
 * account it names, though any other refused trial of an account's own request counts against the account as well.
 */
describe('a signed request sent again', () => {
  let world: World
  let api: DeskApi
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
  const deadline = (): bigint => BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + 600)
  const ofTrader = (client: DeskClient): number | undefined =>
    api
      .visitors()
      .heaviest.find(
        (one) => one.whose === 'trader' && one.address === client.address.toLowerCase(),
      )?.requests

  async function openOf(account: PrivateKeyAccount): Promise<unknown> {
    const config = api.config()
    const quote = (await api.quotes({ symbolId: FX })).quotes[0]?.quote
    const order: Order = {
      trader: account.address,
      symbolId: BigInt(FX),
      isBuy: true,
      size: 20_000n,
      worstPrice: ((quote?.ask ?? 0n) * 10_100n) / 10_000n,
      marginBps: 400n,
      reduceOnly: false,
      expiry: BigInt(
        Math.floor((world.chain.scheduler.now() + config.orderValidityMs) / 1_000) + 1,
      ),
      nonce: (nonce += 1n),
      originId: keccak256(toHex('a front end of the test')),
    }
    const signature = await account.sign({ hash: hashOrder(config.domains.settlement, order) })
    return JSON.parse(toJson({ order, signature })) as unknown
  }

  async function topUpOf(client: DeskClient): Promise<{
    readonly body: unknown
    readonly request: {
      trader: `0x${string}`
      symbolId: bigint
      amount: bigint
      nonce: bigint
      deadline: bigint
    }
    readonly signature: `0x${string}`
  }> {
    const request = {
      trader: client.address,
      symbolId: BigInt(FX),
      amount: USD_UNITS,
      nonce: (nonce += 1n),
      deadline: deadline(),
    }
    const signature = await client.account.sign({
      hash: hashMarginAdd(world.stack.domains.settlement, request),
    })
    return { body: JSON.parse(toJson({ request, signature })) as unknown, request, signature }
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    api = apiOf(world.stack)
    await world.goTo(world.at(0, 0.05))
    await api.symbols()
  }, 240_000)

  afterAll(async () => {
    await world.stop()
  })

  it('refuses at no cost a retirement of a session key that is retired already, or that it does not know', async () => {
    const ana = await world.client('client: ana, who retires her session key')
    const key = localAccount('a session key of ana')
    const started = await world.during(ana.startSession(key, 10n ** 12n), 3_000)
    expect(started.status).toBe('success')
    // The key signs its own retirement, as the web app has it do.
    const revocation = { trader: ana.address, key: key.address }
    const signature = await key.sign({
      hash: hashSessionRevoke(world.stack.domains.settlement, revocation),
    })
    const body = JSON.parse(toJson({ revocation, signature })) as unknown
    const retired = await world.during(api.revokeSession(body, '192.0.2.100'), 1_500)
    expect(retired.status).toBe('success')
    // Sent again by somebody else: refused before anything is asked, and nothing is counted against her.
    const before = asked()
    const hers = ofTrader(ana)
    await expect(api.revokeSession(body, '198.51.100.100')).rejects.toThrow(
      new InvalidRequestError('this session key was retired already: a retirement is taken once'),
    )
    // A key that was never hers is no more retired through the desk than one that was.
    const never = localAccount('a key that was never registered')
    const nobodys = { trader: ana.address, key: never.address }
    const signed = await never.sign({
      hash: hashSessionRevoke(world.stack.domains.settlement, nobodys),
    })
    await expect(
      api.revokeSession(
        JSON.parse(toJson({ revocation: nobodys, signature: signed })) as unknown,
        '198.51.100.100',
      ),
    ).rejects.toThrow(/^the desk knows no session key of this account by that address/)
    expect(asked()).toBe(before)
    expect(ofTrader(ana)).toBe(hers)
  })

  it('refuses at no cost a registration of a session key that it knows already', async () => {
    const bo = await world.client('client: bo, who registers a session key')
    const session = {
      trader: bo.address,
      key: localAccount('a session key of bo').address,
      validUntil: BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + 3_600),
      maxNotionalPerOrder: 10n ** 12n,
    }
    const signature = await bo.account.sign({
      hash: hashSession(world.stack.domains.settlement, session),
    })
    const body = JSON.parse(toJson({ session, signature })) as unknown
    const registered = await world.during(api.session(body, '192.0.2.101'), 1_500)
    expect(registered.status).toBe('success')
    const before = asked()
    await expect(api.session(body, '198.51.100.101')).rejects.toThrow(
      new InvalidRequestError(
        'this session key was registered already: the contract registers a key once, so sign one for a new key',
      ),
    )
    expect(asked()).toBe(before)
  })

  it('refuses at no cost a top-up that the chain took through it already', async () => {
    const cy = await world.client('client: cy, who tops up', 20_000n)
    const opened = await world.during(api.order(await openOf(cy.account), '192.0.2.102'), 3_000)
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    const { body } = await topUpOf(cy)
    const added = await world.during(api.addMargin(body, '192.0.2.102'), 1_500)
    expect(added.status).toBe('success')
    const before = asked()
    const hers = ofTrader(cy)
    await expect(api.addMargin(body, '198.51.100.102')).rejects.toThrow(
      new InvalidRequestError(
        'this request was taken already: a request is taken once, sign a new one',
      ),
    )
    expect(asked()).toBe(before)
    expect(ofTrader(cy)).toBe(hers)
  })

  it('counts against whoever sent it, and not against its account, a top-up that its trial refuses', async () => {
    const di = await world.client('client: di, whose top-up went to the contract directly', 20_000n)
    const opened = await world.during(api.order(await openOf(di.account), '192.0.2.103'), 3_000)
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    // She sends her top-up to the contract herself, with gas of her own: the desk does not know of it.
    const { body, request, signature } = await topUpOf(di)
    const { relayer, calls } = world.stack
    const direct = await world.during(
      relayer.submit(calls.addMarginFor(request, signature)).then((sent) => sent.wait()),
      1_500,
    )
    expect(direct.status).toBe('success')
    const hers = ofTrader(di)
    // Sent again through the desk, the contract refuses it in its trial: that is the sender's, not hers.
    await expect(world.during(api.addMargin(body, '198.51.100.103'), 1_500)).rejects.toThrow(
      /would revert/,
    )
    expect(ofTrader(di)).toBe(hers)
    // And the desk knows it now: sent once more, it is refused at no cost.
    const before = asked()
    await expect(api.addMargin(body, '198.51.100.103')).rejects.toThrow(
      /^this request was taken already/,
    )
    expect(asked()).toBe(before)
  })
})
