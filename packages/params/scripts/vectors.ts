/**
 * Builds the generated test vectors. `generate-vectors.ts` writes them to `vectors/`,
 * a test checks that the files on disk match, and the Foundry tests read the same files.
 */
import {
  APP_NAME,
  averageEntryPx,
  band,
  bankruptcyPriceAtFx,
  boardLots,
  BPS,
  budgetsUsd,
  capPerSideUsd,
  clockAt,
  DAILY_LIMIT_TIERS,
  dailyLimit,
  deploymentParams,
  floorToTick,
  formatYen,
  Fr,
  inDaySession,
  initialMarginBps,
  JAPAN_225,
  lockPath,
  MIN_PRICE_PX,
  minMarginBps,
  notionalUsd,
  onchainSymbols,
  percentBand,
  pnlUsd,
  rateUsageUsd,
  PX_PER_YEN,
  requiredMarginUsd,
  RISK,
  scenarioGaps,
  scenarioPrices,
  scenarioRange,
  shareUp,
  singleSymbolMoveBps,
  STOCKS,
  STARTING_VALUES,
  stockCountUsd,
  stockUsageUsd,
  TICK_TABLE_IDS,
  tickSize,
  tickTableSetOn,
  USD_JPY,
  yen,
  type Band,
  type MarginTerms,
  type PositionSide,
  type Px,
  type Rounding,
  type TickTableId,
} from '../src/index.ts'

/** The order fixes the number each table has in the contracts. */
export const TABLE_IDS = TICK_TABLE_IDS

/** A price far above the last row of every table: the tables have no upper end. */
const FAR_ABOVE_PX = yen(900_000_000)

const byValue = (a: Px, b: Px): number => (a < b ? -1 : a > b ? 1 : 0)

/** A small fixed-seed generator, so the vectors are the same on every run. */
function lcg(seed: number): () => bigint {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return BigInt(state)
  }
}

/** Bases worth testing: every table edge, the seeds, the published examples, and random ones. */
function candidateBases(table: TickTableId, tableIndex: number): Px[] {
  const bases = new Set<Px>()
  const add = (px: Px): void => {
    if (px >= MIN_PRICE_PX) bases.add(px)
  }
  const addAround = (edgePx: Px): void => {
    add(edgePx - tickSize(edgePx, table))
    add(edgePx)
    add(edgePx + tickSize(edgePx + 1n, table))
  }

  add(MIN_PRICE_PX)
  add(MIN_PRICE_PX + tickSize(MIN_PRICE_PX + 1n, table))
  for (const tier of DAILY_LIMIT_TIERS) {
    if (tier.belowYen !== null) addAround(yen(tier.belowYen))
  }
  add(FAR_ABOVE_PX)
  for (const tier of tickTableSetOn('2026-11-14').tables[table]) {
    if (tier.upToYen !== null) addAround(yen(tier.upToYen))
  }
  for (const stock of STOCKS) add(stock.seedPx)
  // Bases of the published limit examples and of the regression shapes, and a few tiny prices.
  const fixed = ['4685', '3775', '9251', '2648.5', '7751', '5784', '508', '3623', '4461', '7147']
  const tiny = ['7769', '3465', '8001', '20', '29.9', '30', '31', '45.5', '60', '61', '99.9']
  for (const value of [...fixed, ...tiny]) add(yen(value))

  const next = lcg(0x5eed + tableIndex)
  for (const tier of DAILY_LIMIT_TIERS) {
    const fromPx = tier.fromYen === 0 ? MIN_PRICE_PX : yen(tier.fromYen)
    // The last row has no upper end: its random bases come from a stretch as wide as its lower end.
    const widthPx = tier.belowYen === null ? fromPx : yen(tier.belowYen) - fromPx
    for (let i = 0; i < 8; i += 1) add(floorToTick(fromPx + (next() % widthPx), table))
    for (let i = 0; i < 2; i += 1) add(fromPx + (next() % widthPx))
  }
  return [...bases].sort(byValue)
}

function tickPrices(table: TickTableId): Px[] {
  const prices = new Set<Px>([1n, MIN_PRICE_PX, FAR_ABOVE_PX])
  for (const tier of tickTableSetOn('2026-11-14').tables[table]) {
    if (tier.upToYen === null) continue
    const edgePx = yen(tier.upToYen)
    prices.add(edgePx - 1n)
    prices.add(edgePx)
    prices.add(edgePx + 1n)
  }
  return [...prices].sort(byValue)
}

export function buildBandCases() {
  const bandCases = {
    basePx: [] as number[],
    table: [] as number[],
    limitPx: [] as number[],
    lowPx: [] as number[],
    highPx: [] as number[],
    lowExpandedPx: [] as number[],
    highExpandedPx: [] as number[],
    imBps: [] as number[],
  }
  const scenarioCases = {
    basePx: [] as number[],
    table: [] as number[],
    singleUpPx: [] as number[],
    singleDownPx: [] as number[],
    singleUpBps: [] as number[],
    singleDownBps: [] as number[],
    disasterUpPx: [] as number[],
    disasterDownPx: [] as number[],
  }
  const tickCases = { pricePx: [] as number[], table: [] as number[], tickPx: [] as number[] }

  TABLE_IDS.forEach((table, tableIndex) => {
    for (const basePx of candidateBases(table, tableIndex)) {
      const normal = band(basePx, table)
      bandCases.basePx.push(Number(basePx))
      bandCases.table.push(tableIndex)
      bandCases.limitPx.push(Number(dailyLimit(basePx)))
      bandCases.lowPx.push(Number(normal.lowPx))
      bandCases.highPx.push(Number(normal.highPx))
      bandCases.lowExpandedPx.push(Number(band(basePx, table, 'down').lowPx))
      bandCases.highExpandedPx.push(Number(band(basePx, table, 'up').highPx))
      bandCases.imBps.push(Number(initialMarginBps(basePx)))
      // The table has every row the exchange publishes, so the two-day path of every base stays inside it.
      const moves = singleSymbolMoveBps(basePx, table)
      const prices = scenarioPrices(basePx, table, 'tick').single
      const disaster = scenarioPrices(basePx, table, 'tick').disaster
      scenarioCases.disasterUpPx.push(Number(disaster.up - basePx))
      scenarioCases.disasterDownPx.push(Number(basePx - disaster.down))
      scenarioCases.basePx.push(Number(basePx))
      scenarioCases.table.push(tableIndex)
      scenarioCases.singleUpPx.push(Number(prices.up - basePx))
      scenarioCases.singleDownPx.push(Number(basePx - prices.down))
      scenarioCases.singleUpBps.push(Number(moves.up))
      scenarioCases.singleDownBps.push(Number(moves.down))
    }
    for (const pricePx of tickPrices(table)) {
      tickCases.pricePx.push(Number(pricePx))
      tickCases.table.push(tableIndex)
      tickCases.tickPx.push(Number(tickSize(pricePx, table)))
    }
  })

  return {
    description:
      'Generated by packages/params (pnpm vectors). Do not edit. Prices are JPY x 1e4. ' +
      'Each group is a set of parallel arrays: entry i of every array belongs to case i. ' +
      'The TypeScript tests check that this file matches the implementation; the Foundry ' +
      'tests check that LimitTable.sol returns the same numbers.',
    tickTables: TABLE_IDS,
    band: bandCases,
    scenario: scenarioCases,
    tick: tickCases,
    outOfTable: {
      basePx: [0n, 1n, MIN_PRICE_PX - 1n].map(Number),
    },
  }
}

function capsRow(basePx: Px, table: TickTableId, rounding: Rounding, budgetUsd: bigint) {
  const path = lockPath(basePx, table, rounding)
  const gaps = scenarioGaps(basePx, table, rounding)
  const cap = capPerSideUsd(basePx, table, rounding, budgetUsd)
  return {
    up1Yen: formatYen(path.up1Px),
    up2Yen: formatYen(path.up2Px),
    dn1Yen: formatYen(path.dn1Px),
    dn2Yen: formatYen(path.dn2Px),
    singleGapUpBps: Number(Fr.scaled(gaps.single.up, BPS)),
    singleGapDownBps: Number(Fr.scaled(gaps.single.down, BPS)),
    capUsd: Number(Fr.nearest(cap)),
    lots: Number(boardLots(cap, basePx, RISK.jpyPerUsdForCaps)),
  }
}

/** What the whole set costs in each scenario when every cap is full. All in USD, to the nearest. */
export function setTotals(rounding: Rounding) {
  const budgetUsd = budgetsUsd().singleSymbolUsd
  let sumOfCaps = Fr.zero
  let allUp = Fr.zero
  let allDown = Fr.zero
  const disaster: { code: string; usd: bigint }[] = []
  const single: bigint[] = []
  for (const stock of STOCKS) {
    const cap = capPerSideUsd(stock.seedPx, stock.tickTable, rounding, budgetUsd)
    const gaps = scenarioGaps(stock.seedPx, stock.tickTable, rounding)
    sumOfCaps = Fr.add(sumOfCaps, cap)
    allUp = Fr.add(allUp, Fr.mul(cap, gaps.sameDirection.up))
    allDown = Fr.add(allDown, Fr.mul(cap, gaps.sameDirection.down))
    single.push(Fr.nearest(Fr.mul(cap, Fr.max(gaps.single.up, gaps.single.down))))
    disaster.push({
      code: stock.code,
      usd: Fr.nearest(Fr.mul(cap, Fr.max(gaps.disaster.up, gaps.disaster.down))),
    })
  }
  disaster.sort((a, b) => byValue(b.usd, a.usd))
  const [worst, second] = disaster
  if (!worst || !second) throw new Error('the set needs at least two stocks')
  return {
    sumOfCapsUsd: Number(Fr.nearest(sumOfCaps)),
    singleSymbolWorstCaseUsd: Number(single.reduce((a, b) => (a > b ? a : b))),
    allTenUpTwoDaysUsd: Number(Fr.nearest(allUp)),
    allTenDownTwoDaysUsd: Number(Fr.nearest(allDown)),
    worstTwoDisasterUsd: Number(worst.usd + second.usd),
    worstDisasterCode: worst.code,
    worstDisasterUsd: Number(worst.usd),
    otherDisasterUsd: Number(second.usd),
  }
}

export function buildTickCaps() {
  const budgetUsd = budgetsUsd().singleSymbolUsd
  return {
    description:
      'Generated by packages/params (pnpm vectors). Do not edit. The reference caps recomputed ' +
      'with limit prices rounded to the tick, as the live path computes them, next to the ' +
      'unrounded values. Gaps are basis points of notional to the nearest; caps are USD to the ' +
      'nearest; lots are whole board lots.',
    capitalUsd: Number(RISK.capitalUsd),
    singleSymbolBudgetUsd: Number(budgetUsd),
    jpyPerUsd: Number(RISK.jpyPerUsdForCaps),
    stocks: STOCKS.map((stock) => ({
      code: stock.code,
      seedYen: formatYen(stock.seedPx),
      limitYen: Number(dailyLimit(stock.seedPx) / PX_PER_YEN),
      imBps: Number(initialMarginBps(stock.seedPx)),
      tick: capsRow(stock.seedPx, stock.tickTable, 'tick', budgetUsd),
      unrounded: capsRow(stock.seedPx, stock.tickTable, 'none', budgetUsd),
    })),
    totals: { tick: setTotals('tick'), unrounded: setTotals('none') },
  }
}

/** JSON with two-space indentation, except that arrays of numbers and strings stay on one line. */
export function toJson(value: unknown): string {
  const text = JSON.stringify(value, null, 2)
  return (
    text.replace(/\[\n\s+([^[\]{}]*?)\n\s+\]/g, (_match, inner: string) => {
      return `[${inner.split(/,\n\s+/).join(', ')}]`
    }) + '\n'
  )
}

const SIDES: readonly PositionSide[] = ['long', 'short']

/** The currency pair's band on a day whose base is its seed: every FX rate a fill may carry. */
function fxBand(): Band {
  return percentBand(USD_JPY.seedPx, USD_JPY.bandBps)
}

/**
 * Cases for the settlement arithmetic. `DeskMath.sol` must return the same numbers.
 * Sides are 0 for long and 1 for short. Amounts are collateral with six decimals.
 */
export function buildSettlementCases() {
  const fx = fxBand()
  const fxRates = [USD_JPY.seedPx, fx.lowPx, fx.highPx]
  const sizes = [1n, 100n, 12_345n]
  const next = lcg(0xde5c)

  const stock = {
    side: [] as number[],
    size: [] as number[],
    entryPx: [] as number[],
    fxPx: [] as number[],
    fxFloorPx: [] as number[],
    lowPx: [] as number[],
    highPx: [] as number[],
    nextLowPx: [] as number[],
    nextHighPx: [] as number[],
    imBps: [] as number[],
    scenarioLowPx: [] as number[],
    scenarioHighPx: [] as number[],
    notional: [] as number[],
    required: [] as number[],
    minMarginBps: [] as number[],
    usageAtRequired: [] as number[],
    disasterLowPx: [] as number[],
    disasterHighPx: [] as number[],
    countAtRequired: [] as number[],
    disasterCountAtRequired: [] as number[],
  }
  for (const instrument of STOCKS) {
    const dayBand = band(instrument.seedPx, instrument.tickTable)
    const imBps = initialMarginBps(instrument.seedPx)
    const scenario = scenarioRange(instrument.seedPx, instrument.tickTable)
    const widthPx = dayBand.highPx - dayBand.lowPx
    const entries = [
      dayBand.lowPx,
      instrument.seedPx,
      dayBand.highPx,
      floorToTick(dayBand.lowPx + (next() % widthPx), instrument.tickTable),
      floorToTick(dayBand.lowPx + (next() % widthPx), instrument.tickTable),
    ]
    // Tomorrow's band as it would be announced from a close at either end of today's.
    const nextBands: (Band | undefined)[] = [
      undefined,
      band(dayBand.lowPx, instrument.tickTable),
      band(dayBand.highPx, instrument.tickTable),
    ]
    let variant = 0
    for (const side of SIDES) {
      for (const entryPx of entries) {
        for (const fxPx of fxRates) {
          const size = sizes[variant % sizes.length] ?? 1n
          const nextBand = nextBands[variant % nextBands.length]
          variant += 1
          const terms: MarginTerms = {
            bandRule: true,
            imBps,
            band: dayBand,
            fxFloorPx: fx.lowPx,
            ...(nextBand ? { nextBand } : {}),
          }
          const notional = notionalUsd(size, entryPx, fxPx)
          const required = requiredMarginUsd(side, size, entryPx, notional, terms)
          stock.side.push(side === 'long' ? 0 : 1)
          stock.size.push(Number(size))
          stock.entryPx.push(Number(entryPx))
          stock.fxPx.push(Number(fxPx))
          stock.fxFloorPx.push(Number(fx.lowPx))
          stock.lowPx.push(Number(dayBand.lowPx))
          stock.highPx.push(Number(dayBand.highPx))
          stock.nextLowPx.push(Number(nextBand?.lowPx ?? 0n))
          stock.nextHighPx.push(Number(nextBand?.highPx ?? 0n))
          stock.imBps.push(Number(imBps))
          stock.scenarioLowPx.push(Number(scenario.lowPx))
          stock.scenarioHighPx.push(Number(scenario.highPx))
          stock.notional.push(Number(notional))
          stock.required.push(Number(required))
          stock.minMarginBps.push(Number(minMarginBps(side, size, entryPx, fxPx, terms)))
          stock.usageAtRequired.push(
            Number(stockUsageUsd(side, size, entryPx, scenario, fxPx, required)),
          )
          // The count by sides: with the allowance for closing. In the single-symbol scenario it is counted
          // at the upper price for both sides, in the disaster scenario where the position loses.
          const closingBps = STARTING_VALUES.closingAllowanceBps.stock
          const disaster = scenarioPrices(instrument.seedPx, instrument.tickTable, 'tick').disaster
          const disasterRange = { lowPx: disaster.down, highPx: disaster.up }
          stock.disasterLowPx.push(Number(disaster.down))
          stock.disasterHighPx.push(Number(disaster.up))
          stock.countAtRequired.push(
            Number(
              stockCountUsd(
                side,
                size,
                entryPx,
                required,
                scenario,
                scenario.highPx,
                fxPx,
                closingBps,
              ),
            ),
          )
          stock.disasterCountAtRequired.push(
            Number(
              stockCountUsd(
                side,
                size,
                entryPx,
                required,
                disasterRange,
                side === 'long' ? disaster.down : disaster.up,
                fxPx,
                closingBps,
              ),
            ),
          )
        }
      }
    }
  }

  const percent = {
    size: [] as number[],
    pricePx: [] as number[],
    fxPx: [] as number[],
    imBps: [] as number[],
    scenarioBps: [] as number[],
    mmBps: [] as number[],
    notional: [] as number[],
    required: [] as number[],
    usage: [] as number[],
  }
  for (const instrument of [USD_JPY, JAPAN_225]) {
    const mmBps = onchainSymbols().find((symbol) => symbol.code === instrument.code)?.mmBps ?? 0n
    const dayBand = percentBand(instrument.seedPx, instrument.bandBps)
    for (const pricePx of [dayBand.lowPx, instrument.seedPx, dayBand.highPx]) {
      for (const fxPx of fxRates) {
        for (const size of [
          instrument.sizeStep,
          instrument.sizeStep * 37n,
          instrument.sizeStep * 1_000n,
        ]) {
          const notional = notionalUsd(size, pricePx, fxPx)
          const required = shareUp(notional, instrument.marginBps)
          percent.size.push(Number(size))
          percent.pricePx.push(Number(pricePx))
          percent.fxPx.push(Number(fxPx))
          percent.imBps.push(Number(instrument.marginBps))
          percent.scenarioBps.push(Number(instrument.scenarioGapBps))
          percent.mmBps.push(Number(mmBps))
          percent.notional.push(Number(notional))
          percent.required.push(Number(required))
          percent.usage.push(Number(rateUsageUsd(notional, instrument.scenarioGapBps, mmBps)))
        }
      }
    }
  }

  const pnl = {
    side: [] as number[],
    size: [] as number[],
    entryPx: [] as number[],
    exitPx: [] as number[],
    fxPx: [] as number[],
    pnl: [] as number[],
  }
  const average = {
    side: [] as number[],
    size: [] as number[],
    entryPx: [] as number[],
    addSize: [] as number[],
    pricePx: [] as number[],
    averagePx: [] as number[],
  }
  const bankruptcy = {
    side: [] as number[],
    size: [] as number[],
    entryPx: [] as number[],
    margin: [] as number[],
    fxPx: [] as number[],
    pricePx: [] as number[],
  }
  for (const instrument of STOCKS) {
    const dayBand = band(instrument.seedPx, instrument.tickTable)
    const widthPx = dayBand.highPx - dayBand.lowPx
    for (const side of SIDES) {
      for (let i = 0; i < 4; i += 1) {
        const entryPx = floorToTick(dayBand.lowPx + (next() % widthPx), instrument.tickTable)
        const exitPx = floorToTick(dayBand.lowPx + (next() % widthPx), instrument.tickTable)
        const size = 1n + (next() % 5_000n)
        const addSize = 1n + (next() % 5_000n)
        const fxPx = fx.lowPx + (next() % (fx.highPx - fx.lowPx))
        const sideId = side === 'long' ? 0 : 1
        pnl.side.push(sideId)
        pnl.size.push(Number(size))
        pnl.entryPx.push(Number(entryPx))
        pnl.exitPx.push(Number(exitPx))
        pnl.fxPx.push(Number(fxPx))
        pnl.pnl.push(Number(pnlUsd(side, size, entryPx, exitPx, fxPx)))

        average.side.push(sideId)
        average.size.push(Number(size))
        average.entryPx.push(Number(entryPx))
        average.addSize.push(Number(addSize))
        average.pricePx.push(Number(exitPx))
        average.averagePx.push(Number(averageEntryPx(side, size, entryPx, addSize, exitPx)))

        const margin = shareUp(notionalUsd(size, entryPx, fxPx), 1_000n + (next() % 4_000n))
        bankruptcy.side.push(sideId)
        bankruptcy.size.push(Number(size))
        bankruptcy.entryPx.push(Number(entryPx))
        bankruptcy.margin.push(Number(margin))
        bankruptcy.fxPx.push(Number(fxPx))
        bankruptcy.pricePx.push(Number(bankruptcyPriceAtFx(side, size, entryPx, margin, fxPx)))
      }
    }
  }

  const percentBands = {
    basePx: [] as number[],
    bandBps: [] as number[],
    lowPx: [] as number[],
    highPx: [] as number[],
  }
  for (const instrument of [USD_JPY, JAPAN_225]) {
    for (const basePx of [
      instrument.seedPx,
      instrument.seedPx + 1n,
      instrument.seedPx - 7n,
      1n,
      9_999n,
      10_001n,
    ]) {
      const result = percentBand(basePx, instrument.bandBps)
      percentBands.basePx.push(Number(basePx))
      percentBands.bandBps.push(Number(instrument.bandBps))
      percentBands.lowPx.push(Number(result.lowPx))
      percentBands.highPx.push(Number(result.highPx))
    }
  }

  // The simulated day as the contracts see it: whole seconds since the epoch.
  const session = {
    daySeconds: [] as number[],
    secondsSinceEpoch: [] as number[],
    day: [] as number[],
    daySession: [] as number[],
  }
  for (const daySeconds of [1_800, 30, 7, 86_400, 1_801, 1]) {
    const offsets = new Set<number>([
      0,
      1,
      daySeconds - 1,
      daySeconds,
      daySeconds + 1,
      3 * daySeconds + 5,
    ])
    for (const fifth of [1, 2, 3, 4]) {
      const edge = Math.floor((fifth * daySeconds) / 5)
      for (const delta of [-1, 0, 1]) offsets.add(Math.max(0, edge + delta) + 2 * daySeconds)
    }
    for (const seconds of [...offsets].sort((a, b) => a - b)) {
      const config = { epochMs: 0, daySeconds }
      const state = clockAt(seconds * 1_000, config)
      const open = state.stocks === 'open' || state.stocks === 'reduced'
      if (open !== inDaySession(seconds * 1_000, config)) {
        throw new Error(
          `the day-session rule disagrees with the phase table at ${String(seconds)} s`,
        )
      }
      session.daySeconds.push(daySeconds)
      session.secondsSinceEpoch.push(seconds)
      session.day.push(state.day)
      session.daySession.push(open ? 1 : 0)
    }
  }

  return {
    description:
      'Generated by packages/params (pnpm vectors). Do not edit. Cases for the arithmetic of the ' +
      'settlement contract. Prices and FX rates are x 1e4, amounts are collateral with six ' +
      'decimals, sides are 0 for long and 1 for short. Each group is a set of parallel arrays. ' +
      'The TypeScript tests check that this file matches the implementation; the Foundry tests ' +
      'check that DeskMath.sol and the contracts return the same numbers.',
    stock,
    percent,
    pnl,
    average,
    bankruptcy,
    percentBand: percentBands,
    session,
  }
}

/** What the deployment script reads. Symbols are parallel arrays in id order. */
export function buildDeployParams() {
  const params = deploymentParams()
  const { symbols, ...settings } = params
  return {
    description:
      'Generated by packages/params (pnpm vectors). Do not edit. The values the contracts are ' +
      'deployed with. The name is the EIP-712 domain name, which a wallet shows a client who ' +
      'signs. Amounts are collateral with six decimals, prices are JPY x 1e4. Symbol kinds ' +
      'are 1 for a stock and 2 for the index and the currency pair.',
    name: APP_NAME,
    settings: Object.fromEntries(
      Object.entries(settings).map(([key, value]) => [key, Number(value)]),
    ),
    symbols: {
      code: symbols.map((symbol) => symbol.code),
      kind: symbols.map((symbol) => symbol.kind),
      tickTable: symbols.map((symbol) => symbol.tickTable),
      imBps: symbols.map((symbol) => Number(symbol.imBps)),
      bandBps: symbols.map((symbol) => Number(symbol.bandBps)),
      scenarioBps: symbols.map((symbol) => Number(symbol.scenarioBps)),
      mmBps: symbols.map((symbol) => Number(symbol.mmBps)),
      budgetBps: symbols.map((symbol) => Number(symbol.budgetBps)),
      basePx: symbols.map((symbol) => Number(symbol.basePx)),
    },
  }
}

export const GENERATED_FILES = {
  'band-cases.generated.json': () => toJson(buildBandCases()),
  'caps-tick.generated.json': () => toJson(buildTickCaps()),
  'settlement-cases.generated.json': () => toJson(buildSettlementCases()),
  'deploy.generated.json': () => toJson(buildDeployParams()),
} as const
