import { localAccount } from '@desk/localchain'
import { USD_UNITS } from '@desk/params'
import { hashOrder, type Order } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { encodeFunctionData, erc20Abi, keccak256, toHex, type Address, type Hex } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, DeskClient, toJson, type DeskApi } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, indexBps: 0, stockSessionBps: 0, stockNightBps: 0 }
const HERS = '203.0.113.5'
const THEIRS = ['198.51.100.21', '198.51.100.22', '198.51.100.23', '198.51.100.24'] as const
/** The least margin a position carries: deposits that come to it make an account one the desk knows. */
const THOUSAND = 1_000n * USD_UNITS
const ACCOUNTS = 40
const HANDED_ON = 3

interface Signer {
  readonly address: Address
  sign(parameters: { hash: Hex }): Promise<Hex>
}

/**
 * The engine writes down every account whose deposits came to the least margin a position carries, and keeps the record
 * through a restart; nothing takes an account out of it. A withdrawal is paid after sixty seconds and the test collateral
 * is an ordinary token, so the same thousand handed on from account to account makes any number of accounts the desk
 * knows, each holding nothing. After a restart nothing is kept of anybody: forty looks at such accounts from four network
 * addresses must leave a client that holds a position read, and her order that only reduces worked.
 */
describe('a client after a restart, and accounts that once deposited the least margin', () => {
  let world: World
  let api: DeskApi
  let alice: DeskClient
  let nonce = 39_700n

  const now = (): number => world.chain.scheduler.now()

  /** A look at an account through the open API: whether it was read, and what was said if not. */
  async function look(
    account: Address,
    caller: string,
  ): Promise<{ readonly read: boolean; readonly positions: number; readonly said: string }> {
    try {
      const view = await world.during(api.account(account, caller), 500)
      const loading = (view as { readonly loading?: boolean }).loading === true
      return {
        read: !loading,
        positions: view.positions.length,
        said: loading ? 'loading' : 'read',
      }
    } catch (error) {
      const said = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      return { read: false, positions: 0, said: `refused: ${said}` }
    }
  }

  /** An order that only reduces, through the open API, signed by its trader's own key. */
  async function reduce(signer: Signer, caller: string, size: bigint): Promise<string> {
    const config = api.config()
    const quote = (await api.quotes({ symbolId: FX })).quotes[0]?.quote
    const order: Order = {
      trader: signer.address,
      symbolId: BigInt(FX),
      isBuy: false,
      size,
      worstPrice: ((quote?.bid ?? 0n) * 9_940n) / 10_000n,
      marginBps: 0n,
      reduceOnly: true,
      expiry: BigInt(Math.floor((now() + config.orderValidityMs) / 1_000) + 1),
      nonce: (nonce += 1n),
      originId: keccak256(toHex('accounts that once deposited')),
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

  async function startTheEngineAgain(): Promise<void> {
    world.stack.kill('engine')
    await world.chain.scheduler.advanceBy(2_000)
    await world.stack.start('engine')
    await world.chain.scheduler.advanceBy(1_000)
    api = apiOf(world.stack)
  }

  /** The engine reads the chain's events, as the risk kernel has it do within half a minute. */
  const heard = (): Promise<void> =>
    world.during(
      world.stack.engine.lookForExits().catch(() => undefined),
      0,
    )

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

  it('the control: after a restart she is read, and reduces', async () => {
    await startTheEngineAgain()
    const seen = await look(alice.address, HERS)
    const answer = await reduce(alice.account, HERS, 500n)
    expect(seen.read).toBe(true)
    expect(seen.positions).toBe(1)
    expect(answer).toBe('filled')
    await world.chain.scheduler.advanceBy(120_000)
  }, 300_000)

  it('the case: after a restart and forty looks at accounts that once deposited, she is read, and reduces', async () => {
    const once = Array.from(
      { length: ACCOUNTS },
      (_, index) => new DeskClient(world.stack, localAccount(`once a depositor ${String(index)}`)),
    )
    const collateral = world.stack.chain.deployment.contracts.collateral
    const of = (index: number): DeskClient => {
      const client = once[index]
      if (client === undefined) throw new Error('no such account')
      return client
    }
    const inAndAskedOut = async (client: DeskClient): Promise<void> => {
      expect((await world.during(client.deposit(THOUSAND), 1_500)).status).toBe('success')
      expect((await world.during(client.requestWithdraw(THOUSAND), 1_500)).status).toBe('success')
    }
    const paidOut = async (client: DeskClient): Promise<void> => {
      expect((await world.during(client.executeWithdraw(), 1_500)).status).toBe('success')
      expect(await world.during(client.free(), 500)).toBe(0n)
    }

    // One thousand, handed on: each of the first three deposits it, takes it out after the vault's delay, and sends it
    // to the next by a transfer of its own.
    expect(
      (await world.during(world.operator.fundTeamAccount(of(0).address, THOUSAND), 1_500)).status,
    ).toBe('success')
    for (let index = 0; index < HANDED_ON; index += 1) {
      const client = of(index)
      await inAndAskedOut(client)
      await world.chain.scheduler.advanceBy(61_000)
      await paidOut(client)
      if (index + 1 < HANDED_ON) {
        await world.chain.fundEth(client.address)
        await world.chain.wallet(client.account).sendTransaction({
          to: collateral,
          data: encodeFunctionData({
            abi: erc20Abi,
            functionName: 'transfer',
            args: [of(index + 1).address, THOUSAND],
          }),
          gas: 120_000n,
          chain: null,
          account: client.account,
        })
        await world.chain.scheduler.advanceBy(3_000)
        expect(await world.during(world.stack.reader.balanceOf(of(index + 1).address), 500)).toBe(
          THOUSAND,
        )
      }
    }
    // The others have their thousand from the treasury, which stands for the same handing on.
    for (let index = HANDED_ON; index < ACCOUNTS; index += 1) {
      const client = of(index)
      expect(
        (await world.during(world.operator.fundTeamAccount(client.address, THOUSAND), 1_500))
          .status,
      ).toBe('success')
      await inAndAskedOut(client)
    }
    await world.chain.scheduler.advanceBy(61_000)
    for (let index = HANDED_ON; index < ACCOUNTS; index += 1) await paidOut(of(index))
    await heard()
    // The accounts were made long before: past the ten minutes that the desk counts its requests to the node over.
    await world.chain.scheduler.advanceBy(660_000)

    await startTheEngineAgain()
    // The record no longer vouches for them, since money went out of them; it still knows each.
    const knownAfter = once.filter((client) =>
      world.stack.engine.depositors.names(client.address),
    ).length

    for (let index = 0; index < ACCOUNTS; index += 1) {
      await look(of(index).address, THEIRS[Math.floor(index / 12)] ?? THEIRS[3])
    }
    const seen = await look(alice.address, HERS)
    const answer = await reduce(alice.account, HERS, 500n)
    expect(knownAfter, 'the record of depositors did not outlive the restart').toBe(ACCOUNTS)
    expect.soft(seen.read, 'her account, which holds a position, is not read').toBe(true)
    expect.soft(answer, 'her order that only reduces is not worked').toBe('filled')
  }, 900_000)
})
