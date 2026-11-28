import type { RelayApi } from '@desk/relayer'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

/**
 * The daily statement says what the clients held when a day ended. The contract holds it
 * against its own record of that moment, not against the count in the block in which the
 * statement lands: reconciliation builds a statement from a reading, and posts it seconds
 * later. If the two had to agree in that block, any fill in between would keep the statement
 * out, and a busy desk would do that to itself. Until a statement lands nothing opens in any
 * symbol, and after an hour without one the escape hatch opens for everybody.
 *
 * Here six clients hold a position in the currency pair and reduce it by the smallest step,
 * one order every third of a second, from just before the day's turn.
 *
 * The local chain makes a block a second and takes into it what was sent since the block before:
 * a fill that the relayer has handed to the node waits there, on its way, until the next second.
 * On a network the engine also hears of a block some time after it. The test has the engine hear
 * of each of its transactions 400 ms later than the chain could tell it, and changes nothing else.
 */
const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }
const STEP = 100n
/** How much later than its block the engine hears of a transaction, in milliseconds. */
const ON_ITS_WAY_MS = 400

describe('the daily statement while clients reduce', () => {
  let world: World
  let bots: DeskClient[]
  const seen = { filled: 0, rejected: 0, thrown: 0 }
  let onItsWay = false

  /** One reduction by the smallest step every third of a second, the clients taking turns. */
  const reduceUntil = async (until: number, from = world.chain.scheduler.now()): Promise<void> => {
    let turn = 0
    for (let at = from; at < until; at += 334) {
      await world.goTo(at)
      const bot = bots[turn % bots.length]
      turn += 1
      if (!bot) continue
      void bot
        .order({ symbolId: FX, isBuy: false, size: STEP, reduceOnly: true, slippageBps: 60n })
        .then(
          (result) => {
            seen[result.status === 'filled' ? 'filled' : 'rejected'] += 1
          },
          () => {
            seen.thrown += 1
          },
        )
    }
    await world.goTo(until)
  }

  const refusals = (): number =>
    world.lines.filter((line) => line.event === 'the statement was not accepted').length

  beforeAll(async () => {
    world = await startWorld({
      volatility: STILL,
      engineRelay: (inner: RelayApi): RelayApi => ({
        ...inner,
        alive: () => inner.alive(),
        submit: async (call) => {
          // The node has the transaction when the relayer answers, as on a network.
          const sent = await inner.submit(call)
          if (!onItsWay) return sent
          return {
            ...sent,
            wait: async () => {
              const outcome = await sent.wait()
              await world.chain.scheduler.sleep(ON_ITS_WAY_MS)
              return outcome
            },
          }
        },
      }),
    })
    bots = []
    for (const number of [1, 2, 3, 4, 5, 6]) bots.push(await world.client(`bot ${number}`, 20_000n))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('day 0: six clients buy the currency pair', async () => {
    await world.goTo(world.at(0, 0.5))
    for (const bot of bots) {
      const result = await world.during(
        bot.order({ symbolId: FX, isBuy: true, size: 140_000n, slippageBps: 60n }),
        2_500,
      )
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
  })

  it('day 1: the statement of day 0 lands at once, though a reduction settles every third of a second', async () => {
    onItsWay = true
    await reduceUntil(world.at(1, 0) + 60_000, world.at(0, 0.995))
    expect(await world.stack.reader.upToDate()).toBe(true)
    // Not one statement was refused, and the reductions went on all the while.
    expect(refusals()).toBe(0)
    expect(seen.filled).toBeGreaterThan(100)
    expect(seen.thrown).toBe(0)
    // What the statement says of the pair is what the clients held when day 0 ended, not what they hold now.
    const { reader } = world.stack
    const atDayEnd = await reader.clientNetAtEndOf(BigInt(FX), 0n)
    expect(atDayEnd).toBeGreaterThan(await reader.clientNet(BigInt(FX)))
    const stated = world.stack.recon
      .latest()
      .report?.symbols.find((one) => one.symbolId === BigInt(FX))
    expect(stated?.clientNet).toBe(atDayEnd)
    // And the hedges it states are those of the same moment: the book is covered in full.
    expect(stated?.deskInventory).toBe((stated?.hedgeNet ?? 0n) - atDayEnd)
  })

  /**
   * From a finding of the independent review. Reconciliation counted a difference that it found at two
   * looks, five seconds apart. With a reduction on its way at every moment, each look found the books
   * a step ahead of the chain: two different fills, one difference found twice. The pair was closed
   * in the kernel for everybody until a look happened to find nothing on its way.
   */
  it('a look at the counts finds no difference in fills that are on their way, and closes nothing', async () => {
    const said = (event: string) => world.lines.filter((line) => line.event === event)
    const found = said('reconciliation found a difference').length
    const filled = seen.filled
    // The look takes its second reading five seconds after the first. Reductions settle all the while.
    const looking = world.stack.recon.recheck()
    await reduceUntil(world.chain.scheduler.now() + 12_000)
    expect(await looking).toEqual([])
    expect(seen.filled).toBeGreaterThan(filled + 20)
    expect(said('reconciliation found a difference')).toHaveLength(found)
    expect(world.stack.recon.latest().breaks).toEqual([])
    const fx = world.stack.kernel.glance().health.symbols.find((one) => one.symbolId === FX)
    expect(fx?.closedFor ?? null).toBeNull()
  })
})
