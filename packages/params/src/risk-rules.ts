import { band } from './band.ts'
import type { Instrument, StockInstrument } from './instruments.ts'
import { divCeil, divFloor, maxOf, minOf } from './math.ts'
import { ONCHAIN, scenarioRange } from './onchain.ts'
import { RISK, STARTING_VALUES } from './risk-params.ts'
import { initialMarginBps, scenarioPrices, type PositionSide } from './scenarios.ts'
import { maintenanceWorthUsd } from './count.ts'
import {
  adverseLossUsd,
  notionalUsd,
  pnlUsd,
  rateUsageUsd,
  requiredMarginUsd,
  shareUp,
  toUsdUp,
  USD_UNITS,
  type MarginTerms,
  type PriceRange,
} from './settlement.ts'
import { BPS, PX_PER_YEN, type Px } from './units.ts'

/**
 * The rules of the risk kernel that are plain arithmetic: what a position would cost the
 * desk in each scenario, how much leverage still fits a budget, and how much the desk may
 * hold unhedged. The kernel and the engine both use them, each on its own data.
 *
 * Amounts are in collateral units (six decimals), prices in JPY x 1e4.
 */

/** The prices a stock is taken to in each scenario, below and above its base. */
export interface StockScenarios {
  /** Two locked days, then one and a half limits. One move for both sides, the larger: the caps are equal. */
  readonly single: PriceRange
  /** Two locked days and nothing more. */
  readonly sameDirection: PriceRange
  /** Two locked days, then the full four-times limit. */
  readonly disaster: PriceRange
}

/** @throws {OutOfTableError} if a scenario leaves the daily limit table. */
export function stockScenarios(basePx: Px, stock: StockInstrument): StockScenarios {
  const prices = scenarioPrices(basePx, stock.tickTable, 'tick')
  return {
    single: scenarioRange(basePx, stock.tickTable),
    sameDirection: { lowPx: prices.sameDirection.down, highPx: prices.sameDirection.up },
    disaster: { lowPx: prices.disaster.down, highPx: prices.disaster.up },
  }
}

/**
 * What one position would cost the desk beyond the position's margin, in each scenario.
 *
 * Every figure includes an allowance for the cost of closing: a position that the desk must
 * buy or sell back is not closed at the scenario price but a spread, some ticks and a
 * commission beyond it. The allowance is `closingBps` basis points of the position's
 * notional. The contracts count to the scenario price and no further. They are the backstop;
 * with the allowance the kernel is the stricter of the two and refuses first.
 */
export interface ScenarioLosses {
  readonly single: bigint
  readonly sameDirection: bigint
  readonly disaster: bigint
}

export const NO_LOSS: ScenarioLosses = { single: 0n, sameDirection: 0n, disaster: 0n }

const beyond = (loss: bigint, margin: bigint): bigint => maxOf(loss - margin, 0n)

/**
 * The allowance for closing a stock position at a scenario price: `closingBps` basis points
 * of what its shares are worth at `closingPx`, converted at `fxPx`, rounded up.
 */
export function stockClosingAllowanceUsd(
  size: bigint,
  closingPx: Px,
  fxPx: Px,
  closingBps: bigint,
): bigint {
  return shareUp(notionalUsd(size, closingPx, fxPx), closingBps)
}

/**
 * The price at which the cost of closing is counted in each scenario.
 *
 * In the single-symbol scenario it is the upper price for both sides. That scenario already
 * takes one move for both sides, the larger, so that long and short have the same cap. One
 * allowance for both, the larger, keeps the caps the same. In the other two scenarios a
 * position is closed where it loses: a long at the low price, a short at the high one.
 */
function closingPrices(side: PositionSide, scenarios: StockScenarios): Record<ScenarioName, Px> {
  const losingEnd = (range: PriceRange): Px => (side === 'long' ? range.lowPx : range.highPx)
  return {
    single: scenarios.single.highPx,
    sameDirection: losingEnd(scenarios.sameDirection),
    disaster: losingEnd(scenarios.disaster),
  }
}

type ScenarioName = keyof StockScenarios
const SCENARIO_NAMES = ['single', 'sameDirection', 'disaster'] as const

/** What a stock position would lose in each scenario, with the cost of closing it there, before any margin. */
function stockLossesBeforeMargin(
  side: PositionSide,
  size: bigint,
  entryPx: Px,
  scenarios: StockScenarios,
  fxPx: Px,
  closingBps: bigint,
): Record<ScenarioName, bigint> {
  const closing = closingPrices(side, scenarios)
  const lossIn = (name: ScenarioName): bigint =>
    adverseLossUsd(side, size, entryPx, scenarios[name], fxPx) +
    stockClosingAllowanceUsd(size, closing[name], fxPx, closingBps)
  return {
    single: lossIn('single'),
    sameDirection: lossIn('sameDirection'),
    disaster: lossIn('disaster'),
  }
}

/**
 * A client's stock position: the loss from its entry price to each scenario price on its
 * losing side and the cost of closing there, converted at `fxPx`, less its margin.
 * @param closingBps The allowance for the cost of closing, in basis points of the notional at the scenario price.
 */
export function stockLosses(
  side: PositionSide,
  size: bigint,
  entryPx: Px,
  margin: bigint,
  scenarios: StockScenarios,
  fxPx: Px,
  closingBps: bigint,
): ScenarioLosses {
  const losses = stockLossesBeforeMargin(side, size, entryPx, scenarios, fxPx, closingBps)
  return {
    single: beyond(losses.single, margin),
    sameDirection: beyond(losses.sameDirection, margin),
    disaster: beyond(losses.disaster, margin),
  }
}

/**
 * A client's position in the index or the currency pair: its notional times the scenario
 * move and the cost of closing, less the maintenance rate, whatever margin is posted. The
 * disaster scenario is about stocks and does not touch these two.
 * @param closingBps The allowance for the cost of closing, in basis points of the notional.
 */
export function rateLosses(
  notional: bigint,
  scenarioBps: bigint,
  maintenanceBps: bigint,
  closingBps: bigint,
): ScenarioLosses {
  const loss = rateUsageUsd(notional, scenarioBps + closingBps, maintenanceBps)
  return { single: loss, sameDirection: loss, disaster: 0n }
}

/**
 * A position of the desk's own: inventory, a takeover book, a hedge that lost its client.
 * Nothing stands behind it, so it counts in full.
 * @param size Positive is long.
 * @param markPx Where the position is carried.
 */
export function ownStockLosses(
  size: bigint,
  markPx: Px,
  scenarios: StockScenarios,
  fxPx: Px,
  closingBps: bigint,
): ScenarioLosses {
  if (size === 0n) return NO_LOSS
  const side: PositionSide = size > 0n ? 'long' : 'short'
  return stockLosses(side, size > 0n ? size : -size, markPx, 0n, scenarios, fxPx, closingBps)
}

/** The same for the index and the currency pair: the whole scenario move on its notional, and the cost of closing. */
export function ownRateLosses(
  size: bigint,
  markPx: Px,
  fxPx: Px,
  scenarioBps: bigint,
  closingBps: bigint,
): ScenarioLosses {
  if (size === 0n) return NO_LOSS
  const notional = notionalUsd(size > 0n ? size : -size, markPx, fxPx)
  return rateLosses(notional, scenarioBps, 0n, closingBps)
}

export function addLosses(a: ScenarioLosses, b: ScenarioLosses): ScenarioLosses {
  return {
    single: a.single + b.single,
    sameDirection: a.sameDirection + b.sameDirection,
    disaster: a.disaster + b.disaster,
  }
}

/**
 * The least margin with which a new stock position fits what is left of the budgets.
 *
 * More margin means less budget used: a position that does not fit at full leverage may
 * fit at a lower one. Null if it does not fit even when the margin covers the whole
 * scenario loss, which happens only when nothing at all is left.
 *
 * @param required The margin the margin rule asks for.
 * @param left What is left of each budget for this position. A negative figure means the
 * budget is already over, and then nothing fits.
 * @param closingBps The allowance for the cost of closing, as in `stockLosses`.
 */
export function leastMarginThatFits(
  side: PositionSide,
  size: bigint,
  entryPx: Px,
  scenarios: StockScenarios,
  fxPx: Px,
  required: bigint,
  left: ScenarioLosses,
  closingBps: bigint,
): bigint | null {
  if (left.single < 0n || left.sameDirection < 0n || left.disaster < 0n) return null
  const losses = stockLossesBeforeMargin(side, size, entryPx, scenarios, fxPx, closingBps)
  let least = required
  for (const name of SCENARIO_NAMES) least = maxOf(least, losses[name] - left[name])
  return least
}

/** How much of one side of a symbol fits a budget at full leverage. */
export interface FullLeverageCap {
  /** Order steps that fit: board lots of a stock, steps of the index or the currency pair. */
  readonly lots: bigint
  readonly units: bigint
  /** What those units are worth at the base price, in collateral. */
  readonly notional: bigint
  /** What one lot counts against the budget, on the side that counts more. */
  readonly perLot: bigint
}

/**
 * How many lots of one side of a symbol fit a budget, if each is opened at the day's base
 * price with the least margin the margin rule allows. Long and short get one figure: that
 * of the side whose lot counts more.
 *
 * @param fxPx The rate a fill converts at. For the currency pair it is the base price itself.
 * @param fxFloorPx The lowest rate of the day's FX band: a stock's margin reaches the far end of its band at that rate.
 * @param closingBps The allowance for the cost of closing. Zero gives the cap without it.
 */
export function capAtFullLeverage(
  instrument: Instrument,
  basePx: Px,
  fxPx: Px,
  fxFloorPx: Px,
  budget: bigint,
  closingBps: bigint,
): FullLeverageCap {
  const lot = instrument.kind === 'stock' ? RISK.boardLotShares : instrument.sizeStep
  const notional = notionalUsd(lot, basePx, fxPx)
  let perLot: bigint
  if (instrument.kind === 'stock') {
    const scenarios = stockScenarios(basePx, instrument)
    const terms: MarginTerms = {
      bandRule: true,
      imBps: initialMarginBps(basePx),
      band: band(basePx, instrument.tickTable),
      fxFloorPx,
    }
    const single = (side: PositionSide): bigint =>
      stockLosses(
        side,
        lot,
        basePx,
        requiredMarginUsd(side, lot, basePx, notional, terms),
        scenarios,
        fxPx,
        closingBps,
      ).single
    perLot = maxOf(single('long'), single('short'))
  } else {
    const maintenanceBps = divFloor(
      instrument.marginBps * ONCHAIN.maintenanceShareOfInitialBps,
      BPS,
    )
    perLot = rateLosses(notional, instrument.scenarioGapBps, maintenanceBps, closingBps).single
  }
  const lots = perLot > 0n ? divFloor(budget, perLot) : 0n
  return { lots, units: lots * lot, notional: lots * notional, perLot }
}

/** Leverage as a number with two decimals: notional over margin, rounded down. 450 is 4.5 times. */
export function leverageX100(notional: bigint, margin: bigint): bigint {
  return margin <= 0n ? 0n : divFloor(notional * 100n, margin)
}

/**
 * The most the desk may hold unhedged in one symbol, in units.
 *
 * A stock: one board lot or a million yen, whichever is smaller. The index and the
 * currency pair: a hundred thousand dollars of notional.
 */
export function inventoryCapUnits(instrument: Instrument, markPx: Px, fxPx: Px): bigint {
  if (markPx <= 0n) return 0n
  if (instrument.kind === 'stock') {
    return minOf(
      RISK.stockInventoryCapShares,
      divFloor(RISK.stockInventoryCapJpy * PX_PER_YEN, markPx),
    )
  }
  const capUsd = STARTING_VALUES.indexFxUnhedgedCapUsd
  // A unit of the currency pair is one dollar. A unit of the index is its level in yen.
  return instrument.kind === 'fx' ? capUsd : divFloor(capUsd * fxPx, markPx)
}

/** A share of an amount, rounded down: what a cap allows. */
export function shareDown(amount: bigint, bps: bigint): bigint {
  return divFloor(amount * bps, BPS)
}

// ------------------------------------------------------------------ forced reductions

/** What the contract takes out of a position's margin in a forced reduction: the loss and the fee, as far as the margin reaches. */
function marginAfterForcedReduction(
  side: PositionSide,
  reduced: bigint,
  entryPx: Px,
  margin: bigint,
  pricePx: Px,
  fxPx: Px,
  feeBps: bigint,
): bigint {
  const pnl = pnlUsd(side, reduced, entryPx, pricePx, fxPx)
  // Rounded up, as the contract rounds it: what a position owes is never understated.
  const fee = divCeil(notionalUsd(reduced, pricePx, fxPx) * feeBps, BPS)
  const taken = fee + (pnl < 0n ? -pnl : 0n)
  return taken >= margin ? 0n : margin - taken
}

/** Which band a position's margin does not reach, and by how much. */
export interface MarginShort {
  /** What the margin lacks, in collateral. Zero: it reaches every band it must. */
  readonly short: bigint
  /** The band it does not reach. Today's is named before tomorrow's. Null: none. */
  readonly of: 'today' | 'tomorrow' | null
  /** The far limit the position must reach: the lower one for a long. Zero: none. */
  readonly limitPx: Px
}

/**
 * What a position's margin lacks to cross the band it must be able to cross: today's, and
 * tomorrow's once that is announced.
 *
 * A stock position that lacks margin is reduced by the desk without an order: at once
 * against today's band, and before the close against tomorrow's. A client who adds what is
 * lacking keeps the position whole. The index and the currency pair have no such rule.
 */
export function marginShortUsd(
  side: PositionSide,
  size: bigint,
  entryPx: Px,
  margin: bigint,
  terms: MarginTerms,
): MarginShort {
  const none: MarginShort = { short: 0n, of: null, limitPx: 0n }
  if (!terms.bandRule || size <= 0n) return none
  const against = (range: PriceRange, of: 'today' | 'tomorrow'): MarginShort => ({
    short: maxOf(adverseLossUsd(side, size, entryPx, range, terms.fxFloorPx) - margin, 0n),
    of,
    limitPx: side === 'long' ? range.lowPx : range.highPx,
  })
  const today = against(terms.band, 'today')
  const tomorrow = terms.nextBand ? against(terms.nextBand, 'tomorrow') : none
  if (today.short === 0n && tomorrow.short === 0n) return none
  // What is added must reach both, so the larger of the two is what is lacking.
  const larger = tomorrow.short > today.short ? tomorrow : today
  return { ...larger, of: today.short > 0n ? 'today' : 'tomorrow' }
}

/**
 * The margin to add to a position that is short: what it lacks, and room for tomorrow's band
 * to be announced once more before the close, in whole steps. Zero for one that is not short.
 */
export function topUpUsd(lacking: MarginShort, size: bigint, fxFloorPx: Px): bigint {
  if (lacking.short <= 0n) return 0n
  const cushion = toUsdUp(
    (size * lacking.limitPx * STARTING_VALUES.topUpCushionBps) / BPS,
    fxFloorPx,
  )
  const step = STARTING_VALUES.topUpStepUsd * USD_UNITS
  return ((lacking.short + cushion) / step + 1n) * step
}

export interface StockReductionInput {
  readonly side: PositionSide
  readonly size: bigint
  readonly entryPx: Px
  readonly margin: bigint
  /** The band the position must be able to cross: today's, or the one announced for tomorrow. */
  readonly band: PriceRange
  /** The lowest FX rate the loss could be converted at. */
  readonly fxFloorPx: Px
  /** Where the reduction would be done, and the rate it converts at. */
  readonly pricePx: Px
  readonly fxPx: Px
  readonly feeBps: bigint
  /** Reductions are multiples of this many shares, but for the last of a position. */
  readonly lot: bigint
}

/**
 * The fewest shares to take off an under-margined stock position so that what is left can
 * cross the band again. Zero if the position already can.
 *
 * A forced reduction leaves the margin in the position: only the loss on what was sold and
 * the fee go. So each share taken off lowers what the rest needs while the margin shrinks
 * by less, and the smallest reduction that works is the one to do.
 */
export function stockReductionSize(input: StockReductionInput): bigint {
  const { side, size, entryPx, margin, band, fxFloorPx, lot } = input
  const needs = (held: bigint): bigint => adverseLossUsd(side, held, entryPx, band, fxFloorPx)
  if (margin >= needs(size)) return 0n
  for (let reduced = lot < size ? lot : size; reduced < size; reduced += lot) {
    const left = marginAfterForcedReduction(
      side,
      reduced,
      entryPx,
      margin,
      input.pricePx,
      input.fxPx,
      input.feeBps,
    )
    if (left >= needs(size - reduced)) return reduced
  }
  return size
}

export interface RateReductionInput {
  readonly side: PositionSide
  readonly size: bigint
  readonly entryPx: Px
  readonly margin: bigint
  readonly pricePx: Px
  readonly fxPx: Px
  /** Below this share of its notional at the price, a position may be reduced. */
  readonly maintenanceBps: bigint
  /** A reduction brings the position back to at least this share. */
  readonly restoreBps: bigint
  readonly feeBps: bigint
  /** Reductions are multiples of this many units. */
  readonly step: bigint
  /**
   * Whether this is a long in the currency pair. Its maintenance is measured on what the yen
   * it owes are worth at the price, not on the dollars it was opened for.
   */
  readonly pairLong?: boolean
}

/** A position's equity at a price: its margin with the profit or loss so far. */
export function equityAt(
  side: PositionSide,
  size: bigint,
  entryPx: Px,
  margin: bigint,
  pricePx: Px,
  fxPx: Px,
): bigint {
  return margin + pnlUsd(side, size, entryPx, pricePx, fxPx)
}

/**
 * The fewest units to take off a position in the index or the currency pair whose equity
 * has fallen below maintenance, so that the rest is back above it with room to spare.
 * Zero if the equity is not below maintenance.
 */
export function rateReductionSize(input: RateReductionInput): bigint {
  const { side, size, entryPx, margin, pricePx, fxPx, step } = input
  const equity = equityAt(side, size, entryPx, margin, pricePx, fxPx)
  const share = (held: bigint, bps: bigint): bigint =>
    divFloor(maintenanceWorthUsd(input.pairLong ?? false, held, entryPx, pricePx, fxPx) * bps, BPS)
  if (equity >= share(size, input.maintenanceBps)) return 0n
  for (let reduced = step < size ? step : size; reduced < size; reduced += step) {
    const fee = divCeil(notionalUsd(reduced, pricePx, fxPx) * input.feeBps, BPS)
    if (equity - fee >= share(size - reduced, input.restoreBps)) return reduced
  }
  return size
}

/**
 * Whether a position on the losing side of a locked stock has nothing left at the limit
 * price: its loss there is its whole margin or more. Then the desk takes it over.
 */
export function nothingLeftAt(
  side: PositionSide,
  size: bigint,
  entryPx: Px,
  margin: bigint,
  limitPx: Px,
  fxPx: Px,
): boolean {
  return pnlUsd(side, size, entryPx, limitPx, fxPx) <= -margin
}

// ------------------------------------------------------------------ the three budgets, over the whole book

/** A client's position, as the budgets see it. */
export interface BudgetPosition {
  readonly symbolId: number
  /** Units. Positive is long. */
  readonly size: bigint
  readonly entryPx: Px
  readonly margin: bigint
  /** Notional at entry, in collateral. */
  readonly notional: bigint
}

/**
 * What the budgets need to know about a symbol's day. `closingBps` is the allowance for the
 * cost of closing a position in it, in basis points of notional.
 */
export type BudgetSymbol =
  | { readonly kind: 'stock'; readonly scenarios: StockScenarios; readonly closingBps: bigint }
  | {
      readonly kind: 'rate'
      readonly scenarioBps: bigint
      readonly maintenanceBps: bigint
      readonly closingBps: bigint
    }

/** The same symbols with no allowance for closing: what the count is at the scenario prices themselves. */
export function withoutClosingAllowance(
  symbols: ReadonlyMap<number, BudgetSymbol>,
): Map<number, BudgetSymbol> {
  return new Map([...symbols].map(([id, symbol]) => [id, { ...symbol, closingBps: 0n }]))
}

export interface BudgetInputs {
  readonly symbols: ReadonlyMap<number, BudgetSymbol>
  readonly clients: readonly BudgetPosition[]
  /** What the desk holds for itself per symbol, in units, with where it is carried: inventory, takeover books, errors. */
  readonly own: readonly { readonly symbolId: number; readonly size: bigint; readonly markPx: Px }[]
  /** The rate a stock's or the index's loss converts at. For the currency pair its own mark is used. */
  readonly fxPx: Px
  /** The mark of the currency pair's symbol id, for the desk's own position in it. */
  readonly fxSymbolId: number
}

/** What a move in one direction would cost the desk in one symbol, in each scenario. */
export interface SymbolExposure {
  /** If the price goes up: shorts lose. */
  readonly up: ScenarioLosses
  /** If the price goes down: longs lose. */
  readonly down: ScenarioLosses
}

export interface BudgetFigures {
  readonly bySymbol: ReadonlyMap<number, SymbolExposure>
  /** Every symbol two limit days the same way, the index and the currency pair by their one-shot gaps. */
  readonly sameDirection: { readonly up: bigint; readonly down: bigint }
  /** The two worst stocks, each on its worse side, with the four-times limit on day 3. */
  readonly disaster: bigint
  /** The largest single-symbol figure of any symbol and side. */
  readonly worstSingle: bigint
  /** If the worst of these happened now, the desk would lose this much. */
  readonly worstCase: bigint
}

/**
 * The exact figures of the three budgets for the whole book, with today's scenario prices.
 *
 * The contracts count usage when a position is opened and never again. This is the count
 * that is made again whenever it is asked for: every position against today's scenario
 * prices, and what the desk holds for itself in full. Each symbol's allowance for the cost
 * of closing is in every figure.
 */
export function budgetFigures(inputs: BudgetInputs): BudgetFigures {
  const bySymbol = new Map<number, { up: ScenarioLosses; down: ScenarioLosses }>()
  const add = (symbolId: number, direction: 'up' | 'down', losses: ScenarioLosses): void => {
    const exposure = bySymbol.get(symbolId) ?? { up: NO_LOSS, down: NO_LOSS }
    exposure[direction] = addLosses(exposure[direction], losses)
    bySymbol.set(symbolId, exposure)
  }
  for (const position of inputs.clients) {
    const symbol = inputs.symbols.get(position.symbolId)
    if (!symbol || position.size === 0n) continue
    const isLong = position.size > 0n
    const size = isLong ? position.size : -position.size
    const losses =
      symbol.kind === 'stock'
        ? stockLosses(
            isLong ? 'long' : 'short',
            size,
            position.entryPx,
            position.margin,
            symbol.scenarios,
            inputs.fxPx,
            symbol.closingBps,
          )
        : rateLosses(
            position.notional,
            symbol.scenarioBps,
            symbol.maintenanceBps,
            symbol.closingBps,
          )
    add(position.symbolId, isLong ? 'down' : 'up', losses)
  }
  for (const position of inputs.own) {
    const symbol = inputs.symbols.get(position.symbolId)
    if (!symbol || position.size === 0n) continue
    const fxPx = position.symbolId === inputs.fxSymbolId ? position.markPx : inputs.fxPx
    const losses =
      symbol.kind === 'stock'
        ? ownStockLosses(position.size, position.markPx, symbol.scenarios, fxPx, symbol.closingBps)
        : ownRateLosses(position.size, position.markPx, fxPx, symbol.scenarioBps, symbol.closingBps)
    add(position.symbolId, position.size > 0n ? 'down' : 'up', losses)
  }

  let up = 0n
  let down = 0n
  let worstSingle = 0n
  const disasters: bigint[] = []
  for (const [symbolId, exposure] of bySymbol) {
    up += exposure.up.sameDirection
    down += exposure.down.sameDirection
    worstSingle = maxOf(worstSingle, maxOf(exposure.up.single, exposure.down.single))
    if (inputs.symbols.get(symbolId)?.kind === 'stock') {
      disasters.push(maxOf(exposure.up.disaster, exposure.down.disaster))
    }
  }
  disasters.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))
  const disaster = (disasters[0] ?? 0n) + (disasters[1] ?? 0n)
  return {
    bySymbol,
    sameDirection: { up, down },
    disaster,
    worstSingle,
    worstCase: maxOf(maxOf(worstSingle, disaster), maxOf(up, down)),
  }
}

/**
 * How much more one stock may add to the disaster scenario on its worse side before the two
 * worst together pass the budget. The stock counts with the worst of the others.
 */
export function disasterRoom(
  figures: BudgetFigures,
  symbols: ReadonlyMap<number, BudgetSymbol>,
  symbolId: number,
  budget: bigint,
): bigint {
  let worstOther = 0n
  let own = 0n
  for (const [id, exposure] of figures.bySymbol) {
    if (symbols.get(id)?.kind !== 'stock') continue
    const worse = maxOf(exposure.up.disaster, exposure.down.disaster)
    if (id === symbolId) own = worse
    else worstOther = maxOf(worstOther, worse)
  }
  return budget - worstOther - own
}
