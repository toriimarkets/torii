// Positions that a fill opens where the services hear no event of it.
//
// A notice of a block gone past has each service read again the positions that stand, or may: those it holds open,
// those it has not read, and those it marked. A position it read with nothing in it it does not read again, nor one it
// never heard of. Only a fill opens either, and the risk kernel signs every fill: it reads the position of each until
// the chain has the fill or its time is up, and the engine's charge of the night and reconciliation's statement ask it
// which positions stand. So the desk counts, charges and states a position whose only event no service heard.
//
// Her position in the pair is opened and closed on day 0, and over the turn of the day every service reads it with
// nothing in it: the engine for the night's charge, reconciliation for the statement, the kernel for its count. On day 1
//   A  a fill opens it again inside a stretch of blocks whose events no service of the desk is handed, and his first
//      position at the desk opens inside another;
//   B  shortly before the turn of the day the engine and reconciliation stop hearing any event, for longer than either
//      waits for the events at the turn, and both positions open while they hear none.
// In each case the kernel counts both positions, the engine charges their night, and the statement of day 1 holds
// them.
//
// From a finding of the independent review (F-69): one notice had every position the desk ever had read again.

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

/**
 * The same chain, but no service of the desk is handed the logs of a stretch that holds a block of `poison`, not even
 * of that block alone, and a service named in `deaf` is handed no logs at all. The clients and the test read as before.
 */
function reachedBy(
  chain: VirtualChain,
  poison: readonly Stretch[],
  deaf: ReadonlySet<string>,
): VirtualChain {
  return {
    ...chain,
    clientsFor: (name, gone) => {
      const own = chain.clientsFor(name, gone)
      if (name === 'clients' || name === 'test') return own
      const inner = own.public
      const request = async ({ method, params }: { method: string; params?: unknown }) => {
        if (method === 'eth_getLogs') {
          if (deaf.has(name)) throw new Error('the node does not answer')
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
  { case: 'A', what: 'inside a stretch of blocks whose events no service is handed' },
  {
    case: 'B',
    what: 'while the engine and reconciliation hear no event, over the turn of the day',
  },
])('$case: a closed position opened again and a first one, $what', ({ case: which }) => {
  let world: World
  let her: DeskClient
  let him: DeskClient
  const poison: Stretch[] = []
  const deaf = new Set<string>()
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
      reached: (chain) => reachedBy(chain, poison, deaf),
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

  it('counts them, charges their night and states them', async () => {
    const { stack, chain } = world
    // Day 0: her position is opened and closed. Over the turn of the day the engine reads it for the night's charge,
    // and reconciliation for the statement: each holds it as read with nothing in it, as the kernel does.
    await order(her, true)
    await order(her, false)
    await world.goTo(world.at(1, 0.05))
    const nightOf = (day: number): string[] =>
      stack.engine.financing.charges
        .filter((one) => one.day === day && one.symbolId === FX)
        .map((one) => one.account.toLowerCase())
    expect(nightOf(1)).not.toContain(her.address.toLowerCase())
    expect(stack.recon.reportOf(0)?.symbols[FX - 1]?.clientNet).toBe(0n)
    expect(stack.kernel.standingPositions()).not.toContain(key(her))

    if (which === 'A') {
      // Day 1: a fill opens her position again inside a stretch whose events no service is handed. His first position
      // opens inside another. Each fill is in its stretch.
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
          `the fill is in block ${String(block)}, the stretch ${String(stretch?.from)} to ${String(stretch?.to)}`,
        ).toBe(true)
      }
      // Every service goes past the stretches.
      await world.goTo(chain.scheduler.now() + 3 * 60_000)
    } else {
      // Shortly before the turn of day 1 the engine and reconciliation stop hearing the chain's events, and both
      // positions open while they hear none. They hear again once the night is charged and the statement is out.
      await world.goTo(world.at(1, 0.93))
      deaf.add('engine')
      deaf.add('recon')
      await order(her, true)
      await order(him, true)
    }
    // Long after the time of either fill is over, the kernel counts both from its reading of the chain.
    await world.goTo(chain.scheduler.now() + 2 * 60_000)
    const standing = stack.kernel.standingPositions()
    expect(standing, 'the kernel counts her position, opened again').toContain(key(her))
    expect(standing, 'the kernel counts his first position').toContain(key(him))

    // The night after day 1: the engine charges both. The statement of day 1 holds both.
    await world.goTo(world.at(2, 0.1))
    deaf.clear()
    expect(nightOf(2), 'the engine charges the night of her position, opened again').toContain(
      her.address.toLowerCase(),
    )
    expect(nightOf(2), 'the engine charges the night of his first position').toContain(
      him.address.toLowerCase(),
    )
    const report = stack.recon.reportOf(1)
    expect(report?.symbols[FX - 1]?.clientNet, 'the statement holds both positions').toBe(2_000n)
    expect(report?.breaks, 'the statement finds no difference').toEqual([])
  }, 900_000)
})
