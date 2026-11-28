import { VolGauge } from '@desk/marketdata'
import { divCeil, divFloor, type Instrument, type PhaseId, type Px } from '@desk/params'
import { clientPrice } from './pricing.ts'

type Kind = Instrument['kind']
type ByKind<T> = Readonly<Record<Kind, T>>

const CENTI_BPS = 1_000_000n

/**
 * The bounds of the spread engine. Automation moves a spread inside them and nowhere else:
 * a person changes the bounds.
 */
export interface SpreadConfig {
  /** The least half spread from the reference price, in hundredths of a basis point. */
  readonly floorCentiBps: ByKind<bigint>
  /** How much wider a spread is in each phase of the day, in per cent. 100: as in the sessions. */
  readonly sessionPct: ByKind<Readonly<Record<PhaseId, bigint>>>
  /** How much wider on alert, the first stress level, in per cent. */
  readonly alertPct: bigint
  /**
   * How far above the usual a price may move before volatility widens a spread, in points
   * of a per cent. A minute of an ordinary market reads well above or below 100 by chance.
   */
  readonly volSlackPct: bigint
  /** The most volatility alone may widen a spread, in per cent. */
  readonly maxVolPct: bigint
  /** The most everything together may widen a spread, in per cent. */
  readonly maxPct: bigint
  /**
   * The most a client's price may be from what the hedge costs, in hundredths of a basis
   * point, whatever the factors say. It stays inside what the risk kernel signs.
   */
  readonly maxOverHedgeCentiBps: ByKind<bigint>
  /** What a price usually moves in a second, one standard deviation, in hundredths of a basis point. */
  readonly usualCentiBpsPerSecond: ByKind<bigint>
  /** How far back the engine measures how much a price moves, in milliseconds. */
  readonly volWindowMs: number
  /**
   * The most the desk's own inventory may move a price, in hundredths of a basis point: what
   * a fill costs more when it adds a whole cap to what the desk already holds.
   */
  readonly maxSkewCentiBps: ByKind<bigint>
  /** A change of the factor by less than this many points of a per cent is not logged. */
  readonly logStepPct: bigint
}

const SESSIONS: Readonly<Record<PhaseId, bigint>> = {
  morning: 100n,
  lunch: 100n,
  afternoon: 100n,
  afterClose: 100n,
  night: 100n,
  lateNight: 100n,
}

/**
 * Starting values. A stock is quoted a little wider over lunch and wider at night. The
 * hedge cost is wider then by itself, because one provider is all there is, so the session
 * adds little on top.
 */
export const DEFAULT_SPREAD: SpreadConfig = {
  floorCentiBps: { fx: 30n, index: 150n, stock: 600n },
  sessionPct: {
    fx: { ...SESSIONS, lateNight: 125n },
    index: { ...SESSIONS, lateNight: 125n },
    stock: { ...SESSIONS, lunch: 125n, night: 150n, lateNight: 150n },
  },
  alertPct: 150n,
  volSlackPct: 50n,
  maxVolPct: 300n,
  maxPct: 400n,
  maxOverHedgeCentiBps: { fx: 1_000n, index: 2_000n, stock: 6_000n },
  usualCentiBpsPerSecond: { stock: 549n, index: 283n, fx: 141n },
  volWindowMs: 60_000,
  maxSkewCentiBps: { fx: 30n, index: 100n, stock: 500n },
  logStepPct: 25n,
}

/** What widens a spread right now, each in per cent, and what they come to together. */
export interface SpreadFactors {
  readonly volPct: bigint
  readonly sessionPct: bigint
  readonly eventPct: bigint
  /** The three multiplied, inside the bound. */
  readonly pct: bigint
}

const clamp = (value: bigint, low: bigint, high: bigint): bigint =>
  value < low ? low : value > high ? high : value

/**
 * The factors of a spread: volatility, session and event, each at least 100 per cent.
 * Volatility counts for what the price moves beyond the usual and the slack: a price that
 * moves three times the usual is quoted two and a half times as wide.
 * @param movesPct How much the price moves against the usual, in per cent. Zero: unknown.
 * @param stressLevel The risk kernel's stress level of the symbol.
 */
export function spreadFactors(
  kind: Kind,
  phase: PhaseId,
  movesPct: bigint,
  stressLevel: number,
  config: SpreadConfig = DEFAULT_SPREAD,
): SpreadFactors {
  const volPct = clamp(movesPct - config.volSlackPct, 100n, config.maxVolPct)
  const sessionPct = config.sessionPct[kind][phase]
  const eventPct = stressLevel >= 1 ? config.alertPct : 100n
  const pct = clamp((volPct * sessionPct * eventPct) / 10_000n, 100n, config.maxPct)
  return { volPct, sessionPct, eventPct, pct }
}

export interface QuoteInput {
  readonly isBuy: boolean
  /** What one unit costs to hedge, commission included. */
  readonly unitCostPx: Px
  /** The reference price. */
  readonly midPx: Px
  /** The desk's target profit, in hundredths of a basis point of the hedge cost. */
  readonly markupCentiBps: bigint
  readonly floorCentiBps: bigint
  /** From `spreadFactors`. */
  readonly factorPct: bigint
  /** What the desk's inventory adds, in price units. Never negative. */
  readonly skewPx: Px
  /** The most the price may be from the hedge cost, in hundredths of a basis point of it. */
  readonly maxOverHedgeCentiBps: bigint
  readonly gridPx: Px
}

/**
 * The client's price.
 *
 *   half spread = max(floor, hedge cost + target profit) x volatility x session x event + inventory skew
 *
 * The half spread is measured from the reference price: the hedge cost is how far the
 * hedgeable price is from it, and the target profit is the markup. Every factor is at least
 * one and the skew is never negative, so the price is never better than the hedge cost plus
 * the markup. With all factors at one and no skew it is exactly that. And it is never
 * further from the hedge cost than the bound.
 */
export function quotePrice(input: QuoteInput): Px {
  const { isBuy, unitCostPx, midPx, gridPx } = input
  const plain = clientPrice(isBuy, unitCostPx, input.markupCentiBps, gridPx)
  // The half spread before the factors: from the reference price to the plain price, or the floor if that is wider.
  const half = isBuy ? plain - midPx : midPx - plain
  const floor = divCeil(midPx * input.floorCentiBps, CENTI_BPS)
  const base = half > floor ? half : floor
  const widened = divCeil(base * input.factorPct, 100n) + input.skewPx
  if (widened <= half) return plain
  if (isBuy) {
    const wide = divCeil(midPx + widened, gridPx) * gridPx
    // The bound rounds towards the cost, so that it holds on the grid too.
    const most =
      divFloor(divFloor(unitCostPx * (CENTI_BPS + input.maxOverHedgeCentiBps), CENTI_BPS), gridPx) *
      gridPx
    return wide <= most ? wide : most > plain ? most : plain
  }
  const wide = divFloor(midPx - widened, gridPx) * gridPx
  const least =
    divCeil(divCeil(unitCostPx * (CENTI_BPS - input.maxOverHedgeCentiBps), CENTI_BPS), gridPx) *
    gridPx
  return wide >= least ? wide : least < plain ? least : plain
}

/**
 * What a fill on the desk's own book costs more because of what the desk already holds: the
 * share of its cap that it would hold after the fill, times the most a price may be moved.
 * Nothing for a fill that lowers what it holds.
 * @param inventory What the desk holds, in units. Positive is long.
 * @param change What the fill adds to it: a client's buy takes from the desk.
 */
export function inventorySkewPx(
  midPx: Px,
  inventory: bigint,
  change: bigint,
  cap: bigint,
  maxSkewCentiBps: bigint,
): Px {
  const abs = (value: bigint): bigint => (value < 0n ? -value : value)
  const after = abs(inventory + change)
  if (cap <= 0n || after <= abs(inventory)) return 0n
  const share = after > cap ? cap : after
  return divCeil(midPx * maxSkewCentiBps * share, CENTI_BPS * cap)
}

/**
 * The spread engine's memory: how much each price has been moving, and what factor each
 * symbol was last quoted with, so that a change is logged once.
 */
export class SpreadEngine {
  readonly config: SpreadConfig
  readonly #gauges = new Map<number, VolGauge>()
  readonly #last = new Map<number, bigint>()

  constructor(config: SpreadConfig = DEFAULT_SPREAD) {
    this.config = config
  }

  #gauge(instrument: Instrument): VolGauge {
    let gauge = this.#gauges.get(instrument.id)
    if (!gauge) {
      gauge = new VolGauge({
        windowMs: this.config.volWindowMs,
        usualCentiBpsPerSecond: this.config.usualCentiBpsPerSecond[instrument.kind],
        minSamples: 10,
      })
      this.#gauges.set(instrument.id, gauge)
    }
    return gauge
  }

  /** Records a symbol's reference price. The engine does so every second. */
  sample(instrument: Instrument, nowMs: number, px: Px | null): void {
    this.#gauge(instrument).sample(nowMs, px)
  }

  /** The factors a symbol is quoted with right now. */
  factors(
    instrument: Instrument,
    phase: PhaseId,
    nowMs: number,
    stressLevel: number,
  ): SpreadFactors {
    return spreadFactors(
      instrument.kind,
      phase,
      this.#gauge(instrument).ratioPct(nowMs),
      stressLevel,
      this.config,
    )
  }

  /**
   * Whether the factor has changed enough since it was last noted to be worth a log line.
   * Notes it if so.
   */
  changed(symbolId: number, pct: bigint): boolean {
    const last = this.#last.get(symbolId) ?? 100n
    const moved = pct > last ? pct - last : last - pct
    if (moved < this.config.logStepPct) return false
    this.#last.set(symbolId, pct)
    return true
  }
}
