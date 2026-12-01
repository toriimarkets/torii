import { localAccount } from '@desk/localchain'
import { DEMO, USD_UNITS } from '@desk/params'
import { hashOrder, type Order } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { keccak256, toHex, type Address } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiOf, toJson, type DeskApi } from '../src/index.ts'
import { NO_DEPOSIT_SEEN } from '../src/api/desk-api.ts'
import { startWorld, type World } from './world.ts'

const FX = 1
/** A market that stands still. */
const STILL = { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 }
/** What the faucet pays an address, once. */
const GRANT = DEMO.faucetUsdPerAddress * USD_UNITS
/**
 * Of a minute's thirty reads, twenty-five are kept for what the desk marks itself, and one caller may cause three. Looks
 * at accounts known by the faucet's note alone have three reads of their own, and one caller two of those.
 */
const SHARES = {
  readsAMinute: 30,
  keptForChanged: 25,
  byCaller: 3,
  rememberedAMinute: 3,
  rememberedByCaller: 2,
} as const

/**
 * The open API is served in the engine's process, and an engine that starts again has kept nothing it read. Before, an
 * account the faucet had paid, and that had neither deposited nor traded, was then answered as new: no grant had, and
 * nothing in its wallet. The page offered the faucet again, and the faucet refused it. Now the engine keeps a note of
 * such accounts through a restart. Anybody can have one made with a request to the faucet, so a look at an account known
 * by it alone is read out of an allowance of its own, and out of no other: where none is to be had, the look says that
 * the account is loading. The note is for a look alone. An account the desk never read nor paid is new, and a look at it
 * reads nothing, as `accounts-the-desk-knows.test.ts` holds.
 */
describe('the accounts the desk knew before a restart', () => {
  let world: World
  let api: DeskApi
  let n = 0

  /** The engine killed and started again, and with it the open API, which keeps nothing of before. */
  async function restart(): Promise<DeskApi> {
    world.stack.kill('engine')
    await world.chain.scheduler.advanceBy(2_000)
    await world.stack.start('engine')
    await world.chain.scheduler.advanceBy(1_000)
    return apiOf(world.stack, undefined, SHARES)
  }

  const look = (account: Address, caller: string) => world.during(api.account(account, caller), 500)

  async function orderOf(account: PrivateKeyAccount): Promise<unknown> {
    const config = api.config()
    const order: Order = {
      trader: account.address,
      symbolId: BigInt(FX),
      isBuy: true,
      size: 1_000n,
      worstPrice: 2_000_000n,
      marginBps: 400n,
      reduceOnly: false,
      expiry: BigInt(
        Math.floor((world.chain.scheduler.now() + config.orderValidityMs) / 1_000) + 1,
      ),
      nonce: BigInt((n += 1)),
      originId: keccak256(toHex('a front end of the test')),
    }
    const signature = await account.sign({ hash: hashOrder(config.domains.settlement, order) })
    return JSON.parse(toJson({ order, signature })) as unknown
  }

  beforeAll(async () => {
    world = await startWorld({ volatility: STILL })
    api = apiOf(world.stack, undefined, SHARES)
    await world.goTo(world.at(0, 0.1))
    await api.symbols()
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('are shown as they are after it, one the faucet paid that never deposited among them, and an account never paid is new and read for nothing', async () => {
    const paid = localAccount('paid by the faucet, and never deposited').address
    await world.during(api.faucet({ address: paid }, '198.51.100.1'), 3_000)
    const before = await look(paid, '192.0.2.1')
    expect(before).toMatchObject({ loading: false, faucetClaimed: true, wallet: GRANT, free: 0n })
    expect(world.stack.engine.depositors.has(paid)).toBe(false)

    api = await restart()
    expect(await look(paid, '192.0.2.1')).toMatchObject({
      loading: false,
      faucetClaimed: true,
      wallet: GRANT,
      free: 0n,
    })

    const reads = api.accountReadsLastMinute
    const remembered = api.rememberedReadsLastMinute
    for (let one = 0; one < 10; one += 1) {
      const stranger = localAccount(`never read nor paid ${one}`).address
      expect(await look(stranger, '192.0.2.2')).toMatchObject({
        loading: false,
        faucetClaimed: false,
        wallet: 0n,
        free: 0n,
      })
    }
    expect(api.accountReadsLastMinute).toBe(reads)
    expect(api.rememberedReadsLastMinute).toBe(remembered)
  })

  it('are read for a look out of an allowance of their own after it, and out of no other: past it, the look says loading', async () => {
    const known = (index: number): PrivateKeyAccount =>
      localAccount(`known before the restart ${index}`)
    for (let index = 0; index < 5; index += 1) {
      world.stack.engine.remembered.note(known(index).address)
    }
    api = await restart()

    // One caller reads two of them: its part of the allowance.
    for (const index of [0, 1]) {
      expect((await look(known(index).address, '192.0.2.10')).loading).toBe(false)
    }
    // Its third look reads nothing, and says that the account is loading, with no figure to go by: not that it is new.
    expect(await look(known(2).address, '192.0.2.10')).toMatchObject({
      loading: true,
      free: 0n,
      wallet: 0n,
      faucetClaimed: false,
      positions: [],
    })
    // Another caller reads that one, and the allowance of all callers together is used up: a third caller's look at the
    // fourth says loading, although that caller has asked for nothing yet.
    expect((await look(known(2).address, '192.0.2.11')).loading).toBe(false)
    expect((await look(known(3).address, '192.0.2.12')).loading).toBe(true)
    // None of it came out of the minute's other reads: the forty that clients' accounts need, and the part kept for
    // what the desk marks itself, are whole.
    expect(api.rememberedReadsLastMinute).toBe(3)
    expect(api.accountReadsLastMinute).toBe(0)

    // The note is for a look alone: an order of an account known by nothing else is refused, with nothing read.
    const refused = await world.during(api.order(await orderOf(known(4)), '192.0.2.13'), 500)
    expect(refused).toMatchObject({
      status: 'rejected',
      reason: 'MARGIN_INSUFFICIENT',
      detail: NO_DEPOSIT_SEEN,
    })
    expect(api.accountReadsLastMinute).toBe(0)
    expect(api.rememberedReadsLastMinute).toBe(3)

    // A newcomer the faucet pays now is read, for the caller whose part of the allowance is used up: out of the part kept
    // for what the desk marks itself.
    const newcomer = localAccount('a newcomer after the restart').address
    await world.during(api.faucet({ address: newcomer }, '198.51.100.2'), 3_000)
    expect(await look(newcomer, '192.0.2.10')).toMatchObject({
      loading: false,
      faucetClaimed: true,
      wallet: GRANT,
    })
    expect(api.accountReadsLastMinute).toBe(1)

    // A minute later the allowance is whole again, and the fourth, which nobody could read before, is read.
    await world.chain.scheduler.advanceBy(60_000)
    expect((await look(known(3).address, '192.0.2.10')).loading).toBe(false)
  })
})
