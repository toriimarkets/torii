import {
  JAPAN_225,
  overnightInterestUsd,
  STARTING_VALUES,
  USD_JPY,
  type OvernightRates,
  type Px,
} from '@desk/params'
import { hashInterest } from '@desk/sdk'
import { BORROW, DEFAULT_VOLATILITY, FINANCING } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { startWorld, type Interest, type World } from './world.ts'

const TOYOTA = 3
const SONY = 4
const SOFTBANK = 8
const RATES: OvernightRates = { ...STARTING_VALUES.overnight, borrowBps: 0n }

describe('the rates of overnight interest', () => {
  it("keep the desk's markup above what any provider adds, so that carrying a hedged position never costs the desk", () => {
    // The simulated providers all add the same to the benchmark, and the desk and they share that benchmark.
    expect(STARTING_VALUES.overnight.markupBps).toBeGreaterThan(FINANCING.lpMarkupBps)
    expect(FINANCING.benchmarkBps).toBe(STARTING_VALUES.overnight.benchmarkBps)
    // 1.50% from the client less 0.50% to the provider: the desk keeps 1.00% a year, long or short.
    expect(STARTING_VALUES.overnight).toEqual({ benchmarkBps: 75n, markupBps: 150n })
    expect(STARTING_VALUES.overnight.markupBps - FINANCING.lpMarkupBps).toBe(100n)
  })

  it('leave the desk the same on a long and on a short, whatever the borrow costs', () => {
    const notional = 1_000_000n
    for (const { feeBps } of Object.values(BORROW)) {
      const desk = { ...STARTING_VALUES.overnight, borrowBps: feeBps }
      const provider = {
        benchmarkBps: FINANCING.benchmarkBps,
        markupBps: FINANCING.lpMarkupBps,
        borrowBps: feeBps,
      }
      // A client's long: the client pays the desk, and the desk pays the provider for its own long.
      const onLong =
        overnightInterestUsd('long', notional, USD_JPY.seedPx, USD_JPY.seedPx, desk) -
        overnightInterestUsd('long', notional, USD_JPY.seedPx, USD_JPY.seedPx, provider)
      // A client's short: the desk is short at the provider, and what the provider pays it is its income.
      const onShort =
        overnightInterestUsd('short', notional, USD_JPY.seedPx, USD_JPY.seedPx, desk) -
        overnightInterestUsd('short', notional, USD_JPY.seedPx, USD_JPY.seedPx, provider)
      // One per cent a year on a million dollars is 27.40 a day, to a cent of rounding.
      for (const kept of [onLong, onShort]) {
        expect(kept).toBeGreaterThan(27_390_000n)
        expect(kept).toBeLessThan(27_410_000n)
      }
    }
  })
})

/**
 * Overnight interest: charged once for each night a position is carried, in collateral, on
 * its notional at the close. The engine computes it, the desk and the risk kernel both
 * sign it, and the relayer submits it. There is no overnight risk fee.
 *
 * No stock moves here, so that nothing is reduced and nothing but interest moves a balance.
 */
describe('overnight interest', () => {
  let world: World
  let alice: DeskClient
  let bob: DeskClient
  let carol: DeskClient
  let dave: DeskClient
  let erin: DeskClient
  let frank: DeskClient
  let gina: DeskClient
  let close: Px
  let deskCapitalBefore: bigint
  const freeBefore = new Map<string, bigint>()
  const marginBefore = new Map<string, bigint>()
  const of = (charges: readonly Interest[], client: DeskClient, day: number): Interest[] =>
    charges.filter((one) => one.account === client.address && one.day === day)
  /** Within a hundredth of the figure: the currency pair moves a little between the close and the charge. */
  const about = (amount: bigint, figure: bigint): boolean =>
    amount * 100n >= figure * 99n && amount * 100n <= figure * 101n

  beforeAll(async () => {
    world = await startWorld({
      volatility: { ...DEFAULT_VOLATILITY, stockSessionBps: 0, stockNightBps: 0 },
    })
    alice = await world.client('trader: alice')
    bob = await world.client('trader: bob')
    carol = await world.client('trader: carol')
    dave = await world.client('trader: dave')
    erin = await world.client('trader: erin')
    frank = await world.client('trader: frank')
    gina = await world.client('trader: gina')
    close = world.stack.simulator.market.dayOf(TOYOTA, 0).closePx
  }, 60_000)

  afterAll(async () => {
    await world.stop()
  })

  it('charges nothing on the day a position is opened, and nothing for one closed the same day', async () => {
    await world.goTo(world.at(0, 0.05))
    const orders = [
      [alice, TOYOTA, true, 300n],
      [gina, TOYOTA, false, 100n],
      [bob, SOFTBANK, false, 200n],
      [carol, JAPAN_225.id, true, 2n],
      [dave, USD_JPY.id, false, 10_000n],
      [erin, SONY, true, 100n],
    ] as const
    for (const [client, symbolId, isBuy, size] of orders) {
      const result = await world.during(client.order({ symbolId, isBuy, size }), 2_500)
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    const closed = await world.during(
      erin.order({ symbolId: SONY, isBuy: false, size: 100n, reduceOnly: true }),
      2_500,
    )
    expect(closed.status).toBe('filled')

    await world.goTo(world.at(0, 0.98))
    expect(await world.interest()).toEqual([])
    expect(world.stack.engine.financing.charges).toEqual([])
    for (const client of [alice, bob, carol, dave, gina]) {
      freeBefore.set(client.address, await client.free())
    }
    marginBefore.set(alice.address, (await alice.position(TOYOTA)).margin)
    deskCapitalBefore = await world.stack.reader.deskCapital()
  })

  it('charges each position carried into the next day once, as soon as the bands of that day are set', async () => {
    // Frank opens on the new day, before the night is charged for. He carried nothing.
    await world.goTo(world.at(1, 0) + 9_000)
    const opened = await world.during(
      frank.order({ symbolId: SONY, isBuy: true, size: 100n }),
      2_500,
    )
    expect(opened.status, opened.status === 'rejected' ? opened.detail : '').toBe('filled')

    await world.goTo(world.at(1, 0) + 40_000)
    const charges = await world.interest()
    expect(charges).toHaveLength(5)
    expect(charges.every((one) => one.day === 1 && one.fromMargin === 0n)).toBe(true)
    for (const client of [alice, bob, carol, dave, gina]) {
      expect(of(charges, client, 1)).toHaveLength(1)
    }
    expect(of(charges, erin, 1)).toEqual([])
    expect(of(charges, frank, 1)).toEqual([])
    // What the engine recorded is what the contract settled.
    expect(world.stack.engine.financing.charges.map((one) => one.amount)).toEqual(
      charges.map((one) => one.amount),
    )
  })

  it('charges a long the benchmark rate plus the markup on its notional at the close', async () => {
    const charges = await world.interest()
    const fx = world.stack.engine.markOf(USD_JPY.id).px ?? 0n
    const [toyota] = of(charges, alice, 1)
    expect(about(toyota?.amount ?? 0n, overnightInterestUsd('long', 300n, close, fx, RATES))).toBe(
      true,
    )
    // 2.25% a year of some 6,400 dollars: about forty cents a night.
    expect(toyota?.amount).toBeGreaterThan(350_000n)
    expect(toyota?.amount).toBeLessThan(450_000n)

    const index = world.stack.engine.markOf(JAPAN_225.id).px ?? 0n
    const [carried] = of(charges, carol, 1)
    expect(about(carried?.amount ?? 0n, overnightInterestUsd('long', 2n, index, fx, RATES))).toBe(
      true,
    )
  })

  it('charges a short what borrowing the stock costs the desk, on top of the markup less the rate', async () => {
    const charges = await world.interest()
    const fx = world.stack.engine.markOf(USD_JPY.id).px ?? 0n
    // Bob is the only one short in his stock. The desk sold 200 shares to cover him, with the provider
    // that fills at the exchange, and that provider's borrow fee is passed on.
    const borrowBps = BORROW['LP-S1']?.feeBps ?? 0n
    expect(borrowBps).toBe(40n)
    expect(world.stack.simulator.venue.positionOf('LP-S1', SOFTBANK)).toBe(-200n)
    const softbank = world.stack.simulator.market.dayOf(SOFTBANK, 0).closePx
    const [borrowed] = of(charges, bob, 1)
    const figure = overnightInterestUsd('short', 200n, softbank, fx, { ...RATES, borrowBps })
    expect(about(borrowed?.amount ?? 0n, figure)).toBe(true)
    // More than the same short would pay with nothing borrowed.
    expect(borrowed?.amount).toBeGreaterThan(
      overnightInterestUsd('short', 200n, softbank, fx, RATES),
    )

    // Gina's short is covered by Alice's long: the desk is long the difference and has borrowed nothing.
    expect(world.hedged(TOYOTA)).toBe(200n)
    const [covered] = of(charges, gina, 1)
    expect(
      about(covered?.amount ?? 0n, overnightInterestUsd('short', 100n, close, fx, RATES)),
    ).toBe(true)

    // The currency pair is not borrowed from anybody: a short pays the markup less the rate.
    const [pair] = of(charges, dave, 1)
    expect(about(pair?.amount ?? 0n, overnightInterestUsd('short', 10_000n, fx, fx, RATES))).toBe(
      true,
    )
  })

  it('takes it from free collateral and leaves the margin alone, and the desk has it', async () => {
    const charges = await world.interest()
    for (const client of [alice, bob, carol, dave, gina]) {
      const [charge] = of(charges, client, 1)
      expect(await client.free()).toBe(
        (freeBefore.get(client.address) ?? 0n) - (charge?.amount ?? 0n),
      )
    }
    expect((await alice.position(TOYOTA)).margin).toBe(marginBefore.get(alice.address))
    // Frank's fill on the new day moved no capital: a hedged fill at the hedge price plus the markup.
    const total = charges.reduce((sum, one) => sum + one.amount, 0n)
    expect((await world.stack.reader.deskCapital()) - deskCapitalBefore).toBe(total)
  })

  it('charges a day once, and the day after once more, now also what was opened in between', async () => {
    await world.goTo(world.at(1, 0.9))
    expect(await world.interest()).toHaveLength(5)
    await world.goTo(world.at(2, 0) + 40_000)
    const charges = await world.interest()
    expect(charges.filter((one) => one.day === 2)).toHaveLength(6)
    expect(of(charges, frank, 2)).toHaveLength(1)
    expect(of(charges, alice, 2)).toHaveLength(1)
  })

  it('is signed by the risk kernel only if it is what the kernel computes itself', async () => {
    const { kernel, domains, chain } = { ...world.stack, chain: world.chain }
    const fx = world.stack.engine.markOf(USD_JPY.id).px ?? 0n
    const fair = overnightInterestUsd('long', 300n, close, fx, RATES)
    const ask = async (day: bigint, amount: bigint) => {
      const items = [{ account: alice.address, symbolId: BigInt(TOYOTA), amount }]
      const deskSig = await chain.operators.deskSigner.sign({
        hash: hashInterest(domains.settlement, day, items),
      })
      return kernel.cosignInterest({ day, items, deskSig })
    }
    // Ten times too much, and a payment where a charge is due.
    expect(await ask(2n, fair * 10n)).toMatchObject({ ok: false, reason: 'PRICE_MOVED' })
    expect(await ask(2n, -fair)).toMatchObject({ ok: false, reason: 'PRICE_MOVED' })
    // The right amount for a day that is not the one that has started.
    expect(await ask(3n, fair)).toMatchObject({ ok: false, reason: 'PRICE_MOVED' })
    expect(await ask(2n, fair)).toMatchObject({ ok: true })
    // And not at all for a batch the desk has not signed.
    const items = [{ account: alice.address, symbolId: BigInt(TOYOTA), amount: fair }]
    const notTheDesk = await chain.operators.relayer.sign({
      hash: hashInterest(domains.settlement, 2n, items),
    })
    await expect(kernel.cosignInterest({ day: 2n, items, deskSig: notTheDesk })).rejects.toThrow(
      'the desk has not signed',
    )
  })
})
