import { hashOrder, InvalidRequestError, type Order } from '@desk/sdk'
import { LPS } from '@desk/sim'
import { zeroHash, type Hex } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

/**
 * A signature can be written in more than one way. The contracts take one: a recovery byte
 * of 27 or 28, and an `s` in the lower half of the curve's order. The services must take
 * exactly that. If they took more, an order signed validly and rewritten would pass the
 * engine and the risk kernel, be hedged, be refused by the contract, and the desk would
 * pay for closing the hedge. Here such an order is refused before anything is hedged.
 */
const TOYOTA = 3
/** The order of the curve. */
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

const recoveryAsZeroOrOne = (signature: Hex): Hex => {
  const v = Number.parseInt(signature.slice(130), 16)
  return `${signature.slice(0, 130)}0${v - 27}` as Hex
}

const otherS = (signature: Hex): Hex => {
  const r = signature.slice(2, 66)
  const s = BigInt(`0x${signature.slice(66, 130)}`)
  const v = Number.parseInt(signature.slice(130), 16)
  return `0x${r}${(N - s).toString(16).padStart(64, '0')}${v === 27 ? '1c' : '1b'}`
}

describe('a signature the contracts do not take', () => {
  let world: World
  let alice: DeskClient

  beforeAll(async () => {
    world = await startWorld()
    alice = await world.client('alice')
    await world.chain.scheduler.advanceTo(world.stack.clock.epochMs + 90_400)
  })

  afterAll(async () => {
    await world.stop()
  })

  const providersCashPx = (): bigint =>
    LPS.reduce((sum, lp) => sum + world.stack.simulator.venue.accountOf(lp.id).cashPx, 0n)

  const signedOrder = async (nonce: bigint): Promise<{ order: Order; signature: Hex }> => {
    const { engine, domains, scheduler } = world.stack
    const indicated = engine.indicate(TOYOTA, true, 600n) ?? 0n
    const order: Order = {
      trader: alice.address,
      symbolId: BigInt(TOYOTA),
      isBuy: true,
      size: 600n,
      worstPrice: (indicated * 10_060n) / 10_000n,
      marginBps: 3_000n,
      reduceOnly: false,
      expiry: BigInt(Math.floor(scheduler.now() / 1_000) + 5),
      nonce,
      originId: zeroHash,
    }
    const signature = await alice.account.sign({ hash: hashOrder(domains.settlement, order) })
    return { order, signature }
  }

  for (const [form, rewrite] of [
    ['a recovery byte of 0 or 1', recoveryAsZeroOrOne],
    ['the other s of the same signature', otherS],
  ] as const) {
    it(`${form}: the order is refused before any hedge, and costs the desk nothing`, async () => {
      for (let round = 0; round < 3; round += 1) {
        const { order, signature } = await signedOrder(BigInt(100 * (round + 1)))
        const freeBefore = await alice.free()
        const cashBefore = providersCashPx()
        await expect(
          world.during(world.stack.engine.submitOrder(order, rewrite(signature)), 4_000),
        ).rejects.toThrow(InvalidRequestError)
        await world.chain.scheduler.advanceTo(world.chain.scheduler.now() + 35_000)
        // Nothing was traded at a provider, nothing reached the contracts, and nothing changed for the client.
        expect(providersCashPx()).toBe(cashBefore)
        expect(world.hedged(TOYOTA)).toBe(0n)
        expect((await alice.position(TOYOTA)).size).toBe(0n)
        expect(await alice.free()).toBe(freeBefore)
      }
      expect(
        world.lines.filter((line) => line.event === 'the contracts would refuse a fill'),
      ).toEqual([])
    })
  }

  it('the same order as its wallet signed it is filled', async () => {
    const { order, signature } = await signedOrder(1n)
    const result = await world.during(world.stack.engine.submitOrder(order, signature), 4_000)
    expect(result.status).toBe('filled')
    expect((await alice.position(TOYOTA)).size).toBe(600n)
  })
})
