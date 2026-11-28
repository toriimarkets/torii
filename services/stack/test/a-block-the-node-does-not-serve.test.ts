import type { VirtualChain } from '@desk/localchain'
import { reconAbi, settlementAbi } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { createPublicClient, custom } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { deskStatus } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, indexBps: 0, stockSessionBps: 0, stockNightBps: 0 }

/**
 * The same chain, but no service of the desk is handed the logs of a stretch that holds the block `poison.block`, not
 * even of that block alone: as a node that refuses an answer too large to send. The clients and the test read as before.
 */
function refusing(chain: VirtualChain, poison: { block: bigint | undefined }): VirtualChain {
  return {
    ...chain,
    clientsFor: (name, gone) => {
      const own = chain.clientsFor(name, gone)
      if (name === 'clients' || name === 'test') return own
      const inner = own.public
      const request = async ({ method, params }: { method: string; params?: unknown }) => {
        if (method === 'eth_getLogs' && poison.block !== undefined) {
          const filter = (params as [{ fromBlock?: string; toBlock?: string }])[0]
          const from = BigInt(filter.fromBlock ?? '0x0')
          const to =
            filter.toBlock === undefined || filter.toBlock === 'latest'
              ? undefined
              : BigInt(filter.toBlock)
          if (from <= poison.block && (to === undefined || to >= poison.block)) {
            throw new Error('the answer is too large')
          }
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

describe('a block whose events the node of the events will not serve', () => {
  let world: World
  const poison = { block: undefined as bigint | undefined }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL, reached: (chain) => refusing(chain, poison) })
    await world.goTo(world.at(0, 0.05))
  }, 240_000)
  afterAll(async () => {
    await world.stop()
  })

  it('is gone past by every service: a request to close in it is answered from a reading of the position, and the statements go on', async () => {
    const { chain } = world
    const clock = chain.scheduler
    const ofRecon = <T>(functionName: 'alive' | 'lastDay'): Promise<T> =>
      chain.public.readContract({
        address: chain.deployment.contracts.recon,
        abi: reconAbi,
        functionName,
      }) as Promise<T>

    const her = await world.client('client: her')
    await chain.fundEth(her.address)
    const opened = await world.during(
      her.order({ symbolId: FX, isBuy: true, size: 1_000n, slippageBps: 80n }),
      2_500,
    )
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')
    await world.goTo(world.at(1, 0.3))
    expect(await ofRecon<boolean>('alive')).toBe(true)

    // Her request to close, with a transaction of her own, lands in the next block: one whose events no service is handed.
    poison.block = (await chain.public.getBlockNumber()) + 1n
    const hash = await chain.wallet(her.account).writeContract({
      address: chain.deployment.contracts.settlement,
      abi: settlementAbi,
      functionName: 'requestClose',
      args: [BigInt(FX)],
      chain: chain.chain,
      account: her.account,
      gas: 600_000n,
    })
    const receipt = await world.during(chain.public.waitForTransactionReceipt({ hash }), 2_000)
    expect(receipt.blockNumber).toBe(poison.block)

    // No event tells of it. The services go past the block, read again what it could have changed, and the desk
    // answers her from the reading of her position.
    const askedAtMs = clock.now()
    while ((await her.position(FX)).size !== 0n && clock.now() - askedAtMs < 5 * 60_000) {
      await world.goTo(clock.now() + 15_000)
    }
    expect((await her.position(FX)).size, 'her request to close was answered').toBe(0n)
    expect(clock.now() - askedAtMs).toBeLessThan(3 * 60_000)

    // The operator is told which block, and who went past it.
    const alarms = (await deskStatus(world.stack)).alarms
    const said = alarms.find((one) => one.includes(`block ${String(poison.block)},`))
    expect(said, JSON.stringify(alarms)).toContain('the risk kernel')
    expect(said).toContain('the engine')

    // The statements go on: the statement of day 1 is on the chain once day 2 has begun, and the desk is alive.
    await world.goTo(world.at(2, 0.1))
    expect(await ofRecon<bigint>('lastDay')).toBe(1n)
    expect(await ofRecon<boolean>('alive')).toBe(true)
    expect(world.stack.up('recon'), 'reconciliation still runs').toBe(true)
  }, 600_000)
})
