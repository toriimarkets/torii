import {
  lockPath,
  scenarioPrices,
  STOCKS,
  tickSize,
  toUsdUp,
  type Px,
  type StockInstrument,
} from '@desk/params'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { PINNED } from './pinned.ts'
import { dollars, fillCap, startWorld, type World } from './world.ts'

const sum = (amounts: readonly bigint[]): bigint => amounts.reduce((total, one) => total + one, 0n)

const stockOf = (code: string): StockInstrument => {
  const stock = STOCKS.find((one) => one.code === code)
  if (!stock) throw new Error(`no stock with the code ${code}`)
  return stock
}

/**
 * G3: the disaster budget.
 *
 * The two stocks that would cost the desk most have their caps full on the short side.
 * Both sit at the upper limit with no trade for two days, and on the third both run the
 * whole of the limit that is then four times as wide. What that costs the desk is at most
 * the disaster budget: thirty per cent of capital.
 *
 * No stock moves here but by its script, and the currency pair stands still.
 */
describe('G3: the two worst stocks run the four-times limit on the third day', () => {
  // The stock with the widest scenario for its price, and one of the nine that cost about the same.
  const WORST = [stockOf('8411'), stockOf('7203')] as const
  let world: World
  let bots: DeskClient[]
  /** The kernel's count of the disaster, with its allowance for the cost of closing. */
  let foreseen: bigint
  /** The part of that count that is the loss at the scenario prices themselves. */
  let atScenario: bigint
  let budgetOfDisaster: bigint
  let capitalOnchainAtStart: bigint
  let capitalAtStart: bigint
  let insuranceAtStart: bigint
  const used = new Map<number, bigint>()
  const farPx = new Map<number, Px>()

  beforeAll(async () => {
    world = await startWorld({
      volatility: { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 },
    })
    const { simulator } = world.stack
    // One account's share of a stock's budget is held against the scenario from the far end of the day's band:
    // at full leverage two board lots of the one stock, and six of the other. Twelve accounts fill both.
    bots = []
    for (let number = 1; number <= 12; number += 1) {
      bots.push(await world.client(`bot ${number}`, 6_000n))
    }
    insuranceAtStart = await world.stack.reader.insuranceFund()
    capitalAtStart = (await world.stack.recon.capital()).total
    capitalOnchainAtStart = await world.stack.reader.capital()

    for (const stock of WORST) {
      const path = lockPath(stock.seedPx, stock.tickTable, 'tick')
      // The upper limit of the third day, four times as wide. One tick under it somebody still sells.
      const limit = scenarioPrices(stock.seedPx, stock.tickTable, 'tick').disaster.up
      const far = limit - tickSize(limit, stock.tickTable)
      farPx.set(stock.id, far)
      for (const [offset, px] of [path.up1Px, path.up2Px, far].entries()) {
        simulator.addEvent({
          kind: 'scriptedDay',
          symbolId: stock.id,
          day: 1 + offset,
          waypoints: [{ at: 0, px }],
          quiet: true,
        })
      }
    }
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('fills the short side of both caps', async () => {
    await world.goTo(world.at(0, 0.03))
    for (const stock of WORST) {
      const filled = await fillCap(world, bots, stock.id, false, 100n)
      expect(filled.budget).toBe(60_000_000_000n)
      expect(filled.used).toBeLessThanOrEqual(filled.budget)
      // The contract counts what the kernel counts, the cost of closing included: less than one board lot of
      // the dearer stock is left.
      expect(filled.budget - filled.used).toBeLessThan(4_000_000_000n)
      used.set(stock.id, filled.used)
    }
    // Sixteen board lots of the one and fifty-odd of the other, as the risk document has them.
    expect(-(await world.stack.reader.clientNet(BigInt(WORST[0].id)))).toBe(1_600n)
    expect(-(await world.stack.reader.clientNet(BigInt(WORST[1].id)))).toBeGreaterThan(5_300n)
  })

  it('knows beforehand what the disaster would cost, and that it is inside the budget', async () => {
    const view = await world.stack.kernel.budgets()
    foreseen = view.figures.disaster
    atScenario = view.atScenario.disaster
    budgetOfDisaster = view.disasterBudget
    expect(budgetOfDisaster).toBe(600_000_000_000n)
    // About 255,000 with both caps full to the last share. A little less with whole board lots, and
    // with margins that cover the loss at the lowest FX rate of the band.
    expect(atScenario).toBeGreaterThan(225_000_000_000n)
    expect(atScenario).toBeLessThan(256_000_000_000n)
    // On top of it, half a per cent of what the shares are worth at the four-times limit, for closing there.
    expect(foreseen - atScenario).toBeGreaterThan(atScenario / 200n)
    expect(foreseen - atScenario).toBeLessThan(atScenario / 50n)
    expect(foreseen).toBeLessThan(budgetOfDisaster)
    expect(view.figures.worstCase).toBe(foreseen)
  })

  it('two locked days: every short is taken over on the second', async () => {
    await world.goTo(world.at(1, 0.95))
    expect(await world.takeovers()).toBe(0)
    expect(await world.badDebts()).toEqual([])
    await world.goTo(world.at(2, 0.05))
    for (const stock of WORST) {
      expect(await world.stack.reader.clientNet(BigInt(stock.id))).toBe(0n)
      const book = await world.stack.reader.takeoverBook(BigInt(stock.id), false)
      // The desk carries the positions now. The contract counts its book against the scenario it would meet
      // from here, which is more than what was counted on the day the positions were opened.
      expect(await world.stack.reader.budgetUsed(BigInt(stock.id), 'short')).toBe(book.usage)
      expect(book.usage).toBeGreaterThan(used.get(stock.id) ?? 0n)
    }
  })

  it('third day: both trade at the four-times limit, the desk buys back there, and the loss is inside the disaster budget', async () => {
    await world.goTo(world.at(3, 0.05))
    const now = world.chain.scheduler.now()
    for (const stock of WORST) {
      const terms = await world.stack.reader.terms(BigInt(stock.id))
      const far = farPx.get(stock.id) ?? 0n
      expect(terms.high - far).toBe(tickSize(terms.high, stock.tickTable))
      expect(world.stack.simulator.market.priceAt(stock.id, now)).toBe(far)
      expect((await world.stack.reader.takeoverBook(BigInt(stock.id), false)).size).toBe(0n)
      expect(world.hedged(stock.id)).toBe(0n)
    }

    const debts = await world.badDebts()
    const total = sum(debts.map((debt) => debt.amount))
    // G3.
    expect(total).toBeLessThanOrEqual(budgetOfDisaster)
    // At the scenario prices it is what the kernel counted beforehand, to within the cost of trading: the desk
    // bought at the limit price or a tick under it, and paid commission.
    const closes = await world.takeoverCloses()
    const fx = closes[0]?.fxRate ?? 1n
    const commission = sum(closes.map((close) => toUsdUp(close.size * close.price, fx))) / 2_000n
    expect(total).toBeLessThan(atScenario + commission)
    expect(total).toBeGreaterThan(atScenario - atScenario / 200n)
    // And the whole of it is inside what the kernel held against the budget, with its allowance for closing.
    expect(total).toBeLessThan(foreseen)
    // Far more than the budget of one stock: this is what the second budget is for.
    expect(total).toBeGreaterThan(3n * 60_000_000_000n)
    // The figures that docs/RISK.md quotes for this scenario. If they change, the document changes with them.
    expect({
      countedAtTheScenarioPrices: dollars(atScenario),
      heldAgainstTheBudget: dollars(foreseen),
      badDebt: dollars(total),
    }).toEqual(PINNED.g3)
  })

  it('is paid by the insurance fund as far as it reaches, and by desk capital beyond that', async () => {
    const debts = await world.badDebts()
    const total = sum(debts.map((debt) => debt.amount))
    const fromInsurance = sum(debts.map((debt) => debt.paidByInsurance))
    const fromDesk = sum(debts.map((debt) => debt.paidByDesk))
    expect(fromInsurance + fromDesk).toBe(total)
    expect(fromInsurance).toBe(insuranceAtStart)
    expect(await world.stack.reader.insuranceFund()).toBe(0n)
    // Capital by the one identity, over the vault and the providers, is lower by what the desk paid.
    // What it earned in spreads and paid in commission on the way is a few dozen dollars.
    const lost = capitalAtStart - (await world.stack.recon.capital()).total
    expect(lost).toBeGreaterThan(fromDesk - 500_000_000n)
    expect(lost).toBeLessThan(fromDesk + 500_000_000n)
    // No client paid a cent beyond the margin.
    for (const bot of bots) expect(await world.stack.reader.locked(bot.address)).toBe(0n)
    expect(await world.booksBalance()).toBe(true)
  })

  it('shrinks every budget the same day: capital onchain is lower by what the desk lost', async () => {
    await world.goTo(world.at(3, 0.1))
    const capital = await world.stack.reader.capital()
    const lost = capitalOnchainAtStart - capital
    expect(lost).toBeGreaterThan(150_000_000_000n)
    const terms = await world.stack.reader.terms(BigInt(WORST[0].id))
    expect(terms.budget).toBe((capital * 3n) / 100n)
    expect(terms.budget).toBeLessThan(57_000_000_000n)
  })
})
