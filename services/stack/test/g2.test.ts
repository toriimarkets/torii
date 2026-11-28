import { lockPath, scenarioPrices, STOCKS, toUsdUp, yen, type Px } from '@desk/params'
import reference from '@desk/params/vectors/shapes.reference.json' with { type: 'json' }
import { LOCK, SYMBOL_STATE } from '@desk/sdk'
import { DEFAULT_VOLATILITY } from '@desk/sim'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DeskClient } from '../src/index.ts'
import { PINNED } from './pinned.ts'
import { dollars, startWorld, type World } from './world.ts'

const TOYOTA = 3
const SYMBOL = BigInt(TOYOTA)
const TICKS = STOCKS[0]?.tickTable ?? 'narrow'

const sum = (amounts: readonly bigint[]): bigint => amounts.reduce((total, one) => total + one, 0n)

/**
 * G2: the single-symbol budget.
 *
 * A stock's cap is full on the short side. The stock then sits at its upper limit with no
 * trade for two days and opens on the third one and a half limits higher, where the desk
 * can at last buy back what it took over. What that costs the desk is at most the budget
 * of one side of one stock: three per cent of capital.
 *
 * The risk kernel fills the cap with an allowance for the cost of closing on top of the loss
 * at the scenario price. So two things are asserted: the bad debt at the scenario price is
 * what was counted, and what buying back cost beyond that price is inside the allowance.
 *
 * The currency pair stands still here. The budget counts a position at the FX rate of its
 * fill, and the short side is not stressed for a move of that rate: the risk document says
 * so. This is the scenario of the stock alone.
 */
describe('G2: a full cap on the losing side, two locked days, then one and a half limits', () => {
  let world: World
  let bots: DeskClient[]
  let base: Px
  let scenarioPx: Px
  let budget: bigint
  let used: bigint
  /** The kernel's count of the scenario, with its allowance for the cost of closing. */
  let foreseen: bigint
  /** The part of that count that is the loss at the scenario price itself. */
  let atScenario: bigint
  let margins: bigint[]
  let shorts: { size: bigint; entryPx: Px; margin: bigint }[]
  let insuranceAtStart: bigint

  beforeAll(async () => {
    world = await startWorld({
      volatility: { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 },
    })
    const { simulator } = world.stack
    // Team accounts, labelled as bots. No public statistic counts them.
    bots = []
    for (let number = 1; number <= 10; number += 1) {
      bots.push(await world.client(`bot ${number}`, 6_000n))
    }
    insuranceAtStart = await world.stack.reader.insuranceFund()

    // The positions are opened on day 0 at the base price of the scenario: the seed of 3,418 yen.
    // Days 1 and 2 are locked at the upper limit. Day 3 opens at the scenario price and stays there.
    base = simulator.market.dayOf(TOYOTA, 0).basePx
    const path = lockPath(base, TICKS, 'tick')
    scenarioPx = scenarioPrices(base, TICKS, 'tick').single.up
    for (const [offset, px] of [path.up1Px, path.up2Px, scenarioPx].entries()) {
      simulator.addEvent({
        kind: 'scriptedDay',
        symbolId: TOYOTA,
        day: 1 + offset,
        waypoints: [{ at: 0, px }],
        quiet: true,
      })
    }
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('fills the cap of the short side: nine accounts with as much as one may hold at full leverage, and a tenth with the rest', async () => {
    await world.goTo(world.at(0, 0.05))
    budget = (await world.stack.reader.terms(SYMBOL)).budget
    expect(budget).toBeGreaterThanOrEqual(60_000_000_000n)
    expect(budget).toBeLessThan(60_100_000_000n)

    // One account's share of the budget, a fifth, is held against the scenario from the far end of the day's
    // band: at full leverage that is six board lots.
    for (const bot of bots.slice(0, 9)) {
      const result = await world.during(
        bot.order({ symbolId: TOYOTA, isBuy: false, size: 600n, slippageBps: 60n }),
        2_500,
      )
      expect(result.status, result.status === 'rejected' ? result.detail : '').toBe('filled')
    }
    // One board lot after another, until the next one does not fit at full leverage.
    const last = bots[9]
    if (!last) throw new Error('no tenth account')
    let lots = 0
    for (;;) {
      const result = await world.during(
        last.order({ symbolId: TOYOTA, isBuy: false, size: 100n, slippageBps: 60n }),
        2_500,
      )
      if (result.status !== 'filled') {
        expect(result).toMatchObject({ status: 'rejected', reason: 'BUDGET_FULL' })
        break
      }
      lots += 1
      expect(lots).toBeLessThan(10)
    }
    expect(lots).toBeGreaterThan(0)

    used = await world.stack.reader.budgetUsed(SYMBOL, 'short')
    expect(used).toBeLessThanOrEqual(budget)
    margins = []
    shorts = []
    for (const bot of bots) {
      const position = await bot.position(TOYOTA)
      margins.push(position.margin)
      shorts.push({ size: -position.size, entryPx: position.entryPrice, margin: position.margin })
    }
  })

  it('knows beforehand what the scenario would cost, and holds an allowance for the cost of closing on top', async () => {
    const view = await world.stack.kernel.budgets()
    foreseen = view.figures.bySymbol.get(TOYOTA)?.up.single ?? 0n
    atScenario = view.atScenario.bySymbol.get(TOYOTA)?.up.single ?? 0n
    // The kernel counts what the contract counts: the loss to the scenario price and the cost of closing
    // there. The price has not moved since the fills and the currency pair stands still: the two agree to a
    // dollar.
    expect(foreseen).toBeGreaterThan(used - 1_000_000n)
    expect(foreseen).toBeLessThan(used + 1_000_000n)
    // The allowance: half a per cent of what the shares are worth at the scenario price.
    const held = -(await world.stack.reader.clientNet(SYMBOL))
    const fx = (await world.takeoverCloses())[0]?.fxRate ?? world.stack.engine.markOf(1).px ?? 1n
    const allowance = foreseen - atScenario
    const worth = toUsdUp(held * scenarioPx, fx)
    expect(allowance).toBeGreaterThan((worth * 49n) / 10_000n)
    expect(allowance).toBeLessThan((worth * 51n) / 10_000n)
    // It is the count with the allowance that filled the cap, in the contract as in the kernel: the next
    // board lot did not fit into it.
    expect(foreseen).toBeLessThanOrEqual(budget)
    expect(budget - foreseen).toBeLessThan(1_100_000_000n)
    expect(budget - used).toBeLessThan(1_100_000_000n)
    expect(view.figures.worstSingle).toBe(foreseen)
  })

  it('first locked day: frozen, nobody taken over, no bad debt', async () => {
    await world.goTo(world.at(1, 0.05))
    const terms = await world.stack.reader.terms(SYMBOL)
    expect(terms).toMatchObject({ state: SYMBOL_STATE.frozen, lock: LOCK.up })
    await world.goTo(world.at(1, 0.95))
    expect(await world.takeovers()).toBe(0)
    expect(await world.badDebts()).toEqual([])
    expect(await world.forced()).toEqual([])
  })

  it('second locked day: every short is taken over at the limit, and loses its margin and no more', async () => {
    const freeBefore: bigint[] = []
    for (const bot of bots) freeBefore.push(await bot.free())
    await world.goTo(world.at(2, 0.05))
    expect(await world.takeovers()).toBe(10)
    // Besides the margin, a short has paid the interest of the night it was carried through.
    const night = (await world.interest()).filter((one) => one.day === 2)
    for (const [index, bot] of bots.entries()) {
      expect((await bot.position(TOYOTA)).size).toBe(0n)
      const interest = night.find((one) => one.account === bot.address)?.amount ?? 0n
      expect(interest).toBeGreaterThan(0n)
      expect(await bot.free()).toBe((freeBefore[index] ?? 0n) - interest)
    }
    const book = await world.stack.reader.takeoverBook(SYMBOL, false)
    expect(book.size).toBe(-(await world.stack.reader.clientNet(SYMBOL)) + book.size)
    // The desk carries the position now, and the contract counts it against the scenario it would meet from
    // here: two more locked days and one and a half limits, from the price it was taken over at. That is
    // far more than the budget, and in a lock nobody can be reduced. G2 is a statement about a day that
    // began inside its budget, which is day 0: what that day's scenario costs is what was counted on it.
    expect(await world.stack.reader.budgetUsed(SYMBOL, 'short')).toBe(book.usage)
    expect(book.usage).toBeGreaterThan(budget)
    // What the margins did not cover at the limit price is bad debt at once.
    const debts = await world.badDebts()
    expect(debts).toHaveLength(10)
    expect(sum(debts.map((debt) => debt.amount))).toBeLessThan(used)
  })

  it('third day: the desk buys back at the scenario price, and the whole loss is inside the budget', async () => {
    await world.goTo(world.at(3, 0.05))
    const terms = await world.stack.reader.terms(SYMBOL)
    expect(terms.high).toBeGreaterThan(scenarioPx)
    expect(world.stack.simulator.market.priceAt(TOYOTA, world.chain.scheduler.now())).toBe(
      scenarioPx,
    )
    expect((await world.stack.reader.takeoverBook(SYMBOL, false)).size).toBe(0n)
    expect(await world.stack.reader.budgetUsed(SYMBOL, 'short')).toBe(0n)
    expect(world.hedged(TOYOTA)).toBe(0n)

    const debts = await world.badDebts()
    const total = sum(debts.map((debt) => debt.amount))
    // The desk bought above the scenario price by the spread and the commission. That part is the
    // cost of trading, not of the scenario.
    const closes = await world.takeoverCloses()
    const bought = sum(closes.map((close) => close.size))
    const above = sum(
      closes.map((close) =>
        close.price > scenarioPx
          ? toUsdUp(close.size * (close.price - scenarioPx), close.fxRate)
          : 0n,
      ),
    )
    expect(bought).toBeGreaterThanOrEqual(5_500n)
    // About a fifth of a per cent of the loss: three basis points of commission and a few ticks.
    expect(above).toBeGreaterThan(0n)
    expect(above).toBeLessThan(total / 200n)

    // G2, first: at the scenario price the bad debt is what was counted when the positions were opened,
    // less the allowance for closing, to a dollar either way. The two are converted at marks of the FX rate
    // that were taken days apart.
    expect(total - above).toBeLessThan(atScenario + 1_000_000n)
    expect(total - above).toBeGreaterThan(atScenario - 1_000_000n)
    expect(total - above).toBeLessThan(used)
    // G2, second: what buying back cost beyond the scenario price is inside the allowance for it.
    const allowance = foreseen - atScenario
    expect(above).toBeLessThan(allowance)
    // So the whole bad debt is inside what the kernel held against the budget, and that was inside the
    // budget of one side of one stock. It does not rest on room that a board lot happened to leave.
    expect(total).toBeLessThan(foreseen)
    expect(foreseen).toBeLessThanOrEqual(budget)

    // The figures that docs/RISK.md quotes for this scenario. If they change, the document changes with them.
    expect({
      shares: bought,
      countedAtTheScenarioPrice: dollars(atScenario),
      allowance: dollars(allowance),
      heldAgainstTheBudget: dollars(foreseen),
      badDebt: dollars(total),
      costBeyondTheScenarioPrice: dollars(above),
    }).toEqual({
      shares: PINNED.g2.shares,
      countedAtTheScenarioPrice: PINNED.g2.countedAtTheScenarioPrice,
      allowance: PINNED.g2.allowance,
      heldAgainstTheBudget: PINNED.g2.heldAgainstTheBudget,
      badDebt: PINNED.g2.badDebt,
      costBeyondTheScenarioPrice: PINNED.g2.costBeyondTheScenarioPrice,
    })
  })

  it('holds the currency pair still: with the yen stronger by the whole FX band the same scenario would pass the budget', async () => {
    // The short side is not stressed for a move of the FX rate, and this test says how much that leaves out.
    // The loss is in yen and the margins are in dollars. Had USD/JPY fallen 8% between the fills and the third
    // day, every yen of the loss would have cost 8.7% more dollars, against the same margins.
    const fx = (await world.takeoverCloses())[0]?.fxRate ?? 1n
    const lossAt = (rate: bigint): bigint =>
      sum(
        shorts.map(({ size, entryPx, margin }) => {
          const loss = toUsdUp(size * (scenarioPx - entryPx), rate)
          return loss > margin ? loss - margin : 0n
        }),
      )
    // At the rate that held, this is the count at the scenario price.
    expect(lossAt(fx)).toBeLessThan(atScenario + 1_000_000n)
    expect(lossAt(fx)).toBeGreaterThan(atScenario - 1_000_000n)
    const stronger = lossAt((fx * 9_200n) / 10_000n)
    expect(stronger).toBeGreaterThan(budget)
    // The figures that docs/RISK.md quotes for what the test holds still.
    expect([dollars(stronger), dollars(stronger - budget)]).toEqual(PINNED.g2.withTheYenStronger)
  })

  it('is paid by the insurance fund first and by desk capital after that, never by a client', async () => {
    const debts = await world.badDebts()
    const total = sum(debts.map((debt) => debt.amount))
    const fromInsurance = sum(debts.map((debt) => debt.paidByInsurance))
    const fromDesk = sum(debts.map((debt) => debt.paidByDesk))
    expect(fromInsurance + fromDesk).toBe(total)
    expect(await world.stack.reader.insuranceFund()).toBe(insuranceAtStart - fromInsurance)
    // The fund held one single-symbol budget, and the scenario took nearly all of it.
    expect(fromInsurance).toBeGreaterThan(55_000_000_000n)
    expect(fromDesk).toBe(0n)
    for (const [index, bot] of bots.entries()) {
      expect(await world.stack.reader.locked(bot.address)).toBe(0n)
      // 11,000 deposited, the margin lost, nothing else.
      expect(await bot.free()).toBeLessThanOrEqual(11_000_000_000n - (margins[index] ?? 0n))
    }
    expect(await world.booksBalance()).toBe(true)
  })
})

interface Shape {
  readonly id: string
  readonly symbolId: number
  readonly side: 'up' | 'down'
  readonly basePx: Px
  readonly exDividendPx: Px
  readonly limit1Px: Px
  readonly limit2Px: Px
  readonly openPx: Px
  readonly lossBeyondMarginPct: number
  /** Shares, for a position of about ten thousand dollars. */
  readonly size: bigint
}

/** The eight shapes, each on one of the ten simulated stocks: A on the first, B on the second, and so on. */
const SHAPES: readonly Shape[] = reference.shapes.map((shape, index) => {
  const basePx = yen(shape.baseYen)
  return {
    id: shape.id,
    symbolId: 3 + index,
    side: shape.side === 'up' ? 'up' : 'down',
    basePx,
    exDividendPx: yen(shape.day2BaseAdjustmentYen),
    limit1Px: yen(shape.day1LimitYen),
    limit2Px: yen(shape.day2LimitYen),
    openPx: yen(shape.day3OpenYen),
    lossBeyondMarginPct: Number(shape.lossBeyondMarginPct),
    size: (((10_000n * 160n * 10_000n) / basePx + 50n) / 100n) * 100n,
  }
})

/**
 * The regression shapes of G2: eight two-day limit locks with the price each one opened at
 * on the third day. They are shapes for simulated symbols, not statements about any
 * company. Each is played on a simulated stock that starts at the shape's base price, with
 * a position at full leverage on the losing side.
 *
 * No stock moves here but by its script, and the currency pair stands still.
 */
describe('G2: eight price shapes of two-day locks, each on a simulated stock', () => {
  let world: World
  const clients = new Map<string, DeskClient>()
  const entries = new Map<string, { entryPx: Px; margin: bigint; usage: bigint }>()
  const clientOf = (shape: Shape): DeskClient => {
    const client = clients.get(shape.id)
    if (!client) throw new Error(`no client for shape ${shape.id}`)
    return client
  }

  beforeAll(async () => {
    world = await startWorld({
      basePx: Object.fromEntries(SHAPES.map((shape) => [shape.symbolId, shape.basePx])),
      volatility: { ...DEFAULT_VOLATILITY, fxBps: 0, stockSessionBps: 0, stockNightBps: 0 },
    })
    const { simulator } = world.stack
    for (const shape of SHAPES) {
      clients.set(shape.id, await world.client(`trader: shape ${shape.id}`))
      // Days 1 and 2 are locked at the limit. Day 3 opens at the shape's price and stays there.
      for (const [offset, px] of [shape.limit1Px, shape.limit2Px, shape.openPx].entries()) {
        simulator.addEvent({
          kind: 'scriptedDay',
          symbolId: shape.symbolId,
          day: 1 + offset,
          waypoints: [{ at: 0, px }],
          quiet: true,
        })
      }
      if (shape.exDividendPx > 0n) {
        simulator.addEvent({
          kind: 'exDividend',
          symbolId: shape.symbolId,
          day: 2,
          amountPx: shape.exDividendPx,
        })
      }
    }
  }, 120_000)

  afterAll(async () => {
    await world.stop()
  })

  it('opens a position at full leverage on the losing side of each', async () => {
    await world.goTo(world.at(0, 0.1))
    for (const shape of SHAPES) {
      const client = clientOf(shape)
      const result = await world.during(
        client.order({ symbolId: shape.symbolId, isBuy: shape.side === 'down', size: shape.size }),
        2_500,
      )
      expect(result.status, result.status === 'rejected' ? result.detail : shape.id).toBe('filled')
      const position = await client.position(shape.symbolId)
      entries.set(shape.id, {
        entryPx: position.entryPrice,
        margin: position.margin,
        usage: position.usage,
      })
      // Within a few ticks of the base price.
      const away =
        position.entryPrice > shape.basePx
          ? position.entryPrice - shape.basePx
          : shape.basePx - position.entryPrice
      expect(away * 1_000n).toBeLessThan(shape.basePx * 2n)
    }
  })

  it.each(SHAPES)(
    'shape $id: the first day is locked at its limit price, and nothing is owed',
    async (shape) => {
      await world.goTo(world.at(1, 0.05))
      const terms = await world.stack.reader.terms(BigInt(shape.symbolId))
      expect(shape.side === 'up' ? terms.high : terms.low).toBe(shape.limit1Px)
      expect(terms).toMatchObject({
        state: SYMBOL_STATE.frozen,
        lock: shape.side === 'up' ? LOCK.up : LOCK.down,
      })
      expect((await clientOf(shape).position(shape.symbolId)).size).not.toBe(0n)
      expect((await world.badDebts()).filter((debt) => debt.symbolId === shape.symbolId)).toEqual(
        [],
      )
    },
  )

  it.each(SHAPES)(
    'shape $id: the second day is locked at its limit price, and the position is taken over',
    async (shape) => {
      await world.goTo(world.at(2, 0.05))
      const terms = await world.stack.reader.terms(BigInt(shape.symbolId))
      // Shape B goes ex-dividend on this day: its band rests on the close less 80 yen.
      expect(shape.side === 'up' ? terms.high : terms.low).toBe(shape.limit2Px)
      expect((await clientOf(shape).position(shape.symbolId)).size).toBe(0n)
      const book = await world.stack.reader.takeoverBook(
        BigInt(shape.symbolId),
        shape.side === 'down',
      )
      expect(book).toMatchObject({ size: shape.size, mark: shape.limit2Px })
    },
  )

  it.each(SHAPES)(
    "shape $id: the third day opens at its price, and the loss is the shape's and inside what was counted",
    async (shape) => {
      await world.goTo(world.at(3, 0.05))
      const symbolId = BigInt(shape.symbolId)
      const terms = await world.stack.reader.terms(symbolId)
      const now = world.chain.scheduler.now()
      expect(world.stack.simulator.market.priceAt(shape.symbolId, now)).toBe(shape.openPx)
      expect(shape.openPx > terms.low && shape.openPx < terms.high).toBe(true)
      expect((await world.stack.reader.takeoverBook(symbolId, shape.side === 'down')).size).toBe(0n)
      expect(world.hedged(shape.symbolId)).toBe(0n)

      const entry = entries.get(shape.id)
      if (!entry) throw new Error('no entry')
      const closes = (await world.takeoverCloses()).filter((one) => one.symbolId === shape.symbolId)
      const fx = closes[0]?.fxRate ?? 0n
      expect(sum(closes.map((one) => one.size))).toBe(shape.size)
      const debts = (await world.badDebts()).filter((debt) => debt.symbolId === shape.symbolId)
      // What the desk paid: the bad debt, less what it made where the stock opened on the right side of the last limit.
      const gained = sum(closes.map((one) => (one.pnl > 0n ? one.pnl : 0n)))
      const cost = sum(debts.map((debt) => debt.amount)) - gained

      // The same loss from the shape's prices: from the entry to the open, less the margin.
      const away = shape.side === 'up' ? shape.openPx - entry.entryPx : entry.entryPx - shape.openPx
      const expected = toUsdUp(shape.size * away, fx) - entry.margin
      const notional = toUsdUp(shape.size * shape.basePx, fx)
      // To within the cost of trading: a quarter of a per cent of the notional.
      expect(cost).toBeGreaterThan(expected - notional / 400n)
      expect(cost).toBeLessThan(expected + notional / 400n)

      // The shape's own figure: the loss beyond a margin that reaches the first limit price, as a share of the
      // notional at the base price.
      const toFirstLimit =
        shape.side === 'up' ? shape.limit1Px - entry.entryPx : entry.entryPx - shape.limit1Px
      const beyond = cost + entry.margin - toUsdUp(shape.size * toFirstLimit, fx)
      const beyondPct = Number((beyond * 1_000_000n) / notional) / 10_000
      // It matches the table to a tenth of a percentage point, the cost of trading included.
      expect(Math.abs(beyondPct - shape.lossBeyondMarginPct)).toBeLessThan(0.1)

      // And it stays inside what the contract counted for the position when it was opened.
      expect(cost).toBeLessThan(entry.usage)
    },
  )

  it('has its worst shape at five sixths of what was counted, and the books balance', async () => {
    let worst = 0
    for (const shape of SHAPES) {
      const entry = entries.get(shape.id)
      if (!entry) throw new Error('no entry')
      const closes = (await world.takeoverCloses()).filter((one) => one.symbolId === shape.symbolId)
      const debts = (await world.badDebts()).filter((debt) => debt.symbolId === shape.symbolId)
      const cost =
        sum(debts.map((debt) => debt.amount)) -
        sum(closes.map((one) => (one.pnl > 0n ? one.pnl : 0n)))
      worst = Math.max(worst, Number((cost * 10_000n) / entry.usage) / 100)
    }
    // Shape D: 83.5% of the scenario by the plain formulas, and 81.8% of what the contract counted here,
    // which holds the cost of closing as well.
    expect(worst).toBeGreaterThan(81)
    expect(worst).toBeLessThan(83)
    expect(await world.booksBalance()).toBe(true)
  })
})
