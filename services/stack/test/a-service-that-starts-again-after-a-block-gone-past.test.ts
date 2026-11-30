// A service that starts again after a block gone past.
//
// The engine's charge of the night and reconciliation's counts ask the risk kernel which positions stand whenever the
// events are not current, or a block was gone past since they last asked. What tells either that a block was gone past
// is the watch's own list, which is kept in no store: a service that goes past a block and is then started again knows
// nothing of it. A first position that a fill opened in that block is one the service has never heard of, and never
// will until some later event names it. So each asks the kernel at its first count after it starts as well.
//
// Her position is opened and closed on day 0. On day 1 a fill opens it again inside a stretch of blocks whose events no
// service of the desk is handed, and his first position opens inside another; every service goes past the stretches.
// Then the engine, or reconciliation, is killed and started in the afternoon. In the control nobody is. The engine reads
// the events all day long and counts the book once, at the night's charge: between the two it asks the kernel nothing.
// Reconciliation reads the events when it counts, and asks the kernel in the same count that goes past a block.
//
// As without the restart, the engine charges the night of both positions, and the statement of day 1 holds both, with
// no difference found.
//
// From a finding of the independent review (F-91), whose replay this is.

import type { VirtualChain } from '@desk/localchain'
import type { RelayApi } from '@desk/relayer'
import { settlementAbi } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { createPublicClient, custom, parseEventLogs, type Address } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, indexBps: 0, stockSessionBps: 0, stockNightBps: 0 }

interface Stretch {
  readonly from: bigint
  readonly to: bigint
}

/** The same chain, but no service of the desk is handed the logs of a stretch that holds a block of `poison`. */
function reachedBy(chain: VirtualChain, poison: readonly Stretch[]): VirtualChain {
  return {
    ...chain,
    clientsFor: (name, gone) => {
      const own = chain.clientsFor(name, gone)
      if (name === 'clients' || name === 'test') return own
      const inner = own.public
      const request = async ({ method, params }: { method: string; params?: unknown }) => {
        if (method === 'eth_getLogs') {
          const filter = (params as [{ fromBlock?: string; toBlock?: string }])[0]
          const from = BigInt(filter.fromBlock ?? '0x0')
          const to =
            filter.toBlock === undefined || filter.toBlock === 'latest'
              ? undefined
              : BigInt(filter.toBlock)
          if (poison.some((one) => from <= one.to && (to === undefined || to >= one.from))) {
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

describe.each([
  { who: 'the engine', kill: 'engine' },
  { who: 'reconciliation', kill: 'recon' },
  { who: 'nobody', kill: null },
] as const)('$who started again after a block gone past', ({ kill }) => {
  let world: World
  let her: DeskClient
  let him: DeskClient
  const poison: Stretch[] = []
  /** The engine's next fill is handed to the node right before a stretch that no service is handed the logs of. */
  const arm = { next: false }

  const key = (client: DeskClient): string => `${client.address.toLowerCase()}:${String(FX)}`
  const order = async (client: DeskClient, isBuy: boolean): Promise<void> => {
    const result = await world.during(
      client.order({ symbolId: FX, isBuy, size: 1_000n, slippageBps: 80n }),
      2_500,
    )
    expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
  }
  /** The blocks of the fills of an account, from the test's own reading of the chain. */
  const filledAt = async (account: Address): Promise<bigint[]> => {
    const { chain } = world
    const logs = parseEventLogs({
      abi: settlementAbi,
      logs: await chain.public.getLogs({
        address: chain.deployment.contracts.settlement,
        fromBlock: BigInt(chain.deployment.deployedAtBlock),
      }),
    })
    return logs
      .filter(
        (log) =>
          log.eventName === 'Filled' &&
          (log.args as { trader?: Address }).trader?.toLowerCase() === account.toLowerCase(),
      )
      .map((log) => log.blockNumber)
  }

  beforeAll(async () => {
    world = await startWorld({
      volatility: STILL,
      reached: (chain) => reachedBy(chain, poison),
      engineRelay: (inner): RelayApi => ({
        ...inner,
        submit: async (request) => {
          if (arm.next && (request.label === 'settle' || request.label === 'settleLocked')) {
            arm.next = false
            const latest = await world.chain.public.getBlockNumber()
            poison.push({ from: latest + 1n, to: latest + 3n })
          }
          return inner.submit(request)
        },
      }),
    })
    her = await world.client('client: her')
    him = await world.client('client: him')
    await world.goTo(world.at(0, 0.05))
  }, 240_000)

  afterAll(async () => {
    await world.stop()
  })

  it('charges the night of both positions and states both', async () => {
    const { stack, chain } = world
    await order(her, true)
    await order(her, false)
    await world.goTo(world.at(1, 0.05))
    for (const client of [her, him]) {
      arm.next = true
      await order(client, true)
      const stretch = poison.at(-1)
      const block = (await filledAt(client.address)).at(-1)
      expect(
        stretch !== undefined &&
          block !== undefined &&
          block >= stretch.from &&
          block <= stretch.to,
        'the fill is in its stretch',
      ).toBe(true)
    }
    // Every service goes past the stretches, and the kernel counts both positions from its reading of the chain.
    await world.goTo(chain.scheduler.now() + 5 * 60_000)
    const standing = stack.kernel.standingPositions()
    expect(standing).toContain(key(her))
    expect(standing).toContain(key(him))

    // The afternoon of day 1: one service is killed and started.
    await world.goTo(world.at(1, 0.45))
    if (kill !== null) {
      stack.kill(kill)
      await stack.start(kill)
    }
    await world.goTo(world.at(2, 0.1))
    const night = stack.engine.financing.charges
      .filter((one) => one.day === 2 && one.symbolId === FX)
      .map((one) => one.account.toLowerCase())
    const report = stack.recon.reportOf(1)
    expect(night, 'the engine charges the night of her position, opened again').toContain(
      her.address.toLowerCase(),
    )
    expect(night, 'the engine charges the night of his first position').toContain(
      him.address.toLowerCase(),
    )
    expect(report?.symbols[FX - 1]?.clientNet, 'the statement holds both positions').toBe(2_000n)
    expect(report?.breaks, 'the statement finds no difference').toEqual([])
  }, 900_000)
})
