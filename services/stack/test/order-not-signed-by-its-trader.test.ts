import { localAccount } from '@desk/localchain'
import { hashOrder, hashSession, InvalidRequestError, type Order, type Session } from '@desk/sdk'
import { zeroHash, type Hex } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { startWorld, type World } from './world.ts'

/**
 * The open API takes an order from anybody, and the order names its trader. Who signed an
 * order can be recovered from the order and the signature alone. So an order that neither
 * its trader signed nor a session key the desk has seen registered is refused at no cost:
 * no request to a node, no call to the risk kernel, and no place in the line of the
 * trader's position, where the trader's own orders and a forced reduction wait their turn.
 */
const STOCK = 3
const SERVICES = ['engine', 'risk'] as const

describe('an order that its trader did not sign', () => {
  let world: World
  let alice: DeskClient
  let nonce = 1n

  const requests = (): number =>
    SERVICES.reduce(
      (sum, service) =>
        sum + [...(world.chain.rpcCounts.get(service)?.values() ?? [])].reduce((a, b) => a + b, 0),
      0,
    )

  const orderFor = (trader: `0x${string}`): Order => {
    const { engine, scheduler } = world.stack
    const indicated = engine.indicate(STOCK, true, 100n) ?? 0n
    return {
      trader,
      symbolId: BigInt(STOCK),
      isBuy: true,
      size: 100n,
      worstPrice: (indicated * 10_060n) / 10_000n,
      marginBps: 3_000n,
      reduceOnly: false,
      expiry: BigInt(Math.floor(scheduler.now() / 1_000) + 5),
      nonce: (nonce += 1n),
      originId: zeroHash,
    }
  }
  const signedBy = (key: PrivateKeyAccount, order: Order): Promise<Hex> =>
    key.sign({ hash: hashOrder(world.stack.domains.settlement, order) })

  beforeAll(async () => {
    world = await startWorld()
    alice = await world.client('alice')
    await world.goTo(world.at(1, 0.1))
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('is refused as malformed, and costs no request to the node', async () => {
    const order = orderFor(alice.address)
    const signature = await signedBy(localAccount('a stranger'), order)
    const before = requests()
    await expect(
      world.during(world.stack.engine.submitOrder(order, signature), 200),
    ).rejects.toThrow(InvalidRequestError)
    expect(requests() - before).toBe(0)
  })

  it('fifty of them at once cost nothing, and the trader own order is filled as if they were not there', async () => {
    const { engine } = world.stack
    const stranger = localAccount('a stranger')
    const refused: unknown[] = []
    const before = requests()
    for (let number = 0; number < 50; number += 1) {
      const order = orderFor(alice.address)
      const signature = await signedBy(stranger, order)
      void engine.submitOrder(order, signature).then(
        (result) => refused.push(result),
        (error: unknown) => refused.push(error),
      )
    }
    await world.during(Promise.resolve(), 50)
    // Each was answered at once, by the engine alone, and none took a place in the line of alice's position.
    expect(refused).toHaveLength(50)
    expect(refused.every((answer) => answer instanceof InvalidRequestError)).toBe(true)
    expect(requests() - before).toBe(0)
    const own = await world.during(
      alice.order({ symbolId: STOCK, isBuy: true, size: 100n, slippageBps: 60n }),
      3_000,
    )
    expect(own.status).toBe('filled')
  })

  it('takes the orders of a session key from the moment the desk has seen it registered, and until it is retired', async () => {
    const { engine, relayer, calls, domains, scheduler } = world.stack
    const key = localAccount("alice's session key")
    const submit = async () => {
      const order = orderFor(alice.address)
      return world.during(engine.submitOrder(order, await signedBy(key, order)), 3_000)
    }
    // Not registered at all.
    await expect(submit()).rejects.toThrow(
      'nor by a session key that was registered through the desk',
    )

    // Registered with the contract directly, behind the desk's back: the contract knows it and the desk does not.
    const session: Session = {
      trader: alice.address,
      key: key.address,
      validUntil: BigInt(Math.floor(scheduler.now() / 1_000) + 3_600),
      maxNotionalPerOrder: 250_000_000_000n,
    }
    const walletSig = await alice.account.sign({ hash: hashSession(domains.settlement, session) })
    const sent = await relayer.submit(calls.registerSession(session, walletSig))
    expect((await world.during(sent.wait(), 1_500)).status).toBe('success')
    await expect(submit()).rejects.toThrow(InvalidRequestError)

    // The engine reads the chain's events every ten minutes, and when the kernel tells it to. The contract
    // registers a key once, so this one could never be registered through the desk: the chain's own event
    // is what makes it known. The order is filled.
    await world.during(engine.lookForExits(), 1_500)
    expect((await submit()).status).toBe('filled')

    // Told of it, as the open API tells the engine when a registration went through it: the same.
    engine.noteSession(alice.address, key.address, session.validUntil)
    expect((await submit()).status).toBe('filled')

    // An order that would outlive the session is not signed for.
    engine.noteSession(alice.address, key.address, BigInt(Math.floor(scheduler.now() / 1_000) + 2))
    await expect(submit()).rejects.toThrow(InvalidRequestError)

    // Retired through the desk: refused again.
    engine.noteSession(alice.address, key.address, session.validUntil)
    engine.forgetSession(alice.address, key.address)
    await expect(submit()).rejects.toThrow(InvalidRequestError)
    // And for good, as in the contract: the event of its registration, heard once more, does not bring it back.
    await world.during(engine.lookForExits(), 1_500)
    engine.noteSession(alice.address, key.address, session.validUntil)
    await expect(submit()).rejects.toThrow(InvalidRequestError)
  })

  it('lets no more than four orders wait in the line of one position', async () => {
    const { engine } = world.stack
    await world.chain.scheduler.advanceTo(world.chain.scheduler.now() + 10_000)
    const sent: Promise<{ status: string; detail?: string }>[] = []
    for (let number = 0; number < 6; number += 1) {
      const order = orderFor(alice.address)
      const signature = await signedBy(alice.account, order)
      sent.push(engine.submitOrder(order, signature))
    }
    // One is being worked on, four wait, and the sixth is told so at once.
    const sixth = await sent[5]
    expect(sixth).toMatchObject({ status: 'rejected', reason: 'RATE_LIMIT' })
    expect(sixth?.detail).toContain('are waiting')
    const others = await world.during(Promise.all(sent.slice(0, 5)), 8_000)
    expect(others[0]?.status).toBe('filled')
  })

  it('costs two requests when its own trader signed it and holds no collateral', async () => {
    // Anybody can make a key and sign an order for it. Such an order is worked: the engine reads the
    // position and the risk kernel checks the order, one request each, before it is refused. What bounds
    // that is the open API's limit by caller, and docs/OPERATIONS.md says what it comes to in a day.
    await world.chain.scheduler.advanceTo(world.chain.scheduler.now() + 10_000)
    const stranger = localAccount('a stranger with a key of its own')
    const order = orderFor(stranger.address)
    const signature = await signedBy(stranger, order)
    const before = requests()
    const result = await world.during(world.stack.engine.submitOrder(order, signature), 300)
    expect(result).toMatchObject({ status: 'rejected', reason: 'MARGIN_INSUFFICIENT' })
    expect(requests() - before).toBe(2)
  })
})
