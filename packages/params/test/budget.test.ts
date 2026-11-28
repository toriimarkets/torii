import { describe, expect, it } from 'vitest'
import {
  budgetFigures,
  disasterRoom,
  notionalUsd,
  ONCHAIN,
  STARTING_VALUES,
  stockScenarios,
  STOCKS,
  toUsdUp,
  withoutClosingAllowance,
  yen,
  type BudgetInputs,
  type BudgetSymbol,
  type StockInstrument,
} from '../src/index.ts'

function fail(message: string): never {
  throw new Error(message)
}

const FX = yen('159.73')
const toyota: StockInstrument = STOCKS[0] ?? fail('no stock')
const mizuho: StockInstrument = STOCKS[4] ?? fail('no stock')
const sony: StockInstrument = STOCKS[1] ?? fail('no stock')
const symbols = new Map<number, BudgetSymbol>([
  [1, { kind: 'rate', scenarioBps: 800n, maintenanceBps: 200n, closingBps: 0n }],
  [2, { kind: 'rate', scenarioBps: 1_600n, maintenanceBps: 600n, closingBps: 0n }],
  [toyota.id, { kind: 'stock', scenarios: stockScenarios(toyota.seedPx, toyota), closingBps: 0n }],
  [sony.id, { kind: 'stock', scenarios: stockScenarios(sony.seedPx, sony), closingBps: 0n }],
  [mizuho.id, { kind: 'stock', scenarios: stockScenarios(mizuho.seedPx, mizuho), closingBps: 0n }],
])
const book = (inputs: Partial<BudgetInputs>): BudgetInputs => ({
  symbols,
  clients: [],
  own: [],
  fxPx: FX,
  fxSymbolId: 1,
  ...inputs,
})
/** 100 shares at full leverage: 22.27% of margin on the seed of 3,418. */
const short100 = {
  symbolId: toyota.id,
  size: -100n,
  entryPx: yen(3_418),
  margin: 476_547_049n,
  notional: 2_139_861_016n,
}

describe('the three budgets over the whole book', () => {
  it('are nothing for an empty book', () => {
    const figures = budgetFigures(book({}))
    expect(figures).toMatchObject({
      disaster: 0n,
      worstSingle: 0n,
      worstCase: 0n,
      sameDirection: { up: 0n, down: 0n },
    })
    expect(figures.bySymbol.size).toBe(0)
  })

  it('count a short on the side a rise hurts, in each scenario', () => {
    const figures = budgetFigures(book({ clients: [short100] }))
    const exposure = figures.bySymbol.get(toyota.id)
    expect(exposure?.up.single).toBe(1_057_291_304n)
    expect(exposure?.up.sameDirection).toBe(toUsdUp(100n * yen(1_400), FX) - 476_547_049n)
    expect(exposure?.up.disaster).toBe(toUsdUp(100n * yen(4_200), FX) - 476_547_049n)
    expect(exposure?.down).toEqual({ single: 0n, sameDirection: 0n, disaster: 0n })
    expect(figures.sameDirection).toEqual({ up: exposure?.up.sameDirection, down: 0n })
    expect(figures.worstSingle).toBe(1_057_291_304n)
    // One stock alone: the disaster scenario is that stock's.
    expect(figures.disaster).toBe(exposure?.up.disaster)
    expect(figures.worstCase).toBe(figures.disaster)
  })

  it('do not let a long and a short in one symbol cancel: each loses on its own side', () => {
    const long100 = { ...short100, size: 100n }
    const figures = budgetFigures(book({ clients: [short100, long100] }))
    const exposure = figures.bySymbol.get(toyota.id)
    expect(exposure?.up.single).toBe(1_057_291_304n)
    expect(exposure?.down.single).toBe(1_057_291_304n)
    expect(figures.worstSingle).toBe(1_057_291_304n)
  })

  it('take the two worst stocks for the disaster, each on its worse side', () => {
    const inMizuho = {
      symbolId: mizuho.id,
      size: -100n,
      entryPx: mizuho.seedPx,
      margin: 0n,
      notional: notionalUsd(100n, mizuho.seedPx, FX),
    }
    const inSony = {
      symbolId: sony.id,
      size: 100n,
      entryPx: sony.seedPx,
      margin: 0n,
      notional: notionalUsd(100n, sony.seedPx, FX),
    }
    const figures = budgetFigures(book({ clients: [short100, inMizuho, inSony] }))
    const worse = (id: number): bigint => {
      const exposure = figures.bySymbol.get(id) ?? fail('no exposure')
      return exposure.up.disaster > exposure.down.disaster
        ? exposure.up.disaster
        : exposure.down.disaster
    }
    const all = [worse(toyota.id), worse(mizuho.id), worse(sony.id)].sort((a, b) =>
      a > b ? -1 : 1,
    )
    expect(figures.disaster).toBe((all[0] ?? 0n) + (all[1] ?? 0n))
    // The same-direction scenario adds every symbol, by direction: two shorts on a rise, one long on a fall.
    expect(figures.sameDirection.up).toBe(
      (figures.bySymbol.get(toyota.id)?.up.sameDirection ?? 0n) +
        (figures.bySymbol.get(mizuho.id)?.up.sameDirection ?? 0n),
    )
    expect(figures.sameDirection.down).toBe(figures.bySymbol.get(sony.id)?.down.sameDirection)
  })

  it('count the index and the currency pair by rate, in the single and the same-direction scenario only', () => {
    const index = {
      symbolId: 2,
      size: 10n,
      entryPx: yen(65_000),
      margin: 488_324_047n,
      notional: 4_069_367_057n,
    }
    const figures = budgetFigures(book({ clients: [index] }))
    expect(figures.bySymbol.get(2)?.down).toEqual({
      single: 406_936_706n,
      sameDirection: 406_936_706n,
      disaster: 0n,
    })
    expect(figures.disaster).toBe(0n)
    expect(figures.worstCase).toBe(406_936_706n)
  })

  it('count what the desk holds for itself in full', () => {
    // The desk is short 50 shares with nothing behind them, and long 2,000 dollars.
    const figures = budgetFigures(
      book({
        own: [
          { symbolId: toyota.id, size: -50n, markPx: yen(3_418) },
          { symbolId: 1, size: 2_000n, markPx: FX },
        ],
      }),
    )
    expect(figures.bySymbol.get(toyota.id)?.up.single).toBe(toUsdUp(50n * yen(2_450), FX))
    // 8% of 2,000 dollars.
    expect(figures.bySymbol.get(1)?.down.single).toBe(160_000_000n)
  })
})

describe('the allowance for the cost of closing, over the whole book', () => {
  const withAllowance = new Map<number, BudgetSymbol>(
    [...symbols].map(([id, symbol]) => [
      id,
      { ...symbol, closingBps: STARTING_VALUES.closingAllowanceBps[id <= 2 ? 'fx' : 'stock'] },
    ]),
  )

  it('is half a per cent for a stock and a tenth for the index and the currency pair', () => {
    expect(STARTING_VALUES.closingAllowanceBps).toEqual({ stock: 50n, index: 10n, fx: 10n })
    // A stock's allowance is the rate of the fee that a forced reduction pays into the insurance fund.
    expect(STARTING_VALUES.closingAllowanceBps.stock).toBe(ONCHAIN.liquidationFeeBps)
  })

  it('is in every figure, for clients and for what the desk holds itself', () => {
    const inputs = book({
      clients: [short100],
      own: [
        { symbolId: toyota.id, size: -50n, markPx: yen(3_418) },
        { symbolId: 1, size: 2_000n, markPx: FX },
      ],
    })
    const bare = budgetFigures(inputs)
    const figures = budgetFigures({ ...inputs, symbols: withAllowance })
    const of = (all: typeof figures) => all.bySymbol.get(toyota.id)?.up.single ?? 0n
    // 150 shares at the scenario price of 5,868 yen, half a per cent: 18.37 for the client's hundred, 9.19 for the desk's fifty.
    expect(of(figures) - of(bare)).toBe(18_368_497n + 9_184_249n)
    // 2,000 dollars of the currency pair: 8% and a tenth of a per cent more.
    expect(figures.bySymbol.get(1)?.down.single).toBe(162_000_000n)
    expect(figures.worstCase).toBeGreaterThan(bare.worstCase)
  })

  it('can be taken out again, for the count at the scenario prices themselves', () => {
    const inputs = book({ clients: [short100], symbols: withAllowance })
    const bare = budgetFigures({ ...inputs, symbols: withoutClosingAllowance(withAllowance) })
    expect(bare.bySymbol.get(toyota.id)?.up.single).toBe(1_057_291_304n)
    expect(bare).toEqual(budgetFigures(book({ clients: [short100] })))
  })
})

describe('room in the disaster scenario for one stock', () => {
  it('is the budget less the worst other stock and less what the stock already carries', () => {
    const inMizuho = {
      symbolId: mizuho.id,
      size: -100n,
      entryPx: mizuho.seedPx,
      margin: 0n,
      notional: 1n,
    }
    const figures = budgetFigures(book({ clients: [short100, inMizuho] }))
    const toyotaWorst = figures.bySymbol.get(toyota.id)?.up.disaster ?? 0n
    const mizuhoWorst = figures.bySymbol.get(mizuho.id)?.up.disaster ?? 0n
    const budget = 600_000_000_000n
    expect(disasterRoom(figures, symbols, toyota.id, budget)).toBe(
      budget - mizuhoWorst - toyotaWorst,
    )
    expect(disasterRoom(figures, symbols, mizuho.id, budget)).toBe(
      budget - toyotaWorst - mizuhoWorst,
    )
    // A stock with nothing in it yet has the budget less the worst of the others.
    expect(disasterRoom(figures, symbols, sony.id, budget)).toBe(budget - mizuhoWorst)
    // The index is no part of the disaster scenario.
    expect(disasterRoom(budgetFigures(book({})), symbols, toyota.id, budget)).toBe(budget)
  })
})
