import {
  hashFill,
  hashLockRelease,
  hashOrder,
  hashOrderLock,
  hedgeRefOf,
  internalRecord,
  InvalidRequestError,
  PATH,
  type Fill,
  type Order,
  type OrderLock,
} from '@desk/sdk'
import { zeroHash, type Hex } from 'viem'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

/**
 * The risk kernel answers in two steps: before the hedge it holds room for a fill, and
 * after the hedge it signs. What a fill does to a position is decided at the second step,
 * from the position as it is then.
 *
 * Two orders that each sell the same long are both held as reductions. Once the first is
 * signed, the long is gone, and the second would open a short. The kernel must then judge
 * it as an opening, with every check of one: here the symbol is one it holds closed, so it
 * does not sign. This needs the desk signer's key and the engine's access, which is what an
 * engine that was taken over has.
 */
const FX = 1

describe('a second sale of a position that the first has taken away', () => {
  let world: World
  let alice: DeskClient
  let nonce = 1n

  beforeAll(async () => {
    world = await startWorld()
    alice = await world.client('alice')
    await world.chain.scheduler.advanceTo(world.stack.clock.epochMs + 90_400)
  })

  afterAll(async () => {
    await world.stop()
  })

  const nowSeconds = (): bigint => BigInt(Math.floor(world.stack.scheduler.now() / 1_000))

  /**
   * A price for the sales: a little under what the desk indicates, so that it is still no better
   * for the client than what the providers show when the fills are signed a moment later.
   */
  const salePrice = (): bigint => {
    const indicated = world.stack.engine.indicate(FX, false, 10_000n) ?? 0n
    return indicated - indicated / 2_000n
  }

  const sale = async (
    price: bigint,
    reduceOnly: boolean,
  ): Promise<{ order: Order; clientSig: Hex }> => {
    const order: Order = {
      trader: alice.address,
      symbolId: BigInt(FX),
      isBuy: false,
      size: 10_000n,
      worstPrice: price - price / 200n,
      marginBps: 400n,
      reduceOnly,
      expiry: nowSeconds() + 3n,
      nonce: (nonce += 1n),
      originId: zeroHash,
    }
    const clientSig = await alice.account.sign({
      hash: hashOrder(world.stack.domains.settlement, order),
    })
    return { order, clientSig }
  }

  /** A fill of the whole order on the desk's own book, signed by the desk signer's key. */
  const fillOf = async (order: Order, price: bigint, entry: string) => {
    const { domains, scheduler } = world.stack
    const issuedAt = nowSeconds()
    const hedge = [
      internalRecord(entry, BigInt(FX), false, order.size, price, BigInt(scheduler.now())),
    ]
    const fill: Fill = {
      orderHash: hashOrder(domains.settlement, order),
      price,
      size: order.size,
      fxRate: price,
      path: PATH.internalOffset,
      hedgeRef: hedgeRefOf(hedge),
      issuedAt,
      deadline: issuedAt + 30n,
    }
    const deskSig = await world.chain.operators.deskSigner.sign({
      hash: hashFill(domains.settlement, fill),
    })
    return { fill, deskSig, hedge }
  }

  /** A lock on the whole of a sale, at the price the desk would fill it at, signed by the desk signer's key. */
  const lockOn = async (order: Order, price: bigint) => {
    const { domains } = world.stack
    const issuedAt = nowSeconds()
    const lock: OrderLock = {
      orderHash: hashOrder(domains.settlement, order),
      size: order.size,
      price,
      // The currency pair's price is its rate.
      fxRate: price,
      issuedAt,
      deadline: issuedAt + 20n,
    }
    const lockHash = hashOrderLock(domains.settlement, lock)
    const deskSig = await world.chain.operators.deskSigner.sign({ hash: lockHash })
    return { lock, lockHash, deskSig }
  }

  /** The same fill as `fillOf` makes, for a lock: it settles no later than the lock does. */
  const fillUnder = async (lock: OrderLock, order: Order, price: bigint, entry: string) => {
    const made = await fillOf(order, price, entry)
    const fill: Fill = { ...made.fill, deadline: lock.deadline }
    const deskSig = await world.chain.operators.deskSigner.sign({
      hash: hashFill(world.stack.domains.settlement, fill),
    })
    return { fill, deskSig, hedge: made.hedge }
  }

  const openLong = async (): Promise<void> => {
    const opened = await world.during(alice.order({ symbolId: FX, isBuy: true, size: 10_000n }))
    expect(opened.status).toBe('filled')
    expect((await alice.position(FX)).size).toBe(10_000n)
  }

  it('is judged as the opening it has become, and refused in a symbol the kernel holds closed', async () => {
    const { stack, during } = world
    const { calls, relayer, kernel } = stack
    await openLong()
    // Reconciliation has found a difference in the symbol: the kernel signs nothing that opens in it.
    kernel.noteBreaks([FX])
    const price = salePrice()
    expect(price).toBeGreaterThan(0n)

    const a = await sale(price, false)
    const b = await sale(price, false)
    const heldA = await during(
      kernel.preTrade({ ...a, size: 10_000n, price, fxRate: price }),
      1_500,
    )
    const heldB = await during(
      kernel.preTrade({ ...b, size: 10_000n, price, fxRate: price }),
      1_500,
    )
    // Each of them reduces the long as it stands, so each is held as a reduction.
    expect(heldA).toMatchObject({ ok: true, opening: false })
    expect(heldB).toMatchObject({ ok: true, opening: false })
    if (!heldA.ok || !heldB.ok) throw new Error('unreachable')

    const fa = await fillOf(a.order, price, 'first')
    const fb = await fillOf(b.order, price, 'second')
    const signedA = await during(
      kernel.cosign({ reservationId: heldA.reservationId, ...a, ...fa }),
      1_500,
    )
    expect(signedA.ok).toBe(true)
    if (!signedA.ok) throw new Error('unreachable')
    // With the first on its way the long is gone. The second would open a short in a closed symbol.
    const signedB = await during(
      kernel.cosign({ reservationId: heldB.reservationId, ...b, ...fb }),
      1_500,
    )
    expect(signedB).toMatchObject({ ok: false, reason: 'CLOSE_ONLY' })

    const sent = await relayer.submit(
      calls.settle(a.order, a.clientSig, fa.fill, fa.deskSig, signedA.riskSig),
    )
    expect((await during(sent.wait(), 1_500)).status).toBe('success')
    // The long is closed, and no short stands in the symbol the kernel holds closed.
    expect((await alice.position(FX)).size).toBe(0n)
    kernel.noteBreaks([])
  })

  it('is refused as malformed when the order may only reduce', async () => {
    const { stack, during } = world
    const { kernel } = stack
    await world.chain.scheduler.advanceTo(world.chain.scheduler.now() + 40_000)
    await openLong()
    const price = salePrice()

    const a = await sale(price, true)
    const b = await sale(price, true)
    const heldA = await during(
      kernel.preTrade({ ...a, size: 10_000n, price, fxRate: price }),
      1_500,
    )
    const heldB = await during(
      kernel.preTrade({ ...b, size: 10_000n, price, fxRate: price }),
      1_500,
    )
    if (!heldA.ok || !heldB.ok) throw new Error('both are reductions of the long as it stands')
    const fa = await fillOf(a.order, price, 'third')
    const fb = await fillOf(b.order, price, 'fourth')
    const signedA = await during(
      kernel.cosign({ reservationId: heldA.reservationId, ...a, ...fa }),
      1_500,
    )
    expect(signedA.ok, signedA.ok ? '' : signedA.detail).toBe(true)
    await expect(
      during(kernel.cosign({ reservationId: heldB.reservationId, ...b, ...fb }), 1_500),
    ).rejects.toThrow(InvalidRequestError)
  })

  it('uses a reservation once: a second signature for the same reservation is refused', async () => {
    const { stack, during } = world
    const { kernel } = stack
    await world.chain.scheduler.advanceTo(world.chain.scheduler.now() + 40_000)
    const price = salePrice()
    // The long of the test before is still there: its sale was signed and never sent.
    expect((await alice.position(FX)).size).toBe(10_000n)
    const a = await sale(price, true)
    const held = await during(kernel.preTrade({ ...a, size: 10_000n, price, fxRate: price }), 1_500)
    if (!held.ok) throw new Error(`the sale reduces the long: ${held.detail}`)
    const first = await fillOf(a.order, price, 'fifth')
    const signed = await during(
      kernel.cosign({ reservationId: held.reservationId, ...a, ...first }),
      1_500,
    )
    expect(signed.ok).toBe(true)
    const again = await fillOf(a.order, price, 'sixth')
    await expect(
      during(kernel.cosign({ reservationId: held.reservationId, ...a, ...again }), 1_500),
    ).rejects.toThrow('there is no reservation for this fill')
  })

  /**
   * An order that is hedged first is locked before its hedge, and the kernel signs the lock. What the
   * lock does to the position is decided then, as for a fill: the contract decides by the position it
   * finds, and a lock that opens one sets margin and room aside by the contract's count alone.
   */
  describe('and the same for a lock', () => {
    it('is judged as the opening it has become when it is locked, and refused in a symbol the kernel holds closed', async () => {
      const { stack, during } = world
      const { kernel } = stack
      await world.chain.scheduler.advanceTo(world.chain.scheduler.now() + 40_000)
      expect((await alice.position(FX)).size).toBe(10_000n)
      kernel.noteBreaks([FX])
      const price = salePrice()

      const a = await sale(price, false)
      const b = await sale(price, false)
      const heldA = await during(
        kernel.preTrade({ ...a, size: 10_000n, price, fxRate: price }),
        300,
      )
      const heldB = await during(
        kernel.preTrade({ ...b, size: 10_000n, price, fxRate: price, locked: true }),
        300,
      )
      expect(heldA).toMatchObject({ ok: true, opening: false })
      expect(heldB).toMatchObject({ ok: true, opening: false })
      if (!heldA.ok || !heldB.ok) throw new Error('unreachable')

      const fa = await fillOf(a.order, price, 'seventh')
      const signedA = await during(
        kernel.cosign({ reservationId: heldA.reservationId, ...a, ...fa }),
        300,
      )
      expect(signedA.ok).toBe(true)
      // With the first on its way the long is gone. A lock on the second would be a lock that opens a short.
      const { lock, deskSig } = await lockOn(b.order, price)
      const locked = await during(
        kernel.cosignLock({ reservationId: heldB.reservationId, ...b, lock, deskSig }),
        300,
      )
      expect(locked).toMatchObject({ ok: false, reason: 'CLOSE_ONLY' })
      kernel.noteBreaks([])
    })

    it('is refused as malformed when the order may only reduce', async () => {
      const { stack, during } = world
      const { kernel } = stack
      await world.chain.scheduler.advanceTo(world.chain.scheduler.now() + 40_000)
      const price = salePrice()

      const a = await sale(price, true)
      const b = await sale(price, true)
      const heldA = await during(
        kernel.preTrade({ ...a, size: 10_000n, price, fxRate: price }),
        300,
      )
      const heldB = await during(
        kernel.preTrade({ ...b, size: 10_000n, price, fxRate: price, locked: true }),
        300,
      )
      if (!heldA.ok || !heldB.ok) throw new Error('both are reductions of the long as it stands')
      const fa = await fillOf(a.order, price, 'eighth')
      const signedA = await during(
        kernel.cosign({ reservationId: heldA.reservationId, ...a, ...fa }),
        300,
      )
      expect(signedA.ok, signedA.ok ? '' : signedA.detail).toBe(true)
      const { lock, deskSig } = await lockOn(b.order, price)
      await expect(
        during(kernel.cosignLock({ reservationId: heldB.reservationId, ...b, lock, deskSig }), 300),
      ).rejects.toThrow('a reduce-only order cannot open a position')
    })

    it('signs one fill a lock: a second fill under the same lock is refused, and the first settles', async () => {
      const { stack, during } = world
      const { calls, relayer, kernel } = stack
      await world.chain.scheduler.advanceTo(world.chain.scheduler.now() + 40_000)
      expect((await alice.position(FX)).size).toBe(10_000n)
      const price = salePrice()

      const c = await sale(price, true)
      const held = await during(
        kernel.preTrade({ ...c, size: 10_000n, price, fxRate: price, locked: true }),
        300,
      )
      if (!held.ok) throw new Error(`the sale reduces the long: ${held.detail}`)
      const { lock, deskSig } = await lockOn(c.order, price)
      const locked = await during(
        kernel.cosignLock({ reservationId: held.reservationId, ...c, lock, deskSig }),
        300,
      )
      if (!locked.ok) throw new Error(`the lock was not signed: ${locked.detail}`)
      const sentLock = await relayer.submit(
        calls.lock(c.order, c.clientSig, lock, deskSig, locked.riskSig),
      )
      expect((await during(sentLock.wait(), 1_500)).status).toBe('success')

      const first = await fillUnder(lock, c.order, price, 'ninth')
      const signed = await during(
        kernel.cosign({ reservationId: held.reservationId, ...c, ...first, lock }),
        300,
      )
      if (!signed.ok) throw new Error(`the fill was not signed: ${signed.detail}`)
      const again = await fillUnder(lock, c.order, price, 'tenth')
      const second = await during(
        kernel.cosign({ reservationId: held.reservationId, ...c, ...again, lock }),
        300,
      )
      expect(second).toMatchObject({
        ok: false,
        detail: 'The lock of this order does not stand any more.',
      })

      const sent = await relayer.submit(
        calls.settleLocked(c.order, lock, first.fill, first.deskSig, signed.riskSig),
      )
      expect((await during(sent.wait(), 1_500)).status).toBe('success')
      expect((await alice.position(FX)).size).toBe(0n)
    })

    it('signs no fill under a lock that the engine has called ended', async () => {
      const { stack, during } = world
      const { calls, relayer, kernel, domains } = stack
      await world.chain.scheduler.advanceTo(world.chain.scheduler.now() + 40_000)
      await openLong()
      const price = salePrice()

      const d = await sale(price, true)
      const held = await during(
        kernel.preTrade({ ...d, size: 10_000n, price, fxRate: price, locked: true }),
        300,
      )
      if (!held.ok) throw new Error(`the sale reduces the long: ${held.detail}`)
      const { lock, lockHash, deskSig } = await lockOn(d.order, price)
      const locked = await during(
        kernel.cosignLock({ reservationId: held.reservationId, ...d, lock, deskSig }),
        300,
      )
      if (!locked.ok) throw new Error(`the lock was not signed: ${locked.detail}`)
      const sentLock = await relayer.submit(
        calls.lock(d.order, d.clientSig, lock, deskSig, locked.riskSig),
      )
      expect((await during(sentLock.wait(), 1_500)).status).toBe('success')

      // The hedge did not trade, says the engine. The lock still stands onchain, and the kernel signs nothing under it.
      kernel.lockEnded(lockHash, 'no hedge')
      const late = await fillUnder(lock, d.order, price, 'eleventh')
      const signed = await during(
        kernel.cosign({ reservationId: held.reservationId, ...d, ...late, lock }),
        300,
      )
      expect(signed).toMatchObject({
        ok: false,
        detail: 'The lock of this order does not stand any more.',
      })
      // The desk gives the lock back with its signature.
      const release = await world.chain.operators.deskSigner.sign({
        hash: hashLockRelease(domains.settlement, lockHash),
      })
      const released = await relayer.submit(
        calls.releaseLockEarly(alice.address, BigInt(FX), release),
      )
      expect((await during(released.wait(), 1_500)).status).toBe('success')
      expect((await stack.reader.lockOf(alice.address, BigInt(FX))).lockHash).toBe(zeroHash)
      expect((await alice.position(FX)).size).toBe(10_000n)
    })
  })
})
