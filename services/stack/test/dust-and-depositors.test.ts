import { localAccount } from '@desk/localchain'
import { STARTING_VALUES, USD_UNITS } from '@desk/params'
import { hashWithdraw } from '@desk/sdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, DeskClient, Operator, toJson, type DeskApi } from '../src/index.ts'
import { TurnedAwayError } from '../src/api/visitors.ts'
import { startWorld, type World } from './world.ts'

/**
 * F-41 and F-43 (C) of the independent review, its fourth pass, from the tests of its readers.
 *
 * A deposit of a millionth of a unit made an account one the desk knew, and every look at it read the chain
 * out of the share that strangers have together: 120 such wallets, looked at from four network addresses, kept
 * half of the newcomers from the faucet. And an account that deposited around the open API was a stranger to it
 * until it was read: three of them asking to withdraw one unit at the open API's limit kept 13 of 14 newcomers
 * from the faucet. Now an account is known from the chain's deposits once they reach the least margin, an event
 * makes no other account one the desk reads, an account the chain shows to have deposited that much is a
 * depositor's before it is read, and what gets an account out has an allowance of its own. Since the review's
 * fifth pass a withdrawal through the desk is of at least 1.00, or of the whole free balance: the withdrawals of
 * one unit are refused at no cost, and these are of 1.00.
 */
describe('deposits of a millionth, and depositors the open API has not read', () => {
  let world: World
  let api: DeskApi
  let nonce = 7_000n

  beforeAll(async () => {
    world = await startWorld()
    api = apiOf(world.stack)
    await world.goTo(world.at(0, 0.1))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('reads nothing for a wallet that deposited a millionth, however often it is looked at', async () => {
    const operator = new Operator(world.stack)
    const made: `0x${string}`[] = []
    for (let one = 0; one < 20; one += 1) {
      const client = new DeskClient(
        world.stack,
        localAccount(`a wallet of dust ${one}`),
        'terminal',
      )
      await world.during(operator.fundTeamAccount(client.address, 1n), 1_500)
      await world.during(client.deposit(1n), 1_500)
      made.push(client.address)
    }
    // The kernel has the engine read the events within half a minute of a deposit.
    await world.chain.scheduler.advanceBy(40_000)
    expect(made.filter((one) => world.stack.engine.depositors.has(one))).toEqual([])
    const before = api.nodeUse.strangers.used
    for (const [index, caller] of [
      '203.0.113.1',
      '203.0.113.2',
      '203.0.113.3',
      '203.0.113.4',
    ].entries()) {
      for (const account of made.slice(index * 5, index * 5 + 5)) {
        expect(await world.during(api.account(account, caller), 200)).toMatchObject({
          free: 0n,
          positions: [],
        })
      }
    }
    expect(api.nodeUse.strangers.used).toBe(before)
    const newcomer = localAccount('a newcomer after the dust').address
    await expect(
      world.during(api.faucet({ address: newcomer }, '198.51.100.40'), 3_000),
    ).resolves.toMatchObject({ status: 'success' })
  })

  it('takes the withdrawals of a depositor it has not read as a depositor’s, so many in ten minutes', async () => {
    const accounts: DeskClient[] = []
    for (let one = 0; one < 3; one += 1)
      accounts.push(await world.client(`a depositor around the desk ${one}`, 0n))
    expect(accounts.map((one) => world.stack.engine.depositors.has(one.address))).toEqual([
      true,
      true,
      true,
    ])
    const strangers = api.nodeUse.strangers.used
    const most = STARTING_VALUES.exitsAnAccount
    const outcomes: string[] = []
    for (const [index, one] of accounts.entries()) {
      for (let k = 0; k <= most; k += 1) {
        const { domains, scheduler } = world.stack
        const request = {
          trader: one.address,
          amount: USD_UNITS,
          nonce: (nonce += 1n),
          deadline: BigInt(Math.floor(scheduler.now() / 1_000) + 600),
        }
        const signature = await one.account.sign({ hash: hashWithdraw(domains.vault, request) })
        try {
          await world.during(
            api.requestWithdraw(
              JSON.parse(toJson({ request, signature })),
              // Each from an address of its own: the account's allowance is what is held here.
              `203.0.113.${40 + index * 11 + k}`,
            ),
            1_200,
          )
          outcomes.push('taken')
        } catch (error) {
          expect(error).toBeInstanceOf(TurnedAwayError)
          expect((error as Error).message).toMatch(
            /^This account has had 10 requests to close and withdrawals taken in 10 minutes, all that one account may have apart from its share\./,
          )
          outcomes.push('allowance')
        }
      }
    }
    // Ten of each account's are taken, and the eleventh waits for its allowance. None came out of the strangers'.
    expect(outcomes.filter((one) => one === 'taken')).toHaveLength(3 * most)
    expect(outcomes.filter((one) => one === 'allowance')).toHaveLength(3)
    expect(api.nodeUse.strangers.used).toBe(strangers)
    const newcomer = localAccount('a newcomer after the withdrawals').address
    await expect(
      world.during(api.faucet({ address: newcomer }, '198.51.100.41'), 3_000),
    ).resolves.toMatchObject({ status: 'success' })
  })
})
