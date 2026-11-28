import type { Scheduler } from '@desk/runtime'
import {
  limitsAbi,
  timelockAbi,
  type DeskCalls,
  type Deployment,
  type TxOutcome,
  type TxSender,
} from '@desk/sdk'
import { getAddress, keccak256, toHex, type Address, type PublicClient } from 'viem'

/** The two roles whose key can pause the desk. */
export type PausingRole = 'guardian' | 'riskSigner'

/** Why a pause was not lifted. The message says it in a sentence. */
export class NotUnpausedError extends Error {
  override readonly name = 'NotUnpausedError'
}

export interface UnpauseOptions {
  readonly client: PublicClient
  /** Sends with the admin key, which proposes to the timelock and executes on it. */
  readonly admin: TxSender
  readonly calls: DeskCalls
  readonly deployment: Deployment
  readonly scheduler: Scheduler
  /** The role whose key paused the desk. */
  readonly replace: PausingRole
  /** The address of the key that takes that role from now on. */
  readonly with: Address
  /** Called when the step is scheduled, with how long the timelock makes everybody wait. */
  readonly onScheduled?: (delaySeconds: bigint, scheduled: TxOutcome) => void
}

/** The keys the limits contract knows, and whether the desk is paused. */
export async function rolesNow(
  client: PublicClient,
  deployment: Deployment,
): Promise<{
  readonly paused: boolean
  readonly riskSigner: Address
  readonly deskSigner: Address
  readonly attestor: Address
  readonly guardian: Address
}> {
  const limits = { address: deployment.contracts.limits, abi: limitsAbi } as const
  const [paused, riskSigner, deskSigner, attestor, guardian] = await Promise.all([
    client.readContract({ ...limits, functionName: 'paused' }),
    client.readContract({ ...limits, functionName: 'riskSigner' }),
    client.readContract({ ...limits, functionName: 'deskSigner' }),
    client.readContract({ ...limits, functionName: 'attestor' }),
    client.readContract({ ...limits, functionName: 'guardian' }),
  ])
  return { paused, riskSigner, deskSigner, attestor, guardian }
}

/**
 * Lifts a pause, and gives the role whose key paused another key in the same step.
 *
 * A pause is one key's act, the guardian's or the risk signer's, and lifting it is the
 * timelock's. A key that paused for no reason anybody knows is a key in other hands: lifted
 * alone, the pause would be back a block later. So the timelock does both at once, in one
 * operation that either happens whole or not at all: the role gets a new key, and the pause
 * ends. No pause that the old key sends after that counts.
 *
 * It is a person's act, with the admin key, on the machine that holds it. The new key is made
 * there first, and where it is the risk signer's, the risk kernel is started with it once the
 * step is executed: until then the kernel signs with a key the contracts no longer take.
 */
export async function unpauseAndReplace(options: UnpauseOptions): Promise<{
  readonly scheduled: TxOutcome
  readonly executed: TxOutcome
  readonly delaySeconds: bigint
  /** The key that held the role until now. */
  readonly replaced: Address
}> {
  const { client, admin, calls, deployment, scheduler, replace } = options
  const { timelock, limits } = deployment.contracts
  const next = getAddress(options.with)
  const now = await rolesNow(client, deployment)
  if (!now.paused) throw new NotUnpausedError('The desk is not paused. Nothing was done.')
  const replaced = now[replace]
  const others = (['riskSigner', 'deskSigner', 'attestor', 'guardian'] as const).filter(
    (role) => role !== replace,
  )
  if (getAddress(replaced) === next) {
    throw new NotUnpausedError(
      'That address is the key that holds the role now. A pause is lifted with a new key for the role that paused.',
    )
  }
  if (others.some((role) => getAddress(now[role]) === next)) {
    throw new NotUnpausedError('That address holds another role already. A key has one role.')
  }
  const roles = { ...now, [replace]: next }
  const steps = [
    {
      target: limits,
      data: calls.setRolesData({
        riskSigner: roles.riskSigner,
        deskSigner: roles.deskSigner,
        attestor: roles.attestor,
        guardian: roles.guardian,
      }),
    },
    { target: limits, data: calls.unpauseData() },
  ]
  const delaySeconds = await client.readContract({
    address: timelock,
    abi: timelockAbi,
    functionName: 'getMinDelay',
  })
  // No two operations of the timelock may be the same: the moment makes this one its own.
  const salt = keccak256(toHex(`unpause ${scheduler.now()} ${replace} ${next}`))
  const scheduled = await admin.sendAndWait(calls.timelockScheduleBatch(steps, salt, delaySeconds))
  if (scheduled.status !== 'success') {
    throw new NotUnpausedError('The timelock did not take the step. Nothing was done.')
  }
  options.onScheduled?.(delaySeconds, scheduled)
  await scheduler.sleep(Number(delaySeconds) * 1_000 + 2_000)
  const executed = await admin.sendAndWait(calls.timelockExecuteBatch(steps, salt))
  return { scheduled, executed, delaySeconds, replaced }
}
