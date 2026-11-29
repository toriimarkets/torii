import { ProblemNote } from './ProblemNote.tsx'
import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { price, usd, type Kind } from '../format.ts'
import type { ConfigView, PositionView, Wire } from '../types.ts'
import { addMargin } from '../wallet/session.ts'
import { problemOf } from '../wallet/problems.ts'
import { useWallet } from '../wallet/wallet.tsx'

/**
 * The margin a position lacks, and the click that adds it.
 *
 * A stock position must be able to cross tomorrow's band as well as today's. The risk kernel
 * announces tomorrow's band a minute and a half before the close, and a quarter of a minute
 * before the close it takes off whatever a position cannot carry. It announces once more after
 * the close, and takes off at night what that leaves short. In between, the client can add what
 * is lacking from free collateral and keep the position whole. This says so where the position
 * is shown, and does it with one click, signed by the session key.
 *
 * The desk locks a reduction onchain before it closes its hedge for it. Margin that lands after
 * the lock stays on the position and no longer stops the reduction, and the notice says that too.
 *
 * The rule counts a loss at the lowest rate the currency pair's band allows. The price at which
 * the margin is used up, which stands beside this, is at today's rate and so looks further away:
 * the notice says how the rule counts.
 *
 * It shows nothing for a position that lacks nothing.
 */
export function TopUp(props: {
  readonly config: ConfigView
  readonly position: Wire<PositionView>
  readonly kind: Kind
  /** The name of the symbol, for the button. */
  readonly name: string
  /** Free collateral that an order or a top-up can use. */
  readonly available: bigint
}) {
  const { config, position, kind } = props
  const wallet = useWallet()
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const lacking = BigInt(position.marginShort)
  const asked = BigInt(position.topUp)
  // The desk relays no top-up smaller than its least: more margin than it lacks does no harm.
  const least = BigInt(config.leastMarginTopUp)
  const sent = asked > least ? asked : least
  if (lacking === 0n || position.shortOf === null) return null

  const isLong = BigInt(position.size) > 0n
  const tomorrow = position.shortOf.band === 'tomorrow'
  // All of it if the account has it, and what there is if not: less is taken off then.
  const amount = sent < props.available ? sent : props.available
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
          The margin is {usd(lacking)} short of {tomorrow ? "tomorrow's" : "today's"} band.
        </strong>{' '}
        The position would not reach the {isLong ? 'lower' : 'upper'} limit of{' '}
        <span className="num">{price(position.shortOf.limit, kind)}</span> with USD/JPY at the low
        end of its own band, which is how the rule counts.{' '}
        {tomorrow
          ? 'The desk takes off what the margin cannot carry before that band is in force, unless margin is added first.'
          : 'The desk takes off what the margin cannot carry now, unless margin is added.'}{' '}
        Once the desk has locked a reduction onchain it goes ahead, and margin that lands after that
        stays on the position.
      </p>
      {amount > 0n ? (
        <p className="top-up-act">
          <button type="button" className="quiet" disabled={busy} onClick={onAdd}>
            {busy ? 'Adding…' : `Add ${usd(amount)} margin to ${props.name}`}
          </button>
          <span className="top-up-note">
            {amount < asked
              ? `It takes ${usd(asked)} to keep the position whole, and ${usd(props.available)} is free. Adding it means less is taken off.`
              : 'From your free collateral, with room for the band to be announced once more. No gas.'}
          </span>
        </p>
      ) : (
        <p className="top-up-note">
          It takes {usd(asked)} to keep the position whole, and no collateral is free.
        </p>
      )}
      {problem && (
        <p className="top-up-note">
          <ProblemNote text={problem} />
        </p>
      )}
    </div>
  )
}
