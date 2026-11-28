/**
 * Prints the caps of the ten seed prices next to the reference values, and what rounding
 * limit prices to the tick changes. Run with `pnpm --filter @desk/params run report`.
 */
import {
  boardLots,
  BPS,
  budgetsUsd,
  capAtFullLeverage,
  capPerSideUsd,
  formatYen,
  Fr,
  INSTRUMENTS,
  MIN_PRICE_PX,
  OutOfTableError,
  percentBand,
  RISK,
  scenarioGaps,
  STARTING_VALUES,
  STOCKS,
  tickSize,
  USD_JPY,
  USD_UNITS,
  type Fraction,
  type Px,
  yen,
} from '../src/index.ts'
import reference from '../vectors/caps.reference.json' with { type: 'json' }
import { buildTickCaps, setTotals } from './vectors.ts'

const budgetUsd = budgetsUsd().singleSymbolUsd
const usd = (value: number | bigint): string => Number(value).toLocaleString('en-US')
const row = (cells: (string | number)[], widths: number[]): string =>
  cells.map((cell, i) => String(cell).padStart(widths[i] ?? 0)).join('  ')

console.log('1. Reference caps (limit prices not rounded): reference value / computed value\n')
const w1 = [5, 8, 15, 17, 17, 21, 9]
console.log(row(['code', 'seed', 'imBps', 'gap up bps', 'gap down bps', 'cap USD', 'lots'], w1))
let mismatches = 0
for (const expected of reference.stocks) {
  const stock = STOCKS.find((candidate) => candidate.code === expected.code)
  if (!stock) throw new Error(`no instrument ${expected.code}`)
  const gaps = scenarioGaps(stock.seedPx, 'narrow', 'none').single
  const cap = capPerSideUsd(stock.seedPx, 'narrow', 'none', budgetUsd)
  const computed = {
    gapUp: Number(Fr.scaled(gaps.up, BPS)),
    gapDown: Number(Fr.scaled(gaps.down, BPS)),
    cap: Number(Fr.nearest(cap)),
    lots: Number(boardLots(cap, stock.seedPx, RISK.jpyPerUsdForCaps)),
  }
  if (
    computed.gapUp !== expected.singleGapUpBps ||
    computed.gapDown !== expected.singleGapDownBps ||
    computed.cap !== expected.capUsd ||
    computed.lots !== expected.lots
  ) {
    mismatches += 1
  }
  console.log(
    row(
      [
        expected.code,
        expected.seedYen,
        expected.imBps,
        `${expected.singleGapUpBps} / ${computed.gapUp}`,
        `${expected.singleGapDownBps} / ${computed.gapDown}`,
        `${usd(expected.capUsd)} / ${usd(computed.cap)}`,
        `${expected.lots} / ${computed.lots}`,
      ],
      w1,
    ),
  )
}
console.log(`\n   rows that differ from the reference: ${mismatches}`)

console.log('\n2. Limit prices rounded to the tick (the live path) against unrounded\n')
const w2 = [5, 8, 21, 21, 21, 9]
console.log(
  row(['code', 'seed', 'day-1 limit up', 'day-2 limit up', 'cap USD', 'lots'], w2) +
    '    (unrounded / rounded)',
)
for (const stock of buildTickCaps().stocks) {
  const changed = stock.tick.up1Yen !== stock.unrounded.up1Yen
  console.log(
    row(
      [
        stock.code,
        stock.seedYen,
        `${stock.unrounded.up1Yen} / ${stock.tick.up1Yen}`,
        `${stock.unrounded.up2Yen} / ${stock.tick.up2Yen}`,
        `${usd(stock.unrounded.capUsd)} / ${usd(stock.tick.capUsd)}`,
        `${stock.unrounded.lots} / ${stock.tick.lots}`,
      ],
      w2,
    ) + (changed ? '    limit prices moved' : ''),
  )
}

console.log('\n3. The whole set with every cap full, in USD (unrounded / rounded)\n')
const raw = setTotals('none')
const tick = setTotals('tick')
const totals: [string, number, number][] = [
  ['sum of caps', raw.sumOfCapsUsd, tick.sumOfCapsUsd],
  ['one symbol, worst case', raw.singleSymbolWorstCaseUsd, tick.singleSymbolWorstCaseUsd],
  ['all ten lock up for two days', raw.allTenUpTwoDaysUsd, tick.allTenUpTwoDaysUsd],
  ['all ten lock down for two days', raw.allTenDownTwoDaysUsd, tick.allTenDownTwoDaysUsd],
  ['worst two in the disaster case', raw.worstTwoDisasterUsd, tick.worstTwoDisasterUsd],
]
for (const [label, a, b] of totals) {
  console.log(`   ${label.padEnd(32)} ${usd(a).padStart(10)} / ${usd(b).padStart(10)}`)
}
console.log(
  `   budgets: single symbol ${usd(budgetUsd)}, disaster and same direction ${usd(budgetsUsd().disasterUsd)}`,
)

console.log('\n4. Every base on the narrow grid: how much rounding can lower a cap\n')
let compared = 0
let lower = 0
let worst: { basePx: Px; ratio: Fraction } | null = null
// Every tick up to 150,000 yen. The rows above are checked at their edges by the tests.
for (let px = MIN_PRICE_PX; px < yen(150_000); px += tickSize(px + 1n, 'narrow')) {
  let capRaw: Fraction
  try {
    capRaw = capPerSideUsd(px, 'narrow', 'none', budgetUsd)
  } catch (error) {
    if (error instanceof OutOfTableError) continue
    throw error
  }
  const ratio = Fr.div(capPerSideUsd(px, 'narrow', 'tick', budgetUsd), capRaw)
  compared += 1
  if (Fr.compare(ratio, { num: 1n, den: 1n }) < 0n) {
    lower += 1
    if (worst === null || Fr.compare(ratio, worst.ratio) < 0n) worst = { basePx: px, ratio }
  }
}
console.log(`   bases compared: ${usd(compared)}`)
console.log(`   bases whose cap is lower with rounding: ${usd(lower)}`)
if (worst !== null) {
  const cut = (1 - Fr.toNumber(worst.ratio)) * 100
  console.log(`   largest cut: ${cut.toFixed(3)}% at a base of ${formatYen(worst.basePx)} yen`)
}
console.log('   no base has a higher cap with rounding (a test checks this)')

console.log(
  '\n5. Caps on the live path at the seed prices: by the count of the contracts / by the count of the risk kernel\n',
)
console.log(
  '   The kernel adds an allowance for the cost of closing to every scenario loss, so it refuses first.\n',
)
const fxPx = USD_JPY.seedPx
const fxFloorPx = percentBand(fxPx, USD_JPY.bandBps).lowPx
const w5 = [7, 19, 25, 23, 11]
console.log(row(['code', 'units', 'notional USD', 'one lot counts', 'cut'], w5))
const whole = (amount: bigint): string => usd((amount + USD_UNITS / 2n) / USD_UNITS)
const cents = (amount: bigint): string => (Number(amount / 10_000n) / 100).toFixed(2)
for (const instrument of INSTRUMENTS) {
  const rate = instrument.kind === 'fx' ? instrument.seedPx : fxPx
  const capOf = (closingBps: bigint) =>
    capAtFullLeverage(
      instrument,
      instrument.seedPx,
      rate,
      fxFloorPx,
      budgetUsd * USD_UNITS,
      closingBps,
    )
  const contracts = capOf(0n)
  const kernel = capOf(STARTING_VALUES.closingAllowanceBps[instrument.kind])
  const cut = (1 - Number(kernel.units) / Number(contracts.units)) * 100
  console.log(
    row(
      [
        instrument.code,
        `${usd(contracts.units)} / ${usd(kernel.units)}`,
        `${whole(contracts.notional)} / ${whole(kernel.notional)}`,
        `${cents(contracts.perLot)} / ${cents(kernel.perLot)}`,
        `${cut.toFixed(2)}%`,
      ],
      w5,
    ),
  )
}
