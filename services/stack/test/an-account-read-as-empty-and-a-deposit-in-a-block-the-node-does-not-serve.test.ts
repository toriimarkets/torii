import { localAccount, type VirtualChain } from '@desk/localchain'
import { USD_UNITS } from '@desk/params'
import { hashOrder, hashPermit, type Order } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { createPublicClient, custom, keccak256, toHex } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, DeskClient, toJson, type DeskApi } from '../src/index.ts'
import { NOTHING_HELD_WHEN_READ } from '../src/api/desk-api.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, indexBps: 0, stockSessionBps: 0, stockNightBps: 0 }

/** The blocks whose logs no service of the desk is handed: from `from` to `to`, or on from `from` while `to` is not set. */
interface Poison {
  from: bigint | undefined
  to: bigint | undefined
}

/**
 * The same chain, but no service of the desk is handed the logs of a stretch that holds a poisoned block, not even of
 * that block alone: as a node that refuses an answer too large to send. The clients and the test read as before.
 */
function refusing(chain: VirtualChain, poison: Poison): VirtualChain {
  return {
    ...chain,
    clientsFor: (name, gone) => {
      const own = chain.clientsFor(name, gone)
      if (name === 'clients' || name === 'test') return own
      const inner = own.public
      const request = async ({ method, params }: { method: string; params?: unknown }) => {
        if (method === 'eth_getLogs' && poison.from !== undefined) {
          const filter = (params as [{ fromBlock?: string; toBlock?: string }])[0]
          const from = BigInt(filter.fromBlock ?? '0x0')
          const to =
            filter.toBlock === undefined || filter.toBlock === 'latest'
              ? undefined
              : BigInt(filter.toBlock)
          // The stretch asked for and the poisoned one share a block.
          const before = poison.to !== undefined && from > poison.to
          const after = to !== undefined && to < poison.from
          if (!before && !after) throw new Error('the answer is too large')
        }
        return inner.request({ method, params } as never)
      }
      return {
        ...own,
        public: createPublicClient({
          chain: chain.chain,
          transport: custom({ request }),
          pollingInterval: 100,
        }),
      }
    },
  }
}

/**
 * An order of an account whose last read showed it holding nothing, with nothing heard since, is refused with nothing
 * read, however old the read: the desk hears of every deposit in the chain's events. Not of one in a block whose events
 * the engine's watch went past: after such a block no read from before it counts, and the order has the account read.
 */
describe('an account read as holding nothing, and a deposit in a block whose events no service is handed', () => {
  let world: World
  let api: DeskApi
  const poison: Poison = { from: undefined, to: undefined }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL, reached: (chain) => refusing(chain, poison) })
    api = apiOf(world.stack)
    await world.goTo(world.at(0, 0.2))
  }, 240_000)

  afterAll(async () => {
    await world.stop()
  })

  it('vouches for an account whose deposit through the desk fell in such a block, by its read: known after a restart', async () => {
    const { chain } = world
    const ella = new DeskClient(world.stack, localAccount('ella, funded by a transfer'))
    const amount = 2_000n * USD_UNITS
    expect(
      (await world.during(world.operator.fundTeamAccount(ella.address, amount), 1_500)).status,
    ).toBe('success')
    // Her deposit through the open API lands in a block whose events no service is handed: every block from the next on
    // is poisoned until hers is known.
    poison.from = (await chain.public.getBlockNumber()) + 1n
    poison.to = undefined
    const until = BigInt(Math.floor(chain.scheduler.now() / 1_000) + 600)
    const permit = {
      owner: ella.address,
      spender: chain.deployment.contracts.vault,
      value: amount,
      nonce: await world.during(world.stack.reader.permitNonce(ella.address), 500),
      deadline: until,
    }
    const signature = await ella.account.sign({
      hash: hashPermit(world.stack.domains.collateral, permit),
    })
    const deposited = await world.during(
      api.deposit(
        JSON.parse(toJson({ owner: ella.address, amount, deadline: until, signature })) as unknown,
        '203.0.113.71',
      ),
      2_000,
    )
    expect(deposited.status).toBe('success')
    const receipt = await chain.public.getTransactionReceipt({ hash: deposited.txHash })
    poison.to = receipt.blockNumber
    // The engine never hears of it, and her look reads her: she holds the least margin.
    await world.during(
      world.stack.engine.lookForExits().catch(() => undefined),
      2_000,
    )
    expect(await world.during(api.account(ella.address, '203.0.113.71'), 500)).toMatchObject({
      loading: false,
      free: amount,
    })
    expect(world.stack.engine.depositors.has(ella.address)).toBe(true)

    // After a restart she is known, and shown as she is: not as an account that holds nothing.
    world.stack.kill('engine')
    await chain.scheduler.advanceBy(2_000)
    await world.stack.start('engine')
    await chain.scheduler.advanceBy(1_000)
    api = apiOf(world.stack)
    expect(await world.during(api.account(ella.address, '203.0.113.71'), 500)).toMatchObject({
      loading: false,
      free: amount,
    })
  }, 600_000)

  it('has the account read for its order once the engine has gone past the block', async () => {
    const { chain } = world
    const clock = chain.scheduler
    const dora = new DeskClient(world.stack, localAccount('dora, whose deposit nobody hears of'))
    // The faucet pays her through the open API, and a look reads her: test USDC in her wallet, nothing at the desk.
    await world.during(api.faucet({ address: dora.address }, '198.51.100.70'), 3_000)
    expect(await world.during(api.account(dora.address, '203.0.113.70'), 500)).toMatchObject({
      loading: false,
      free: 0n,
      positions: [],
    })

    // Her deposit lands in the next block: one whose events no service is handed.
    poison.from = (await chain.public.getBlockNumber()) + 1n
    poison.to = poison.from
    const deposit = await world.during(
      dora.deposit(await world.stack.reader.balanceOf(dora.address)),
      2_000,
    )
    expect(deposit.status).toBe('success')
    const receipt = await chain.public.getTransactionReceipt({ hash: deposit.hash })
    expect(receipt.blockNumber).toBe(poison.from)

    // The engine goes past the block, and the read of her is more than the five minutes old that her own work needs.
    const sentAtMs = clock.now()
    // The engine reads the chain's events when it is told to and every ten minutes by itself; nobody can tell it of a
    // deposit whose events nobody is handed, so the case asks it to read them, as it would within the ten minutes.
    while (world.stack.engine.eventsPassed.length === 0 && clock.now() - sentAtMs < 5 * 60_000) {
      await world.during(
        world.stack.engine.lookForExits().catch(() => undefined),
        0,
      )
      await world.goTo(clock.now() + 15_000)
    }
    expect(world.stack.engine.eventsPassed.map((one) => BigInt(one.block))).toContain(poison.from)
    await world.goTo(sentAtMs + 6 * 60_000)

    const config = api.config()
    const quote = (await api.quotes({ symbolId: FX })).quotes[0]?.quote
    const order: Order = {
      trader: dora.address,
      symbolId: BigInt(FX),
      isBuy: true,
      size: 1_000n,
      worstPrice: ((quote?.ask ?? 0n) * 10_060n) / 10_000n,
      marginBps: 5_000n,
      reduceOnly: false,
      expiry: BigInt(Math.floor((clock.now() + config.orderValidityMs) / 1_000) + 1),
      nonce: 1n,
      originId: keccak256(toHex('a deposit nobody heard of')),
    }
    const signature = await dora.account.sign({ hash: hashOrder(config.domains.settlement, order) })
    const result = await world.during(
      api.order(JSON.parse(toJson({ order, signature })) as unknown, '203.0.113.70'),
      2_500,
    )
    expect(result.status === 'rejected' ? result.detail : result.status).not.toBe(
      NOTHING_HELD_WHEN_READ,
    )
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
  }, 600_000)
})
