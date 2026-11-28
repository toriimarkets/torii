import { percent } from '../format.ts'

/**
 * How much of a budget is used: a bar of ink in a box the width of the budget.
 *
 * A second amount can be marked on it with a tick, such as what the contracts count where
 * the bar shows what the risk kernel counts. One meter on a page may carry the page's one
 * mark in vermilion.
 */
export function Meter(props: {
  readonly used: bigint | null
  readonly budget: bigint
  /** What the bar is, for a reader who cannot see it. */
  readonly label: string
  /** A second amount, marked with a tick. */
  readonly tick?: bigint | null
  /** Draws the tick in vermilion: the one emphasis of its page. */
  readonly accent?: boolean
}) {
  const { used, budget } = props
  const share = (amount: bigint): number =>
    budget <= 0n ? 0 : Math.max(0, Math.min(100, Number((amount * 10_000n) / budget) / 100))
  const usedBps = used === null || budget <= 0n ? null : (used * 10_000n) / budget
  return (
    <div
      className="meter"
      role="meter"
      aria-label={props.label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={used === null ? undefined : share(used)}
      aria-valuetext={usedBps === null ? 'not known' : `${percent(usedBps, 1)} used`}
    >
      {used !== null && <span className="meter-bar" style={{ width: `${share(used)}%` }} />}
      {props.tick !== undefined && props.tick !== null && (
        <span
          className={props.accent ? 'meter-tick meter-tick-accent' : 'meter-tick'}
          style={{ left: `${share(props.tick)}%` }}
        />
      )}
    </div>
  )
}
