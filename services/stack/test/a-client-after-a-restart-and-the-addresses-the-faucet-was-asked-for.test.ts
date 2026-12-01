import { localAccount } from '@desk/localchain'
import { hashOrder, type Order } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex, type Address } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, indexBps: 0, stockSessionBps: 0, stockNightBps: 0 }
const HERS = '203.0.113.5'
const THEIRS = ['198.51.100.21', '198.51.100.22', '198.51.100.23', '198.51.100.24']

/**
 * After a restart nothing is kept of anybody: a client that holds a position is read at her first look or her first
 * order. An address gets into the engine's note of the faucet's requests with one request to the faucet that reaches the
 * relayer, and an address costs nothing to make. Looks at forty such addresses from four network addresses, in the
 * minute after a restart, leave her read, and her order that only reduces worked.
 */
describe('a client after a restart, and the addresses the faucet was asked for', () => {
  let world: World
  let api: DeskApi
  let alice: DeskClient
  let nonce = 39_000n

  /** The engine killed and started again, and with it the open API, which keeps nothing of before. */
  async function restart(): Promise<DeskApi> {
    world.stack.kill('engine')
    await world.chain.scheduler.advanceBy(2_000)
    await world.stack.start('engine')
    await world.chain.scheduler.advanceBy(1_000)
    return apiOf(world.stack)
  }

  const now = (): number => world.chain.scheduler.now()
  const look = (account: Address, caller: string) => world.during(api.account(account, caller), 500)

  /** An order of hers that only reduces, through the open API, from an address of her own. */
  async function reduce(size: bigint): Promise<string> {
    const config = api.config()
    const quote = (await api.quotes({ symbolId: FX })).quotes[0]?.quote
    const order: Order = {
      trader: alice.address,
      symbolId: BigInt(FX),
      isBuy: false,
      size,
      worstPrice: ((quote?.bid ?? 0n) * 9_940n) / 10_000n,
      marginBps: 0n,
      reduceOnly: true,
      expiry: BigInt(Math.floor((now() + config.orderValidityMs) / 1_000) + 1),
      nonce: (nonce += 1n),
      originId: keccak256(toHex('after a restart')),
    }
    const signature = await alice.account.sign({
      hash: hashOrder(config.domains.settlement, order),
    })
    const result = await world.during(
      api.order(JSON.parse(toJson({ order, signature })) as unknown, HERS),
      2_500,
    )
    return result.status === 'rejected'
      ? `rejected: ${result.reason}: ${result.detail}`
      : result.status
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    api = apiOf(world.stack)
    await world.goTo(world.at(0, 0.2))
    alice = await world.client('client: alice')
    const bought = await world.during(
      alice.order({ symbolId: FX, isBuy: true, size: 2_000n, slippageBps: 60n }),
      2_500,
    )
    expect(bought.status, bought.status === 'rejected' ? bought.detail : '').toBe('filled')
    await world.chain.scheduler.advanceBy(20_000)
  }, 300_000)

  afterAll(async () => {
    await world.stop()
  })

  it('the control: after a restart she is read at her first look, and reduces', async () => {
    api = await restart()
    const seen = await look(alice.address, HERS)
    const answer = await reduce(500n)
    expect(seen.loading).toBe(false)
    expect(seen.positions.length).toBe(1)
    expect(answer).toBe('filled')
  }, 300_000)

  it('is read, and reduces, whatever is looked at meanwhile', async () => {
    await world.chain.scheduler.advanceBy(120_000)
    // Forty addresses that the faucet was asked for, and that hold nothing at the desk.
    const asked = (index: number): Address =>
      localAccount(`the faucet was asked for ${index}`).address
    for (let index = 0; index < 40; index += 1) world.stack.engine.remembered.note(asked(index))
    api = await restart()

    // Four network addresses look at them, twelve each and four for the last: a caller's own share of a minute.
    for (let index = 0; index < 40; index += 1) {
      await look(asked(index), THEIRS[Math.floor(index / 12)] ?? THEIRS[3] ?? '')
    }

    const seen = await look(alice.address, HERS)
    const answer = await reduce(500n)
    expect.soft(seen.loading, 'her account, which holds a position, is not read').toBe(false)
    expect.soft(answer, 'her order that only reduces is not worked').toBe('filled')
  }, 300_000)
})
