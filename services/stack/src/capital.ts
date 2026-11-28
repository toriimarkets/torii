import {
  timelockAbi,
  type Deployment,
  type DeskCalls,
  type TxOutcome,
  type TxSender,
} from '@desk/sdk'
import type { Scheduler } from '@desk/runtime'
import { keccak256, toHex, type PublicClient } from 'viem'

export interface RaiseCapitalOptions {
  readonly client: PublicClient
  /** Sends with the admin key, which proposes to the timelock and executes on it. */
  readonly admin: TxSender
  readonly calls: DeskCalls
  readonly deployment: Deployment
  readonly scheduler: Scheduler
  /** The capital behind the budgets from now on, in collateral. */
  readonly capital: bigint
  /** Called when the change is scheduled, with how long the timelock makes everybody wait. */
  readonly onScheduled?: (delaySeconds: bigint, scheduled: TxOutcome) => void
}

/**
 * Sets the capital that every budget is a share of, through the timelock: the change is
 * scheduled, the delay is waited out, and it is executed.
 *
 * A higher capital loosens every budget at once, so no service can do this. A statement and
 * the risk kernel lower the figure by themselves after a loss. Bringing it back up is a
 * person's act, with the admin key, on the machine that holds it.
 */
export async function raiseCapital(options: RaiseCapitalOptions): Promise<{
  readonly scheduled: TxOutcome
  readonly executed: TxOutcome
  readonly delaySeconds: bigint
}> {
  const { client, admin, calls, deployment, scheduler, capital } = options
  const { timelock, limits } = deployment.contracts
  const delaySeconds = await client.readContract({
    address: timelock,
    abi: timelockAbi,
    functionName: 'getMinDelay',
  })
  const data = calls.setCapitalData(capital)
  // No two operations of the timelock may be the same: the moment makes this one its own.
  const salt = keccak256(toHex(`capital ${scheduler.now()} ${capital}`))
  const scheduled = await admin.sendAndWait(
    calls.timelockSchedule(limits, data, salt, delaySeconds),
  )
  options.onScheduled?.(delaySeconds, scheduled)
  await scheduler.sleep(Number(delaySeconds) * 1_000 + 2_000)
  const executed = await admin.sendAndWait(calls.timelockExecute(limits, data, salt))
  return { scheduled, executed, delaySeconds }
}
