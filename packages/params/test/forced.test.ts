import { describe, expect, it } from 'vitest'
import {
  adverseLossUsd,
  equityAt,
  notionalUsd,
  nothingLeftAt,
  pnlUsd,
  rateReductionSize,
  stockReductionSize,
  yen,
  type RateReductionInput,
  type StockReductionInput,
} from '../src/index.ts'

const FX = yen('159.73')
const FX_FLOOR = 1_469_516n

describe('how much to take off an under-margined stock position', () => {
  // 300 shares long from 3,418, with exactly the margin that reaches 2,718 at the FX floor.
  const today = { lowPx: yen(2_718), highPx: yen(4_118) }
  const margin = adverseLossUsd('long', 300n, yen(3_418), today, FX_FLOOR)
  const position: StockReductionInput = {
    side: 'long',
    size: 300n,
    entryPx: yen(3_418),
    margin,
    band: today,
    fxFloorPx: FX_FLOOR,
    pricePx: yen(3_300),
    fxPx: FX,
    feeBps: 50n,
    lot: 100n,
  }

  it('is nothing while the margin reaches the far end of the band', () => {
    expect(stockReductionSize(position)).toBe(0n)
  })

  it('is the smallest number of board lots after which the rest can cross the band again', () => {
    // Tomorrow's band rests on a close of 3,300: its low end is 2,600, 118 yen further than the margin reaches.
    const tomorrow = { lowPx: yen(2_600), highPx: yen(4_000) }
    const size = stockReductionSize({ ...position, band: tomorrow })
    expect(size).toBe(100n)

    // The rest holds: the margin, less the loss and the fee on what was sold, covers 200 shares to 2,600.
    const loss = -pnlUsd('long', 100n, yen(3_418), yen(3_300), FX)
    const fee = (notionalUsd(100n, yen(3_300), FX) * 50n) / 10_000n
    expect(margin - loss - fee).toBeGreaterThanOrEqual(
      adverseLossUsd('long', 200n, yen(3_418), tomorrow, FX_FLOOR),
    )
  })

  it('grows with how far short the margin is, up to the whole position', () => {
    const far = { lowPx: yen(2_300), highPx: yen(3_700) }
    expect(stockReductionSize({ ...position, band: far })).toBe(200n)
    const veryFar = { lowPx: yen(1_500), highPx: yen(3_500) }
    expect(stockReductionSize({ ...position, band: veryFar })).toBe(300n)
  })

  it('takes a position of less than a board lot as a whole', () => {
    const small = {
      ...position,
      size: 60n,
      margin: adverseLossUsd('long', 60n, yen(3_418), today, FX_FLOOR),
    }
    expect(stockReductionSize({ ...small, band: { lowPx: yen(2_600), highPx: yen(4_000) } })).toBe(
      60n,
    )
    expect(stockReductionSize(small)).toBe(0n)
  })

  it('works the same way for a short, against the upper end', () => {
    const shortMargin = adverseLossUsd('short', 300n, yen(3_418), today, FX_FLOOR)
    const short: StockReductionInput = {
      ...position,
      side: 'short',
      margin: shortMargin,
      pricePx: yen(3_500),
    }
    expect(stockReductionSize(short)).toBe(0n)
    expect(stockReductionSize({ ...short, band: { lowPx: yen(2_800), highPx: yen(4_200) } })).toBe(
      100n,
    )
  })
})

describe('how much to take off a position in the index below maintenance', () => {
  // Ten units long from 65,000 with 12% margin. Maintenance is 6%, and a reduction restores 9%.
  const notional = notionalUsd(10n, yen(65_000), FX)
  const position: RateReductionInput = {
    side: 'long',
    size: 10n,
    entryPx: yen(65_000),
    margin: (notional * 1_200n) / 10_000n,
    pricePx: yen(65_000),
    fxPx: FX,
    maintenanceBps: 600n,
    restoreBps: 900n,
    feeBps: 50n,
    step: 1n,
  }

  it('is nothing while the equity is above maintenance', () => {
    expect(rateReductionSize(position)).toBe(0n)
    // 6% down: equity is 6% of the entry notional, and 6.38% of what the position is worth now.
    expect(rateReductionSize({ ...position, pricePx: yen(61_100) })).toBe(0n)
  })

  it('brings the rest back to the restore level with the fewest units', () => {
    // 6.5% down: equity is 5.5% of the entry notional and 5.88% of the current one. Below 6%.
    const down = { ...position, pricePx: yen(60_775) }
    const equity = equityAt('long', 10n, yen(65_000), position.margin, yen(60_775), FX)
    expect(equity).toBeLessThan((notionalUsd(10n, yen(60_775), FX) * 600n) / 10_000n)
    // 5.5% of the entry notional must be 9% of what is left: at most 6.5 units may stay.
    expect(rateReductionSize(down)).toBe(4n)
  })

  it('takes the whole position when nothing less restores it', () => {
    expect(rateReductionSize({ ...position, pricePx: yen(57_500) })).toBe(10n)
  })

  it('works in the steps the symbol trades in', () => {
    const fx: RateReductionInput = {
      side: 'short',
      size: 10_000n,
      entryPx: FX,
      margin: 400_000_000n,
      pricePx: yen('163.30'),
      fxPx: yen('163.30'),
      maintenanceBps: 200n,
      restoreBps: 300n,
      feeBps: 50n,
      step: 100n,
    }
    const size = rateReductionSize(fx)
    expect(size).toBeGreaterThan(0n)
    expect(size % 100n).toBe(0n)
    expect(size).toBeLessThan(10_000n)
  })
})

describe('a position with nothing left at the limit', () => {
  it('is one whose loss there is its whole margin or more', () => {
    // Short 100 from 3,418 with 476.55 of margin. At 4,118 the loss is 438.24; at 4,818 it is 876.48.
    expect(nothingLeftAt('short', 100n, yen(3_418), 476_547_049n, yen(4_118), FX)).toBe(false)
    expect(nothingLeftAt('short', 100n, yen(3_418), 476_547_049n, yen(4_818), FX)).toBe(true)
    expect(nothingLeftAt('long', 100n, yen(3_418), 476_547_049n, yen(2_218), FX)).toBe(true)
    // Exactly the margin: nothing is left.
    const loss = -pnlUsd('short', 100n, yen(3_418), yen(4_118), FX)
    expect(nothingLeftAt('short', 100n, yen(3_418), loss, yen(4_118), FX)).toBe(true)
  })
})
