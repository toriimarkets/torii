import { localAccount } from '@desk/localchain'
import { USD_UNITS } from '@desk/params'
import {
  hashCloseRequest,
  hashOrder,
  hashPermit,
  hashSession,
  hashWithdraw,
  type Order,
} from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex, type Address } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, DeskClient, toJson, type DeskApi, type DeskApiOptions } from '../src/index.ts'
import { NO_DEPOSIT_SEEN, NOTHING_HELD_WHEN_READ } from '../src/api/desk-api.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, indexBps: 0, stockSessionBps: 0, stockNightBps: 0 }
const HERS = '203.0.113.5'
/** No read for any caller's share: only an account's own reads and those the desk marked itself are had. */
const NO_SHARED_READS: DeskApiOptions = { readsAMinute: 10, keptForChanged: 10, byCaller: 3 }

/**
 * The engine's record of depositors vouches for an account whose deposits came to the least margin, through restarts. A
 * payment out of the vault ends the vouching, not the knowing: the account stays one the desk knows, and the read the
 * desk makes of it when it hears the payment decides whether it is vouched for again. So a stock of accounts that put
 * 1,000 in and took it out again is not vouched for after a restart, while a client who holds a position, or who took out
 * a part and keeps more than the least margin, keeps her way to her account and out of it.
 */
describe('the record of depositors, once money goes out', () => {
  let world: World
  let api: DeskApi
  let nonce = 42_000n

  const now = (): number => world.chain.scheduler.now()
  const deadline = (): bigint => BigInt(Math.floor(now() / 1_000) + 600)
  const look = (account: Address, caller: string) => world.during(api.account(account, caller), 500)

  /** The engine started again, and with it the open API, which keeps nothing of before. */
  async function restart(options: DeskApiOptions = {}): Promise<void> {
    world.stack.kill('engine')
    await world.chain.scheduler.advanceBy(2_000)
    await world.stack.start('engine')
    await world.chain.scheduler.advanceBy(1_000)
    api = apiOf(world.stack, undefined, options)
  }

  /** Asks to withdraw, has it paid after the vault's delay, and has the engine hear the vault's events. */
  async function takeOut(client: DeskClient, amount: bigint): Promise<void> {
    expect((await world.during(client.requestWithdraw(amount), 1_500)).status).toBe('success')
    await world.chain.scheduler.advanceBy(61_000)
    expect((await world.during(client.executeWithdraw(), 1_500)).status).toBe('success')
    await world.during(
      world.stack.engine.lookForExits().catch(() => undefined),
      2_000,
    )
  }

  /** Six looks at addresses known by the faucet's note alone, two from each of three network addresses: the lane's six. */
  async function takeTheSix(): Promise<void> {
    const noted = Array.from(
      { length: 6 },
      (_unused, index) => localAccount(`noted ${String(nonce)} ${String(index)}`).address,
    )
    for (const one of noted) world.stack.engine.remembered.note(one)
    for (const [index, one] of noted.entries()) {
      expect((await look(one, `198.51.100.${String(61 + Math.floor(index / 2))}`)).loading).toBe(
        false,
      )
    }
    expect(api.rememberedReadsLastMinute).toBe(6)
  }

  /** An order of the currency pair through the open API, signed by the account's own key. */
  async function order(
    signer: PrivateKeyAccount,
    what: { readonly isBuy: boolean; readonly size: bigint; readonly reduceOnly: boolean },
  ): Promise<string> {
    const config = api.config()
    const quote = (await api.quotes({ symbolId: FX })).quotes[0]?.quote
    const order: Order = {
      trader: signer.address,
      symbolId: BigInt(FX),
      isBuy: what.isBuy,
      size: what.size,
      worstPrice: what.isBuy
        ? ((quote?.ask ?? 0n) * 10_060n) / 10_000n
        : ((quote?.bid ?? 0n) * 9_940n) / 10_000n,
      marginBps: what.reduceOnly ? 0n : 5_000n,
      reduceOnly: what.reduceOnly,
      expiry: BigInt(Math.floor((now() + config.orderValidityMs) / 1_000) + 1),
      nonce: (nonce += 1n),
      originId: keccak256(toHex('once money goes out')),
    }
    const signature = await signer.sign({ hash: hashOrder(config.domains.settlement, order) })
    try {
      const result = await world.during(
        api.order(JSON.parse(toJson({ order, signature })) as unknown, HERS),
        2_500,
      )
      return result.status === 'rejected'
        ? `rejected: ${result.reason}: ${result.detail}`
        : result.status
    } catch (error) {
      return `refused: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  /** A request to close a position of the currency pair through the open API, signed by the account's own key. */
  async function askToClose(signer: PrivateKeyAccount): Promise<string> {
    const request = {
      trader: signer.address,
      symbolId: BigInt(FX),
      close: true,
      nonce: (nonce += 1n),
      deadline: deadline(),
    }
    const signature = await signer.sign({
      hash: hashCloseRequest(world.stack.domains.settlement, request),
    })
    try {
      const sent = await world.during(
        api.requestClose(JSON.parse(toJson({ request, signature })) as unknown, HERS),
        2_000,
      )
      return sent.status
    } catch (error) {
      return `refused: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  /** A request to withdraw through the open API, signed by the account's own key. */
  async function askToWithdraw(signer: PrivateKeyAccount, amount: bigint): Promise<string> {
    const request = { trader: signer.address, amount, nonce: (nonce += 1n), deadline: deadline() }
    const signature = await signer.sign({ hash: hashWithdraw(world.stack.domains.vault, request) })
    try {
      const sent = await world.during(
        api.requestWithdraw(JSON.parse(toJson({ request, signature })) as unknown, HERS),
        2_000,
      )
      return sent.status
    } catch (error) {
      return `refused: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    api = apiOf(world.stack)
    await world.goTo(world.at(0, 0.2))
  }, 300_000)

  afterAll(async () => {
    await world.stop()
  })

  it('leaves a client who holds a position her way out after a restart, though she took her free collateral out and nobody read her since', async () => {
    // The read at the payment has no room: she is out of the record, and nothing has put her back.
    await restart(NO_SHARED_READS)
    const eve = await world.client('client: eve, a position and nothing free')
    const bought = await world.during(
      eve.order({ symbolId: FX, isBuy: true, size: 2_000n, slippageBps: 60n }),
      2_500,
    )
    expect(bought.status, bought.status === 'rejected' ? bought.detail : '').toBe('filled')
    await takeOut(eve, await world.during(eve.free(), 500))
    expect(world.stack.engine.depositors.isOut(eve.address)).toBe(true)

    await restart(NO_SHARED_READS)
    await takeTheSix()
    expect(await look(eve.address, HERS)).toMatchObject({
      loading: false,
      positions: [expect.objectContaining({ symbolId: FX })],
    })
    expect(await order(eve.account, { isBuy: false, size: 500n, reduceOnly: true })).toBe('filled')
    expect(await askToClose(eve.account)).toBe('success')

    // The same before the risk kernel's first word reaches the engine: her request to close goes to its trial.
    world.stack.kill('kernel')
    await restart(NO_SHARED_READS)
    await takeTheSix()
    expect(await askToClose(eve.account)).toBe('success')
    await world.stack.start('kernel')
    await world.chain.scheduler.advanceBy(5_000)
  }, 300_000)

  it('reads a client who took out a part at the payment, so that after a restart her look, her order and her withdrawal work', async () => {
    await restart()
    const fay = await world.client('client: fay, who takes out a part')
    const held = await world.during(fay.free(), 500)
    await takeOut(fay, 1_000n * USD_UNITS)
    expect(world.stack.engine.depositors.has(fay.address)).toBe(true)

    await restart()
    await takeTheSix()
    expect(await look(fay.address, HERS)).toMatchObject({
      loading: false,
      free: held - 1_000n * USD_UNITS,
    })
    expect(await order(fay.account, { isBuy: true, size: 1_000n, reduceOnly: false })).toBe(
      'filled',
    )
    expect(await askToWithdraw(fay.account, 100n * USD_UNITS)).toBe('success')
  }, 300_000)

  it('never tells a client whose read at the payment had no room that she holds nothing', async () => {
    await restart(NO_SHARED_READS)
    const gia = await world.client('client: gia, read at no payment')
    await takeOut(gia, 1_000n * USD_UNITS)
    expect(world.stack.engine.depositors.isOut(gia.address)).toBe(true)

    await restart(NO_SHARED_READS)
    // Known and not vouched for, and not read: loading, never an account that holds nothing.
    expect((await look(gia.address, HERS)).loading).toBe(true)
    const opened = await order(gia.account, { isBuy: true, size: 1_000n, reduceOnly: false })
    expect(opened).toMatch(/^rejected: RATE_LIMIT: /)
    expect(opened).not.toContain(NO_DEPOSIT_SEEN)
    expect(opened).not.toContain(NOTHING_HELD_WHEN_READ)
    expect(await askToWithdraw(gia.account, 100n * USD_UNITS)).not.toContain('holds nothing')
  }, 300_000)

  it('makes nobody known with a millionth in and out', async () => {
    await restart()
    const hal = new DeskClient(world.stack, localAccount('hal, a millionth in and out'))
    expect(
      (await world.during(world.operator.fundTeamAccount(hal.address, 1n), 1_500)).status,
    ).toBe('success')
    expect((await world.during(hal.deposit(1n), 1_500)).status).toBe('success')
    await takeOut(hal, 1n)
    const { depositors, remembered } = world.stack.engine
    expect([
      depositors.names(hal.address),
      depositors.isOut(hal.address),
      remembered.has(hal.address),
    ]).toEqual([false, false, false])
    expect(await look(hal.address, HERS)).toMatchObject({ loading: false, free: 0n })
  }, 300_000)

  it('vouches for no account by its trades once a read showed it holding nothing, and refuses its orders with nothing read', async () => {
    await restart()
    const jon = await world.client('client: jon, who traded once and took everything out')
    for (const isBuy of [true, false]) {
      const done = await world.during(
        jon.order({ symbolId: FX, isBuy, size: 1_000n, slippageBps: 60n, reduceOnly: !isBuy }),
        2_500,
      )
      expect(done.status, done.status === 'rejected' ? done.detail : '').toBe('filled')
    }
    await world.chain.scheduler.advanceBy(5_000)
    await takeOut(jon, await world.during(jon.free(), 500))
    expect(world.stack.engine.depositors.heldNothing(jon.address)).toBe(true)

    await restart()
    const reads = api.accountReadsLastMinute
    expect(await order(jon.account, { isBuy: true, size: 1_000n, reduceOnly: false })).toBe(
      `rejected: MARGIN_INSUFFICIENT: ${NOTHING_HELD_WHEN_READ}`,
    )
    expect(api.accountReadsLastMinute).toBe(reads)
    // A look at it is read in the lane of accounts known by a note, and none of the others'.
    const noted = api.rememberedReadsLastMinute
    expect((await look(jon.address, HERS)).loading).toBe(false)
    expect(api.rememberedReadsLastMinute).toBe(noted + 1)
    expect(api.accountReadsLastMinute).toBe(reads)
  }, 300_000)

  it('writes nothing down of an account it never knew, whatever reads it', async () => {
    await restart()
    const made = localAccount('made up to ask for a session key')
    const session = {
      trader: made.address,
      key: localAccount('its session key').address,
      validUntil: BigInt(Math.floor(now() / 1_000) + 3_600),
      maxNotionalPerOrder: 250_000n * USD_UNITS,
    }
    const signature = await made.sign({
      hash: hashSession(world.stack.domains.settlement, session),
    })
    const reads = api.accountReadsLastMinute
    await world
      .during(
        api.session(JSON.parse(toJson({ session, signature })) as unknown, '198.51.100.80'),
        2_000,
      )
      .catch(() => undefined)
    // The desk read it, as a stranger's work, and wrote nothing down of it.
    expect(api.accountReadsLastMinute).toBe(reads + 1)
    const { depositors } = world.stack.engine
    expect([depositors.names(made.address), depositors.readAsEmpty(made.address)]).toEqual([
      false,
      false,
    ])
  }, 300_000)

  it('lets a payment heard late change nothing that a read had seen', async () => {
    // What a look shows is read again a second after the chain's events said it changed, not five minutes.
    await restart({ maxAgeMs: 1_000 })
    const kay = await world.client('client: kay, read after her payment and before it was heard')
    expect(
      (await world.during(kay.requestWithdraw(await world.during(kay.free(), 500)), 1_500)).status,
    ).toBe('success')
    await world.chain.scheduler.advanceBy(61_000)
    // Without the kernel, nothing has the engine read the chain's events until the case asks it to.
    world.stack.kill('kernel')
    try {
      expect((await world.during(kay.executeWithdraw(), 1_500)).status).toBe('success')
      // A look reads her once the payment is in a block the desk's node has, before the engine has heard of it.
      await world.chain.scheduler.advanceBy(3_000)
      expect(await look(kay.address, HERS)).toMatchObject({ loading: false, free: 0n })
      const { depositors } = world.stack.engine
      expect(depositors.heldNothing(kay.address)).toBe(true)
      await world.during(
        world.stack.engine.lookForExits().catch(() => undefined),
        2_000,
      )
      expect([depositors.heldNothing(kay.address), depositors.isOut(kay.address)]).toEqual([
        true,
        false,
      ])
    } finally {
      await world.stack.start('kernel')
      await world.chain.scheduler.advanceBy(5_000)
    }
  }, 300_000)

  it("counts a caller's look at an account the record vouches for as the caller's, not as a stranger's work", async () => {
    const lee = await world.client('client: lee, collateral and no position')
    await restart()
    const strangers = api.nodeUse.strangers.used
    expect((await look(lee.address, HERS)).loading).toBe(false)
    expect(api.nodeUse.strangers.used).toBe(strangers)
  }, 300_000)

  it("ends the record's word that an account held nothing at the desk's own mark of a deposit it relays", async () => {
    await restart()
    const mia = await world.client('client: mia, who takes everything out and comes back')
    await takeOut(mia, await world.during(mia.free(), 500))
    expect(world.stack.engine.depositors.heldNothing(mia.address)).toBe(true)

    await restart()
    // She deposits through the open API and orders at once, with no look.
    const amount = await world.during(world.stack.reader.balanceOf(mia.address), 500)
    const until = deadline()
    const permit = {
      owner: mia.address,
      spender: world.chain.deployment.contracts.vault,
      value: amount,
      nonce: await world.during(world.stack.reader.permitNonce(mia.address), 500),
      deadline: until,
    }
    const signature = await mia.account.sign({
      hash: hashPermit(world.stack.domains.collateral, permit),
    })
    const deposited = await world.during(
      api.deposit(
        JSON.parse(toJson({ owner: mia.address, amount, deadline: until, signature })) as unknown,
        HERS,
      ),
      2_000,
    )
    expect(deposited.status).toBe('success')
    const opened = await order(mia.account, { isBuy: true, size: 1_000n, reduceOnly: false })
    expect(opened).not.toContain(NOTHING_HELD_WHEN_READ)
    expect(opened).toBe('filled')
  }, 300_000)

  it("takes no account that once held a position for one that holds one in the risk kernel's first seconds", async () => {
    const ivy = await world.client('client: ivy, who traded once and holds collateral')
    for (const isBuy of [true, false]) {
      const done = await world.during(
        ivy.order({ symbolId: FX, isBuy, size: 1_000n, slippageBps: 60n, reduceOnly: !isBuy }),
        2_500,
      )
      expect(done.status, done.status === 'rejected' ? done.detail : '').toBe('filled')
    }
    const kim = await world.client('client: kim, who holds a position')
    const bought = await world.during(
      kim.order({ symbolId: FX, isBuy: true, size: 1_000n, slippageBps: 60n }),
      2_500,
    )
    expect(bought.status, bought.status === 'rejected' ? bought.detail : '').toBe('filled')
    // Long enough for the kernel to have read Ivy's position again since she closed it.
    await world.chain.scheduler.advanceBy(60_000)

    // The kernel and the engine start again. Right away the kernel counts every position it ever knew as standing, until
    // it has read it: Ivy's among them, closed long before.
    world.stack.kill('kernel')
    world.stack.kill('engine')
    await world.chain.scheduler.advanceBy(2_000)
    await world.stack.start('kernel')
    await world.stack.start('engine')
    api = apiOf(world.stack, undefined, NO_SHARED_READS)
    expect((await world.during(api.account(ivy.address, HERS), 100)).loading).toBe(true)
    // Once the kernel has read what it knew, Kim's position stands and her look is her own; Ivy's is not.
    await world.chain.scheduler.advanceBy(10_000)
    expect((await look(kim.address, HERS)).loading).toBe(false)
    expect((await look(ivy.address, '203.0.113.6')).loading).toBe(true)
  }, 300_000)
})
