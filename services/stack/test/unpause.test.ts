import { localAccount } from '@desk/localchain'
import { limitsAbi, TxSender, WouldRevertError } from '@desk/sdk'
import type { Volatility } from '@desk/sim'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { NotUnpausedError, type DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
/** A market in which no price moves by itself, so that what a test sees is what the test did. */
const STILL: Volatility = {
  stockSessionBps: 0,
  stockNightBps: 0,
  indexBps: 0,
  fxBps: 0,
  stockMarketShare: 0.5,
}

/**
 * Lifting a pause.
 *
 * A pause is one key's act, the guardian's or the risk signer's, and lifting it is the
 * timelock's. A pause that nobody at the desk sent means that the key is in other hands: lifted
 * alone, the pause would be back a block later. So the operator's command has the timelock give
 * the role a new key and end the pause in one operation, which happens whole or not at all.
 */
describe('lifting a pause, and replacing the key that paused in the same step', () => {
  let world: World
  let alice: DeskClient
  const next = localAccount('guardian: the second')

  const sender = (account: PrivateKeyAccount): TxSender =>
    new TxSender({
      public: world.chain.public,
      account,
      chain: world.chain.chain,
      scheduler: world.chain.scheduler,
      logger: world.stack.logger,
    })
  const limits = <T extends 'paused' | 'guardian' | 'riskSigner'>(functionName: T) =>
    world.chain.public.readContract({
      address: world.chain.deployment.contracts.limits,
      abi: limitsAbi,
      functionName,
    })
  const buy = () => world.during(alice.order({ symbolId: FX, isBuy: true, size: 1_000n }), 3_000)

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    alice = await world.client('trader: alice')
    await world.goTo(world.at(0, 0.1))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('does nothing while the desk is not paused', async () => {
    await expect(
      world.during(world.operator.unpause('guardian', next.address), 3_000),
    ).rejects.toThrow(NotUnpausedError)
    expect(await limits('paused')).toBe(false)
  })

  it('takes a new key for the role: the key that paused is not given the role again', async () => {
    const guardian = world.chain.operators.guardian
    const paused = await world.during(
      sender(guardian).sendAndWait(world.stack.calls.pause()),
      2_500,
    )
    expect(paused.status).toBe('success')
    expect(await limits('paused')).toBe(true)
    expect(await buy()).toMatchObject({ status: 'rejected', reason: 'FROZEN' })

    await expect(
      world.during(world.operator.unpause('guardian', guardian.address), 3_000),
    ).rejects.toThrow('the key that holds the role now')
    // Nor a key that holds another role: a key has one.
    await expect(
      world.during(
        world.operator.unpause('guardian', world.chain.operators.attestor.address),
        3_000,
      ),
    ).rejects.toThrow('holds another role already')
    expect(await limits('paused')).toBe(true)
  })

  it('lifts the pause and gives the guardian a new key in one operation of the timelock', async () => {
    const guardian = world.chain.operators.guardian
    const riskSigner = await limits('riskSigner')
    // The timelock makes everybody wait its delay, and the pause lasts until then.
    const lifting = world.operator.unpause('guardian', next.address)
    await world.chain.scheduler.advanceBy(60_000)
    expect(await limits('paused')).toBe(true)
    expect(await limits('guardian')).toBe(guardian.address)
    const done = await world.during(lifting, 90_000)
    expect(done.executed.status).toBe('success')
    expect(done.replaced).toBe(guardian.address)

    expect(await limits('paused')).toBe(false)
    expect(await limits('guardian')).toBe(next.address)
    // Nothing else changed hands.
    expect(await limits('riskSigner')).toBe(riskSigner)
    const order = await buy()
    expect(order.status, order.status === 'rejected' ? order.detail : '').toBe('filled')
  })

  it('leaves the old key with nothing: its next pause is refused, and the new key pauses', async () => {
    const old = sender(world.chain.operators.guardian)
    await expect(world.during(old.sendAndWait(world.stack.calls.pause()), 2_500)).rejects.toThrow(
      WouldRevertError,
    )
    expect(await limits('paused')).toBe(false)
    // The new key is funded as a key that sends must be, and does what a guardian does.
    await world.chain.fundEth(next.address)
    const paused = await world.during(sender(next).sendAndWait(world.stack.calls.pause()), 2_500)
    expect(paused.status).toBe('success')
    expect(await limits('paused')).toBe(true)
  })
})
