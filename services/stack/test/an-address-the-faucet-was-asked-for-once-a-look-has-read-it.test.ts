import { localAccount } from '@desk/localchain'
import { hashOrder, type Order } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex, type Address, type Hex } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, indexBps: 0, stockSessionBps: 0, stockNightBps: 0 }
const HERS = '203.0.113.5'

interface Signer {
  readonly address: Address
  sign(parameters: { hash: Hex }): Promise<Hex>
}

/**
 * Once a look has read an address known by the faucet's note alone, the open API keeps it, and from then on it is an
 * account the desk knows. After a restart forty such addresses are looked at over seven minutes, out of the allowance of
 * such looks; five minutes later each signs one order, five from each of eight network addresses, sent within the same
 * seconds. Neither takes reads of the forty, and a client that holds a position, and was not read since the restart, is
 * read and reduces.
 */
describe('an address the faucet was asked for, once a look has read it', () => {
  let world: World
  let api: DeskApi
  let alice: DeskClient
  let nonce = 39_500n

  const now = (): number => world.chain.scheduler.now()
  const look = (account: Address, caller: string) => world.during(api.account(account, caller), 500)

  /** An order through the open API, signed by its trader's own key: sent, and not waited for. */
  async function sent(
    signer: Signer,
    caller: string,
    what: { isBuy: boolean; size: bigint; reduceOnly: boolean; marginBps: bigint },
  ): Promise<{ readonly answer: Promise<string> }> {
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
      marginBps: what.marginBps,
      reduceOnly: what.reduceOnly,
      expiry: BigInt(Math.floor((now() + config.orderValidityMs) / 1_000) + 1),
      nonce: (nonce += 1n),
      originId: keccak256(toHex('once a look has read it')),
    }
    const signature = await signer.sign({ hash: hashOrder(config.domains.settlement, order) })
    return {
      answer: api.order(JSON.parse(toJson({ order, signature })) as unknown, caller).then(
        (result) =>
          result.status === 'rejected'
            ? `rejected: ${result.reason}: ${result.detail}`
            : result.status,
        (error: unknown) => `refused: ${error instanceof Error ? error.message : String(error)}`,
      ),
    }
  }

  /** The same, waited for. */
  async function send(
    signer: Signer,
    caller: string,
    what: { isBuy: boolean; size: bigint; reduceOnly: boolean; marginBps: bigint },
  ): Promise<string> {
    return world.during((await sent(signer, caller, what)).answer, 2_500)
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

  it('leaves the forty to the accounts that hold something', async () => {
    const asked = (index: number): Signer => localAccount(`asked for, then looked at ${index}`)
    for (let index = 0; index < 40; index += 1)
      world.stack.engine.remembered.note(asked(index).address)
    world.stack.kill('engine')
    await world.chain.scheduler.advanceBy(2_000)
    await world.stack.start('engine')
    await world.chain.scheduler.advanceBy(1_000)
    api = apiOf(world.stack)

    // Step one: looks, six a minute from three network addresses, two each: the allowance of such looks.
    let looked = 0
    let sharedByLooks = 0
    for (let minute = 0; looked < 40; minute += 1) {
      for (let slot = 0; slot < 6 && looked < 40; slot += 1) {
        const answer = await look(
          asked(looked).address,
          `198.51.100.${String(31 + Math.floor(slot / 2))}`,
        )
        if (answer.loading) break
        looked += 1
      }
      sharedByLooks += api.accountReadsLastMinute
      await world.chain.scheduler.advanceBy(60_000)
    }
    // Step two, five minutes later: one order each, signed by its key, five from each of eight network addresses.
    await world.chain.scheduler.advanceBy(300_000)
    const before = api.accountReadsLastMinute
    const under: Promise<string>[] = []
    for (let index = 0; index < 40; index += 1) {
      const one = await sent(asked(index), `198.51.100.${String(41 + Math.floor(index / 5))}`, {
        isBuy: true,
        size: 1_000n,
        reduceOnly: false,
        marginBps: 5_000n,
      })
      under.push(one.answer)
    }
    await world.during(Promise.all(under), 2_500)
    const sharedByOrders = api.accountReadsLastMinute - before

    const seen = await look(alice.address, HERS)
    const hers = await send(alice.account, HERS, {
      isBuy: false,
      size: 500n,
      reduceOnly: true,
      marginBps: 0n,
    })
    expect(looked).toBe(40)
    expect(sharedByLooks, 'the looks took reads of the forty').toBe(0)
    expect.soft(sharedByOrders, 'the orders of noted addresses took reads of the forty').toBe(0)
    expect.soft(seen.loading, 'her account, which holds a position, is not read').toBe(false)
    expect.soft(hers, 'her order that only reduces is not worked').toBe('filled')
  }, 600_000)
})
