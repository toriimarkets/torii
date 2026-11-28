// After a real loss that the kernel answers by lowering the capital itself, it reduces its clients for the capital it has left, also when one key names a figure a tenth lower still.

import { USD_JPY } from '@desk/params'
import { TxSender } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { deskStatus, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const INDEX = 2
const PAIR = 1
const STILL = {
  ...DEFAULT_VOLATILITY,
  fxBps: 0,
  indexBps: 0,
  stockSessionBps: 0,
  stockNightBps: 0,
}

/** A desk with three clients in the market, on the second day, and then a loss of 1,990,000 at a provider. */
function afterALoss(named: string, lowerStill: boolean): void {
  describe(named, () => {
    let world: World
    let clients: DeskClient[]
    /** What an extra account of the desk at a provider shows, in JPY x 1e4: the loss, while it lasts. */
    let debitPx = 0n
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

    it('reduces its clients for the capital it has left', async () => {
      const { chain, stack } = world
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
      // The next day, which the kernel has rolled itself: every count is from a close that it named.
      await world.goTo(world.at(1, 0) + 60_000)
      expect(await forBudget()).toEqual([])

      // The loss, and the kernel's own answer to it: it lowers the capital onchain.
      debitPx = -1_990_000n * USD_JPY.seedPx
      // The key acts in the second after the kernel's own lowering shows on the chain.
      let own = await stack.reader.capital()
      let waited = 0
      while (own >= 20_000_000_000n && waited < 60) {
        await chain.scheduler.advanceBy(1_000)
        waited += 1
        own = await stack.reader.capital()
      }
      expect(own).toBeLessThan(20_000_000_000n)
      expect(own).toBeGreaterThan(0n)
      const before = (await forBudget()).length

      let onchain = own
      if (lowerStill) {
        // The kernel is away for a moment, so that the key's own transaction does not meet the kernel's.
        stack.kill('kernel')
        const riskSigner = new TxSender({
          public: chain.public,
          account: chain.operators.riskSigner,
          chain: chain.chain,
          scheduler: chain.scheduler,
          logger: stack.logger,
        })
        onchain = (own * 9n) / 10n
        const tightened = await world.during(
          riskSigner.sendAndWait(stack.calls.tightenCapital(onchain)),
          2_500,
        )
        expect(tightened.status).toBe('success')
        expect(await stack.reader.capital()).toBe(onchain)
        await stack.start('kernel')
      }

      await world.goTo(chain.scheduler.now() + 300_000)
      const reductions = await forBudget()
      const { alarms } = await deskStatus(stack)
      const view = await stack.kernel.view()
      console.log(
        `${named} | the kernel lowered the capital to ${String(own)}, the chain shows ${String(onchain)}`,
        `| seconds until the kernel's lowering showed: ${String(waited)}`,
        `| reductions for the budget by then: ${String(before)}, and five minutes later: ${String(reductions.length)}`,
        `| index positions: ${(await indexSizes()).join(', ')}`,
        `| alarms about the capital: ${String(alarms.filter((alarm) => alarm.includes('capital')).length)}`,
        '| what the kernel says of the capital:',
        view.capitalLowered,
      )
      expect(
        reductions.length,
        'the desk reduced nobody, though by its own figure every side stood over its budget',
      ).toBeGreaterThan(0)
    })
  })
}

afterALoss('a loss that the kernel answered itself (the control)', false)
afterALoss("the same loss, and then the risk signer's key alone names a figure a tenth lower", true)
