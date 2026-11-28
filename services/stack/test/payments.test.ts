import { DEMO, USD_UNITS } from '@desk/params'
import { hashWithdraw, InvalidRequestError } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }

/**
 * F-52 of the independent review, its fifth pass: the payment of a withdrawal carries no signature, so anybody with
 * no account could ask for it in any depositor's name, and it was taken as that account's way out, up to the whole
 * budget, with no allowance, through any turn-away, and in the named client's turn. From two network addresses it held
 * the desk at 524 to 576 of 600. Now the desk relays a payment only when its own record shows a withdrawal of the
 * account ready to pay, refuses it otherwise at no cost as a refusal of the caller's, tries one and then none until it
 * has read the account again, and counts what it relays against the network address it came from, never the account.
 */
describe('the payment of a withdrawal', () => {
  let world: World
  let api: DeskApi
  let nonce = 50_000n
  /** Every request to the node that the desk made: its services, and the open API. Not the test's own. */
  const asked = (): number => {
    let sum = 0
    for (const [who, methods] of world.chain.rpcCounts) {
      if (who === 'test' || who === 'clients') continue
      for (const count of methods.values()) sum += count
    }
    return sum
  }

  async function withdrawalOf(client: DeskClient, amount: bigint): Promise<unknown> {
    const request = {
      trader: client.address,
      amount,
      nonce: (nonce += 1n),
      deadline: BigInt(Math.floor(world.chain.scheduler.now() / 1_000) + 600),
    }
    const signature = await client.account.sign({
      hash: hashWithdraw(world.stack.domains.vault, request),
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

  it('refuses at no cost, from any network address, the payment of a withdrawal that its own record does not show', async () => {
    const depositors: DeskClient[] = []
    for (let one = 0; one < 3; one += 1) {
      depositors.push(await world.client(`client: holds a deposit and asked for nothing ${one}`))
      await world.during(api.account(depositors[one]?.address ?? '', '192.0.2.30'), 500)
    }
    const before = asked()
    // Two network addresses with no account, at the open API's own pace, naming every depositor in turn.
    for (let round = 0; round < 20; round += 1) {
      for (const [index, stranger] of ['198.51.100.21', '198.51.100.22'].entries()) {
        const named = depositors[(round + index) % depositors.length]?.address ?? ''
        await expect(api.executeWithdraw({ trader: named }, stranger)).rejects.toThrow(
          new InvalidRequestError(
            'no withdrawal of this account is waiting, as the desk last read the account: one asked for on the vault directly shows once the account is looked at again',
          ),
        )
      }
    }
    expect(asked()).toBe(before)
  })

  it('relays the payment of a withdrawal it relayed once its delay is over, for anybody, and then none until it has read the account again', async () => {
    const ann = await world.client('client: ann, who takes some money out')
    const asking = await world.during(
      api.requestWithdraw(await withdrawalOf(ann, USD_UNITS), '192.0.2.31'),
      1_500,
    )
    expect(asking.status).toBe('success')
    const stranger = '198.51.100.23'
    // Before the vault's delay it is told when, at no cost.
    const before = asked()
    await expect(api.executeWithdraw({ trader: ann.address }, stranger)).rejects.toThrow(
      /^the withdrawal of this account can be paid from /,
    )
    expect(asked()).toBe(before)
    // After it, anybody may ask for it: it pays her and nobody else.
    await world.chain.scheduler.advanceBy(DEMO.withdrawDelaySeconds * 1_000 + 1_000)
    const wallet = await world.stack.reader.balanceOf(ann.address)
    const paid = await world.during(api.executeWithdraw({ trader: ann.address }, stranger), 1_500)
    expect(paid.status).toBe('success')
    expect(await world.stack.reader.balanceOf(ann.address)).toBe(wallet + USD_UNITS)
    // Asked again, it is refused at no cost until the desk has read the account.
    const after = asked()
    await expect(api.executeWithdraw({ trader: ann.address }, stranger)).rejects.toThrow(
      /^the desk tried the payment of this account's withdrawal at .+, and tries another once it has read the account again/,
    )
    expect(asked()).toBe(after)
    // A look reads it: nothing waits any more, and that is what anybody is told now.
    await world.during(api.account(ann.address, '192.0.2.31'), 500)
    await expect(api.executeWithdraw({ trader: ann.address }, stranger)).rejects.toThrow(
      /^no withdrawal of this account is waiting/,
    )
  })

  it('counts what it relays against the network address it came from, and not against the account', async () => {
    const clients: DeskClient[] = []
    for (let one = 0; one < 5; one += 1) {
      const client = await world.client(`client: whose withdrawal a stranger pays ${one}`)
      const asking = await world.during(
        api.requestWithdraw(await withdrawalOf(client, USD_UNITS), `192.0.2.${60 + one}`),
        1_500,
      )
      expect(asking.status).toBe('success')
      clients.push(client)
    }
    await world.chain.scheduler.advanceBy(DEMO.withdrawDelaySeconds * 1_000 + 1_000)
    // The stranger pays four of them, and has had all that one network address may.
    const stranger = '198.51.100.24'
    for (const client of clients.slice(0, 4)) {
      const paid = await world.during(
        api.executeWithdraw({ trader: client.address }, stranger),
        1_500,
      )
      expect(paid.status).toBe('success')
    }
    const last = clients[4]?.address ?? ''
    await expect(api.executeWithdraw({ trader: last }, stranger)).rejects.toThrow(
      /^The network address this came from has had 4 requests to close, withdrawals and payments of withdrawals taken in 10 minutes/,
    )
    // From the client's own address it is paid: the stranger took nothing of the client's.
    const paid = await world.during(api.executeWithdraw({ trader: last }, '192.0.2.70'), 1_500)
    expect(paid.status).toBe('success')
  })
})
