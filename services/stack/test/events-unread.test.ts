import type { VirtualChain } from '@desk/localchain'
import { settlementAbi } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { createPublicClient, custom } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { deskStatus, type DeskClient } from '../src/index.ts'
import { startWorld, withoutEvents, type World } from './world.ts'

const INDEX = 2
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, indexBps: 0, stockSessionBps: 0, stockNightBps: 0 }

/** A chain whose node gives one service no events while `deaf.now` is set: as a public endpoint that does not answer. */
function deafTo(chain: VirtualChain, who: string, deaf: { now: boolean }): VirtualChain {
  return {
    ...chain,
    clientsFor: (name, gone) => {
      const own = chain.clientsFor(name, gone)
      if (name !== who) return own
      const inner = own.public
      const request = async ({ method, params }: { method: string; params?: unknown }) => {
        if (deaf.now && method === 'eth_getLogs') throw new Error('the node does not answer')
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
 * F-46 of the second review. The events come from one source, and nothing said when it stopped: the
 * kernel learns of a request to close and of an exit through the hatch from the events alone, and went on
 * opening positions while it heard none. When three of its looks in a row have read none, the kernel opens
 * nothing until one does, and the status says so.
 */
describe("the chain's events, unread", () => {
  let world: World
  let alice: DeskClient
  const deaf = { now: false }
  const buy = () =>
    world.during(alice.order({ symbolId: INDEX, isBuy: true, size: 1n, marginBps: 2_000n }), 2_500)
  const alarm = async () =>
    (await deskStatus(world.stack)).alarms.find((one) =>
      one.startsWith("The risk kernel has heard none of the chain's events"),
    )

  beforeAll(async () => {
    world = await startWorld({
      volatility: STILL,
      // The risk kernel's connection goes by the name `risk`.
      reached: (chain) => deafTo(chain, 'risk', deaf),
    })
    alice = await world.client('client: alice', 20_000n)
    await world.goTo(world.at(0, 0.1))
  }, 240_000)

  afterAll(async () => {
    await world.stop()
  })

  it('opens nothing once three looks have read none, says so, and opens again when the events come back', async () => {
    const first = await buy()
    expect(first.status, first.status === 'rejected' ? first.detail : '').toBe('filled')
    expect(await alarm()).toBeUndefined()

    deaf.now = true
    // One look that fails changes nothing: a node may miss one.
    await world.chain.scheduler.advanceBy(40_000)
    expect(await alarm()).toBeUndefined()
    // Three in a row, and the kernel opens nothing.
    await world.chain.scheduler.advanceBy(80_000)
    expect(await alarm()).toContain('nothing new opens until it reads them again')
    const refused = await buy()
    expect(refused).toMatchObject({ status: 'rejected', reason: 'CLOSE_ONLY' })
    if (refused.status === 'rejected') {
      expect(refused.detail).toContain("has not heard the chain's events for a while")
    }

    deaf.now = false
    await world.chain.scheduler.advanceBy(35_000)
    expect(await alarm()).toBeUndefined()
    const again = await buy()
    expect(again.status, again.status === 'rejected' ? again.detail : '').toBe('filled')
  })

  it("says so once every look of the kernel's watch has failed for five minutes, and no more once one reads through", async () => {
    const stuck = async () =>
      (await deskStatus(world.stack)).alarms.find((one) =>
        one.startsWith("Every look of the risk kernel at the chain's events has failed"),
      )
    expect(await stuck()).toBeUndefined()
    deaf.now = true
    // Four minutes of looks half a minute apart, every one of them failed: not yet.
    await world.chain.scheduler.advanceBy(240_000)
    expect(await stuck()).toBeUndefined()
    await world.chain.scheduler.advanceBy(120_000)
    expect(await stuck()).toMatch(
      /^Every look of the risk kernel at the chain's events has failed for [5-6] min, \d+ in a row: it stands at block \d+ and hears of nothing done on the chain since\. Look at the node of the events\.$/,
    )
    // A node that serves no logs at all: nothing was read by pieces for it, and nothing gone past.
    expect((await world.stack.kernel.view()).eventsPassed).toEqual([])
    deaf.now = false
    await world.chain.scheduler.advanceBy(35_000)
    expect(await stuck()).toBeUndefined()
  })
})

/**
 * F-46 of the third pass, from the reviewer's test of it. A node that answers every question for events
 * with an empty list, as a public endpoint that is behind or sheds load may, was believed: a look counted
 * as read when the node answered. A request to close went unheard for five minutes, no alarm stood, and an
 * order to open was filled. The kernel now reads its open positions again with its read of the limits,
 * about once a minute and in the same request. A position found changed is known as the chain has it, and
 * a change that no event has told of by the next look at the events is one the node did not hand out: the
 * kernel opens nothing for ten minutes from then, and the status says so.
 */
describe("the chain's events, answered with nothing", () => {
  let world: World
  let alice: DeskClient
  let bob: DeskClient
  const empty = { now: false }
  const alarm = async () =>
    (await deskStatus(world.stack)).alarms.find((one) =>
      one.startsWith('The risk kernel found a position changed on the chain'),
    )
  const buy = (client: DeskClient) =>
    world.during(client.order({ symbolId: INDEX, isBuy: true, size: 1n, marginBps: 2_000n }), 2_500)

  beforeAll(async () => {
    world = await startWorld({
      volatility: STILL,
      // The risk kernel's connection goes by the name `risk`.
      reached: (chain) => withoutEvents(chain, 'risk', empty),
    })
    alice = await world.client('client: alice', 20_000n)
    bob = await world.client('client: bob', 20_000n)
    await world.goTo(world.at(0, 0.1))
  }, 240_000)

  afterAll(async () => {
    await world.stop()
  })

  it('answers a request to close all the same, opens nothing and says why', async () => {
    const { chain } = world
    const first = await buy(alice)
    expect(first.status, first.status === 'rejected' ? first.detail : '').toBe('filled')

    // A minute, so that the kernel has read the position as it stands after its fill.
    await chain.scheduler.advanceBy(60_000)
    // From here the kernel's node answers every question for events with an empty list.
    empty.now = true
    // Alice asks the desk to close, with her own transaction.
    await chain.fundEth(alice.address, '1')
    const hash = await chain.wallet(alice.account).writeContract({
      address: chain.deployment.contracts.settlement,
      abi: settlementAbi,
      functionName: 'requestClose',
      args: [BigInt(INDEX)],
      account: alice.account,
      chain: null,
    })
    await world.during(chain.public.waitForTransactionReceipt({ hash }), 2_000)
    // The node answers, so the events do not count as unread.
    await chain.scheduler.advanceBy(150_000)
    expect((await deskStatus(world.stack)).alarms.join('\n')).not.toContain(
      "has heard none of the chain's events",
    )
    expect((await alice.position(INDEX)).size).toBe(0n)
    expect(await alarm()).toContain(
      'nothing new opens until ten minutes after the last such change',
    )
    const refused = await buy(bob)
    expect(refused).toMatchObject({ status: 'rejected', reason: 'CLOSE_ONLY' })
    if (refused.status === 'rejected') {
      expect(refused.detail).toContain("the chain's events did not tell it of")
    }

    // The node hands the events out again. Ten minutes after the last change that none told of, the kernel
    // opens again.
    empty.now = false
    await chain.scheduler.advanceBy(600_000)
    expect(await alarm()).toBeUndefined()
    const again = await buy(bob)
    expect(again.status, again.status === 'rejected' ? again.detail : '').toBe('filled')
  })
})
