import { STARTING_VALUES } from './risk-params.ts'
import type { TickTableId } from './tick-tables.ts'
import { yen, type Px } from './units.ts'

/**
 * The twelve instruments of the demo.
 *
 * Company names label simulated reference instruments. They say what a simulated price
 * path refers to and imply no affiliation with, or endorsement by, any company. Seed
 * prices are static numbers. No market data feed is connected: everything after the
 * seed is simulated.
 */

interface InstrumentBase {
  /** The id the contracts use. */
  readonly id: number
  readonly code: string
  readonly name: string
  /** Where the simulated price starts, in JPY x 1e4. */
  readonly seedPx: Px
  /** Order sizes are multiples of this many units. */
  readonly sizeStep: bigint
}

export interface FxInstrument extends InstrumentBase {
  /** One unit is 1 USD. Near 24-hour. */
  readonly kind: 'fx'
  readonly marginBps: bigint
  readonly scenarioGapBps: bigint
  readonly bandBps: bigint
}

export interface IndexInstrument extends InstrumentBase {
  /** One unit is JPY 1 times the index level. Quoted off a simulated futures price. */
  readonly kind: 'index'
  readonly marginBps: bigint
  readonly scenarioGapBps: bigint
  readonly bandBps: bigint
}

export interface StockInstrument extends InstrumentBase {
  /** One unit is one share. Odd lots are allowed; hedges go out in board lots. */
  readonly kind: 'stock'
  readonly tickTable: TickTableId
}

export type Instrument = FxInstrument | IndexInstrument | StockInstrument

export const USD_JPY: FxInstrument = {
  id: 1,
  kind: 'fx',
  code: 'USDJPY',
  name: 'USD/JPY',
  seedPx: yen('159.73'),
  sizeStep: 100n,
  ...STARTING_VALUES.usdJpy,
}

export const JAPAN_225: IndexInstrument = {
  id: 2,
  kind: 'index',
  code: 'JP225',
  name: 'Japan 225',
  // An illustrative level, not an index quote.
  seedPx: yen(65_000),
  sizeStep: 1n,
  ...STARTING_VALUES.japan225,
}

const stock = (id: number, code: string, name: string, seedYen: string): StockInstrument => ({
  id,
  kind: 'stock',
  code,
  name,
  seedPx: yen(seedYen),
  sizeStep: 1n,
  tickTable: 'narrow',
})

export const STOCKS: readonly StockInstrument[] = [
  stock(3, '7203', 'Toyota Motor', '3418'),
  stock(4, '6758', 'Sony Group', '4353'),
  stock(5, '8306', 'Mitsubishi UFJ Financial Group', '3475'),
  stock(6, '8316', 'Sumitomo Mitsui Financial Group', '3275'),
  stock(7, '8411', 'Mizuho Financial Group', '8020'),
  stock(8, '9984', 'SoftBank Group', '3547'),
  stock(9, '6501', 'Hitachi', '4962'),
  stock(10, '7011', 'Mitsubishi Heavy Industries', '2920.5'),
  stock(11, '7974', 'Nintendo', '8773'),
  stock(12, '285A', 'Kioxia Holdings', '9091'),
]

export const INSTRUMENTS: readonly Instrument[] = [USD_JPY, JAPAN_225, ...STOCKS]
