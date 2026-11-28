import { localAccount } from '@desk/localchain'
import { hashOrder, type Order } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, DeskClient, toJson, type DeskApi } from '../src/index.ts'
import { NO_DEPOSIT_SEEN } from '../src/api/desk-api.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
/** A market that stands still: no refusal of these tests is a price that moved by itself. */
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }

/**
 * Collateral comes into the vault by a deposit and in no other way, and the desk hears of every deposit in the
 * chain's events, one sent to the vault directly too. So an account the desk knows nothing of holds nothing.
 *
 * Before, an order signed by a key made for the purpose had the desk read its account, out of the share that
 * the work of strangers has together, and the read made the account one the desk knew: a look at it five minutes
 * later read it again. From six network addresses, five such orders a minute each, and looks at their accounts,
 * kept 8 of 14 newcomers from the faucet's grant. And a wallet that deposited on the vault directly was shown
 * holding nothing, free 0 against 7,000 onchain, for as long as the desk had not read it.
 */
describe('the accounts the desk knows', () => {
  let world: World
  let api: DeskApi
  let n = 0

  async function orderOf(account: PrivateKeyAccount, worst = 2_000_000n): Promise<unknown> {
    const config = api.config()
    const order: Order = {
      trader: account.address,
      symbolId: BigInt(FX),
      isBuy: true,
      size: 1_000n,
      worstPrice: worst,
      marginBps: 400n,
      reduceOnly: false,
      expiry: BigInt(
        Math.floor((world.chain.scheduler.now() + config.orderValidityMs) / 1_000) + 1,
      ),
      nonce: BigInt((n += 1)),
      originId: keccak256(toHex('a front end of the test')),
    }
    const signature = await account.sign({ hash: hashOrder(config.domains.settlement, order) })
    return JSON.parse(toJson({ order, signature })) as unknown
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    api = apiOf(world.stack)
    await world.goTo(world.at(0, 0.1))
    await api.symbols()
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it("are not those of keys made for the purpose: their orders and looks use nothing of the strangers' share, and every newcomer has its grant", async () => {
    const callers = Array.from({ length: 6 }, (_unused, index) => `203.0.113.${index + 1}`)
    const reasons = new Map<string, number>()
    const made: string[] = []
    let newcomers = 0
    let refusedNewcomers = 0
    for (let minute = 0; minute < 10; minute += 1) {
      for (const caller of callers) {
        for (let one = 0; one < 5; one += 1) {
          const label = `a key made for the purpose ${made.length}`
          made.push(label)
          const result = await world.during(
            api.order(await orderOf(localAccount(label)), caller),
            300,
          )
          const why = result.status === 'rejected' ? result.reason : result.status
          reasons.set(why, (reasons.get(why) ?? 0) + 1)
        }
      }
      // Looks at the accounts of five minutes before, twelve a minute from each address.
      if (minute >= 5) {
        for (const [index, caller] of callers.entries()) {
          for (let one = 0; one < 12; one += 1) {
            const label =
              made[
                (minute - 5) * callers.length * 5 + ((index * 12 + one) % (callers.length * 5))
              ] ?? ''
            const look = await world.during(api.account(localAccount(label).address, caller), 200)
            expect(look.free).toBe(0n)
          }
        }
      }
      // From the fourth minute on, a newcomer asks for the faucet twice a minute, each from a network address of its own.
      for (let half = 0; half < 2; half += 1) {
        if (minute >= 3) {
          newcomers += 1
          try {
            await world.during(
              api.faucet(
                { address: localAccount(`a newcomer ${minute}-${half}`).address },
                `198.51.100.${minute * 2 + half}`,
              ),
              3_000,
            )
          } catch (error) {
            if ((error as Error).message.includes('never deposited')) refusedNewcomers += 1
          }
        }
        await world.chain.scheduler.advanceBy(30_000)
      }
    }
    console.log(
      'newcomers refused for the strangers share',
      refusedNewcomers,
      'of',
      newcomers,
      '| orders',
      made.length,
      JSON.stringify([...reasons]),
      '| strangers',
      JSON.stringify(api.nodeUse.strangers),
    )
    expect(refusedNewcomers).toBe(0)
    // Each newcomer's grant is six requests of the strangers' share, and the orders and looks are none.
    expect(api.nodeUse.strangers.used).toBeLessThanOrEqual(newcomers * 6)
  }, 600_000)

  it('are those that deposited on the vault directly as well: shown as they are within a minute, and their orders worked', async () => {
    // Carol takes the grant and deposits it through the relayer itself, as a wallet with gas of its own does on
    // the vault: the open API sees neither.
    const carol = new DeskClient(
      world.stack,
      localAccount('carol, who deposits on the vault'),
      'terminal',
    )
    await world.during(carol.onboard(), 2_500)
    const onchain = await world.stack.reader.free(carol.address)
    expect(onchain).toBeGreaterThan(0n)
    // At once the desk has not heard of it, and says so.
    const early = await api.order(await orderOf(carol.account, 1_700_000n), '192.0.2.50')
    expect(early).toMatchObject({
      status: 'rejected',
      reason: 'MARGIN_INSUFFICIENT',
      detail: NO_DEPOSIT_SEEN,
    })
    // The risk kernel's look at the chain's events, every half a minute, has the engine read them too.
    await world.chain.scheduler.advanceBy(60_000)
    const shown = await world.during(api.account(carol.address, '192.0.2.50'), 1_000)
    expect(shown.free).toBe(onchain)
    expect(shown.faucetClaimed).toBe(true)
    const filled = await world.during(
      api.order(await orderOf(carol.account, 1_700_000n), '192.0.2.50'),
      3_000,
    )
    expect(filled.status, filled.status === 'rejected' ? filled.detail : '').toBe('filled')
  })
})
