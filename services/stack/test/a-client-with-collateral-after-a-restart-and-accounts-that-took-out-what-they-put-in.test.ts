import { localAccount } from '@desk/localchain'
import { USD_UNITS } from '@desk/params'
import { hashOrder, type Order } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex, type Address, type Hex } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, DeskClient, toJson, type DeskApi } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, indexBps: 0, stockSessionBps: 0, stockNightBps: 0 }
const THOUSAND = 1_000n * USD_UNITS
const ACCOUNTS = 40

interface Signer {
  readonly address: Address
  sign(parameters: { hash: Hex }): Promise<Hex>
}

/**
 * Forty accounts deposit 1,000 and take it out again, and nobody looks at them. After a restart their orders leave a
 * client with collateral and no position her reads: she is read and opens.
 */
describe('a client with collateral after a restart, and accounts that took out what they put in', () => {
  let world: World
  let api: DeskApi
  let cora: DeskClient
  let dana: DeskClient
  let nonce = 40_700n

  const now = (): number => world.chain.scheduler.now()

  /** A look through the open API: whether the account was read, and what it holds free at the desk. */
  async function look(
    account: Address,
    caller: string,
  ): Promise<{ readonly read: boolean; readonly free: bigint }> {
    try {
      const view = await world.during(api.account(account, caller), 500)
      const loading = (view as { readonly loading?: boolean }).loading === true
      return { read: !loading, free: loading ? 0n : view.free }
    } catch {
      return { read: false, free: 0n }
    }
  }

  /** An order through the open API, signed by its trader's own key: sent, and not waited for. */
  async function sent(
    signer: Signer,
    caller: string,
    what: { isBuy: boolean; reduceOnly: boolean; marginBps: bigint },
  ): Promise<{ readonly answer: Promise<string> }> {
    const config = api.config()
    const quote = (await api.quotes({ symbolId: FX })).quotes[0]?.quote
    const order: Order = {
      trader: signer.address,
      symbolId: BigInt(FX),
      isBuy: what.isBuy,
      size: 1_000n,
      worstPrice: what.isBuy
        ? ((quote?.ask ?? 0n) * 10_060n) / 10_000n
        : ((quote?.bid ?? 0n) * 9_940n) / 10_000n,
      marginBps: what.marginBps,
      reduceOnly: what.reduceOnly,
      expiry: BigInt(Math.floor((now() + config.orderValidityMs) / 1_000) + 1),
      nonce: (nonce += 1n),
      originId: keccak256(toHex('read as holding nothing')),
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

  const opens = async (client: DeskClient, caller: string): Promise<string> =>
    world.during(
      (await sent(client.account, caller, { isBuy: true, reduceOnly: false, marginBps: 5_000n }))
        .answer,
      2_500,
    )

  async function startTheEngineAgain(): Promise<void> {
    world.stack.kill('engine')
    await world.chain.scheduler.advanceBy(2_000)
    await world.stack.start('engine')
    await world.chain.scheduler.advanceBy(1_000)
    api = apiOf(world.stack)
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    api = apiOf(world.stack)
    await world.goTo(world.at(0, 0.2))
    cora = await world.client('client: cora, collateral and no position')
    dana = await world.client('client: dana, collateral and no position')
    await world.chain.scheduler.advanceBy(20_000)
  }, 300_000)

  afterAll(async () => {
    await world.stop()
  })

  it('the control: after a restart she is read, and opens', async () => {
    await startTheEngineAgain()
    const seen = await look(cora.address, '203.0.113.90')
    const answer = await opens(cora, '203.0.113.90')
    expect(seen.read).toBe(true)
    expect(answer).toBe('filled')
    await world.chain.scheduler.advanceBy(120_000)
  }, 300_000)

  it('the case: after a restart, orders of forty accounts that took out what they put in leave her reads to her', async () => {
    const once = Array.from(
      { length: ACCOUNTS },
      (_, index) =>
        new DeskClient(world.stack, localAccount(`in, out, and never looked at ${String(index)}`)),
    )
    for (const client of once) {
      expect(
        (await world.during(world.operator.fundTeamAccount(client.address, THOUSAND), 1_500))
          .status,
      ).toBe('success')
      expect((await world.during(client.deposit(THOUSAND), 1_500)).status).toBe('success')
      expect((await world.during(client.requestWithdraw(THOUSAND), 1_500)).status).toBe('success')
    }
    await world.chain.scheduler.advanceBy(61_000)
    for (const client of once) {
      expect((await world.during(client.executeWithdraw(), 1_500)).status).toBe('success')
    }
    await world.during(
      world.stack.engine.lookForExits().catch(() => undefined),
      0,
    )
    // Nobody looks at them. Past the minutes the desk counts over.
    await world.chain.scheduler.advanceBy(660_000)

    await startTheEngineAgain()
    let heldByThem = 0n
    for (const client of once) heldByThem += await world.during(client.free(), 500)

    const under: Promise<string>[] = []
    for (let index = 0; index < ACCOUNTS; index += 1) {
      const client = once[index]
      if (client === undefined) break
      const one = await sent(client.account, `198.51.100.${String(41 + Math.floor(index / 5))}`, {
        isBuy: false,
        reduceOnly: true,
        marginBps: 0n,
      })
      under.push(one.answer)
    }
    await world.during(Promise.all(under), 2_500)
    const seen = await look(dana.address, '203.0.113.91')
    const answer = await opens(dana, '203.0.113.91')
    expect(heldByThem, 'the forty still hold something at the desk').toBe(0n)
    expect.soft(seen.read, 'her account, which holds collateral, is not read').toBe(true)
    expect.soft(answer, 'her order that opens is not worked').toBe('filled')
  }, 900_000)
})
