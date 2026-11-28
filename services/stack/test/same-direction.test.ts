import { JAPAN_225, lockPath, STOCKS, USD_JPY, type Px } from '@desk/params'
import { LOCK, SYMBOL_STATE } from '@desk/sdk'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { PINNED } from './pinned.ts'
import { dollars, fillCap, startWorld, type World } from './world.ts'

const sum = (amounts: readonly bigint[]): bigint => amounts.reduce((total, one) => total + one, 0n)
const STOCK_IDS = new Set(STOCKS.map((stock) => stock.id))

/**
 * The same-direction budget.
 *
 * Every cap is full on the short side: the ten stocks, the index and the currency pair.
 * Then everything goes up at once. Each stock sits at its upper limit with no trade for two
 * days. The index gaps 15% in one step and the currency pair 7.5%, as far as their bands
 * leave room to trade. What all of it costs the desk together is at most the budget for
 * that: thirty per cent of capital.
 *
 * Nothing moves here but by its script.
 */
describe('Same direction: every symbol goes against a full book at once', () => {
  let world: World
  let bots: DeskClient[]
  /** The kernel's count of the scenario, with its allowance for the cost of closing. */
  let foreseen: bigint
  /** The part of that count that is the loss at the scenario prices themselves. */
  let atScenario: bigint
  let budget: bigint
  let insuranceAtStart: bigint
  let capitalAtStart: bigint
  const up2 = new Map<number, Px>()
  const GAP_AT = 0.5

  beforeAll(async () => {
    world = await startWorld({
      volatility: {
        stockSessionBps: 0,
        stockNightBps: 0,
        indexBps: 0,
        fxBps: 0,
        stockMarketShare: 0.5,
      },
    })
    const { simulator } = world.stack
    // Team accounts, labelled as bots, with collateral from the treasury for a fifth of every cap each. No
    // public statistic counts them. One account's share of a stock's budget is held against the scenario from
    // the far end of the day's band, and at full leverage that is a single board lot of the two dearest
    // stocks: twelve accounts fill their caps.
    bots = []
    for (let number = 1; number <= 12; number += 1) {
      bots.push(await world.client(`bot ${number}`, 70_000n))
    }
    insuranceAtStart = await world.stack.reader.insuranceFund()
    capitalAtStart = (await world.stack.recon.capital()).total

    for (const stock of STOCKS) {
      const path = lockPath(stock.seedPx, stock.tickTable, 'tick')
      up2.set(stock.id, path.up2Px)
      // Locked on days 1 and 2. On day 3 the stock trades where the second limit left it.
      for (const [offset, px] of [path.up1Px, path.up2Px, path.up2Px].entries()) {
        simulator.addEvent({
          kind: 'scriptedDay',
          symbolId: stock.id,
          day: 1 + offset,
          waypoints: [{ at: 0, px }],
          quiet: true,
        })
      }
    }
    // On day 2 the index and the currency pair gap up, in one price step.
    for (const [instrument, percent] of [
      [JAPAN_225, 1_150n],
      [USD_JPY, 1_075n],
    ] as const) {
      const open = simulator.market.dayOf(instrument.id, 2).openPx
      simulator.addEvent({
        kind: 'scriptedDay',
        symbolId: instrument.id,
        day: 2,
        waypoints: [
          { at: GAP_AT, px: open },
          { at: GAP_AT + 1 / 1_800, px: (open * percent) / 1_000n },
        ],
        quiet: true,
      })
    }
  }, 180_000)

  afterAll(async () => {
    await world.stop()
  })

  it('fills the short side of every cap: ten stocks, the index, the currency pair', async () => {
    await world.goTo(world.at(0, 0.02))
    let stocks = 0n
    for (const stock of STOCKS) {
      const filled = await fillCap(world, bots, stock.id, false, 100n)
      expect(filled.used).toBeLessThanOrEqual(filled.budget)
      stocks += filled.used
    }
    // Ten budgets of 60,000, each full to the last board lot.
    expect(stocks).toBeGreaterThan(570_000_000_000n)
    expect(stocks).toBeLessThanOrEqual(600_000_000_000n)

    const index = await fillCap(world, bots, JAPAN_225.id, false, JAPAN_225.sizeStep)
    const fx = await fillCap(world, bots, USD_JPY.id, false, USD_JPY.sizeStep)
    // The contract counts 10.1% of the index's notional and 6.1% of a short's dollars in the currency pair:
    // the scenario move and a tenth of a per cent for the cost of closing, less maintenance. Caps of 594,000
    // and 983,600, by the contract's count as by the kernel's. What is left of each budget is less than one
    // step of the order size uses.
    expect(index.budget - index.used).toBeLessThan(45_000_000n)
    expect(fx.budget - fx.used).toBeLessThan(7_000_000n)
    expect(fx.units).toBeGreaterThan(983_000n)
    expect(fx.units).toBeLessThanOrEqual(983_700n)
  }, 300_000)

  it('knows beforehand what the scenario would cost, and that it is inside the budget', async () => {
    const view = await world.stack.kernel.budgets()
    foreseen = view.figures.sameDirection.up
    budget = view.disasterBudget
    expect(budget).toBe(600_000_000_000n)
    // The risk document: 231,000 for the ten stocks with every cap full, and 60,000 each for the other two.
    // The kernel's figure has its allowance for the cost of closing in it.
    atScenario = view.atScenario.sameDirection.up
    expect(atScenario).toBeLessThan(foreseen)
    expect(foreseen).toBeGreaterThan(320_000_000_000n)
    expect(foreseen).toBeLessThan(352_000_000_000n)
    expect(foreseen).toBeLessThan(budget)
    // No client is long. If everything fell, the desk would lose only on the little it holds unhedged itself.
    expect(view.figures.sameDirection.down).toBeLessThan(1_000_000_000n)
  })

  it('first day: all ten stocks are locked at their upper limits, and nothing is owed', async () => {
    await world.goTo(world.at(1, 0.95))
    for (const stock of STOCKS) {
      expect(await world.stack.reader.terms(BigInt(stock.id))).toMatchObject({
        state: SYMBOL_STATE.frozen,
        lock: LOCK.up,
      })
    }
    expect(await world.takeovers()).toBe(0)
    expect(await world.badDebts()).toEqual([])
  })

  it('second day: every stock short is taken over at the second limit', async () => {
    await world.goTo(world.at(2, 0.1))
    for (const stock of STOCKS) {
      const terms = await world.stack.reader.terms(BigInt(stock.id))
      expect(terms.high).toBe(up2.get(stock.id))
      expect(await world.stack.reader.clientNet(BigInt(stock.id))).toBe(0n)
    }
    const debts = await world.badDebts()
    expect(debts.every((debt) => STOCK_IDS.has(debt.symbolId))).toBe(true)
    const stocks = sum(debts.map((debt) => debt.amount))
    // About 231,000 by the plain formulas. Less here: the margins cover the loss at the lowest FX rate.
    expect(stocks).toBeGreaterThan(190_000_000_000n)
    expect(stocks).toBeLessThan(231_000_000_000n)
  })

  it('what that cost lowers the capital, and the full sides of the index and the pair give up what the kernel’s own figure asks', async () => {
    // The kernel lowers the capital onchain within half a minute, and every budget with it, from its count
    // of the moment the stocks open at their limits: the whole loss is the desk's there. Then the takeovers
    // are booked, the insurance fund pays first and the desk's capital the rest, and the kernel's own figure
    // of the capital is 3% above the one onchain. It stands behind no figure for good, its own lowering
    // among them: while the chain's figure is clearly under what it stands behind now, it reduces as far as
    // its own figure asks and no further, and says so. The full short sides of the index and of the
    // currency pair stand over what is left onchain by a tenth, and over the kernel's own figure by about
    // 7%: the desk reduces each of their positions by that, once, at once, hedge first and without a fee.
    const { reader, kernel } = world.stack
    const onchain = await reader.capital()
    expect(onchain).toBeLessThan(1_850_000_000_000n)
    const lowered = kernel.glance().capitalLowered
    expect(lowered?.onchain).toBe(onchain)
    expect((lowered?.own ?? 0n) * 10_000n).toBeGreaterThan(onchain * 10_200n)
    const reduced = (await world.forced()).filter((one) => !STOCK_IDS.has(one.symbolId))
    for (const symbolId of [JAPAN_225.id, USD_JPY.id]) {
      const mine = reduced.filter((one) => one.symbolId === symbolId)
      // The five accounts that hold a fifth of the cap each, once each. The sixth holds a last step.
      expect(mine).toHaveLength(5)
      expect(new Set(mine.map((one) => one.account)).size).toBe(5)
      expect(mine.every((one) => one.fee === 0n)).toBe(true)
      const side = kernel.glance().over.find((one) => one.symbolId === symbolId)
      expect(side).toMatchObject({ side: 'short', foreignBudget: true })
      const onchainSide = await reader.side(BigInt(symbolId), false)
      // The share the kernel's own figure asks: less than the contract's share, which is of the lower figure.
      const share = side?.giveUpBps ?? 0n
      expect(share).toBeGreaterThan(600n)
      expect(share).toBeLessThan(BigInt(onchainSide.giveUpBps))
      for (const one of mine) {
        const bot = bots.find((client) => client.address === one.account)
        expect(bot).toBeDefined()
        const left = bot ? -(await bot.position(symbolId)).size : 0n
        // No more than that share, rounded up to a whole unit as the contract holds it.
        expect(one.size * 10_000n).toBeLessThanOrEqual((one.size + left) * share + 10_000n)
        expect(one.size * 10_000n).toBeLessThan((one.size + left) * BigInt(onchainSide.giveUpBps))
      }
      // Still over what the chain's figure gives the side: nothing opens on it.
      const terms = await reader.terms(BigInt(symbolId))
      expect(await reader.budgetUsed(BigInt(symbolId), 'short')).toBeGreaterThan(terms.budget)
    }
    // The ten stocks stand over what is left as well, with nothing but what the desk took over, and that
    // cannot be closed while they are locked: there is nobody to reduce.
    const stocks = kernel.glance().over.filter((one) => STOCK_IDS.has(one.symbolId))
    expect(stocks.every((one) => one.cuts.length === 0)).toBe(true)
  })

  it('the index and the currency pair gap up: every short is closed at once, beyond its margin', async () => {
    await world.goTo(world.at(2, GAP_AT) + 30_000)
    const now = world.chain.scheduler.now()
    const { market } = world.stack.simulator
    expect(Number(market.priceAt(JAPAN_225.id, now)) / Number(JAPAN_225.seedPx)).toBeCloseTo(
      1.15,
      3,
    )
    expect(Number(market.priceAt(USD_JPY.id, now)) / Number(USD_JPY.seedPx)).toBeCloseTo(1.075, 3)
    expect(await world.stack.reader.clientNet(BigInt(JAPAN_225.id))).toBe(0n)
    expect(await world.stack.reader.clientNet(BigInt(USD_JPY.id))).toBe(0n)

    const debts = await world.badDebts()
    const of = (symbolId: number): bigint =>
      sum(debts.filter((debt) => debt.symbolId === symbolId).map((debt) => debt.amount))
    // The currency pair: 7.5% against 4% of margin on some 93% of a million. The index: 15% against 12% on
    // some 93% of 600,000. Both losses are in yen, and a yen is worth 7% less by now. Each was counted as
    // 60,000 while the side was full.
    expect(of(USD_JPY.id)).toBeGreaterThan(25_000_000_000n)
    expect(of(USD_JPY.id)).toBeLessThan(60_000_000_000n)
    expect(of(JAPAN_225.id)).toBeGreaterThan(10_000_000_000n)
    expect(of(JAPAN_225.id)).toBeLessThan(60_000_000_000n)
  })

  it('third day: the desk buys the stocks back, and the whole loss is inside the budget', async () => {
    await world.goTo(world.at(3, 0.1))
    for (const stock of STOCKS) {
      expect((await world.stack.reader.takeoverBook(BigInt(stock.id), false)).size).toBe(0n)
      expect(world.hedged(stock.id)).toBe(0n)
    }
    const debts = await world.badDebts()
    const total = sum(debts.map((debt) => debt.amount))
    expect(total).toBeLessThanOrEqual(budget)
    // And inside what the kernel said beforehand.
    expect(total).toBeLessThan(foreseen)
    // The figures that docs/RISK.md quotes for this scenario. If they change, the document changes with them.
    expect({
      countedAtTheScenarioPrices: dollars(atScenario),
      heldAgainstTheBudget: dollars(foreseen),
      badDebt: dollars(total),
    }).toEqual(PINNED.sameDirection)

    const fromInsurance = sum(debts.map((debt) => debt.paidByInsurance))
    expect(fromInsurance).toBe(insuranceAtStart)
    // Capital by the one identity is down by less than the desk paid. Its hedges lost in yen, the bad debt
    // was booked in dollars before the yen fell 7%, and the desk bought back after: it owes fewer dollars.
    const lost = capitalAtStart - (await world.stack.recon.capital()).total
    const fromDesk = sum(debts.map((debt) => debt.paidByDesk))
    expect(lost).toBeLessThan(fromDesk)
    expect(lost).toBeGreaterThan((fromDesk * 80n) / 100n)
    for (const bot of bots) expect(await world.stack.reader.locked(bot.address)).toBe(0n)
    expect(await world.booksBalance()).toBe(true)
  })
})
