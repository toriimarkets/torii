import { ProblemNote } from './ProblemNote.tsx'
import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { unitOf, usd, whole, type Kind } from '../format.ts'
import { until } from '../time.ts'
import type { ConfigView, PositionView, Wire } from '../types.ts'
import { addMargin } from '../wallet/session.ts'
import { problemOf } from '../wallet/problems.ts'
import { useWallet } from '../wallet/wallet.tsx'

/** A cent of collateral: what is added is a cent more than what is owed, so that rounding cannot leave it short. */
const CENT = 10_000n

/**
 * What a position owes because its side stands over its budget, and what its owner can do
 * before the desk reduces it.
 *
 * Each side of a symbol has a budget: what the desk may lose on it beyond the clients' margin
 * in the scenario it is counted against. Five minutes before the close the side is counted
 * against tomorrow's scenario, and by day whenever the price has moved far. A side that then
 * stands over is brought back: every position on it gives up the same share. Its owner can do
 * that with margin, for a stock, or by closing that many units. After a first announcement
 * before the close there are 75 seconds for it. Then the desk reduces what is still owed, at
 * the price of its hedge and without a fee.
 *
 * It shows nothing on a side that stands inside its budget, which is every ordinary day.
 */
export function BudgetCut(props: {
  readonly config: ConfigView
  readonly position: Wire<PositionView>
  readonly kind: Kind
  /** The name of the symbol, for the button. */
  readonly name: string
  /** Free collateral that an order or added margin can use. */
  readonly available: bigint
  /** The desk's time now. */
  readonly nowMs: number
}) {
  const { config, position, kind, nowMs } = props
  const wallet = useWallet()
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const cut = position.budgetCut
  if (cut === null) return null

  const units = BigInt(cut.units)
  const isLong = BigInt(position.size) > 0n
  const what = `${whole(units)} ${unitOf(kind, units !== 1n)}`
  const asked = cut.margin === null ? null : ((BigInt(cut.margin) + CENT - 1n) / CENT + 1n) * CENT
  // The desk relays no top-up smaller than its least: more margin than it asks for does no harm.
  const least = BigInt(config.leastMarginTopUp)
  const sent = asked === null ? null : asked > least ? asked : least
  // All of it if the account has it, and what there is if not: less is taken off then.
  const amount = sent === null ? 0n : sent < props.available ? sent : props.available
  const waits = cut.atMs > nowMs
  const onAdd = (): void => {
    setBusy(true)
    setProblem(null)
    addMargin(wallet, config, position.symbolId, amount)
      .catch((error: unknown) => {
        setProblem(problemOf(error))
      })
      .finally(() => {
        setBusy(false)
        void queryClient.invalidateQueries({ queryKey: ['account'] })
      })
  }
  return (
    <div className="top-up" role="status">
      <p>
        <strong>
          The {isLong ? 'long' : 'short'} side of {props.name} is over the desk&apos;s risk limit.
        </strong>{' '}
        Every position on it gives up the same share.{' '}
        {waits ? (
          <>
            The desk takes {what} off this one <span className="num">{until(cut.atMs, nowMs)}</span>
          </>
        ) : (
          <>The desk is taking {what} off this one now</>
        )}
        , at the market price of that moment and without a fee
        {asked === null
          ? `, unless you ${isLong ? 'sell them' : 'buy them back'} first.`
          : `, unless margin is added or you ${isLong ? 'sell them' : 'buy them back'} first.`}{' '}
        Once the reduction has begun it goes ahead
        {asked === null ? '.' : ', and margin that lands after that stays on the position.'}
      </p>
      {asked !== null &&
        (amount > 0n ? (
          <p className="top-up-act">
            <button type="button" className="quiet" disabled={busy} onClick={onAdd}>
              {busy ? 'Adding…' : `Add ${usd(amount)} margin to ${props.name}`}
            </button>
            <span className="top-up-note">
              {amount < asked
                ? `It takes ${usd(asked)} to keep the position whole, and ${usd(props.available)} is free. Adding it means less is taken off.`
                : 'From your free collateral. Margin lowers what the position counts against that limit, one for one. No gas.'}
            </span>
          </p>
        ) : (
          <p className="top-up-note">
            It takes {usd(asked)} of margin to keep the position whole, and no collateral is free.
          </p>
        ))}
      {problem && (
        <p className="top-up-note">
          <ProblemNote text={problem} />
        </p>
      )}
    </div>
  )
}
