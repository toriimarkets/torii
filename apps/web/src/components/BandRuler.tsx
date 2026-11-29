import { price as showPrice, type Kind } from '../format.ts'

/**
 * The band ruler.
 *
 * A stock cannot trade beyond its daily limit, and a position's margin reaches the far end
 * of the band. The ruler shows both at once: the band of the day from limit-down to limit-up,
 * where the price is on it, and where the visitor's margin would be used up, which for a
 * stock is outside the band. If that mark were ever inside, it would be the first thing on
 * the screen to say so.
 *
 * It is one SVG, drawn in a box 1000 wide, and scales with the column it sits in.
 */
export interface BandRulerProps {
  readonly kind: Kind
  /** The band of the day, as the contract holds it. JPY x 1e4. */
  readonly low: bigint
  readonly high: bigint
  /** The reference price. Null: too few sources show one. */
  readonly price: bigint | null
  /** Tomorrow's band, once it is announced. Zero: not yet. */
  readonly nextLow: bigint
  readonly nextHigh: bigint
  /** The simulated day the band is of. */
  readonly day: number
  /** A frozen stock, and the limit it is locked at. */
  readonly lock: 'up' | 'down' | null
  /** Where the visitor's open position would have used up its margin. */
  readonly bankruptcy?: { readonly price: bigint; readonly entry: bigint; readonly isLong: boolean }
  /** The same for the order on the ticket, before it is sent. */
  readonly preview?: { readonly price: bigint; readonly isLong: boolean }
  /**
   * The box the ruler is drawn in. `full` is for a wide column. `compact` is the same ruler
   * in a box half as wide, for a list or a narrow column. `small` is a narrower box still,
   * for a phone, where it is drawn at about its own size. Default: `full`.
   */
  readonly size?: RulerSize
  /**
   * Whether the price is drawn in vermilion. A page has one mark in vermilion: where several
   * rulers stand on one page, one of them carries it and the others draw the price in ink.
   * Default: it is.
   */
  readonly accent?: boolean
  /**
   * The width of the box, in CSS pixels. The drawing is scaled to its box, so a figure is
   * smaller than it is drawn where the box is narrower than the drawing: the price in
   * vermilion is drawn large enough to be at least 19 px, bold, and so large text, which
   * vermilion on paper is dark enough for. Undefined, or no width, as under a parent that is
   * hidden: the box is taken as wide as the drawing.
   */
  readonly boxWidth?: number | undefined
}

/** The three boxes a ruler is drawn in. */
export type RulerSize = 'full' | 'compact' | 'small'

const H = 168
const RULE_Y = 92
/** The size of the price's figure, in CSS pixels at the least where it is in vermilion. */
const PRICE_SIZE = 19
/** The length a tick is drawn at. Its height on the ruler is this, scaled. */
const TICK = 24

export function BandRuler(props: BandRulerProps) {
  const { kind, low, high, price, nextLow, nextHigh, lock, bankruptcy, preview } = props
  const size = props.size ?? 'full'
  const compact = size !== 'full'
  const W = size === 'full' ? 1000 : size === 'compact' ? 520 : 360
  /** The size the price is drawn at, in the drawing's units: 19, or more where the box is narrower than the drawing. */
  const shrunk =
    props.boxWidth === undefined || props.boxWidth <= 0 ? 1 : Math.min(1, props.boxWidth / W)
  const priceSize = props.accent === false ? PRICE_SIZE : PRICE_SIZE / shrunk
  /** Room on each side of the band: this is where a mark outside the band goes, with what it says. */
  const PAD = compact ? 92 : 132
  const X0 = PAD
  const X1 = W - PAD
  const span = high - low
  if (span <= 0n) return null
  const base = low + span / 2n
  /** Where a price is on the ruler, in the box's units. Past either edge of the box it stops at the edge. */
  const at = (px: bigint): { x: number; off: 'left' | 'right' | null } => {
    const x = X0 + (Number(px - low) / Number(span)) * (X1 - X0)
    if (x < 26) return { x: 26, off: 'left' }
    if (x > W - 26) return { x: W - 26, off: 'right' }
    return { x, off: null }
  }
  /** A share of the limit on one side, as an x. 1 is the limit itself. */
  const share = (side: -1 | 1, part: number): number => {
    const mid = (X0 + X1) / 2
    return mid + side * part * ((X1 - X0) / 2)
  }
  const used =
    price === null ? null : Math.round((Math.abs(Number(price - base)) / (Number(span) / 2)) * 100)
  const live = price === null ? null : at(price)
  /**
   * In a narrow column the room beside the band belongs to the mark of the margin and its
   * words, so the price's figure stays over the band: near a limit it stands a little inside
   * of its mark.
   */
  const priceLabelShift = (): number => {
    if (!compact || live === null) return 0
    const half = showPrice(price, kind).length * 5.6 * (priceSize / PRICE_SIZE) + 2
    return Math.min(Math.max(live.x, X0 + half), X1 - half) - live.x
  }
  const text = [
    `Band of simulated day ${props.day}: ${showPrice(low, kind)} to ${showPrice(high, kind)}.`,
    price === null
      ? 'No price is shown.'
      : `The price is ${showPrice(price, kind)}, ${used}% of the limit used.`,
    lock ? `Locked at the ${lock === 'up' ? 'upper' : 'lower'} limit.` : '',
    bankruptcy
      ? `Your margin is used up at ${showPrice(bankruptcy.price, kind)}, ${bankruptcy.price < low || bankruptcy.price > high ? 'outside' : 'inside'} the band.`
      : '',
  ]
    .filter(Boolean)
    .join(' ')

  // A hairline tick at every fiftieth of the limit, every twentieth in a narrow box, every tenth in the narrowest.
  const perSide = size === 'full' ? 50 : size === 'compact' ? 20 : 10
  const ticks: number[] = []
  for (let step = -perSide; step <= perSide; step += 1) ticks.push(step)
  /**
   * How tall a tick stands. Every tenth of the limit is a little taller, and the ticks near
   * the price swell towards it, so that the eye finds the price on the ruler before it has
   * read a figure.
   */
  const tickHeight = (x: number, step: number): number => {
    const tenth = (step * 10) % perSide === 0
    const resting = tenth ? 9 : 4.5
    if (live === null) return resting
    const near = Math.exp(-(((x - live.x) / (compact ? 26 : 34)) ** 2))
    return resting + 15 * near
  }

  return (
    <svg
      className={`band-ruler band-ruler-${size}`}
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={text}
      preserveAspectRatio="xMidYMid meet"
    >
      <defs>
        <pattern
          id="hatch-near"
          width="6"
          height="6"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(45)"
        >
          <line x1="0" y1="0" x2="0" y2="6" stroke="var(--ink)" strokeWidth="1" opacity="0.22" />
        </pattern>
        <pattern
          id="hatch-stop"
          width="3.5"
          height="3.5"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(45)"
        >
          <line x1="0" y1="0" x2="0" y2="3.5" stroke="var(--ink)" strokeWidth="1" opacity="0.42" />
        </pattern>
      </defs>

      {/* Past 70% of the limit the check against tomorrow's band comes early. Past 80% nothing new is opened. */}
      {([-1, 1] as const).map((side) => (
        <g key={side}>
          <rect
            x={Math.min(share(side, 0.7), share(side, 0.8))}
            y={RULE_Y - 14}
            width={Math.abs(share(side, 0.8) - share(side, 0.7))}
            height={14}
            fill="url(#hatch-near)"
          />
          <rect
            x={Math.min(share(side, 0.8), share(side, 1))}
            y={RULE_Y - 14}
            width={Math.abs(share(side, 1) - share(side, 0.8))}
            height={14}
            fill="url(#hatch-stop)"
          />
          {!compact && (
            <text x={share(side, 0.8)} y={RULE_Y - 20} className="ruler-note" textAnchor="middle">
              80%
            </text>
          )}
        </g>
      ))}

      {/* The rule: hairline ticks that swell around the price, and three long ones at the limits and the base. */}
      <line x1={X0} y1={RULE_Y} x2={X1} y2={RULE_Y} stroke="var(--ink)" strokeWidth="1.5" />
      {ticks.map((step) => {
        const x = share(step < 0 ? -1 : 1, Math.abs(step) / perSide)
        if (step === 0 || Math.abs(step) === perSide) {
          return (
            <line
              key={step}
              x1={x}
              x2={x}
              y1={RULE_Y - 26}
              y2={RULE_Y + 10}
              stroke="var(--ink)"
              strokeWidth="1.5"
            />
          )
        }
        return (
          <line
            key={step}
            className="ruler-tick"
            x1={x}
            x2={x}
            y1={RULE_Y - TICK}
            y2={RULE_Y}
            stroke="var(--ink)"
            strokeWidth="1"
            style={{
              transformOrigin: `${x}px ${RULE_Y}px`,
              transform: `scaleY(${(tickHeight(x, step) / TICK).toFixed(3)})`,
            }}
          />
        )
      })}
      <text x={X0} y={RULE_Y + 28} className="ruler-figure num" textAnchor="middle">
        {showPrice(low, kind)}
      </text>
      <text x={X0} y={RULE_Y + 44} className="ruler-caption" textAnchor="middle">
        LIMIT DOWN
      </text>
      <text x={(X0 + X1) / 2} y={RULE_Y + 28} className="ruler-figure num" textAnchor="middle">
        {showPrice(base, kind)}
      </text>
      <text x={(X0 + X1) / 2} y={RULE_Y + 44} className="ruler-caption" textAnchor="middle">
        BASE
      </text>
      <text x={X1} y={RULE_Y + 28} className="ruler-figure num" textAnchor="middle">
        {showPrice(high, kind)}
      </text>
      <text x={X1} y={RULE_Y + 44} className="ruler-caption" textAnchor="middle">
        LIMIT UP
      </text>

      {/* Tomorrow's band, once the contract has it: a second, thinner rule under today's. */}
      {nextHigh > 0n && (
        <g className="ruler-next">
          <line
            x1={at(nextLow).x}
            x2={at(nextHigh).x}
            y1={RULE_Y + 58}
            y2={RULE_Y + 58}
            stroke="var(--indigo)"
            strokeWidth="1.5"
          />
          <line
            x1={at(nextLow).x}
            x2={at(nextLow).x}
            y1={RULE_Y + 53}
            y2={RULE_Y + 63}
            stroke="var(--indigo)"
            strokeWidth="1.5"
          />
          <line
            x1={at(nextHigh).x}
            x2={at(nextHigh).x}
            y1={RULE_Y + 53}
            y2={RULE_Y + 63}
            stroke="var(--indigo)"
            strokeWidth="1.5"
          />
          <text
            x={(at(nextLow).x + at(nextHigh).x) / 2}
            y={RULE_Y + 74}
            className="ruler-caption onchain-fill"
            textAnchor="middle"
          >
            {compact ? 'TOMORROW ' : "TOMORROW'S BAND, AS ANNOUNCED ONCHAIN · "}
            {showPrice(nextLow, kind)} TO {showPrice(nextHigh, kind)}
          </text>
        </g>
      )}

      {/* Where the margin of the order on the ticket would be used up. */}
      {preview && !bankruptcy && (
        <Margin
          at={at(preview.price)}
          label={showPrice(preview.price, kind)}
          width={W}
          band={[X0, X1]}
          compact={compact}
          ghost
        />
      )}
      {/* Where the margin of the open position is used up, and where it was opened. */}
      {bankruptcy && (
        <>
          <line
            x1={at(bankruptcy.entry).x}
            x2={at(bankruptcy.entry).x}
            y1={RULE_Y - 9}
            y2={RULE_Y + 9}
            stroke="var(--ink)"
            strokeWidth="2.5"
          />
          <Margin
            at={at(bankruptcy.price)}
            label={showPrice(bankruptcy.price, kind)}
            width={W}
            band={[X0, X1]}
            compact={compact}
          />
        </>
      )}

      {/* The price. Where it is in vermilion, it is the one mark in vermilion on the screen. */}
      {live && (
        <g
          className={props.accent === false ? 'ruler-live ruler-live-ink' : 'ruler-live'}
          style={{ transform: `translateX(${live.x}px)` }}
        >
          <line
            x1="0"
            x2="0"
            y1={RULE_Y - 40}
            y2={RULE_Y + 10}
            stroke="currentColor"
            strokeWidth="2"
          />
          <path d={`M0 ${RULE_Y - 26} l-7 -13 h14 z`} fill="currentColor" />
          <text
            x={priceLabelShift()}
            y={RULE_Y - 48}
            className="ruler-price num"
            textAnchor="middle"
            style={{ fontSize: priceSize }}
          >
            {showPrice(price, kind)}
          </text>
        </g>
      )}
      {lock && (
        <text x={lock === 'up' ? X1 : X0} y={22} className="ruler-caption" textAnchor="middle">
          LOCKED AT THE LIMIT
        </text>
      )}
    </svg>
  )
}

/**
 * The mark of the price at which a margin is used up: a ring on the rule, with the price
 * under a short caption. A position's ring is drawn in full. The ring of the order on the
 * ticket, which is not a position yet, is dashed. A price too far out to be drawn at its
 * place stands at that end of the figure, with an arrow, and says that it is off the scale.
 *
 * In a narrow column a mark outside the band keeps its words in the room beside the band,
 * set against the limit, so that they never lie over the rule.
 */
function Margin(props: {
  readonly at: { readonly x: number; readonly off: 'left' | 'right' | null }
  readonly label: string
  /** The width of the box the ruler is drawn in. */
  readonly width: number
  /** Where the band begins and ends in that box. */
  readonly band: readonly [number, number]
  readonly compact: boolean
  readonly ghost?: boolean
}) {
  const { x, off } = props.at
  const [x0, x1] = props.band
  const beside = props.compact ? (x < x0 ? 'left' : x > x1 ? 'right' : null) : null
  const anchor =
    beside === 'left'
      ? 'end'
      : beside === 'right'
        ? 'start'
        : props.compact
          ? 'middle'
          : off === 'left' || x < 90
            ? 'start'
            : off === 'right' || x > props.width - 90
              ? 'end'
              : 'middle'
  const textX =
    beside === 'left'
      ? x0 - 9
      : beside === 'right'
        ? x1 + 9
        : x + (anchor === 'start' ? -10 : anchor === 'end' ? 10 : 0)
  // Beside the band the caption is two short lines, and three when the price is off the scale.
  const captions = beside
    ? [...(off === null ? [] : ['OFF SCALE']), 'MARGIN', 'USED UP']
    : [...(off === null ? [] : ['OFF THE SCALE']), 'MARGIN USED UP']
  const lastCaptionY = RULE_Y - (beside ? 32 : props.width < 600 ? 36 : 30)
  const lineHeight = beside ? 12 : 13
  return (
    <g className={props.ghost ? 'ruler-margin ghost' : 'ruler-margin'}>
      {off === null && (
        <circle
          cx={x}
          cy={RULE_Y}
          r="6.5"
          fill="var(--paper)"
          stroke="var(--ink)"
          strokeWidth="2"
          strokeDasharray={props.ghost ? '3 2.5' : undefined}
        />
      )}
      {captions.map((line, index) => (
        <text
          key={line}
          x={textX}
          y={lastCaptionY - (captions.length - 1 - index) * lineHeight}
          className="ruler-caption"
          textAnchor={anchor}
        >
          {line}
        </text>
      ))}
      <text x={textX} y={RULE_Y - 15} className="ruler-figure num" textAnchor={anchor}>
        {off === 'left' ? '← ' : ''}
        {props.label}
        {off === 'right' ? ' →' : ''}
      </text>
    </g>
  )
}
