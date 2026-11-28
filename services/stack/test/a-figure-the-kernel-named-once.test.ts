// Review of the services' fix for F-34 (676b4e5), tree at b02192c. Found on Claude Fable 5.2.
// Copy to services/stack/test/ of a tree at that commit and run
//   node_modules/.bin/vitest run --silent=false test/a-figure-the-kernel-named-once.test.ts
// The last case FAILS while the defect is there.
//
// Since the fix the kernel reduces nobody for the budget while the capital the chain shows is clearly
// under its own figure, with one exception: the chain's figure is the one the kernel itself last lowered
// the capital to. That figure is written down and never forgotten. So after any loss that the kernel
// answered and the owner made good, the risk signer's key alone names the same figure again, the kernel
// takes it for its own word, says nothing, and reduces its clients for a capital it no longer has.

import { USD_JPY } from '@desk/params'
import { TxSender } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { deskStatus, type DeskClient } from '../src/index.ts'
import { Operator } from '../src/operator.ts'
import { startWorld, type World } from './world.ts'

describe('a capital the kernel named once', () => {
  const INDEX = 2
  const PAIR = 1
  const STILL = {
    ...DEFAULT_VOLATILITY,
    fxBps: 0,
    indexBps: 0,
    stockSessionBps: 0,
    stockNightBps: 0,
  }
  let world: World
  let clients: DeskClient[]
  /** What an extra account of the desk at a provider shows, in JPY x 1e4: the loss, while it lasts. */
  let debitPx = 0n
  /** The figure the kernel lowered the capital to. */
  let named = 0n
  const forBudget = async () => (await world.forced()).filter((one) => one.fee === 0n)
  const indexSizes = async () =>
    Promise.all(clients.map(async (client) => (await client.position(INDEX)).size))

  beforeAll(async () => {
    world = await startWorld({
      volatility: STILL,
      kernelHedges: (inner) => ({
        ...inner,
        accounts: async () => [...(await inner.accounts()), { cashPx: debitPx, positions: [] }],
      }),
    })
    clients = []
    for (let index = 0; index < 3; index += 1) {
      clients.push(await world.client(`client ${index + 1}`, 20_000n))
    }
  }, 240_000)

  afterAll(async () => {
    await world.stop()
  })

  it('lowers the capital itself after a loss, while no client holds a position', async () => {
    // A loss of 1,990,000 at a provider. Nobody is in the market, so nobody is reduced for it.
    debitPx = -1_990_000n * USD_JPY.seedPx
    await world.chain.scheduler.advanceBy(35_000)
    named = await world.stack.reader.capital()
    expect(named).toBeLessThan(20_000_000_000n)
    expect(named).toBeGreaterThan(0n)
  })

  it('is made good: the loss is gone and the owner raises the capital through the timelock', async () => {
    debitPx = 0n
    const raising = new Operator(world.stack).raiseCapital(2_000_000_000_000n)
    await world.chain.scheduler.advanceBy(200_000)
    const { executed } = await raising
    expect(executed.status).toBe('success')
    expect(await world.stack.reader.capital()).toBe(2_000_000_000_000n)
  })

  it('finds three clients with ordinary positions, well inside every budget', async () => {
    await world.goTo(world.at(0, 0.25))
    for (const client of clients) {
      const index = await world.during(
        client.order({ symbolId: INDEX, isBuy: true, size: 5n, marginBps: 2_000n }),
        2_500,
      )
      expect(index.status, index.status === 'rejected' ? index.detail : '').toBe('filled')
      const pair = await world.during(
        client.order({ symbolId: PAIR, isBuy: false, size: 20_000n, marginBps: 1_000n }),
        2_500,
      )
      expect(pair.status, pair.status === 'rejected' ? pair.detail : '').toBe('filled')
    }
    const used = await world.stack.reader.budgetUsed(BigInt(INDEX), 'long')
    const { budget } = await world.stack.reader.terms(BigInt(INDEX))
    expect(used).toBeLessThan(budget / 10n)
    expect(await forBudget()).toEqual([])
  })

  it("reduces nobody when the risk signer's key alone names that old figure again", async () => {
    const { chain, stack } = world
    // The next day, which the kernel has rolled itself: every count is from a close that it named.
    await world.goTo(world.at(1, 0) + 60_000)
    expect(await forBudget()).toEqual([])
    // The kernel is away for a moment, so that the key's own transaction does not meet the kernel's.
    stack.kill('kernel')
    const riskSigner = new TxSender({
      public: chain.public,
      account: chain.operators.riskSigner,
      chain: chain.chain,
      scheduler: chain.scheduler,
      logger: stack.logger,
    })
    const tightened = await world.during(
      riskSigner.sendAndWait(stack.calls.tightenCapital(named)),
      2_500,
    )
    expect(tightened.status).toBe('success')
    expect(await stack.reader.capital()).toBe(named)
    await stack.start('kernel')

    await world.goTo(world.chain.scheduler.now() + 300_000)
    const reductions = await forBudget()
    const { alarms } = await deskStatus(stack)
    console.log('the capital onchain:', named, '| reductions for the budget:', reductions.length)
    console.log('index positions of the three clients:', (await indexSizes()).join(', '))
    console.log(
      'alarms about the capital:',
      alarms.filter((alarm) => alarm.includes('capital')).length,
    )
    const view = await stack.kernel.view()
    console.log(
      'what the kernel says of the capital (null: it stands behind the figure):',
      view.capitalLowered,
    )
    expect(reductions, 'the desk reduced its clients for a capital one key named').toEqual([])
    expect(await indexSizes()).toEqual([5n, 5n, 5n])
  })
})
