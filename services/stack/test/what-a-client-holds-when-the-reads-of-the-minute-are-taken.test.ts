import { localAccount } from '@desk/localchain'
import { hashOrder, type Order } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex, type Address } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi, type DeskClient } from '../src/index.ts'
import { NOTHING_HELD_WHEN_READ } from '../src/api/desk-api.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, indexBps: 0, stockSessionBps: 0, stockNightBps: 0 }
/** Of a minute's ten reads, five are kept for what the desk marks itself, and one caller may cause three of the rest. */
const SHARES = { readsAMinute: 10, keptForChanged: 5, byCaller: 3 } as const

/**
 * The reads of a minute that callers share can be taken by anybody: looks at accounts the desk knows, from a few network
 * addresses, after a restart above all, when nothing is kept of anybody. What shows a client the position she holds, and
 * what lets her reduce it, does not wait on them. A look at an account that holds a position, as the risk kernel counts
 * them, is the account's own read; an order that only reduces such a position goes on to the engine where no read is to
 * be had. An account with collateral and no position still waits. And an account whose last read showed it holding
 * nothing, with nothing changed since, has its orders refused with nothing read, however old the read.
 */
describe('what a client holds, when the reads of the minute are taken', () => {
  let world: World
  let api: DeskApi
  let alice: DeskClient
  let carol: DeskClient
  let bob: DeskClient
  const others: DeskClient[] = []
  let nonce = 41_000n

  const now = (): number => world.chain.scheduler.now()
  const look = (account: Address, caller: string) => world.during(api.account(account, caller), 500)

  /** An order through the open API, signed by its trader's own key, of the currency pair. */
  async function order(
    signer: PrivateKeyAccount,
    caller: string,
    what: { readonly isBuy: boolean; readonly size: bigint; readonly reduceOnly: boolean },
  ): Promise<string> {
    const config = api.config()
    const quote = (await api.quotes({ symbolId: FX })).quotes[0]?.quote
    const order: Order = {
      trader: signer.address,
      symbolId: BigInt(FX),
      isBuy: what.isBuy,
      size: what.size,
      worstPrice: what.isBuy
        ? ((quote?.ask ?? 0n) * 10_060n) / 10_000n
        : ((quote?.bid ?? 0n) * 9_940n) / 10_000n,
      marginBps: what.reduceOnly ? 0n : 5_000n,
      reduceOnly: what.reduceOnly,
      expiry: BigInt(Math.floor((now() + config.orderValidityMs) / 1_000) + 1),
      nonce: (nonce += 1n),
      originId: keccak256(toHex('when the reads are taken')),
    }
    const signature = await signer.sign({ hash: hashOrder(config.domains.settlement, order) })
    try {
      const result = await world.during(
        api.order(JSON.parse(toJson({ order, signature })) as unknown, caller),
        2_500,
      )
      return result.status === 'rejected'
        ? `rejected: ${result.reason}: ${result.detail}`
        : result.status
    } catch (error) {
      return `refused: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  /** The engine started again, and with it the open API, which keeps nothing of before. */
  async function restart(): Promise<void> {
    world.stack.kill('engine')
    await world.chain.scheduler.advanceBy(2_000)
    await world.stack.start('engine')
    await world.chain.scheduler.advanceBy(1_000)
    api = apiOf(world.stack, undefined, SHARES)
  }

  /** Five looks at accounts the desk knows, three from one network address and two from another: the minute's five. */
  async function takeTheReads(): Promise<void> {
    for (const [index, one] of others.entries()) {
      const answer = await look(one.address, index < 3 ? '198.51.100.51' : '198.51.100.52')
      expect(answer.loading).toBe(false)
    }
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    api = apiOf(world.stack, undefined, SHARES)
    await world.goTo(world.at(0, 0.2))
    alice = await world.client('client: alice')
    carol = await world.client('client: carol')
    bob = await world.client('client: bob, with collateral and no position')
    for (let index = 0; index < 5; index += 1) {
      others.push(await world.client(`somebody who deposited ${String(index)}`))
    }
    for (const holder of [alice, carol]) {
      const bought = await world.during(
        holder.order({ symbolId: FX, isBuy: true, size: 2_000n, slippageBps: 60n }),
        2_500,
      )
      expect(bought.status, bought.status === 'rejected' ? bought.detail : '').toBe('filled')
    }
    await world.chain.scheduler.advanceBy(20_000)
  }, 300_000)

  afterAll(async () => {
    await world.stop()
  })

  it("has a look at an account that holds a position read as the account's own, and one at an account that holds none wait", async () => {
    await restart()
    await takeTheReads()
    expect(await look(carol.address, '203.0.113.7')).toMatchObject({
      loading: false,
      positions: [expect.objectContaining({ symbolId: FX })],
    })
    expect((await look(bob.address, '203.0.113.8')).loading).toBe(true)
  })

  it('has an order that only reduces a standing position go on to the engine, and fill, where no read is to be had', async () => {
    await world.chain.scheduler.advanceBy(61_000)
    await restart()
    await takeTheReads()
    // Neither has been looked at since the restart: the order is the first the open API hears of either.
    expect(
      await order(alice.account, '203.0.113.5', { isBuy: false, size: 500n, reduceOnly: true }),
    ).toBe('filled')
    expect(
      await order(bob.account, '203.0.113.6', { isBuy: false, size: 500n, reduceOnly: true }),
    ).toMatch(/^rejected: RATE_LIMIT: /)
  })

  it('refuses with nothing read the order of an account whose last read showed it holding nothing, however old the read', async () => {
    const noted = localAccount('noted by the faucet, read, and holding nothing')
    world.stack.engine.remembered.note(noted.address)
    await world.chain.scheduler.advanceBy(61_000)
    await restart()
    expect((await look(noted.address, '203.0.113.9')).loading).toBe(false)
    // Past the five minutes that a read stands for an account's own signed work.
    await world.chain.scheduler.advanceBy(360_000)
    const reads = api.accountReadsLastMinute
    expect(
      await order(noted, '203.0.113.9', { isBuy: true, size: 1_000n, reduceOnly: false }),
    ).toBe(`rejected: MARGIN_INSUFFICIENT: ${NOTHING_HELD_WHEN_READ}`)
    expect(api.accountReadsLastMinute).toBe(reads)
  })
})
