/**
 * The values the contracts are deployed with, derived from the parameters in this
 * package. The deployment script reads them from a generated file, so the contracts and
 * the services start from the same numbers.
 */
import { percentBand } from './band.ts'
import { INSTRUMENTS, type Instrument } from './instruments.ts'
import { DEMO, RISK, RISK_TIERS, STARTING_VALUES } from './risk-params.ts'
import { scenarioPrices } from './scenarios.ts'
import { DEFAULT_SIM_DAY_SECONDS, type ClockConfig } from './session.ts'
import { USD_UNITS, type PriceRange } from './settlement.ts'
import type { TickTableId } from './tick-tables.ts'
import type { Px } from './units.ts'

/** How the contracts derive a symbol's band and margin. The numbers are the contract's enum. */
export const SYMBOL_KIND = { stock: 1, percent: 2 } as const

/** The order fixes the number each tick table has in the contracts. */
export const TICK_TABLE_IDS: readonly TickTableId[] = ['narrow', 'standard']

/**
 * Starting values of the contracts that the brief does not fix. They stay configurable:
 * the risk signer can lower each limit at once, and the admin can change any of them
 * after the timelock delay.
 */
export const ONCHAIN = {
  /** The longest a fill may take from being issued to being settled. */
  maxSettleDelaySeconds: 30,
  /**
   * How long the desk keeps an order valid: the four seconds a client's software sets, and three more
   * for rounding up to a second, for a clock that differs, and for the blocks that share one time.
   */
  orderValiditySeconds: 7,
  /** How long the admin's timelock makes a loosening wait. Short because a simulated day takes 30 minutes. */
  adminDelaySeconds: 120,
  /** The most notional that may be open over all symbols, in USD. */
  globalNotionalCapUsd: 8_000_000n,
  /** The most notional that client fills may carry in one second, in USD. */
  perSecondNotionalCapUsd: 250_000n,
  /**
   * The most profit that may leave the vault in an hour, in USD. What an account deposited is its
   * own and is not counted. The hour is twelve slots of five minutes, so that no more passes in
   * any 55 minutes.
   */
  hourlyOutflowCapUsd: 100_000n,
  /**
   * The most desk capital that may become clients' profit in an hour, in USD: the profit of
   * reductions and interest paid to clients, gross. It bounds what the two keys that sign fills
   * could credit to accounts of their own before a person pauses the desk.
   */
  creditCeilingUsd: 100_000n,
  /** The fee on a forced reduction, of its notional. It goes to the insurance fund. */
  liquidationFeeBps: 50n,
  /** The most interest one daily charge may take or pay, of a position's notional. */
  maxInterestBps: 10n,
  /**
   * The most positions one side of a stock holds. A side's use of its budget is counted
   * position by position, and one count has to fit one transaction with 30% of its gas to
   * spare. The chain takes at most 16,777,216 gas in one. A count costs about 106,000 gas and
   * 16,460 for each position, measured, so 70% of a transaction counts 707 positions. A test
   * of the contracts counts a side that is full and holds this number against the gas it took.
   */
  sidePositions: 700n,
  /**
   * The least margin a position carries after a client's fill, in USD, in every symbol. It is
   * what makes a place on a side cost something: without it one grant of the faucet fills every
   * place on a side with positions of a few dollars. With it a grant of 5,000 opens at most
   * five positions, and filling one side of a stock takes 140 grants.
   */
  minPositionMarginUsd: 1_000n,
  /** The most an ex-dividend adjustment may take off a close. A constant of the limits contract. */
  maxExDividendBps: 1_000n,
  /**
   * The most one statement lowers the capital behind the budgets by, of the figure it finds. A
   * constant of the limits contract. A statement is one key's word, and a lower capital puts sides
   * over their budgets; a real loss does not wait for it, because the risk kernel lowers the figure
   * from its own reading once that is 2% under.
   */
  capitalStepBps: 500n,
  /**
   * Maintenance margin of the index and the currency pair: half the initial margin. Stocks use the
   * band rule. Budget usage of these two counts the scenario move and the cost of closing, less this
   * rate, so it sets their caps: about 594,000 a side for the index, 983,000 for shorts in the
   * currency pair and 882,000 for longs, whose loss is paid at the rate after the fall.
   */
  maintenanceShareOfInitialBps: 5_000n,
  /** What the insurance fund starts with: one single-symbol budget. */
  insuranceSeedBudgets: 1n,
  /** Test collateral minted to the operator beyond desk capital and the insurance seed, in USD. */
  treasuryReserveUsd: 940_000n,
} as const

export interface OnchainSymbol {
  readonly id: number
  readonly code: string
  readonly kind: number
  readonly tickTable: number
  readonly imBps: bigint
  readonly bandBps: bigint
  readonly scenarioBps: bigint
  readonly mmBps: bigint
  readonly budgetBps: bigint
  readonly basePx: Px
}

/**
 * The scenario prices of a stock for a day, as the contracts hold them: the base plus and
 * minus one move, the larger of the two single-symbol moves in yen. Using one move for
 * both sides gives long and short the same cap. The lower price is floored at zero.
 */
export function scenarioRange(basePx: Px, table: TickTableId): PriceRange {
  const prices = scenarioPrices(basePx, table, 'tick').single
  const upPx = prices.up - basePx
  const downPx = basePx - prices.down
  const movePx = upPx > downPx ? upPx : downPx
  return { lowPx: basePx > movePx ? basePx - movePx : 0n, highPx: basePx + movePx }
}

function onchainSymbol(instrument: Instrument): OnchainSymbol {
  const budgetBps = RISK_TIERS[RISK.tier].singleSymbolShareBps
  if (instrument.kind === 'stock') {
    return {
      id: instrument.id,
      code: instrument.code,
      kind: SYMBOL_KIND.stock,
      tickTable: TICK_TABLE_IDS.indexOf(instrument.tickTable),
      imBps: 0n,
      bandBps: 0n,
      scenarioBps: 0n,
      mmBps: 0n,
      budgetBps,
      basePx: instrument.seedPx,
    }
  }
  return {
    id: instrument.id,
    code: instrument.code,
    kind: SYMBOL_KIND.percent,
    tickTable: 0,
    imBps: instrument.marginBps,
    bandBps: instrument.bandBps,
    scenarioBps: instrument.scenarioGapBps,
    mmBps: (instrument.marginBps * ONCHAIN.maintenanceShareOfInitialBps) / 10_000n,
    budgetBps,
    basePx: instrument.seedPx,
  }
}

/** The twelve symbols as the limits contract lists them, in id order. */
export function onchainSymbols(): OnchainSymbol[] {
  return INSTRUMENTS.map(onchainSymbol)
}

/** Everything the deployment script needs, with amounts in collateral units. */
export function deploymentParams() {
  const budgetUsd = (RISK.capitalUsd * RISK_TIERS[RISK.tier].singleSymbolShareBps) / 10_000n
  const insuranceSeedUsd = budgetUsd * ONCHAIN.insuranceSeedBudgets
  return {
    daySeconds: DEFAULT_SIM_DAY_SECONDS,
    maxSettleDelaySeconds: ONCHAIN.maxSettleDelaySeconds,
    orderValiditySeconds: ONCHAIN.orderValiditySeconds,
    withdrawDelaySeconds: DEMO.withdrawDelaySeconds,
    heartbeatTimeoutSeconds: DEMO.heartbeatTimeoutSimDays * DEFAULT_SIM_DAY_SECONDS,
    adminDelaySeconds: ONCHAIN.adminDelaySeconds,
    capital: RISK.capitalUsd * USD_UNITS,
    insuranceSeed: insuranceSeedUsd * USD_UNITS,
    treasurySupply: (RISK.capitalUsd + insuranceSeedUsd + ONCHAIN.treasuryReserveUsd) * USD_UNITS,
    globalNotionalCap: ONCHAIN.globalNotionalCapUsd * USD_UNITS,
    perSecondNotionalCap: ONCHAIN.perSecondNotionalCapUsd * USD_UNITS,
    hourlyOutflowCap: ONCHAIN.hourlyOutflowCapUsd * USD_UNITS,
    creditCeiling: ONCHAIN.creditCeilingUsd * USD_UNITS,
    maxAccountShareBps: STARTING_VALUES.perClientBudgetShareBps,
    liquidationFeeBps: ONCHAIN.liquidationFeeBps,
    maxInterestBps: ONCHAIN.maxInterestBps,
    // The allowance for closing at a scenario price: a stock's, and the one of the index and the pair.
    stockClosingBps: STARTING_VALUES.closingAllowanceBps.stock,
    rateClosingBps: STARTING_VALUES.closingAllowanceBps.index,
    // Each side of a stock may use half the disaster budget: the scenario takes the two worst stocks.
    secondCapBps: RISK_TIERS[RISK.tier].disasterShareBps / 2n,
    sidePositions: ONCHAIN.sidePositions,
    minPositionMargin: ONCHAIN.minPositionMarginUsd * USD_UNITS,
    faucetAmount: DEMO.faucetUsdPerAddress * USD_UNITS,
    symbols: onchainSymbols(),
  }
}

/**
 * Whether the stock market's day session is on at an instant: the morning session, the
 * lunch break and the afternoon session, which are the first three fifths of a simulated
 * day. Outside it the contracts let a stock position only be reduced.
 *
 * The contracts compute this from the block time in whole seconds:
 * `((t - epoch) % daySeconds) * 5 < daySeconds * 3`.
 */
export function inDaySession(nowMs: number, config: ClockConfig): boolean {
  const dayMs = config.daySeconds * 1_000
  const msIntoDay = (nowMs - config.epochMs) % dayMs
  return msIntoDay * 5 < dayMs * 3
}

/** The band of the index or the currency pair for a base, as the contracts compute it. */
export function percentBandOf(instrument: Instrument, basePx: Px) {
  if (instrument.kind === 'stock') throw new RangeError('a stock has no percent band')
  return percentBand(basePx, instrument.bandBps)
}
