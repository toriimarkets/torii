// Blocks heavy with one kind of the vault's events, every ten seconds, at the pace of the chain's public endpoint: the
// desk opens what it is asked to and charges the night.
import type { VirtualChain } from '@desk/localchain'
import type { Scheduler } from '@desk/runtime'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import type { AbiEvent } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, indexBps: 0, stockSessionBps: 0, stockNightBps: 0 }
/** How long the node takes, as the chain's public endpoint was measured: an answer, and one refused for its size. */
const SERVED_MS = 200
const REFUSED_MS = 1_000
/** A heavy block every ten blocks: the local chain makes a block a second. */
const EVERY = 10n
/** The one kind of event the heavy blocks hold too many of. */
const HEAVY = 'WithdrawRequested'

interface Heavy {
  /** The first heavy block, and the virtual time at which it was the next block. */
  first: bigint | undefined
  firstAtMs: number
}

/** Whether `from` to `to` holds a heavy block; `to` undefined is up to the latest block, reckoned from the clock. */
function holdsHeavy(heavy: Heavy, from: bigint, to: bigint | undefined, nowMs: number): boolean {
  if (heavy.first === undefined) return false
  const upTo = to ?? heavy.first + BigInt(Math.floor((nowMs - heavy.firstAtMs) / 1_000)) + 1n
  const start = from > heavy.first ? from : heavy.first
  if (start > upTo) return false
  const past = (start - heavy.first) % EVERY
  return (past === 0n ? start : start + EVERY - past) <= upTo
}

/**
 * The answer a service is handed `ms` of virtual time after the node gave it. The scheduler tracks a request with one
 * function for both of its outcomes: that one is told at once, so that virtual time can move on, and whoever awaits the
 * answer has it later, as from a node that takes that long.
 */
function inTime<T>(answer: Promise<T>, clock: Scheduler, ms: number): Promise<T> {
  const later = answer.then(
    async (value) => {
      await clock.sleep(ms)
      return value
    },
    async (error: unknown) => {
      await clock.sleep(ms)
      throw error
    },
  )
  answer.catch(() => undefined)
  later.catch(() => undefined)
  const slow = {
    then: (onDone?: (value: T) => unknown, onFailed?: (error: unknown) => unknown) =>
      (onDone !== undefined && onDone === onFailed ? answer : later).then(onDone, onFailed),
    catch: (onFailed?: (error: unknown) => unknown) => later.catch(onFailed),
    finally: (onEnd?: () => void) => later.finally(onEnd),
  }
  return slow as unknown as Promise<T>
}

/**
 * Each service's node of the events, at the node's pace: it refuses whatever would hold the heavy kind of a heavy
 * block, a list of kinds that names it as well, and serves everything else.
 */
function slowNode(chain: VirtualChain, heavy: Heavy): VirtualChain {
  const vault = chain.deployment.contracts.vault.toLowerCase()
  return {
    ...chain,
    clientsFor: (name, gone) => {
      const own = chain.clientsFor(name, gone)
      if (name === 'clients' || name === 'test') return own
      const client = own.public
      const getLogs = (args: {
        address?: string | readonly string[]
        event?: AbiEvent
        events?: readonly AbiEvent[]
        fromBlock?: bigint
        toBlock?: bigint | 'latest'
      }): Promise<unknown> => {
        const clock = chain.scheduler
        if (heavy.first === undefined) return client.getLogs(args as never)
        const addresses = (
          typeof args.address === 'string' ? [args.address] : (args.address ?? [])
        ).map((one) => one.toLowerCase())
        const kinds = args.event ? [args.event] : args.events
        const ofTheKind =
          addresses.includes(vault) &&
          (kinds === undefined || kinds.some((kind) => kind.name === HEAVY))
        const to =
          args.toBlock === undefined || args.toBlock === 'latest' ? undefined : args.toBlock
        if (ofTheKind && holdsHeavy(heavy, args.fromBlock ?? 0n, to, clock.now())) {
          return inTime(
            Promise.reject(new Error('HTTP response body exceeded the size limit.')),
            clock,
            REFUSED_MS,
          )
        }
        return inTime(client.getLogs(args as never) as Promise<unknown>, clock, SERVED_MS)
      }
      const slow = new Proxy(client, {
        get: (target, property, receiver) =>
          property === 'getLogs' ? getLogs : (Reflect.get(target, property, receiver) as unknown),
      })
      return { ...own, public: slow }
    },
  }
}

describe("blocks heavy with one kind of the vault's events every ten seconds, at the pace of a node", () => {
  let world: World
  const heavy: Heavy = { first: undefined, firstAtMs: 0 }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL, reached: (chain) => slowNode(chain, heavy) })
    await world.goTo(world.at(0, 0.05))
  }, 240_000)
  afterAll(async () => {
    await world.stop()
  })

  const order = async (client: DeskClient, isBuy: boolean, size: bigint, reduceOnly = false) => {
    try {
      const out = await world.during(
        client.order({
          symbolId: FX,
          isBuy,
          size,
          slippageBps: 120n,
          ...(reduceOnly ? { reduceOnly } : {}),
        }),
        2_500,
      )
      return out.status === 'rejected' ? `refused: ${out.detail}` : out.status
    } catch (error) {
      return `refused: ${(error as Error).message}`
    }
  }

  it('keep the desk neither from opening nor from charging the night', async () => {
    const { chain } = world
    const clock = chain.scheduler
    const long = await world.client('leg: long', 20_000n)
    const short = await world.client('leg: short', 20_000n)
    const opener = await world.client('client: one who opens')
    expect(await order(long, true, 100_000n)).toBe('filled')
    expect(await order(short, false, 100_000n)).toBe('filled')

    // From the middle of day 1 a heavy block every ten seconds, past the turn into the morning of day 2.
    await world.goTo(world.at(1, 0.5))
    const charged = (await world.interest()).length
    heavy.first = (await chain.public.getBlockNumber()) + 1n
    heavy.firstAtMs = clock.now()

    // Every five minutes somebody opens 1,000 of the pair and closes it again: never in the pair's pause before the
    // turn, and never at the turn itself.
    const outcomes: string[] = []
    await world.goTo(clock.now() + 60_000)
    while (clock.now() < world.at(2, 0.3)) {
      await world.goTo(clock.now() + 5 * 60_000)
      const opened = await order(opener, true, 1_000n)
      outcomes.push(opened)
      if (opened === 'filled') expect(await order(opener, false, 1_000n, true)).toBe('filled')
    }

    // The watches went past heavy blocks all along, and still every opening was taken.
    expect(
      world.lines.filter((line) => line.event.endsWith('the watch went past it')).length,
    ).toBeGreaterThan(100)
    expect(outcomes.length).toBeGreaterThanOrEqual(4)
    expect(outcomes).toEqual(outcomes.map(() => 'filled'))
    // The night into day 2 was charged for both legs of the pair.
    const nights = (await world.interest())
      .slice(charged)
      .filter((one) => one.day === 2)
      .map((one) => one.account.toLowerCase())
    expect(nights).toEqual(
      expect.arrayContaining([long.address.toLowerCase(), short.address.toLowerCase()]),
    )
  }, 900_000)
})
