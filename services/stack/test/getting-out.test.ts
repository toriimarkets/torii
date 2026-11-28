import { USD_UNITS } from '@desk/params'
import {
  hashCloseRequest,
  hashOrder,
  hashWithdraw,
  InvalidRequestError,
  TxSender,
  type Order,
} from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi, type DeskClient } from '../src/index.ts'
import { TurnedAwayError } from '../src/api/visitors.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }

/**
 * F-52 of the independent review, its fifth pass: sixteen accounts that held only a deposit, each withdrawing one unit
 * a minute inside its own allowance, behind four network addresses, held the desk at its whole budget, and a turn-away
 * did not stop them. Now what gets a client out is held by the allowance of the network address it comes from as well,
 * ten in ten minutes whatever accounts it names, a withdrawal is of at least 1.00 or of the whole free balance, and a
 * request to close is taken once for a position while it stands: another would change nothing.
 */
describe('what gets a client out', () => {
  let world: World
  let api: DeskApi
  let nonce = 60_000n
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

  async function orderOf(account: PrivateKeyAccount, size: bigint): Promise<unknown> {
    const config = api.config()
    const quote = (await api.quotes({ symbolId: FX })).quotes[0]?.quote
    const order: Order = {
      trader: account.address,
      symbolId: BigInt(FX),
      isBuy: true,
      size,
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

  async function withdrawalOf(client: DeskClient, amount: bigint): Promise<unknown> {
    const request = { trader: client.address, amount, nonce: (nonce += 1n), deadline: deadline() }
    const signature = await client.account.sign({
      hash: hashWithdraw(world.stack.domains.vault, request),
    })
    return JSON.parse(toJson({ request, signature })) as unknown
  }

  async function closeRequestOf(client: DeskClient): Promise<unknown> {
    const request = {
      trader: client.address,
      symbolId: BigInt(FX),
      close: true,
      nonce: (nonce += 1n),
      deadline: deadline(),
    }
    const signature = await client.account.sign({
      hash: hashCloseRequest(world.stack.domains.settlement, request),
    })
    return JSON.parse(toJson({ request, signature })) as unknown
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

  it('takes a withdrawal of at least 1.00, or of the whole free balance, and refuses a smaller one at no cost', async () => {
    const di = await world.client('client: di, who takes out half a unit')
    await world.during(api.account(di.address, '192.0.2.81'), 500)
    const before = asked()
    await expect(
      api.requestWithdraw(await withdrawalOf(di, USD_UNITS / 2n), '192.0.2.81'),
    ).rejects.toThrow(
      /^a withdrawal through the desk is at least 1\.00 of the test collateral, or of the whole free balance, [\d,]+\.\d{2} as the desk last read the account: ask for more, or for all of it$/,
    )
    expect(asked()).toBe(before)
    const taken = await world.during(
      api.requestWithdraw(await withdrawalOf(di, USD_UNITS), '192.0.2.81'),
      1_500,
    )
    expect(taken.status).toBe('success')
  })

  it('holds what gets anybody out from one network address to four in ten minutes, whatever accounts it names', async () => {
    const shared = '203.0.113.80'
    const behind: DeskClient[] = []
    for (let one = 0; one < 3; one += 1) {
      behind.push(await world.client(`client: behind a shared address ${one}`))
    }
    const outcomes: string[] = []
    for (let one = 0; one < 5; one += 1) {
      const client = behind[one % behind.length]
      if (!client) continue
      try {
        await world.during(
          api.requestWithdraw(await withdrawalOf(client, USD_UNITS), shared),
          1_500,
        )
        outcomes.push('taken')
      } catch (error) {
        expect(error).toBeInstanceOf(TurnedAwayError)
        outcomes.push((error as Error).message)
      }
    }
    expect(outcomes.slice(0, 4)).toEqual(Array.from({ length: 4 }, () => 'taken'))
    expect(outcomes[4]).toMatch(
      /^The network address this came from has had 4 requests to close, withdrawals and payments of withdrawals taken in 10 minutes, all that one network address may have, whatever accounts they name\./,
    )
    // From an address of its own the same account is taken: its own allowance has room.
    const own = behind[1]
    if (!own) throw new Error('no account')
    const taken = await world.during(
      api.requestWithdraw(await withdrawalOf(own, USD_UNITS), '203.0.113.81'),
      1_500,
    )
    expect(taken.status).toBe('success')
  })

  it('takes one request to close for a position while it stands: another would change nothing, and is refused at no cost', async () => {
    const cy = await world.client('client: cy, who asks the desk to close', 20_000n)
    const opened = await world.during(
      api.order(await orderOf(cy.account, 20_000n), '192.0.2.80'),
      3_000,
    )
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    // Ten minutes on, the position is not one just opened: a second request of one just opened would wait for that.
    await world.chain.scheduler.advanceBy(10 * 60_000)
    // In a pause the desk answers no request to close, so the request stands. It is the last case here.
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
    const first = await world.during(
      api.requestClose(await closeRequestOf(cy), '192.0.2.80'),
      1_500,
    )
    expect(first.status).toBe('success')
    // Read once, so that the request that follows is judged by what is kept: the contract would take it, and change
    // nothing, and the relayer would pay for that.
    await world.during(api.account(cy.address, '192.0.2.80'), 500)
    const before = asked()
    await expect(api.requestClose(await closeRequestOf(cy), '192.0.2.80')).rejects.toThrow(
      new InvalidRequestError(
        'a request to close stands for this position already, as the desk last read the account: the desk answers it, and another would change nothing',
      ),
    )
    expect(asked()).toBe(before)
  })
})
