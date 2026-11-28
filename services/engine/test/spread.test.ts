import { JAPAN_225, RISK, STOCKS, USD_JPY, yen } from '@desk/params'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  clientPrice,
  DEFAULT_ENGINE_CONFIG,
  DEFAULT_SPREAD,
  inventorySkewPx,
  quotePrice,
  SpreadEngine,
  spreadFactors,
  type QuoteInput,
} from '../src/index.ts'

const [toyota] = STOCKS
if (!toyota) throw new Error('no stock')

const quote = (over: Partial<QuoteInput> = {}): QuoteInput => ({
  isBuy: true,
  unitCostPx: yen('3419.5'),
  midPx: yen('3418.5'),
  markupCentiBps: 1_000n,
  floorCentiBps: 600n,
  factorPct: 100n,
  skewPx: 0n,
  maxOverHedgeCentiBps: 6_000n,
  gridPx: 1_000n,
  ...over,
})

describe('the factors of a spread', () => {
  it('are all one in a calm session', () => {
    for (const kind of ['fx', 'index', 'stock'] as const) {
      expect(spreadFactors(kind, 'morning', 100n, 0)).toEqual({
        volPct: 100n,
        sessionPct: 100n,
        eventPct: 100n,
        pct: 100n,
      })
    }
    // A price that moves less than usual, or that nothing is known about, does not narrow a spread.
    expect(spreadFactors('stock', 'afternoon', 40n, 0).pct).toBe(100n)
    expect(spreadFactors('stock', 'afternoon', 0n, 0).pct).toBe(100n)
  })

  it('widen a stock over lunch and at night, and the other two late at night', () => {
    expect(spreadFactors('stock', 'lunch', 100n, 0).pct).toBe(125n)
    expect(spreadFactors('stock', 'night', 100n, 0).pct).toBe(150n)
    expect(spreadFactors('index', 'night', 100n, 0).pct).toBe(100n)
    expect(spreadFactors('fx', 'lateNight', 100n, 0).pct).toBe(125n)
  })

  it('follow volatility beyond the usual and a slack, up to three times, and add half on alert', () => {
    // A minute of an ordinary market can read 140% of the usual by chance. That widens nothing.
    expect(spreadFactors('index', 'morning', 140n, 0).pct).toBe(100n)
    expect(spreadFactors('index', 'morning', 150n, 0).pct).toBe(100n)
    expect(spreadFactors('index', 'morning', 250n, 0)).toMatchObject({ volPct: 200n, pct: 200n })
    expect(spreadFactors('index', 'morning', 900n, 0)).toMatchObject({ volPct: 300n, pct: 300n })
    expect(spreadFactors('index', 'morning', 100n, 1)).toMatchObject({ eventPct: 150n, pct: 150n })
    expect(spreadFactors('index', 'morning', 100n, 2).eventPct).toBe(150n)
  })

  it('never come to more than four times together', () => {
    // A stock at night in a fast market on alert: 3 x 1.5 x 1.5 would be nearly seven times.
    expect(spreadFactors('stock', 'night', 400n, 1).pct).toBe(DEFAULT_SPREAD.maxPct)
    expect(DEFAULT_SPREAD.maxPct).toBe(400n)
  })
})

describe("the client's price", () => {
  it('is the hedge cost plus the markup when every factor is one', () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.bigInt({ min: yen(100), max: yen(100_000) }),
        fc.bigInt({ min: -200n, max: 200n }),
        fc.bigInt({ min: 0n, max: 3_000n }),
        (isBuy, unitCostPx, offCentiBps, markupCentiBps) => {
          // The reference price is within two basis points of the hedge cost, on its better side.
          const midPx =
            unitCostPx - ((isBuy ? 1n : -1n) * unitCostPx * (200n + offCentiBps)) / 1_000_000n
          const input = quote({ isBuy, unitCostPx, midPx, markupCentiBps, floorCentiBps: 0n })
          return quotePrice(input) === clientPrice(isBuy, unitCostPx, markupCentiBps, input.gridPx)
        },
      ),
    )
  })

  it('is the half spread times the factor away from the reference price', () => {
    // Cost 3,419.5 and markup 10 bps: 3,423 on the grid. That is 4.5 yen from a reference of 3,418.5.
    expect(quotePrice(quote())).toBe(yen(3_423))
    // Twice as wide: 9 yen from the reference.
    expect(quotePrice(quote({ factorPct: 200n }))).toBe(yen('3427.5'))
    // The same for a sale, on the other side.
    const sale = quote({ isBuy: false, unitCostPx: yen('3417.5'), factorPct: 200n })
    expect(quotePrice({ ...sale, factorPct: 100n })).toBe(yen(3_414))
    expect(quotePrice(sale)).toBe(yen('3409.5'))
  })

  it('is never narrower than the floor', () => {
    // A hedge at the reference price with no markup would be no spread at all. The floor is 6 bps: 2.1 yen.
    const tight = quote({ unitCostPx: yen('3418.5'), markupCentiBps: 0n })
    expect(quotePrice(tight)).toBe(yen('3420.6'))
    expect(quotePrice({ ...tight, floorCentiBps: 0n })).toBe(yen('3418.5'))
  })

  it("takes what the desk's inventory adds on top", () => {
    expect(quotePrice(quote({ skewPx: yen(1) }))).toBe(yen(3_424))
  })

  it('is never better than the hedge cost plus the markup, and never further from the cost than the bound', () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.bigInt({ min: yen(100), max: yen(100_000) }),
        fc.bigInt({ min: 0n, max: 5_000n }),
        fc.bigInt({ min: 100n, max: 400n }),
        fc.bigInt({ min: 0n, max: yen(50) }),
        (isBuy, unitCostPx, offCentiBps, factorPct, skewPx) => {
          const midPx = unitCostPx - ((isBuy ? 1n : -1n) * unitCostPx * offCentiBps) / 1_000_000n
          const input = quote({ isBuy, unitCostPx, midPx, factorPct, skewPx })
          const price = quotePrice(input)
          const plain = clientPrice(isBuy, unitCostPx, input.markupCentiBps, input.gridPx)
          const bound = (unitCostPx * input.maxOverHedgeCentiBps) / 1_000_000n
          return isBuy
            ? price >= plain && (price <= unitCostPx + bound || price === plain)
            : price <= plain && (price >= unitCostPx - bound || price === plain)
        },
      ),
    )
  })
})

describe('the starting values of a stock spread', () => {
  /** The commission of the provider that fills at the exchange, in hundredths of a basis point. */
  const commission = RISK.stockLpCommissionBps * 100n

  it('keep the floor above the commission of the provider that fills at the exchange', () => {
    // A fill at the floor that was hedged there must not cost the desk money: 6 basis points against 3.
    expect(DEFAULT_SPREAD.floorCentiBps.stock).toBeGreaterThan(commission)
    expect(DEFAULT_SPREAD.floorCentiBps.stock).toBe(600n)
    expect(commission).toBe(300n)
  })

  it('keep the markup above it as well', () => {
    expect(DEFAULT_ENGINE_CONFIG.markupCentiBps.stock).toBeGreaterThan(commission)
  })
})

describe("what the desk's inventory adds", () => {
  const mid = yen(3_418)
  it('is nothing for a fill that lowers what the desk holds', () => {
    // The desk is long 60. A client buys 40 from it.
    expect(inventorySkewPx(mid, 60n, -40n, 100n, 500n)).toBe(0n)
    expect(inventorySkewPx(mid, -60n, 40n, 100n, 500n)).toBe(0n)
    expect(inventorySkewPx(mid, 0n, 40n, 0n, 500n)).toBe(0n)
  })

  it('grows with the share of the cap the desk would hold after the fill', () => {
    // 5 bps of 3,418 yen at a full cap: 1.709 yen.
    expect(inventorySkewPx(mid, 0n, 100n, 100n, 500n)).toBe(yen('1.709'))
    expect(inventorySkewPx(mid, 0n, 50n, 100n, 500n)).toBe(yen('0.8545'))
    expect(inventorySkewPx(mid, -30n, -20n, 100n, 500n)).toBe(yen('0.8545'))
    // Never more than at the cap.
    expect(inventorySkewPx(mid, 80n, 80n, 100n, 500n)).toBe(yen('1.709'))
  })
})

describe('the spread engine', () => {
  it('measures each symbol against what its kind usually moves', () => {
    const engine = new SpreadEngine()
    // The currency pair moves 0.0141 bps a second in quiet times. Here it moves three times that.
    for (let second = 0; second <= 60; second += 1) {
      const px = second % 2 === 0 ? 1_597_300n : 1_597_300n + (1_597_300n * 423n) / 1_000_000n
      engine.sample(USD_JPY, second * 1_000, px)
      engine.sample(JAPAN_225, second * 1_000, yen(65_000))
    }
    const pair = engine.factors(USD_JPY, 'morning', 60_000, 0)
    expect(Number(pair.volPct)).toBeGreaterThan(200)
    expect(Number(pair.volPct)).toBeLessThanOrEqual(250)
    expect(engine.factors(JAPAN_225, 'morning', 60_000, 0).pct).toBe(100n)
    expect(engine.factors(toyota, 'night', 60_000, 1).pct).toBe(225n)
  })

  it('says a factor has changed once it has moved by a quarter, and then not again', () => {
    const engine = new SpreadEngine()
    expect(engine.changed(3, 100n)).toBe(false)
    expect(engine.changed(3, 110n)).toBe(false)
    expect(engine.changed(3, 150n)).toBe(true)
    expect(engine.changed(3, 160n)).toBe(false)
    expect(engine.changed(3, 100n)).toBe(true)
    expect(engine.changed(4, 400n)).toBe(true)
  })
})
